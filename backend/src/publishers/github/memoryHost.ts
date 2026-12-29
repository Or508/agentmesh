import { blobSha, commitSha, EMPTY_TREE_SHA, treeSha, type TreeEntry } from './objects.js';
import type {
  GitCommitDraft,
  GitCommitView,
  GitHost,
  GitTreeFile,
  OpenedPull,
  PullDraft,
} from './host.js';

interface StoredCommit extends GitCommitView {
  parentSha: string;
  message: string;
  files: Map<string, string>;
}

/**
 * In-memory git database. Blob, tree, and commit ids are real Git SHA-1s.
 * The base branch is seeded so a dry-run can build a commit without a network call.
 */
export class MemoryGitHost implements GitHost {
  private readonly refs = new Map<string, string>();
  private readonly commits = new Map<string, StoredCommit>();
  private readonly trees = new Map<string, Map<string, string>>();
  private readonly pulls = new Map<string, { number: number; title: string; body: string }>();
  private nextPull = 1;

  constructor(
    readonly baseCommitSha: string,
    readonly baseBranch = 'main',
  ) {
    this.trees.set(EMPTY_TREE_SHA, new Map());
    const files = new Map<string, string>();
    this.commits.set(baseCommitSha, {
      sha: baseCommitSha,
      treeSha: EMPTY_TREE_SHA,
      parentSha: baseCommitSha,
      message: 'base',
      files,
    });
    this.refs.set(refKey('*', '*', baseBranch), baseCommitSha);
  }

  async getCommit(_owner: string, _repo: string, sha: string): Promise<GitCommitView | undefined> {
    const commit = this.commits.get(sha);
    if (!commit) return undefined;
    return { sha: commit.sha, treeSha: commit.treeSha };
  }

  async getBranch(owner: string, repo: string, branch: string): Promise<GitCommitView | undefined> {
    const sha =
      this.refs.get(refKey(owner, repo, branch)) ?? this.refs.get(refKey('*', '*', branch));
    if (!sha) return undefined;
    const commit = this.commits.get(sha);
    if (!commit) return undefined;
    return { sha: commit.sha, treeSha: commit.treeSha };
  }

  async createTree(
    _owner: string,
    _repo: string,
    baseTreeSha: string,
    files: readonly GitTreeFile[],
  ): Promise<string> {
    const previous = this.trees.get(baseTreeSha) ?? new Map<string, string>();
    const next = new Map(previous);
    for (const file of files) next.set(file.path, file.content);
    const entries: TreeEntry[] = [...next.entries()].map(([path, content]) => ({
      path,
      mode: '100644',
      sha: blobSha(content),
    }));
    const sha = treeSha(entries);
    this.trees.set(sha, next);
    return sha;
  }

  async createCommit(_owner: string, _repo: string, draft: GitCommitDraft): Promise<string> {
    const files = new Map(this.trees.get(draft.treeSha) ?? []);
    const sha = commitSha(draft);
    this.commits.set(sha, {
      sha,
      treeSha: draft.treeSha,
      parentSha: draft.parentSha,
      message: draft.message,
      files,
    });
    return sha;
  }

  async createBranch(owner: string, repo: string, branch: string, sha: string): Promise<void> {
    const key = refKey(owner, repo, branch);
    if (this.refs.has(key)) throw new Error(`Ref ${branch} already exists`);
    this.refs.set(key, sha);
  }

  async updateBranch(owner: string, repo: string, branch: string, sha: string): Promise<void> {
    const key = refKey(owner, repo, branch);
    if (!this.refs.has(key)) throw new Error(`Ref ${branch} does not exist`);
    this.refs.set(key, sha);
  }

  async findOpenPull(owner: string, repo: string, branch: string): Promise<OpenedPull | undefined> {
    const pull = this.pulls.get(pullKey(owner, repo, branch));
    if (!pull) return undefined;
    return { number: pull.number, url: pullUrl(owner, repo, pull.number) };
  }

  async createPull(owner: string, repo: string, draft: PullDraft): Promise<OpenedPull> {
    const key = pullKey(owner, repo, draft.branch);
    if (this.pulls.has(key)) throw new Error(`Pull request for ${draft.branch} already exists`);
    const number = this.nextPull++;
    this.pulls.set(key, { number, title: draft.title, body: draft.body });
    return { number, url: pullUrl(owner, repo, number) };
  }

  async updatePull(
    owner: string,
    repo: string,
    number: number,
    draft: Pick<PullDraft, 'title' | 'body'>,
  ): Promise<OpenedPull> {
    const found = [...this.pulls.entries()].find(([, pull]) => pull.number === number);
    if (!found) throw new Error(`Pull request #${number} does not exist`);
    found[1].title = draft.title;
    found[1].body = draft.body;
    return { number, url: pullUrl(owner, repo, number) };
  }

  pullBody(owner: string, repo: string, branch: string): string | undefined {
    return this.pulls.get(pullKey(owner, repo, branch))?.body;
  }
}

function refKey(owner: string, repo: string, branch: string): string {
  return `${owner}/${repo}#${branch}`;
}

function pullKey(owner: string, repo: string, branch: string): string {
  return `${owner}/${repo}#${branch}`;
}

function pullUrl(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}
