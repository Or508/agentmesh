import { describe, expect, it, vi } from 'vitest';
import { incidentPayloadSchema } from '../domain/incident.js';
import type { GitHubPublisher } from '../github/publisher.js';
import { createPrAgent } from './prAgent.js';
import type { AgentContext, PipelineState } from './types.js';

// GitHub Actions sets GITHUB_REPOSITORY to the repository that runs the tests, which would
// replace the repository named by the incident. Clear it before the env module reads it.
vi.hoisted(() => {
  delete process.env.GITHUB_REPOSITORY;
});

function context(state: PipelineState, emit = vi.fn(async () => undefined)): AgentContext {
  return {
    incidentId: '11111111-2222-4333-8444-555555555555',
    payload: incidentPayloadSchema.parse({
      title: 'coupon totals',
      repository: { url: 'https://github.com/acme/checkout' },
    }),
    state,
    emit,
    emitNonBlocking: () => undefined,
  };
}

const verified: PipelineState = {
  attempt: 1,
  attempts: [
    {
      attempt: 1,
      explanation: 'Fix percent coupons',
      diff: 'diff --git a/src/pricing.js b/src/pricing.js\n',
      files: ['src/pricing.js'],
      contents: [{ path: 'src/pricing.js', content: 'export const ok = 1;\n' }],
      verification: {
        passed: true,
        applied: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 10,
        output: '',
      },
    },
  ],
};

describe('createPrAgent', () => {
  it('skips when GitHub is not configured', async () => {
    const emit = vi.fn(async () => undefined);
    const agent = createPrAgent();
    await expect(agent.run(context(verified, emit))).resolves.toMatchObject({
      summary: expect.stringMatching(/GITHUB_TOKEN is not configured/),
    });
    expect(emit).toHaveBeenCalledWith({ type: 'pr:skipped', reason: 'no_token_configured' });
  });

  it('opens a pull request through the publisher', async () => {
    const publisher: GitHubPublisher = {
      openPullRequest: vi.fn(async () => ({
        url: 'https://github.com/acme/checkout/pull/7',
        number: 7,
        branch: 'agentmesh/fix-1111111122',
      })),
    };
    const emit = vi.fn(async () => undefined);
    const state = structuredClone(verified);
    const agent = createPrAgent(publisher, { allowlist: ['acme/checkout'] });
    const result = await agent.run(context(state, emit));
    expect(result.summary).toContain('Opened PR #7');
    expect(publisher.openPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: { owner: 'acme', repo: 'checkout' },
        branch: 'agentmesh/fix-11111111-2222-4333-8444-555555555555',
        files: [{ path: 'src/pricing.js', content: 'export const ok = 1;\n' }],
      }),
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'pr:opened',
        number: 7,
        signStatus: 'unsigned',
        dryRun: false,
        title: 'fix(autofix): resolve incident 11111111-2222-4333-8444-555555555555',
      }),
    );
  });
});
