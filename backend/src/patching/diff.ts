import { createTwoFilesPatch } from 'diff';
import { normalizeNewlines } from '../lib/text.js';
import type { SourceFile } from '../sandbox/incidentSandbox.js';

export interface FileChange {
  path: string;
  content: string;
}

export interface BuiltPatch {
  diff: string;
  files: string[];
  contents: FileChange[];
}

export class PatchValidationError extends Error {
  override readonly name = 'PatchValidationError';
}

/** Git-style unified diff for one file, consumable by `git apply -p1`. */
export function fileDiff(path: string, before: string, after: string): string {
  const patch = createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, undefined, undefined, {
    context: 3,
  });
  const body = patch.slice(patch.indexOf('--- '));
  return `diff --git a/${path} b/${path}\n${body}`;
}

/**
 * Turns proposed full-file rewrites into a single verified-applicable diff.
 * Only existing files under `allowedDirs` may change (`.` is the whole project); tests are never writable.
 */
export function buildPatch(
  changes: FileChange[],
  sources: SourceFile[],
  allowedDirs: readonly string[],
): BuiltPatch {
  const byPath = new Map(sources.map((file) => [file.path, file]));
  const diffs: string[] = [];
  const files: string[] = [];
  const contents: FileChange[] = [];

  for (const change of changes) {
    const path = change.path.replace(/^\.?\//, '');
    const original = byPath.get(path);

    if (!original) throw new PatchValidationError(`Unknown file "${path}"`);
    if (
      original.kind !== 'source' ||
      !allowedDirs.some((dir) => dir === '.' || path.startsWith(`${dir}/`))
    ) {
      throw new PatchValidationError(
        `Modifying "${path}" is not allowed; only source files may change`,
      );
    }

    // Models see and return LF; write back using the file's own line endings so the diff stays minimal.
    let content = normalizeNewlines(change.content);
    if (original.content.endsWith('\n') && !content.endsWith('\n')) content += '\n';
    if (original.content.includes('\r\n')) content = content.replace(/\n/g, '\r\n');
    if (content === original.content) continue;

    diffs.push(fileDiff(path, original.content, content));
    files.push(path);
    contents.push({ path, content });
  }

  if (files.length === 0)
    throw new PatchValidationError(
      'Patch does not change any file. The returned content equals the current code, so the defect is somewhere else',
    );
  return { diff: diffs.join(''), files, contents };
}
