import type { OpenPullRequestInput, OpenedPullRequest } from '../../github/publisher.js';
import { MemoryGitHost } from './memoryHost.js';
import { publishPullRequest } from './publish.js';
import { DefaultCommitSigner, type CommitSigner } from './signer.js';

/**
 * Builds the git commit and pull-request metadata in memory.
 * No Octokit client is constructed and no network call is made.
 */
export class DryRunGitHubPublisher {
  private readonly host: MemoryGitHost;
  private readonly signer: CommitSigner;

  constructor(options: { baseCommitSha: string; baseBranch?: string; signer?: CommitSigner }) {
    this.host = new MemoryGitHost(options.baseCommitSha, options.baseBranch ?? 'main');
    this.signer = options.signer ?? new DefaultCommitSigner();
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest> {
    const published = await publishPullRequest(
      this.host,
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
      this.signer,
    );
    return {
      url: published.url,
      number: published.number,
      branch: published.branch,
      baseCommitSha: published.baseCommitSha,
      commitSha: published.commit.sha,
      updated: published.updated,
      dryRun: true,
      title: published.title,
      body: published.body,
      signStatus: published.signStatus,
      commit: published.commit,
    };
  }
}
