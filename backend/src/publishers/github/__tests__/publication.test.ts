import { describe, expect, it, vi } from 'vitest';
import { createPrAgent } from '../../../agents/prAgent.js';
import { incidentPayloadSchema } from '../../../domain/incident.js';
import type { PipelineState } from '../../../agents/types.js';
import { repoNotAllowlisted } from '../allowlist.js';
import { fixBranchName, isFixBranch } from '../branch.js';
import { DryRunGitHubPublisher } from '../dryRun.js';
import { blobSha, EMPTY_TREE_SHA } from '../objects.js';

const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INCIDENT = '11111111-2222-4333-8444-555555555555';

const verified: PipelineState = {
  attempt: 1,
  attempts: [
    {
      attempt: 1,
      explanation: 'Fix the coupon total',
      diff: 'diff --git a/src/pricing.js b/src/pricing.js\n',
      files: ['src/pricing.js'],
      contents: [{ path: 'src/pricing.js', content: 'hello\n' }],
      verification: {
        passed: true,
        applied: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 4,
        output: '',
      },
    },
  ],
};

describe('repository allowlist', () => {
  it.each([
    { repo: 'acme/checkout', allowlist: [] as string[], allowed: false },
    { repo: 'acme/checkout', allowlist: ['other/checkout'], allowed: false },
    { repo: 'acme/checkout', allowlist: ['ACME/checkout'], allowed: true },
    { repo: 'acme/checkout', allowlist: ['/^acme\\/.+$/'], allowed: true },
    { repo: 'other/checkout', allowlist: ['/^acme\\/.+$/'], allowed: false },
  ])('$repo against $allowlist is allowed=$allowed', ({ repo, allowlist, allowed }) => {
    const skipped = repoNotAllowlisted(repo, allowlist);
    if (allowed) {
      expect(skipped).toBeUndefined();
    } else {
      expect(skipped).toEqual({ type: 'pr:skipped', reason: 'repo_not_allowlisted' });
    }
  });

  it('emits pr:skipped when the repository is not allowlisted', async () => {
    const publisher = { openPullRequest: vi.fn() };
    const emit = vi.fn(async () => undefined);
    const agent = createPrAgent(publisher, { allowlist: ['acme/other'] });
    const result = await agent.run({
      incidentId: INCIDENT,
      payload: incidentPayloadSchema.parse({
        title: 'coupon totals',
        repository: { url: 'https://github.com/acme/checkout' },
      }),
      state: structuredClone(verified),
      emit,
      emitNonBlocking: () => undefined,
    });

    expect(result.summary).toContain('not in GITHUB_REPO_ALLOWLIST');
    expect(emit).toHaveBeenCalledWith({ type: 'pr:skipped', reason: 'repo_not_allowlisted' });
    expect(publisher.openPullRequest).not.toHaveBeenCalled();
  });
});

describe('dry-run publication', () => {
  it('builds commit ids and the agentmesh/fix branch without a network client', async () => {
    expect(EMPTY_TREE_SHA).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    expect(blobSha('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');

    const publisher = new DryRunGitHubPublisher({ baseCommitSha: BASE });
    const branch = fixBranchName(INCIDENT);
    expect(isFixBranch(branch)).toBe(true);
    expect(branch).toBe(`agentmesh/fix-${INCIDENT}`);

    const opened = await publisher.openPullRequest({
      repo: { owner: 'acme', repo: 'checkout' },
      baseBranch: 'main',
      branch,
      title: 'fix: coupon total',
      body: 'first body',
      files: [{ path: 'src/pricing.js', content: 'hello\n' }],
    });

    expect(opened.dryRun).toBe(true);
    expect(opened.branch).toBe(branch);
    expect(opened.baseCommitSha).toBe(BASE);
    expect(opened.number).toBe(1);
    expect(opened.url).toBe('https://github.com/acme/checkout/pull/1');
    expect(opened.commit).toMatchObject({
      parentSha: BASE,
      message: 'fix: coupon total\n\nSigned-off-by: AgentMesh (unsigned)\n',
      author: { name: 'AgentMesh Bot', email: 'bot@agentmesh.local' },
      committer: { name: 'AgentMesh Bot', email: 'bot@agentmesh.local' },
      signStatus: 'unsigned',
      files: [{ path: 'src/pricing.js', blobSha: blobSha('hello\n') }],
    });
    expect(opened.signStatus).toBe('unsigned');
    expect(opened.commitSha).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('idempotent branch handling', () => {
  it('appends a commit and updates the existing pull request', async () => {
    const publisher = new DryRunGitHubPublisher({ baseCommitSha: BASE });
    const input = {
      repo: { owner: 'acme', repo: 'checkout' },
      baseBranch: 'main',
      branch: fixBranchName(INCIDENT),
      title: 'fix: coupon total',
      body: 'first body',
      files: [{ path: 'src/pricing.js', content: 'hello\n' }],
    };

    const first = await publisher.openPullRequest(input);
    const second = await publisher.openPullRequest({
      ...input,
      body: 'updated body',
      files: [{ path: 'src/pricing.js', content: 'hello again\n' }],
      baseCommitSha: first.baseCommitSha,
    });

    expect(second.number).toBe(first.number);
    expect(second.url).toBe(first.url);
    expect(second.updated).toBe(true);
    expect(second.baseCommitSha).toBe(BASE);
    expect(second.commit?.parentSha).toBe(first.commitSha);
    expect(second.commitSha).not.toBe(first.commitSha);
  });
});
