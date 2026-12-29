import { execFile } from 'node:child_process';
import { chmod, chown, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SANDBOX_ENGINE_GID, SANDBOX_ENGINE_UID, SandboxJobError } from './types.js';

const execFileAsync = promisify(execFile);

/** Owner access only. The sandbox user is added by ownership or a named ACL, not by "other". */
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * Makes a prepared workspace private to the engine and uid 10001.
 * Linux root changes ownership. A non-root Linux engine keeps ownership and
 * grants uid 10001 with a POSIX ACL. Docker Desktop on Windows does not honor
 * Unix modes on the host path; the directory stays owner-writable and is not
 * chmodded to 0777.
 */
export async function hardenWorkspace(root: string): Promise<void> {
  await chmodTree(root, true);
  if (process.platform !== 'linux') return;
  if (process.getuid?.() === 0) {
    await chownTree(root);
    await chmodTree(root, false);
    return;
  }
  await grantSandboxAcl(root);
}

async function chmodTree(root: string, allowUnsupported: boolean): Promise<void> {
  await applyMode(root, DIRECTORY_MODE, allowUnsupported);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw new SandboxJobError('Workspace contains a symlink');
    }
    if (info.isDirectory()) {
      await chmodTree(full, allowUnsupported);
      continue;
    }
    await applyMode(full, FILE_MODE, allowUnsupported);
  }
}

async function applyMode(path: string, mode: number, allowUnsupported: boolean): Promise<void> {
  try {
    await chmod(path, mode);
  } catch (err) {
    if (allowUnsupported && process.platform !== 'linux') return;
    throw err;
  }
}

async function chownTree(root: string): Promise<void> {
  await chown(root, SANDBOX_ENGINE_UID, SANDBOX_ENGINE_GID);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) throw new SandboxJobError('Workspace contains a symlink');
    if (info.isDirectory()) {
      await chownTree(full);
      continue;
    }
    await chown(full, SANDBOX_ENGINE_UID, SANDBOX_ENGINE_GID);
  }
}

/**
 * Named-user ACL so uid 10001 can read and write while "other" stays empty.
 * Default entries keep files the sandbox creates removable by the engine.
 * The container command sets umask 007 so the inherited mask keeps that write bit.
 */
async function grantSandboxAcl(root: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new SandboxJobError('Cannot grant sandbox access without a Unix uid');
  }
  const args = [
    '-R',
    '-m',
    `u:${SANDBOX_ENGINE_UID}:rwX`,
    '-m',
    'o::---',
    '-m',
    `d:u:${SANDBOX_ENGINE_UID}:rwX`,
    '-m',
    `d:u:${uid}:rwX`,
    '-m',
    'd:o::---',
    '-m',
    'd:m:rwx',
    root,
  ];
  try {
    await execFileAsync('setfacl', args);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const stderr = (err as { stderr?: Buffer | string }).stderr?.toString().trim();
    if (code === 'ENOENT') {
      throw new SandboxJobError(
        'setfacl is required to grant uid 10001 access when the engine is not root',
      );
    }
    throw new SandboxJobError(stderr || (err instanceof Error ? err.message : 'setfacl failed'));
  }
}
