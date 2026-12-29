import { ConfigurationError } from '../../lib/errors.js';
import type { FileChange } from '../../patching/diff.js';
import { isFixBranch } from './branch.js';
import type { GitCommitView, GitHost } from './host.js';
import { botIdentity, commitMessage, type CommitSignStatus } from './identity.js';
import { blobSha, formatCommit } from './objects.js';
import { DefaultCommitSigner, type CommitSigner } from './signer.js';

export interface PublishInput {
  owner: string;
  repo: string;
  baseBranch: string;
  branch: string;
  title: string;
  body: string;
  files: FileChange[];
  /** Pinned base from a previous resolve. When set, the base branch tip is not read again. */
  baseCommitSha?: string;
  /** Called once the base SHA is known, so the title and body can cite it. */
  render?: (resolved: { baseCommitSha: string }) => { title: string; body: string };
}

export interface CommitPayload {
  sha: string;
  treeSha: string;
  parentSha: string;
  message: string;
  author: { name: string; email: string };
  committer: { name: string; email: string };
  signStatus: CommitSignStatus;
  signature?: string;
  files: { path: string; blobSha: string }[];
}

export interface Publication {
  url: string;
  number: number;
  branch: string;
  baseCommitSha: string;
  updated: boolean;
  title: string;
  body: string;
  signStatus: CommitSignStatus;
  commit: CommitPayload;
}

/**
 * Creates the fix commit and pull request, or appends a commit and edits the
 * open pull request when `agentmesh/fix-*` already exists.
 */
export async function publishPullRequest(
  host: GitHost,
  input: PublishInput,
  signer: CommitSigner = new DefaultCommitSigner(),
): Promise<Publication> {
  if (input.files.length === 0) {
    throw new ConfigurationError('Cannot open a pull request without changed files');
  }
  if (!isFixBranch(input.branch)) {
    throw new ConfigurationError(
      `Branch ${input.branch} must use the agentmesh/fix-{incidentId} prefix`,
    );
  }

  const existing = await host.getBranch(input.owner, input.repo, input.branch);
  const base = await resolveBase(host, input);
  const rendered = input.render?.({ baseCommitSha: base.sha });
  const title = rendered?.title ?? input.title;
  const body = rendered?.body ?? input.body;
  const signStatus = signer.getVerificationType();
  const message = commitMessage(title, signStatus);
  const identity = botIdentity(Math.floor(Date.now() / 1000));
  const parentSha = existing?.sha ?? base.sha;
  const treeBase = existing?.treeSha ?? base.treeSha;
  const treeSha = await host.createTree(input.owner, input.repo, treeBase, input.files);
  const unsignedCommit = formatCommit({
    treeSha,
    parentSha,
    message,
    author: identity,
    committer: identity,
  });
  const signature = signStatus === 'unsigned' ? '' : await signer.sign(unsignedCommit);
  const commitSha = await host.createCommit(input.owner, input.repo, {
    treeSha,
    parentSha,
    message,
    author: identity,
    committer: identity,
    ...(signature ? { signature } : {}),
  });

  if (existing) {
    await host.updateBranch(input.owner, input.repo, input.branch, commitSha);
  } else {
    await host.createBranch(input.owner, input.repo, input.branch, commitSha);
  }

  const draft = {
    title,
    body,
    branch: input.branch,
    baseBranch: input.baseBranch,
  };
  const open = await host.findOpenPull(input.owner, input.repo, input.branch);
  const pull = open
    ? await host.updatePull(input.owner, input.repo, open.number, draft)
    : await host.createPull(input.owner, input.repo, draft);

  return {
    url: pull.url,
    number: pull.number,
    branch: input.branch,
    baseCommitSha: base.sha,
    updated: Boolean(open),
    title,
    body,
    signStatus,
    commit: {
      sha: commitSha,
      treeSha,
      parentSha,
      message,
      author: { name: identity.name, email: identity.email },
      committer: { name: identity.name, email: identity.email },
      signStatus,
      ...(signature ? { signature } : {}),
      files: input.files.map((file) => ({ path: file.path, blobSha: blobSha(file.content) })),
    },
  };
}

async function resolveBase(host: GitHost, input: PublishInput): Promise<GitCommitView> {
  if (input.baseCommitSha) {
    const pinned = await host.getCommit(input.owner, input.repo, input.baseCommitSha);
    if (!pinned) throw new ConfigurationError('Pinned base commit was not found');
    return pinned;
  }
  const base = await host.getBranch(input.owner, input.repo, input.baseBranch);
  if (!base) throw new ConfigurationError(`Base branch ${input.baseBranch} was not found`);
  return base;
}
