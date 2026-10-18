import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourceFile } from '../sandbox/sandboxWorkspace.js';
import { buildPatch, PatchValidationError } from './diff.js';

const original = "export const add = (a, b) => a - b;\nexport const name = 'calc';\n";
const fixed = "export const add = (a, b) => a + b;\nexport const name = 'calc';\n";

const sources: SourceFile[] = [
  { path: 'src/math.js', kind: 'source', content: original },
  { path: 'test/math.test.js', kind: 'test', content: 'test' },
];

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('buildPatch', () => {
  let workdir: string | undefined;
  afterEach(() => workdir && rmSync(workdir, { recursive: true, force: true }));

  it('produces a git-style diff for changed source files', () => {
    const { diff, files } = buildPatch([{ path: 'src/math.js', content: fixed }], sources, ['src']);

    expect(files).toEqual(['src/math.js']);
    expect(diff).toMatch(
      /^diff --git a\/src\/math\.js b\/src\/math\.js\n--- a\/src\/math\.js\n\+\+\+ b\/src\/math\.js\n/,
    );
    expect(diff).toContain('-export const add = (a, b) => a - b;');
    expect(diff).toContain('+export const add = (a, b) => a + b;');
  });

  it('normalises CRLF and a missing trailing newline so the diff stays minimal', () => {
    const { diff } = buildPatch(
      [{ path: './src/math.js', content: fixed.trimEnd().replace(/\n/g, '\r\n') }],
      sources,
      ['src'],
    );
    expect(diff).not.toContain('\r');
    expect(diff).not.toContain('No newline at end of file');
  });

  it('preserves CRLF line endings of the original file', () => {
    const crlfSources: SourceFile[] = [
      { path: 'src/math.js', kind: 'source', content: original.replace(/\n/g, '\r\n') },
    ];
    const { diff } = buildPatch([{ path: 'src/math.js', content: fixed }], crlfSources, ['src']);

    expect(diff).toContain('-export const add = (a, b) => a - b;\r\n');
    expect(diff).toContain('+export const add = (a, b) => a + b;\r\n');
    expect(diff).not.toMatch(/^[-+]export const name/m);
  });

  it('rejects test modifications, unknown files and no-op patches', () => {
    expect(() =>
      buildPatch([{ path: 'test/math.test.js', content: 'x' }], sources, ['src']),
    ).toThrow(PatchValidationError);
    expect(() => buildPatch([{ path: 'src/other.js', content: 'x' }], sources, ['src'])).toThrow(
      /Unknown file/,
    );
    expect(() =>
      buildPatch([{ path: 'src/math.js', content: original }], sources, ['src']),
    ).toThrow(/does not change/);
  });

  it.skipIf(!hasGit)('applies cleanly with git apply', () => {
    workdir = mkdtempSync(join(tmpdir(), 'agentmesh-diff-'));
    // Inside an enclosing repository git resolves patch paths from its root and silently skips them.
    execFileSync('git', ['init', '-q'], { cwd: workdir });
    mkdirSync(join(workdir, 'src'));
    writeFileSync(join(workdir, 'src/math.js'), original);
    const { diff } = buildPatch([{ path: 'src/math.js', content: fixed }], sources, ['src']);
    writeFileSync(join(workdir, 'fix.patch'), diff);

    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', 'fix.patch'],
      {
        cwd: workdir,
      },
    );

    expect(readFileSync(join(workdir, 'src/math.js'), 'utf8')).toBe(fixed);
  });
});
