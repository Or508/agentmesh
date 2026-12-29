import { describe, expect, it, vi } from 'vitest';
import { createPrAgent } from '../../agents/prAgent.js';
import type { Agent, AgentContext, PipelineState } from '../../agents/types.js';
import { incidentPayloadSchema, type IncidentPayloadInput } from '../../domain/incident.js';
import { buildPatch } from '../../patching/diff.js';
import { IncidentSandbox } from '../../sandbox/incidentSandbox.js';
import { portExecutor } from '../../sandbox/port.js';
import { withRepository, type WorkspaceAgents } from '../agents.js';
import type { CheckoutRequest } from '../checkout.js';

const SHA = 'c'.repeat(40);
const files = [
  { path: 'package.json', content: '{"scripts":{"test":"node --test"}}' },
  { path: 'index.js', content: 'export const n = 1;\n' },
  { path: 'index.test.js', content: 'import "./index.js";\n' },
];

function agent(role: Agent['role'], run: Agent['run']): Agent {
  return { role, status: 'reproducing', run };
}

function setup(output = 'not ok', allowlist: string[] = []) {
  const requests: CheckoutRequest[] = [];
  const mounted: string[][] = [];
  const sample = vi.fn(async () => ({ summary: 'sample' }));
  const executor = portExecutor(async (_command, options) => {
    mounted.push((options?.files ?? []).map((file) => file.path));
    return {
      jobId: 'j',
      containerId: 'c',
      exitCode: 1,
      timedOut: false,
      aborted: false,
      oomKilled: false,
      durationMs: 1,
      stdout: output,
      stderr: '',
      output,
    };
  });
  const createAgents = (workspace: IncidentSandbox): WorkspaceAgents => ({
    reproducer: agent('reproducer', async ({ state }) => {
      state.reproduction = await workspace.runTests();
      state.sources = await workspace.readSources();
      return { summary: `ran ${workspace.testCommand}` };
    }),
    patcher: agent('patcher', async () => ({ summary: workspace.sourceDirs.join() })),
    verifier: agent('verifier', async () => ({ summary: 'verified' })),
  });
  const agents = withRepository({
    fetch: async (request) => {
      requests.push(request);
      return { commitSha: SHA, files, skipped: ['logo.png'] };
    },
    sample: {
      reproducer: agent('reproducer', sample),
      patcher: agent('patcher', sample),
      verifier: agent('verifier', sample),
    },
    createAgents,
    createSandbox: (project) =>
      new IncidentSandbox(
        executor,
        {
          testCommand: project.testCommand,
          typecheckCommand: '',
          regressionCommand: '',
          sourceDirs: ['.'],
          testDirs: [],
        },
        project,
      ),
    token: 'secret',
    allowlist,
    defaultBaseBranch: 'main',
  });
  return { agents, requests, mounted, sample };
}

function context(repository?: IncidentPayloadInput['repository'], state?: PipelineState) {
  return {
    incidentId: '11111111-2222-4333-8444-555555555555',
    payload: incidentPayloadSchema.parse({ title: 't', ...(repository && { repository }) }),
    state: state ?? { attempt: 0, attempts: [] },
    emit: vi.fn(async () => undefined),
    emitNonBlocking: () => undefined,
  } satisfies AgentContext;
}

describe('withRepository', () => {
  it('runs the repository files, and fetches once per run', async () => {
    const { agents, requests, mounted } = setup();
    const ctx = context({ url: 'acme/checkout', ref: 'develop' });
    const result = await agents.reproducer.run(ctx);
    await agents.verifier.run(ctx);

    expect(result.summary).toContain('Checked out acme/checkout@ccccccc (3 files, 1 binary');
    expect(mounted).toEqual([['package.json', 'index.js', 'index.test.js']]);
    expect(requests).toEqual([{ repo: { owner: 'acme', repo: 'checkout' }, ref: 'develop' }]);
    expect(ctx.state).toMatchObject({
      baseCommitSha: SHA,
      checkout: { commitSha: SHA, baseBranch: 'develop' },
    });
  });

  it('sends the token only to an allowlisted repository', async () => {
    const { agents, requests } = setup('not ok', ['acme/checkout']);
    await agents.reproducer.run(context({ url: 'https://github.com/acme/checkout' }));
    await agents.reproducer.run(context({ url: 'https://github.com/other/private' }));
    expect(requests.map((request) => request.token)).toEqual(['secret', undefined]);
  });

  it('fetches the pinned commit when another worker resumes the incident', async () => {
    const { agents, requests } = setup();
    const pinned = 'd'.repeat(40);
    const state: PipelineState = {
      attempt: 1,
      attempts: [],
      baseCommitSha: pinned,
      checkout: {
        repo: { owner: 'acme', repo: 'checkout' },
        commitSha: pinned,
        baseBranch: 'main',
      },
    };
    await agents.verifier.run(context({ url: 'acme/checkout' }, state));
    expect(requests[0]?.ref).toBe(pinned);
  });

  it('stops with a setup error when a dependency is not in the image', async () => {
    const { agents } = setup('sh: vitest: not found');
    await expect(agents.reproducer.run(context({ url: 'acme/checkout' }))).rejects.toMatchObject({
      name: 'ConfigurationError',
      message: expect.stringContaining('The sandbox has no "vitest"'),
    });
  });

  it('keeps the sample project for an incident without a repository', async () => {
    const { agents, sample, requests } = setup();
    await agents.reproducer.run(context());
    expect(sample).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });

  it('rejects a repository that is not on GitHub', async () => {
    const { agents } = setup();
    await expect(
      agents.reproducer.run(context({ url: 'http://169.254.169.254/latest' })),
    ).rejects.toMatchObject({ name: 'ConfigurationError' });
  });

  it('opens the pull request on the checked-out repository and branch', async () => {
    const { agents } = setup();
    const ctx = context({ url: 'acme/checkout', ref: 'develop' });
    await agents.reproducer.run(ctx);
    const patch = buildPatch(
      [{ path: 'index.js', content: 'export const n = 2;\n' }],
      ctx.state.sources ?? [],
      ['.'],
    );
    ctx.state.attempts.push({
      attempt: 1,
      explanation: 'x',
      ...patch,
      verification: {
        passed: true,
        applied: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        output: '',
      },
    });
    const openPullRequest = vi.fn(async () => ({ url: 'u', number: 1, branch: 'b' }));
    await createPrAgent({ openPullRequest }, { allowlist: ['acme/checkout'] }).run(ctx);
    expect(openPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: { owner: 'acme', repo: 'checkout' },
        baseBranch: 'develop',
        baseCommitSha: SHA,
      }),
    );
  });

  it('does not let a patch change tests or the test script', async () => {
    const { agents } = setup();
    const ctx = context({ url: 'acme/checkout' });
    await agents.reproducer.run(ctx);
    for (const path of ['index.test.js', 'package.json']) {
      expect(() => buildPatch([{ path, content: '{}' }], ctx.state.sources ?? [], ['.'])).toThrow();
    }
  });
});
