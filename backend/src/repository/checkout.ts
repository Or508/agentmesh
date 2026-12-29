import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubRepoRef } from '../github/repo.js';
import { ConfigurationError, InfraFailureError } from '../lib/errors.js';
import { assertSafeRelativePath, DEFAULT_WORKSPACE_QUOTA } from '../sandbox/workspacePolicy.js';
import type { ExecutionFile } from '../sandbox/types.js';

/** Total text accepted from one repository. Below the runner's request body limit after JSON escaping. */
export const CHECKOUT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 30_000;
const LISTING_MAX_BYTES = 32 * 1024 * 1024;

/** Never useful to a test run, and large enough to spend the file budget. */
const IGNORED =
  /(^|\/)(node_modules|dist|build|coverage|\.git|\.next|\.venv|__pycache__)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock)$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9_./+-]{0,199}$/;
export const COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface CheckoutRequest {
  repo: GitHubRepoRef;
  /** Branch, tag, or full commit SHA. */
  ref: string;
  /** Sent to github.com only. Callers pass it for allowlisted repositories alone. */
  token?: string;
}

export interface Checkout {
  commitSha: string;
  files: ExecutionFile[];
  /** Binary, oversized, symlinked, or submodule entries that were left out. */
  skipped: string[];
}

export type FetchRepository = (request: CheckoutRequest) => Promise<Checkout>;

export interface CheckoutOptions {
  /** Tests point this at a local repository. */
  remoteUrl?: (repo: GitHubRepoRef) => string;
  /** Git transports the fetch may use. */
  allowProtocol?: string;
}

interface TreeEntry {
  sha: string;
  path: string;
}

/**
 * Reads one commit of a GitHub repository into memory.
 *
 * The fetch goes into a bare repository and blobs are read from the object
 * database. Nothing is checked out, so hooks, filters, and symlinks in the
 * repository never act on the host. The bare repository is deleted before returning.
 */
export async function fetchRepository(
  request: CheckoutRequest,
  options: CheckoutOptions = {},
): Promise<Checkout> {
  const { repo, ref } = request;
  const name = `${repo.owner}/${repo.repo}`;
  if (!REF.test(ref) || ref.includes('..') || ref.includes('//')) {
    throw new ConfigurationError(`"${ref}" is not a valid branch, tag, or commit`);
  }
  const url = options.remoteUrl?.(repo) ?? `https://github.com/${name}.git`;
  const gitDir = await mkdtemp(join(tmpdir(), 'agentmesh-repo-'));
  const env = gitEnvironment(request.token, options.allowProtocol ?? 'https');

  try {
    await git(gitDir, ['init', '--bare', '--quiet'], env, READ_TIMEOUT_MS);
    try {
      await git(
        gitDir,
        ['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', url, ref],
        env,
        FETCH_TIMEOUT_MS,
      );
    } catch (err) {
      throw fetchError(err, name, ref);
    }
    const commitSha = (
      await git(gitDir, ['rev-parse', 'FETCH_HEAD^{commit}'], env, READ_TIMEOUT_MS)
    ).trim();
    const listing = await git(
      gitDir,
      ['ls-tree', '-r', '-l', '-z', commitSha],
      env,
      READ_TIMEOUT_MS,
    );
    const { entries, skipped } = selectEntries(listing, name);
    const blobs = await readBlobs(gitDir, entries, env);
    const files: ExecutionFile[] = [];
    entries.forEach((entry, index) => {
      const content = decodeText(blobs[index]);
      if (content === undefined) skipped.push(entry.path);
      else files.push({ path: entry.path, content });
    });
    return { commitSha, files, skipped };
  } finally {
    await rm(gitDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function selectEntries(listing: string, name: string): { entries: TreeEntry[]; skipped: string[] } {
  const entries: TreeEntry[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const line of listing.split('\0')) {
    const match = /^(\d+) (\w+) ([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) continue;
    const [, mode, type, sha, size, path] = match as unknown as string[];
    if (IGNORED.test(path!)) continue;
    const bytes = Number(size);
    // Mode 120000 is a symlink and type "commit" is a submodule.
    if (
      type !== 'blob' ||
      mode === '120000' ||
      bytes > DEFAULT_WORKSPACE_QUOTA.maxFileBytes ||
      !isSafePath(path!)
    ) {
      skipped.push(path!);
      continue;
    }
    total += bytes;
    entries.push({ sha: sha!, path: path! });
  }
  if (entries.length > DEFAULT_WORKSPACE_QUOTA.maxFiles) {
    throw new ConfigurationError(
      `${name} has ${entries.length} files; a sandbox job accepts at most ${DEFAULT_WORKSPACE_QUOTA.maxFiles}`,
    );
  }
  if (total > CHECKOUT_MAX_TOTAL_BYTES) {
    throw new ConfigurationError(
      `${name} has ${total} bytes of files; a sandbox job accepts at most ${CHECKOUT_MAX_TOTAL_BYTES}`,
    );
  }
  if (entries.length === 0) throw new ConfigurationError(`${name} has no readable files`);
  return { entries, skipped };
}

function isSafePath(path: string): boolean {
  try {
    return assertSafeRelativePath(path) === path;
  } catch {
    return false;
  }
}

/** Undefined for binary content, which a text workspace cannot carry unchanged. */
function decodeText(blob: Buffer | undefined): string | undefined {
  if (!blob || blob.includes(0)) return undefined;
  const text = blob.toString('utf8');
  return Buffer.from(text, 'utf8').equals(blob) ? text : undefined;
}

function gitEnvironment(token: string | undefined, allowProtocol: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
    GIT_ALLOW_PROTOCOL: allowProtocol,
    LC_ALL: 'C',
  };
  // The API process holds model and GitHub keys. Git receives only what it needs to start.
  for (const key of [
    'PATH',
    'Path',
    'SystemRoot',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USERPROFILE',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const config: [string, string][] = [['credential.helper', '']];
  if (token) {
    // Passed through the environment so the token never appears in the process list.
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    config.push(['http.https://github.com/.extraheader', `Authorization: Basic ${basic}`]);
  }
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

class GitError extends Error {
  override readonly name = 'GitError';
}

function git(
  gitDir: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [`--git-dir=${gitDir}`, ...args],
      { env, timeout, maxBuffer: LISTING_MAX_BYTES, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return reject(new ConfigurationError('git is not installed on the worker'));
        }
        reject(new GitError(err.killed ? 'git timed out' : stderr.trim() || 'git failed'));
      },
    );
  });
}

function fetchError(err: unknown, name: string, ref: string): Error {
  if (!(err instanceof GitError)) return err as Error;
  if (/couldn't find remote ref|not our ref/i.test(err.message)) {
    return new ConfigurationError(`${name} has no branch, tag, or commit named "${ref}"`);
  }
  if (
    /not found|does not exist|could not read Username|authentication failed|403/i.test(err.message)
  ) {
    return new ConfigurationError(
      `${name} was not found, or it is private and this server has no access to it`,
    );
  }
  return new InfraFailureError(`Could not fetch ${name}: ${err.message.slice(0, 500)}`);
}

/** Reads every blob through one `git cat-file --batch` process, in entry order. */
function readBlobs(
  gitDir: string,
  entries: readonly TreeEntry[],
  env: NodeJS.ProcessEnv,
): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [`--git-dir=${gitDir}`, 'cat-file', '--batch'], {
      env,
      timeout: READ_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new InfraFailureError('git could not read the repository'));
      try {
        resolve(parseBatch(Buffer.concat(chunks), entries.length));
      } catch (err) {
        reject(err as Error);
      }
    });
    child.stdin.end(entries.map((entry) => `${entry.sha}\n`).join(''));
  });
}

function parseBatch(output: Buffer, count: number): Buffer[] {
  const blobs: Buffer[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const newline = output.indexOf(10, offset);
    const header = newline === -1 ? '' : output.toString('utf8', offset, newline);
    const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1] ?? Number.NaN);
    if (!Number.isInteger(size)) throw new InfraFailureError('git returned an unreadable object');
    blobs.push(output.subarray(newline + 1, newline + 1 + size));
    offset = newline + 1 + size + 1;
  }
  return blobs;
}
