import { fileDiff } from '../diff.js';
import { createSyntaxValidator } from '../syntax/composite.js';
import { validateBuffers } from '../syntax/apply.js';
import type { SyntaxValidationResult } from '../syntax/types.js';

/** Lines a hunk may move when its declared position does not match. */
export const FUZZY_SLIDE_LINES = 5;

/** Context lines below this score are never applied. Removed lines must still match. */
export const CONTEXT_SIMILARITY_THRESHOLD = 0.9;

export type FuzzyAdjustment = 'whitespace' | 'offset';

export interface FuzzyFile {
  path: string;
  content: string;
}

export interface FuzzyApplyResult {
  applied: boolean;
  /** True when whitespace normalization or hunk sliding changed where the patch lands. */
  adjusted: boolean;
  diff: string;
  files: FuzzyFile[];
  adjustments: FuzzyAdjustment[];
  /** Non-zero slides, in hunk order. `3` means the hunk landed three lines below its header. */
  offsets: number[];
  reason?: string;
}

interface HunkLine {
  kind: ' ' | '-' | '+';
  text: string;
}

interface Hunk {
  oldStart: number;
  lines: HunkLine[];
}

interface ParsedFile {
  path: string;
  hunks: Hunk[];
}

/**
 * Applies a unified diff in memory.
 * Strict line match, then trailing-whitespace and CRLF normalization, then a bounded slide.
 * A successful fuzzy match is rewritten with `fileDiff` so `git apply` sees canonical hunk headers.
 */
export class ResilientPatchApplicator {
  constructor(
    private readonly slide = FUZZY_SLIDE_LINES,
    private readonly threshold = CONTEXT_SIMILARITY_THRESHOLD,
  ) {}

  apply(diff: string, files: readonly FuzzyFile[]): FuzzyApplyResult {
    const parsed = parseUnifiedDiff(diff);
    if (parsed.length === 0) {
      return failed('Patch does not contain a unified diff');
    }
    const byPath = new Map(files.map((file) => [file.path, file.content]));
    const next: FuzzyFile[] = [];
    const adjustments = new Set<FuzzyAdjustment>();
    const offsets: number[] = [];

    for (const file of parsed) {
      const original = byPath.get(file.path);
      if (original === undefined) {
        return failed(`Patch did not apply to "${file.path}": file is not in the workspace`);
      }
      const placed = placeFile(original, file.hunks, this.slide, this.threshold);
      if (!placed.ok) return failed(`Patch did not apply to "${file.path}": ${placed.reason}`);
      for (const kind of placed.adjustments) adjustments.add(kind);
      offsets.push(...placed.offsets);
      next.push({ path: file.path, content: placed.content });
    }

    const adjusted = adjustments.size > 0;
    const canonical = adjusted
      ? next.map((file) => fileDiff(file.path, byPath.get(file.path) ?? '', file.content)).join('')
      : diff;
    return {
      applied: true,
      adjusted,
      diff: canonical,
      files: next,
      adjustments: [...adjustments],
      offsets,
    };
  }
}

export type ProposalRecovery =
  | { status: 'unchanged' }
  | {
      status: 'adjusted';
      diff: string;
      files: FuzzyFile[];
      adjustments: FuzzyAdjustment[];
      offsets: number[];
    }
  | { status: 'rejected'; reason: string }
  | { status: 'syntax'; result: SyntaxValidationResult };

/**
 * Runs after the syntax screen. A diff that already parsed is canonicalized when hunks drifted.
 * A diff the strict screen could not apply is retried with the fuzzy applicator, then parsed again.
 */
export async function recoverProposal(input: {
  diff: string;
  sources: readonly FuzzyFile[];
  syntax: SyntaxValidationResult;
}): Promise<ProposalRecovery> {
  if (input.syntax.valid) {
    const settled = new ResilientPatchApplicator().apply(input.diff, input.sources);
    if (!settled.applied || !settled.adjusted) return { status: 'unchanged' };
    return {
      status: 'adjusted',
      diff: settled.diff,
      files: settled.files,
      adjustments: settled.adjustments,
      offsets: settled.offsets,
    };
  }
  if (!isApplyFailure(input.syntax)) return { status: 'syntax', result: input.syntax };

  const settled = new ResilientPatchApplicator().apply(input.diff, input.sources);
  if (!settled.applied) {
    return { status: 'rejected', reason: settled.reason ?? 'Patch did not apply' };
  }
  const syntax = await validateBuffers(createSyntaxValidator(), settled.files);
  if (!syntax.valid) return { status: 'syntax', result: syntax };
  return {
    status: 'adjusted',
    diff: settled.diff,
    files: settled.files,
    adjustments: settled.adjustments,
    offsets: settled.offsets,
  };
}

function failed(reason: string): FuzzyApplyResult {
  return {
    applied: false,
    adjusted: false,
    diff: '',
    files: [],
    adjustments: [],
    offsets: [],
    reason,
  };
}

function isApplyFailure(result: SyntaxValidationResult): boolean {
  return (
    result.errors.length > 0 &&
    result.errors.every((error) => error.file === 'patch' || /did not apply/i.test(error.message))
  );
}

function placeFile(
  original: string,
  hunks: readonly Hunk[],
  slide: number,
  threshold: number,
):
  | { ok: true; content: string; adjustments: FuzzyAdjustment[]; offsets: number[] }
  | { ok: false; reason: string } {
  const split = splitLines(original);
  const strict = hunks.map((hunk) => similarity(split.lines, originOf(hunk), hunk, 'strict'));
  if (strict.every((score) => score === 1)) {
    const content = render(
      split,
      hunks.map((hunk) => ({ hunk, start: originOf(hunk) })),
      'strict',
    );
    if (content === undefined) return { ok: false, reason: 'strict context did not apply' };
    return { ok: true, content: stitch(original, content), adjustments: [], offsets: [] };
  }

  const normalized = hunks.map((hunk) =>
    similarity(split.lines, originOf(hunk), hunk, 'whitespace'),
  );
  if (normalized.every((score) => score === 1)) {
    const content = render(
      split,
      hunks.map((hunk) => ({ hunk, start: originOf(hunk) })),
      'whitespace',
    );
    if (content === undefined) return { ok: false, reason: 'whitespace context did not apply' };
    return {
      ok: true,
      content: stitch(original, content),
      adjustments: ['whitespace'],
      offsets: [],
    };
  }

  const slid = hunks.map((hunk) => locate(split.lines, hunk, 'whitespace', slide, threshold));
  const adjustments = new Set<FuzzyAdjustment>();
  const offsets: number[] = [];
  const placed: Array<{ hunk: Hunk; start: number }> = [];
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index]!;
    const found = slid[index]!;
    if (found.kind === 'ambiguous') return { ok: false, reason: 'hunk context is ambiguous' };
    if (found.kind === 'none') {
      return {
        ok: false,
        reason: `context similarity ${found.best.toFixed(2)} is below ${threshold}`,
      };
    }
    if (found.offset !== 0) {
      adjustments.add('offset');
      offsets.push(found.offset);
    }
    if (similarity(split.lines, found.start, hunk, 'strict') !== 1) {
      adjustments.add('whitespace');
    }
    placed.push({ hunk, start: found.start });
  }
  if (adjustments.size === 0) {
    return { ok: false, reason: 'hunk context did not match' };
  }
  const content = render(split, placed, 'whitespace');
  if (content === undefined) return { ok: false, reason: 'fuzzy context did not apply' };
  return { ok: true, content: stitch(original, content), adjustments: [...adjustments], offsets };
}

type Match = { kind: 'match'; offset: number; start: number; similarity: number };
type Locate = Match | { kind: 'ambiguous' } | { kind: 'none'; best: number };

function locate(
  fileLines: readonly string[],
  hunk: Hunk,
  mode: 'strict' | 'whitespace',
  slide: number,
  threshold: number,
): Locate {
  const origin = originOf(hunk);
  const viable: Match[] = [];
  let best = 0;
  for (let offset = -slide; offset <= slide; offset += 1) {
    const start = origin + offset;
    const score = similarity(fileLines, start, hunk, mode);
    if (score > best) best = score;
    if (score >= threshold) viable.push({ kind: 'match', offset, start, similarity: score });
  }
  if (viable.length === 0) return { kind: 'none', best };
  viable.sort(
    (left, right) =>
      right.similarity - left.similarity ||
      Math.abs(left.offset) - Math.abs(right.offset) ||
      left.offset - right.offset,
  );
  const winner = viable[0]!;
  const tied = viable.filter(
    (item) =>
      item.similarity === winner.similarity && Math.abs(item.offset) === Math.abs(winner.offset),
  );
  if (tied.length > 1) return { kind: 'ambiguous' };
  return winner;
}

function similarity(
  fileLines: readonly string[],
  start: number,
  hunk: Hunk,
  mode: 'strict' | 'whitespace',
): number {
  const rows = hunk.lines.filter((line) => line.kind !== '+');
  if (rows.length === 0) return start === originOf(hunk) ? 1 : 0;
  if (start < 0 || start + rows.length > fileLines.length) return 0;
  let matched = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const same = linesEqual(fileLines[start + index] ?? '', row.text, mode);
    if (!same && row.kind === '-') return 0;
    if (same) matched += 1;
  }
  return matched / rows.length;
}

function render(
  split: SplitFile,
  placed: readonly { hunk: Hunk; start: number }[],
  mode: 'strict' | 'whitespace',
): string[] | undefined {
  const ordered = [...placed].sort((left, right) => left.start - right.start);
  const output: string[] = [];
  let cursor = 0;
  for (const { hunk, start } of ordered) {
    if (start < cursor) return undefined;
    output.push(...split.lines.slice(cursor, start).map(displayLine));
    let index = start;
    for (const line of hunk.lines) {
      if (line.kind === '+') {
        output.push(displayLine(line.text));
        continue;
      }
      const fileLine = split.lines[index];
      if (fileLine === undefined) return undefined;
      if (line.kind === '-' && !linesEqual(fileLine, line.text, mode)) return undefined;
      if (line.kind === ' ') output.push(displayLine(fileLine));
      index += 1;
    }
    cursor = index;
  }
  output.push(...split.lines.slice(cursor).map(displayLine));
  return output;
}

function linesEqual(fileLine: string, patchLine: string, mode: 'strict' | 'whitespace'): boolean {
  if (mode === 'strict') return fileLine === patchLine;
  return normalizeLine(fileLine) === normalizeLine(patchLine);
}

function normalizeLine(line: string): string {
  return line.replace(/\r$/, '').replace(/[ \t]+$/, '');
}

function displayLine(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function originOf(hunk: Hunk): number {
  return hunk.oldStart <= 0 ? 0 : hunk.oldStart - 1;
}

interface SplitFile {
  lines: string[];
  trailingNewline: boolean;
}

function splitLines(content: string): SplitFile {
  const trailingNewline = /\r?\n$/.test(content);
  const body = content.replace(/\r?\n$/, '');
  if (body.length === 0) return { lines: [], trailingNewline };
  return { lines: body.split('\n'), trailingNewline };
}

function stitch(original: string, lines: readonly string[]): string {
  const trailingNewline = /\r?\n$/.test(original);
  const lf =
    lines.length === 0
      ? trailingNewline
        ? '\n'
        : ''
      : lines.join('\n') + (trailingNewline ? '\n' : '');
  return original.includes('\r\n') ? lf.replace(/\n/g, '\r\n') : lf;
}

function parseUnifiedDiff(diff: string): ParsedFile[] {
  const files: ParsedFile[] = [];
  let current: ParsedFile | undefined;
  let hunk: Hunk | undefined;
  const flush = () => {
    if (current && hunk && hunk.lines.length > 0) current.hunks.push(hunk);
    hunk = undefined;
  };
  for (const raw of diff.split('\n')) {
    const carriage = raw.endsWith('\r');
    const line = carriage ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) {
      flush();
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const path = match?.[2] ?? match?.[1] ?? '';
      current = { path, hunks: [] };
      if (path) files.push(current);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const path = line.replace(/^\+\+\+ (?:b\/)?/, '').trim();
      if (path && path !== '/dev/null' && !current) {
        current = { path, hunks: [] };
        files.push(current);
      }
      continue;
    }
    if (line.startsWith('@@')) {
      flush();
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!header || !current) continue;
      hunk = { oldStart: Number(header[1]), lines: [] };
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('\\')) continue;
    const marker = line[0];
    if (marker !== ' ' && marker !== '+' && marker !== '-') {
      flush();
      continue;
    }
    hunk.lines.push({ kind: marker, text: line.slice(1) + (carriage ? '\r' : '') });
  }
  flush();
  return files.filter((file) => file.path.length > 0 && file.hunks.length > 0);
}
