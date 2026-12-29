import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileDiff } from '../patching/diff.js';
import { SandboxJobError } from './types.js';
import {
  assertSafeRelativePath,
  assertUnifiedDiffPaths,
  materializeWorkspace,
} from './workspacePolicy.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentmesh-policy-'));
  roots.push(root);
  return root;
}

describe('workspace path policy', () => {
  it('keeps a relative posix path and rejects escapes', () => {
    expect(assertSafeRelativePath('./src/math.js')).toBe('src/math.js');
    expect(assertSafeRelativePath('src/./math.js')).toBe('src/math.js');
    for (const path of [
      '../etc/passwd',
      '/etc/passwd',
      'foo/../../etc/passwd',
      'foo\\bar',
      'C:Windows/system.ini',
      'src/math.js:zone',
      '',
    ]) {
      expect(() => assertSafeRelativePath(path)).toThrow(SandboxJobError);
    }
  });

  it('requires every unified diff path to be the edit target', () => {
    const diff = fileDiff('src/math.js', 'a\n', 'b\n');
    expect(() => assertUnifiedDiffPaths(diff, 'src/math.js')).not.toThrow();
    expect(() => assertUnifiedDiffPaths(diff, 'src/other.js')).toThrow(/does not match/);
    expect(() =>
      assertUnifiedDiffPaths(
        [
          'diff --git a/../../etc/passwd b/../../etc/passwd',
          '--- a/../../etc/passwd',
          '+++ b/../../etc/passwd',
        ].join('\n'),
        'src/math.js',
      ),
    ).toThrow(/escapes the workspace/);
  });

  it('writes a job workspace inside its quota and refuses to leave it', async () => {
    const root = await tempDir();
    await materializeWorkspace(root, [{ path: 'src/math.js', content: 'ok\n' }]);
    expect(await readFile(join(root, 'src', 'math.js'), 'utf8')).toBe('ok\n');

    const outside = await tempDir();
    await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(
      materializeWorkspace(root, [{ path: 'link/pwned.txt', content: 'x' }]),
    ).rejects.toThrow(/escapes the workspace/);
    await expect(readFile(join(outside, 'pwned.txt'), 'utf8')).rejects.toThrow();
  });

  it('rejects a workspace that exceeds its own byte quota before writing', async () => {
    const root = await tempDir();
    await expect(
      materializeWorkspace(root, [{ path: 'a.txt', content: 'hello' }], {
        maxFiles: 10,
        maxFileBytes: 10,
        maxTotalBytes: 4,
      }),
    ).rejects.toThrow(/exceed/);
    expect(await readdir(root)).toEqual([]);
  });
});
