import { createHash } from 'node:crypto';
import type { GitIdentity } from './identity.js';

/** SHA-1 of a Git object header plus body. */
export function gitObject(type: 'blob' | 'tree' | 'commit', body: Buffer): string {
  const header = Buffer.from(`${type} ${body.length}\0`);
  return createHash('sha1')
    .update(Buffer.concat([header, body]))
    .digest('hex');
}

export function blobSha(content: string): string {
  return gitObject('blob', Buffer.from(content, 'utf8'));
}

export interface TreeEntry {
  path: string;
  mode: '100644';
  sha: string;
}

/** Git tree body. Paths are sorted by name, matching `git mktree`. */
export function treeSha(entries: readonly TreeEntry[]): string {
  const sorted = [...entries].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const parts: Buffer[] = [];
  for (const entry of sorted) {
    parts.push(Buffer.from(`${entry.mode} ${entry.path}\0`));
    parts.push(Buffer.from(entry.sha, 'hex'));
  }
  return gitObject('tree', Buffer.concat(parts));
}

export function formatCommit(input: {
  treeSha: string;
  parentSha: string;
  message: string;
  author: GitIdentity;
  committer: GitIdentity;
  signature?: string;
}): string {
  const message = input.message.endsWith('\n') ? input.message : `${input.message}\n`;
  const headers = [
    `tree ${input.treeSha}`,
    `parent ${input.parentSha}`,
    identityLine('author', input.author),
    identityLine('committer', input.committer),
  ];
  if (input.signature) headers.push(signatureHeader(input.signature));
  return `${headers.join('\n')}\n\n${message}`;
}

export function commitSha(input: {
  treeSha: string;
  parentSha: string;
  message: string;
  author: GitIdentity;
  committer: GitIdentity;
  signature?: string;
}): string {
  return gitObject('commit', Buffer.from(formatCommit(input), 'utf8'));
}

function identityLine(role: 'author' | 'committer', identity: GitIdentity): string {
  return `${role} ${identity.name} <${identity.email}> ${identity.timestamp} ${identity.timezone}`;
}

function signatureHeader(signature: string): string {
  const lines = signature.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  return lines.map((line, index) => (index === 0 ? `gpgsig ${line}` : ` ${line}`)).join('\n');
}

/** SHA of a tree with no entries. */
export const EMPTY_TREE_SHA = treeSha([]);
