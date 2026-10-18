import { Octokit } from '@octokit/rest';
import { ConfigurationError } from '../lib/errors.js';
import type { FileChange } from '../patching/diff.js';
import type { GitHubRepoRef } from './repo.js';

export interface OpenPullRequestInput {
  repo: GitHubRepoRef;
  baseBranch: string;
  branch: string;
  title: string;
  body: string;
  files: FileChange[];
}

export interface OpenedPullRequest {
  url: string;
  number: number;
  branch: string;
}

export interface GitHubPublisher {
  openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest>;
}

export function createOctokitPublisher(token: string): GitHubPublisher {
  const octokit = new Octokit({ auth: token, userAgent: 'agentmesh' });

  return {
    async openPullRequest(input) {
      if (input.files.length === 0) {
        throw new ConfigurationError('Cannot open a pull request without changed files');
      }

      const { owner, repo } = input.repo;
      const { data: baseRef } = await octokit.git.getRef({
        owner,
        repo,
        ref: `heads/${input.baseBranch}`,
      });
      const baseSha = baseRef.object.sha;
      const { data: baseCommit } = await octokit.git.getCommit({
        owner,
        repo,
        commit_sha: baseSha,
      });

      const blobs = await Promise.all(
        input.files.map(async (file) => {
          const { data } = await octokit.git.createBlob({
            owner,
            repo,
            content: file.content,
            encoding: 'utf-8',
          });
          return {
            path: file.path,
            mode: '100644' as const,
            type: 'blob' as const,
            sha: data.sha,
          };
        }),
      );

      const { data: tree } = await octokit.git.createTree({
        owner,
        repo,
        base_tree: baseCommit.tree.sha,
        tree: blobs,
      });
      const { data: commit } = await octokit.git.createCommit({
        owner,
        repo,
        message: input.title,
        tree: tree.sha,
        parents: [baseSha],
      });
      await octokit.git.createRef({
        owner,
        repo,
        ref: `refs/heads/${input.branch}`,
        sha: commit.sha,
      });
      const { data: pull } = await octokit.pulls.create({
        owner,
        repo,
        title: input.title,
        head: input.branch,
        base: input.baseBranch,
        body: input.body,
      });

      return {
        url: pull.html_url,
        number: pull.number,
        branch: input.branch,
      };
    },
  };
}
