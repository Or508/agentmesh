import type { FileChange } from '../patching/diff.js';
import type { CommitSignStatus } from '../publishers/github/identity.js';
import { createOctokitHost } from '../publishers/github/octokitHost.js';
import { publishPullRequest, type CommitPayload } from '../publishers/github/publish.js';
import { DefaultCommitSigner, type CommitSigner } from '../publishers/github/signer.js';
import type { GitHubRepoRef } from './repo.js';

export interface OpenPullRequestInput {
  repo: GitHubRepoRef;
  baseBranch: string;
  branch: string;
  title: string;
  body: string;
  files: FileChange[];
  /** When the cursor already pinned a base, the publisher appends on top of the fix branch. */
  baseCommitSha?: string;
  /** Called once the base SHA is known, so the title and body can cite it. */
  render?: (resolved: { baseCommitSha: string }) => { title: string; body: string };
}

export interface OpenedPullRequest {
  url: string;
  number: number;
  branch: string;
  baseCommitSha?: string;
  commitSha?: string;
  updated?: boolean;
  dryRun?: boolean;
  title?: string;
  body?: string;
  signStatus?: CommitSignStatus;
  commit?: CommitPayload;
}

export interface GitHubPublisher {
  openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest>;
}

export function createOctokitPublisher(
  token: string,
  signer: CommitSigner = new DefaultCommitSigner(),
): GitHubPublisher {
  const host = createOctokitHost(token);
  return {
    async openPullRequest(input) {
      const published = await publishPullRequest(
        host,
        {
          owner: input.repo.owner,
          repo: input.repo.repo,
          baseBranch: input.baseBranch,
          branch: input.branch,
          title: input.title,
          body: input.body,
          files: input.files,
          ...(input.baseCommitSha ? { baseCommitSha: input.baseCommitSha } : {}),
          ...(input.render ? { render: input.render } : {}),
        },
        signer,
      );
      return {
        url: published.url,
        number: published.number,
        branch: published.branch,
        baseCommitSha: published.baseCommitSha,
        commitSha: published.commit.sha,
        updated: published.updated,
        title: published.title,
        body: published.body,
        signStatus: published.signStatus,
        commit: published.commit,
      };
    },
  };
}

export type { CommitPayload };
