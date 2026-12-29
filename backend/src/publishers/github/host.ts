export interface GitCommitView {
  sha: string;
  treeSha: string;
}

export interface GitTreeFile {
  path: string;
  content: string;
}

export interface GitIdentityStamp {
  name: string;
  email: string;
  timestamp: number;
  timezone: string;
}

export interface GitCommitDraft {
  treeSha: string;
  parentSha: string;
  message: string;
  author: GitIdentityStamp;
  committer: GitIdentityStamp;
  signature?: string;
}

export interface PullDraft {
  title: string;
  body: string;
  branch: string;
  baseBranch: string;
}

export interface OpenedPull {
  url: string;
  number: number;
}

/**
 * The GitHub git-data calls the publisher needs. The dry-run host answers
 * them from memory. The Octokit host performs the same calls on the network.
 */
export interface GitHost {
  getBranch(owner: string, repo: string, branch: string): Promise<GitCommitView | undefined>;
  getCommit(owner: string, repo: string, sha: string): Promise<GitCommitView | undefined>;
  createTree(
    owner: string,
    repo: string,
    baseTreeSha: string,
    files: readonly GitTreeFile[],
  ): Promise<string>;
  createCommit(owner: string, repo: string, draft: GitCommitDraft): Promise<string>;
  createBranch(owner: string, repo: string, branch: string, sha: string): Promise<void>;
  updateBranch(owner: string, repo: string, branch: string, sha: string): Promise<void>;
  findOpenPull(owner: string, repo: string, branch: string): Promise<OpenedPull | undefined>;
  createPull(owner: string, repo: string, draft: PullDraft): Promise<OpenedPull>;
  updatePull(
    owner: string,
    repo: string,
    number: number,
    draft: Pick<PullDraft, 'title' | 'body'>,
  ): Promise<OpenedPull>;
}
