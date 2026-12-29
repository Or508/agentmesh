import { applyPatch } from 'diff';
import { createSyntaxValidator } from './composite.js';
import type { SyntaxValidationResult, SyntaxValidator } from './types.js';

export interface FileBuffer {
  path: string;
  content: string;
}

/**
 * Applies a multi-file unified diff onto in-memory buffers.
 * The sandbox is not involved.
 */
export function applyUnifiedDiff(files: readonly FileBuffer[], diffText: string): FileBuffer[] {
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const changed: FileBuffer[] = [];
  for (const chunk of splitUnifiedDiff(diffText)) {
    const before = byPath.get(chunk.path);
    if (before === undefined) {
      throw new Error(`Unified diff names "${chunk.path}", which is not in the file buffers`);
    }
    const header = chunk.body.indexOf('--- ');
    const patch = header === -1 ? chunk.body : chunk.body.slice(header);
    const applied = applyPatch(before, patch);
    if (applied === false) {
      throw new Error(`Unified diff did not apply to "${chunk.path}"`);
    }
    byPath.set(chunk.path, applied);
    changed.push({ path: chunk.path, content: applied });
  }
  return changed;
}

export function isUnifiedDiff(diffText: string): boolean {
  return /^diff --git /m.test(diffText) || /^--- /m.test(diffText);
}

/**
 * Builds the post-image buffers and parses every file the composite validator understands.
 * Unknown extensions pass through.
 */
export async function screenProposal(input: {
  sources: readonly FileBuffer[];
  diff: string;
  contents?: readonly FileBuffer[];
  validator?: SyntaxValidator;
}): Promise<SyntaxValidationResult> {
  const validator = input.validator ?? createSyntaxValidator();
  if (isUnifiedDiff(input.diff)) {
    try {
      return validateBuffers(validator, applyUnifiedDiff(input.sources, input.diff));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { valid: false, errors: [{ file: 'patch', message }] };
    }
  }
  if (input.contents && input.contents.length > 0) {
    return validateBuffers(validator, input.contents);
  }
  return { valid: true, errors: [] };
}

export async function validateBuffers(
  validator: SyntaxValidator,
  files: readonly FileBuffer[],
): Promise<SyntaxValidationResult> {
  const errors: SyntaxValidationResult['errors'] = [];
  for (const file of files) {
    if (!validator.canValidate(file.path)) continue;
    const result = await validator.validate(file.path, file.content);
    errors.push(...result.errors);
  }
  return { valid: errors.length === 0, errors };
}

export function syntaxRejectionSummary(result: SyntaxValidationResult): string {
  const first = result.errors[0];
  if (!first) return 'Syntax rejected';
  const at =
    first.line !== undefined
      ? `${first.file}:${first.line}${first.column !== undefined ? `:${first.column}` : ''}`
      : first.file;
  const more = result.errors.length > 1 ? ` (+${result.errors.length - 1} more)` : '';
  return `Syntax rejected: ${at}: ${first.message}${more}`;
}

function splitUnifiedDiff(diffText: string): { path: string; body: string }[] {
  const matches = [...diffText.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)];
  if (matches.length === 0) {
    const path = pathFromHeaders(diffText);
    return path ? [{ path, body: diffText }] : [];
  }
  return matches.map((match, index) => {
    const start = match.index ?? 0;
    const end = matches[index + 1]?.index ?? diffText.length;
    return { path: match[2] ?? match[1] ?? 'patch', body: diffText.slice(start, end) };
  });
}

function pathFromHeaders(diffText: string): string | undefined {
  const header = /^\+\+\+ (?:b\/)?(.+)$/m.exec(diffText);
  const path = header?.[1]?.trim();
  if (!path || path === '/dev/null') return undefined;
  return path;
}
