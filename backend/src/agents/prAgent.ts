import { env } from '../config/env.js';
import type { GitHubPublisher } from '../github/publisher.js';
import { resolveTargetRepo } from '../github/repo.js';
import type { Agent } from './types.js';

export function createPrAgent(publisher?: GitHubPublisher): Agent {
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
        return { summary: 'Skipped: GITHUB_TOKEN is not configured' };
      }

      const repo = resolveTargetRepo(env.GITHUB_REPOSITORY, payload.repository?.url);
      if (!repo) {
        return {
          summary:
            'Skipped: set GITHUB_REPOSITORY (owner/repo) or incident.repository.url to a GitHub repo',
        };
      }

      const branch = `agentmesh/fix-${incidentId.replace(/-/g, '').slice(0, 10)}`;
      const title = `fix: ${payload.title}`;
      const body = [
        '## Summary',
        attempt.explanation,
        '',
        state.rootCause ? `## Root cause\n${state.rootCause.rootCause}` : '',
        '',
        `Verified in the AgentMesh sandbox on attempt ${attempt.attempt}.`,
        '',
        '```diff',
        attempt.diff.trimEnd(),
        '```',
      ]
        .filter((line) => line !== '')
        .join('\n');

      const pull = await publisher.openPullRequest({
        repo,
        baseBranch: env.GITHUB_BASE_BRANCH,
        branch,
        title,
        body,
        files: attempt.contents,
      });
      state.pullRequest = pull;

      await emit({
        type: 'pr.opened',
        url: pull.url,
        number: pull.number,
        branch: pull.branch,
        title,
      });

      return { summary: `Opened PR #${pull.number} on ${repo.owner}/${repo.repo} (${pull.url})` };
    },
  };
}
