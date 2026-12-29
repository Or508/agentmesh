import { env } from '../config/env.js';
import { createHealingCursor, type HealingCursor } from '../domain/healing/types.js';
import type { GitHubPublisher } from '../github/publisher.js';
import { resolveTargetRepo } from '../github/repo.js';
import { repoNotAllowlisted } from '../publishers/github/allowlist.js';
import { fixBranchName } from '../publishers/github/branch.js';
import { DefaultCommitSigner, type CommitSigner } from '../publishers/github/signer.js';
import { buildPullRequestSummary } from '../publishers/github/summary.js';
import { recordPrDelivery, tenantFromPayload } from '../telemetry/record.js';
import type { Agent, PipelineState } from './types.js';

export interface PrAgentOptions {
  /** `owner/repo` entries, or `/regex/` patterns. An empty list allows no repository. */
  allowlist?: readonly string[];
  signer?: CommitSigner;
}

export function createPrAgent(publisher?: GitHubPublisher, options: PrAgentOptions = {}): Agent {
  return {
    role: 'pr-agent',
    status: 'publishing',
    async run({ incidentId, payload, state, emit }) {
      const attempt = [...state.attempts]
        .reverse()
        .find((item) => item.verification?.passed && item.diff);
      if (!attempt?.contents?.length) {
        return { summary: 'Skipped: no verified patch to publish' };
      }

      if (!publisher) {
        await emit({ type: 'pr:skipped', reason: 'no_token_configured' });
        await recordPrDelivery({
          tenantId: tenantFromPayload(payload),
          incidentId,
          status: 'skipped',
          reason: 'no_token_configured',
        });
        return { summary: 'Skipped: GITHUB_TOKEN is not configured' };
      }

      // A patch verified against a checkout belongs to that repository, not to the configured default.
      const repo =
        state.checkout?.repo ?? resolveTargetRepo(env.GITHUB_REPOSITORY, payload.repository?.url);
      if (!repo) {
        return {
          summary:
            'Skipped: set GITHUB_REPOSITORY (owner/repo) or incident.repository.url to a GitHub repo',
        };
      }

      const allowlist = options.allowlist ?? [];
      const skipped = repoNotAllowlisted(`${repo.owner}/${repo.repo}`, allowlist);
      if (skipped) {
        await emit(skipped);
        await recordPrDelivery({
          tenantId: tenantFromPayload(payload),
          incidentId,
          status: 'skipped',
          reason: skipped.reason,
        });
        return { summary: `Skipped: ${repo.owner}/${repo.repo} is not in GITHUB_REPO_ALLOWLIST` };
      }

      const branch = fixBranchName(incidentId);
      const signer = options.signer ?? new DefaultCommitSigner();
      const cursor = cursorForPublication(state, attempt.attempt);
      const signStatus = signer.getVerificationType();
      const describe = (baseCommitSha: string) =>
        buildPullRequestSummary({
          incidentId,
          cursor,
          rootCause: state.rootCause?.rootCause ?? attempt.explanation,
          files: attempt.files,
          passedAttempt: attempt.attempt,
          durationMs: attempt.verification?.durationMs ?? 0,
          diff: attempt.diff,
          baseCommitSha,
          signStatus,
        });

      const pull = await publisher.openPullRequest({
        repo,
        baseBranch: state.checkout?.baseBranch ?? env.GITHUB_BASE_BRANCH,
        branch,
        title: describe(state.baseCommitSha ?? 'unpinned').title,
        body: describe(state.baseCommitSha ?? 'unpinned').body,
        files: attempt.contents,
        ...(state.baseCommitSha ? { baseCommitSha: state.baseCommitSha } : {}),
        render: ({ baseCommitSha }) => describe(baseCommitSha),
      });
      state.pullRequest = pull;
      if (pull.baseCommitSha) state.baseCommitSha = pull.baseCommitSha;

      const summary =
        pull.title && pull.body
          ? { title: pull.title, body: pull.body }
          : describe(pull.baseCommitSha ?? state.baseCommitSha ?? 'unpinned');

      await emit({
        type: pull.updated ? 'pr:updated' : 'pr:opened',
        url: pull.url,
        number: pull.number,
        branch: pull.branch,
        title: summary.title,
        body: summary.body,
        baseCommitSha: pull.baseCommitSha ?? state.baseCommitSha ?? 'unpinned',
        commitSha: pull.commitSha ?? '',
        attemptCount: cursor.budgets.patchAttempts,
        durationMs: attempt.verification?.durationMs ?? 0,
        signStatus: pull.signStatus ?? signStatus,
        dryRun: Boolean(pull.dryRun),
      });
      await recordPrDelivery({
        tenantId: tenantFromPayload(payload),
        incidentId,
        status: pull.updated ? 'updated' : 'opened',
      });

      const verb = pull.updated ? 'Updated' : 'Opened';
      return { summary: `${verb} PR #${pull.number} on ${repo.owner}/${repo.repo} (${pull.url})` };
    },
  };
}

function cursorForPublication(state: PipelineState, attemptNumber: number): HealingCursor {
  if (state.healingCursor) return state.healingCursor;
  return {
    ...createHealingCursor({
      maxPatchAttempts: Math.max(1, attemptNumber),
      maxModelCalls: Math.max(1, attemptNumber),
      maxInfraRetries: 0,
    }),
    phase: 'resolved',
    budgets: {
      patchAttempts: attemptNumber,
      modelCalls: attemptNumber,
      infraFaults: 0,
      maxPatchAttempts: Math.max(1, attemptNumber),
      maxModelCalls: Math.max(1, attemptNumber),
      maxInfraRetries: 0,
    },
    ...(state.feedbackHistory ? { feedbackHistory: state.feedbackHistory } : {}),
    ...(state.latestFeedback ? { feedback: state.latestFeedback } : {}),
    ...(state.baseCommitSha ? { baseCommitSha: state.baseCommitSha } : {}),
  };
}
