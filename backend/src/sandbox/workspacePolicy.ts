import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { SandboxJobError } from './types.js';

/** Limits for one job workspace. Each job gets this budget; jobs do not share it. */
export const DEFAULT_WORKSPACE_QUOTA = {
  maxFiles: 500,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
} as const;

export interface WorkspaceQuota {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface WorkspaceBytes {
  path: string;
  content: string;
}

/**
 * Relative POSIX path that cannot leave the job workspace.
 * Rejects `..`, absolute paths, Windows drive-relative paths (`C:foo`),
 * backslashes, and control characters before any host path is joined.
 */
export function assertSafeRelativePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 240) {
    throw new SandboxJobError('Workspace file path is missing or too long');
  }
  if (/[\u0000-\u001f]/.test(input) || input.includes('\\') || input.includes(':')) {
    throw new SandboxJobError(`Workspace file path must be a relative POSIX path: ${input}`);
  }
  let normalized = posix.normalize(input);
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  const segments = normalized.split('/');
  if (
    posix.isAbsolute(normalized) ||
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new SandboxJobError(`Workspace file path escapes the workspace: ${input}`);
  }
  return normalized;
}

/** Validates paths, duplicate names, and the per-job byte budget. Does not touch disk. */
export function normalizeWorkspaceFiles(
  files: readonly WorkspaceBytes[] | undefined,
  quota: WorkspaceQuota = DEFAULT_WORKSPACE_QUOTA,
): WorkspaceBytes[] {
  if (!files || files.length === 0) return [];
  if (files.length > quota.maxFiles) {
    throw new SandboxJobError(`A job can include at most ${quota.maxFiles} files`);
  }
  const seen = new Set<string>();
  let total = 0;
  const normalized: WorkspaceBytes[] = [];
  for (const file of files) {
    const path = assertSafeRelativePath(file.path);
    if (seen.has(path)) throw new SandboxJobError(`Duplicate workspace file: ${path}`);
    seen.add(path);
    if (typeof file.content !== 'string') {
      throw new SandboxJobError(`Workspace file content must be a string: ${path}`);
    }
    const bytes = Buffer.byteLength(file.content);
    if (bytes > quota.maxFileBytes) {
      throw new SandboxJobError(`Workspace file exceeds ${quota.maxFileBytes} bytes: ${path}`);
    }
    total += bytes;
    if (total > quota.maxTotalBytes) {
      throw new SandboxJobError(`Workspace files exceed ${quota.maxTotalBytes} bytes in total`);
    }
    normalized.push({ path, content: file.content });
  }
  return normalized;
}

/**
 * Every path named by a unified diff must be the edit target.
 * `/dev/null` is allowed for a created or deleted side. `../` and absolute
 * paths are rejected even when the edit's own path is safe.
 */
export function assertUnifiedDiffPaths(diff: string, expectedPath: string): void {
  const expected = assertSafeRelativePath(expectedPath);
  if (typeof diff !== 'string' || diff.trim().length === 0) {
    throw new SandboxJobError('Unified diff is empty');
  }
  const found = collectDiffPaths(diff);
  if (found.length === 0) throw new SandboxJobError('Unified diff does not name a file');
  let named = 0;
  for (const raw of found) {
    const stripped = stripGitPrefix(raw);
    if (stripped === '/dev/null') continue;
    const safe = assertSafeRelativePath(stripped);
    if (safe !== expected) {
      throw new SandboxJobError(`Unified diff path "${safe}" does not match "${expected}"`);
    }
    named += 1;
  }
  if (named === 0) throw new SandboxJobError('Unified diff does not name a file');
}

/**
 * Writes `files` under `root` and refuses to follow a symlink or junction
 * outside that directory. `root` must already exist. The caller deletes it
 * when this throws.
 */
export async function materializeWorkspace(
  root: string,
  files: readonly WorkspaceBytes[],
  quota: WorkspaceQuota = DEFAULT_WORKSPACE_QUOTA,
): Promise<void> {
  const normalized = normalizeWorkspaceFiles(files, quota);
  const realRoot = await realpath(root);
  for (const file of normalized) {
    const dest = resolve(realRoot, ...file.path.split('/'));
    if (outsideRoot(realRoot, dest)) {
      throw new SandboxJobError(`Workspace file path escapes the workspace: ${file.path}`);
    }
    const parent = dirname(dest);
    await mkdir(parent, { recursive: true });
    const realParent = await realpath(parent);
    if (outsideRoot(realRoot, realParent)) {
      throw new SandboxJobError(`Workspace file path escapes the workspace: ${file.path}`);
    }
    await writeFile(dest, file.content, { encoding: 'utf8', flag: 'wx' });
  }
  const used = await directoryBytes(realRoot);
  if (used > quota.maxTotalBytes) {
    throw new SandboxJobError(`Workspace files exceed ${quota.maxTotalBytes} bytes in total`);
  }
}

function outsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

async function directoryBytes(root: string): Promise<number> {
  const realRoot = await realpath(root);
  let total = 0;
  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const lst = await lstat(full);
      if (lst.isSymbolicLink()) {
        throw new SandboxJobError(`Workspace contains a symlink: ${entry.name}`);
      }
      if (lst.isDirectory()) {
        const real = await realpath(full);
        if (outsideRoot(realRoot, real)) {
          throw new SandboxJobError(`Workspace file path escapes the workspace: ${entry.name}`);
        }
        stack.push(real);
        continue;
      }
      if (!lst.isFile()) {
        throw new SandboxJobError(`Workspace contains a non-regular file: ${entry.name}`);
      }
      total += lst.size;
    }
  }
  return total;
}

function collectDiffPaths(diff: string): string[] {
  const paths: string[] = [];
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      paths.push(...gitDiffPaths(line));
      continue;
    }
    if (inHunk) continue;
    if (line.startsWith('--- ') || line.startsWith('+++ ')) paths.push(headerPath(line.slice(4)));
  }
  return paths;
}

function gitDiffPaths(line: string): string[] {
  const body = line.slice('diff --git '.length).trim();
  const quoted = /^"(a\/.*)" "(b\/.*)"$/.exec(body);
  if (quoted?.[1] && quoted[2]) return [quoted[1], quoted[2]];
  const splitAt = body.lastIndexOf(' b/');
  if (!body.startsWith('a/') || splitAt < 2) {
    throw new SandboxJobError(`Unified diff has an invalid git header: ${line}`);
  }
  return [body.slice(0, splitAt), body.slice(splitAt + 1)];
}

function headerPath(raw: string): string {
  let value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  const tab = value.indexOf('\t');
  if (tab !== -1) value = value.slice(0, tab).trim();
  return value;
}

function stripGitPrefix(path: string): string {
  if (path === '/dev/null') return path;
  if (path.startsWith('a/') || path.startsWith('b/')) return path.slice(2);
  return path;
}
