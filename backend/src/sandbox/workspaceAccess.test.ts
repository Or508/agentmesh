import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hardenWorkspace } from './workspaceAccess.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('hardenWorkspace', () => {
  it('keeps the tree private to the owner and writable by the engine', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentmesh-access-'));
    roots.push(root);
    const file = join(root, 'src', 'payload.txt');
    await mkdir(join(root, 'src'));
    await writeFile(file, 'hello-sandbox');

    await hardenWorkspace(root);

    await expect(readFile(file, 'utf8')).resolves.toBe('hello-sandbox');
    await writeFile(file, 'hello-sandbox');

    if (process.platform === 'linux') {
      for (const path of [root, join(root, 'src'), file]) {
        const mode = (await stat(path)).mode;
        expect(mode & 0o007).toBe(0);
      }
      const info = await stat(root);
      if (process.getuid?.() === 0) {
        expect(info.uid).toBe(10001);
        expect(info.gid).toBe(10001);
      }
    }
  });
});
