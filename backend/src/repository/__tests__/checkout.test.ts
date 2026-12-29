import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchRepository } from '../checkout.js';

let root: string;
let first: string;
let second: string;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args],
    { cwd: root, encoding: 'utf8' },
  ).trim();
}

const repo = { owner: 'acme', repo: 'checkout' };
const load = (ref: string) =>
  fetchRepository(
    { repo, ref },
    { remoteUrl: () => pathToFileURL(root).href, allowProtocol: 'file' },
  );

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentmesh-origin-'));
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'src', 'price.js'), 'export const vat = 1.17; // מע"מ\r\n');
  writeFileSync(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0, 1, 255]));
  writeFileSync(join(root, 'node_modules', 'x.js'), 'x');
  writeFileSync(join(root, 'empty.txt'), '');
  git('add', '-A');
  const target = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: root,
    input: '/etc/passwd',
    encoding: 'utf8',
  }).trim();
  git('update-index', '--add', '--cacheinfo', `120000,${target},src/link.js`);
  git('commit', '--quiet', '-m', 'one');
  first = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'src', 'price.js'), 'export const vat = 1.18;\n');
  git('commit', '--quiet', '-m', 'two', '--', 'src/price.js');
  second = git('rev-parse', 'HEAD');
}, 30_000);

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

describe('fetchRepository', () => {
  it('reads a pinned commit without changing its bytes', async () => {
    const result = await load(first);
    expect(result.commitSha).toBe(first);
    expect(result.files).toEqual([
      { path: 'empty.txt', content: '' },
      { path: 'src/price.js', content: 'export const vat = 1.17; // מע"מ\r\n' },
    ]);
  });

  it('leaves out binaries and symlinks, and reports them', async () => {
    const result = await load('main');
    expect(result.commitSha).toBe(second);
    expect([...result.skipped].sort()).toEqual(['logo.png', 'src/link.js']);
  });

  it('names a branch that does not exist, and removes its temporary directory', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'agentmesh-scratch-'));
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, scratch);
    await expect(load('missing')).rejects.toMatchObject({
      name: 'ConfigurationError',
      message: 'acme/checkout has no branch, tag, or commit named "missing"',
    });
    expect(readdirSync(scratch)).toEqual([]);
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  });

  it.each(['--upload-pack=touch x', 'a:b', '../main', 'a b', ''])(
    'rejects %j as a ref',
    async (ref) => {
      await expect(load(ref)).rejects.toMatchObject({ name: 'ConfigurationError' });
    },
  );
});
