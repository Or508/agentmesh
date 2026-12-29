import { createHash } from 'node:crypto';
import { normalizeNewlines } from '../lib/text.js';
import { relatedFiles } from '../patching/imports.js';
import { recordPrunedTokens } from '../telemetry/contextPruning.js';
import { ASTContextPruner } from './pruning/ASTContextPruner.js';

/** Stable headings that mark where a cacheable prefix ends and the attempt-specific suffix begins. */
export const REPOSITORY_ZONE_HEADING = '## Repository context';
export const DYNAMIC_ZONE_HEADING = '## Failure and feedback';

/**
 * Prompt text split so a provider can cache the prefix.
 * Zone 1 is the system prompt. Zone 2 is the repository. Zone 3 is the attempt.
 */
export interface PromptZones {
  /** System instructions, persona, repair guidelines, and the response schema. */
  staticPrefix: string;
  /** Indexed repository files and the module graph. Stable for one incident. */
  repository: string;
  /** Latest failure, prior feedback, and the attempt counter. */
  dynamic: string;
}

/** Zone text plus the hashes that identify a cached completion. */
export interface AssembledPrompt {
  staticPrefix: string;
  repository: string;
  dynamic: string;
  /** Identical to the static prefix, sent as the system message. */
  system: string;
  /** Repository zone, then the dynamic zone. */
  user: string;
  staticPromptHash: string;
  repoContextHash: string;
  failureSignature: string;
}

export function promptHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Approximate characters per token used to turn a token budget into a hard character cap. */
export const CHARS_PER_TOKEN = 4;

/**
 * Central character and token budget for every prompt that ships source or failure text.
 * Defaults take the stricter of the previous per-caller caps (80k file section, 24k per file,
 * 12k latest failure, 6k incident logs).
 */
export interface ContextBudget {
  /** Ranked file section. 20_000 tokens ≈ 80_000 characters. */
  maxTokens: number;
  /** Per-file clip applied before the section budget. 6_000 tokens ≈ 24_000 characters. */
  maxFileTokens: number;
  /** Latest test failure or compiler error. 3_000 tokens ≈ 12_000 characters. */
  maxLatestFailureTokens: number;
  /** Incident log excerpt. 1_500 tokens ≈ 6_000 characters. */
  maxIncidentLogTokens: number;
  /** Compressed prior attempts, not including the latest failure. 2_000 tokens ≈ 8_000 characters. */
  maxHistoryTokens: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTokens: 20_000,
  maxFileTokens: 6_000,
  maxLatestFailureTokens: 3_000,
  maxIncidentLogTokens: 1_500,
  maxHistoryTokens: 2_000,
};

export function charactersFor(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.floor(tokens * CHARS_PER_TOKEN);
}

export interface ContextSource {
  path: string;
  content: string;
  kind?: 'source' | 'test';
  writable?: boolean;
}

export interface RankHints {
  /** Paths already suspected by root-cause analysis or vision. */
  suspected?: readonly string[];
  /** Failure text scanned for a path or its basename. */
  mentions?: string;
  /** Skip a second ranking pass when `files` is already ordered. */
  alreadyRanked?: boolean;
}

export interface AttemptView {
  attempt: number;
  files: readonly string[];
  summary: string;
  /**
   * Full latest failure (formatted feedback, stdout, or compiler error).
   * Ignored for every entry except the last one passed to `renderAttemptHistory`.
   */
  detail?: string;
}

export interface FailureView {
  stdout: string;
  stderr: string;
  exitCode?: number | null;
  timedOut?: boolean;
  summary?: string;
  assertions?: readonly {
    name?: string;
    message?: string;
    expected?: string;
    actual?: string;
  }[];
  typecheckErrors?: readonly string[];
}

/**
 * Single source of truth for file ranking and prompt budgets.
 * Ranking builds the import neighbourhood once, then sorts once.
 */
export class ContextRenderer {
  constructor(
    readonly budget: ContextBudget = DEFAULT_CONTEXT_BUDGET,
    private readonly pruner = new ASTContextPruner(CHARS_PER_TOKEN),
  ) {}

  /**
   * Suspected and mentioned files first, then their import neighbourhood,
   * then writable sources, then other sources, then tests. Path is the tie-break.
   */
  rank<T extends ContextSource>(files: readonly T[], hints: RankHints = {}): T[] {
    const suspected = new Set(hints.suspected ?? []);
    const mentionText = hints.mentions ?? '';
    const mentioned = new Set<string>();
    for (const file of files) {
      const base = file.path.split('/').pop() ?? file.path;
      if (mentionText.includes(file.path) || (base.length > 0 && mentionText.includes(base))) {
        mentioned.add(file.path);
      }
    }

    const seeds = [...new Set([...suspected, ...mentioned])];
    const related = new Set(
      relatedFiles(
        files.map((file) => ({
          path: file.path,
          content: file.content,
          kind: file.kind ?? 'source',
        })),
        seeds,
      ),
    );

    const score = (file: ContextSource): number => {
      const isSuspected = suspected.has(file.path);
      const isMentioned = mentioned.has(file.path);
      if (isSuspected && isMentioned) return 0;
      if (isSuspected) return 1;
      if (isMentioned) return 2;
      if (related.has(file.path)) return 3;
      if (file.writable === true) return 4;
      if (file.kind !== 'test') return 5;
      return 6;
    };

    return [...files].sort((a, b) => {
      const delta = score(a) - score(b);
      if (delta !== 0) return delta;
      const write = Number(b.writable === true) - Number(a.writable === true);
      if (write !== 0) return write;
      return a.path.localeCompare(b.path);
    });
  }

  /**
   * Rank (unless already ordered), clip each file, then stop at the section budget.
   * Files the failure did not name are skeletonized only when the section does not fit,
   * lowest rank first. A model that cannot see a body guesses what is in it.
   */
  renderSources(files: readonly ContextSource[], hints: RankHints = {}): string {
    const ranked = hints.alreadyRanked ? [...files] : this.rank(files, hints);
    const cap = charactersFor(this.budget.maxTokens);
    const perFile = charactersFor(this.budget.maxFileTokens);
    const fitted = this.pruneToFit(ranked, hints, cap, perFile);
    const included: { path: string; block: string }[] = [];
    const omitted: string[] = [];
    let used = 0;

    for (const file of fitted) {
      const block = sourceBlock(file, perFile);
      const separator = included.length > 0 ? 2 : 0;
      if (used + separator + block.length > cap) {
        omitted.push(file.path);
        continue;
      }
      used += separator + block.length;
      included.push({ path: file.path, block });
    }

    if (omitted.length === 0) return included.map((entry) => entry.block).join('\n\n');
    return joinWithOmission(included, omitted, cap);
  }

  private pruneToFit(
    ranked: readonly ContextSource[],
    hints: RankHints,
    cap: number,
    perFile: number,
  ): ContextSource[] {
    const fitted = [...ranked];
    let total = fitted.reduce((sum, file) => sum + sourceBlock(file, perFile).length + 2, 0);
    let tokensSaved = 0;
    for (let index = fitted.length - 1; index >= 0 && total > cap; index -= 1) {
      const file = fitted[index]!;
      const outcome = this.pruner.prune([file], hints);
      const pruned = outcome.files[0]!;
      total += sourceBlock(pruned, perFile).length - sourceBlock(file, perFile).length;
      tokensSaved += outcome.tokensSaved;
      fitted[index] = pruned;
    }
    recordPrunedTokens(tokensSaved);
    return fitted;
  }

  /** Latest failure, clipped so the whole block stays inside `maxLatestFailureTokens`. */
  renderLatestFailure(failure: FailureView): string {
    const cap = charactersFor(this.budget.maxLatestFailureTokens);
    const prefix: string[] = [];
    if (failure.exitCode !== undefined) prefix.push(`exitCode: ${failure.exitCode ?? 'n/a'}`);
    if (failure.timedOut !== undefined) prefix.push(`timedOut: ${failure.timedOut}`);
    if (failure.summary) prefix.push(failure.summary);
    const assertions = (failure.assertions ?? [])
      .map((item) => {
        const bits = [
          item.name ? `- ${item.name}` : '',
          item.message ? `  message: ${item.message}` : '',
          item.expected !== undefined ? `  expected: ${item.expected}` : '',
          item.actual !== undefined ? `  actual: ${item.actual}` : '',
        ].filter(Boolean);
        return bits.join('\n');
      })
      .filter(Boolean);
    if (assertions.length > 0) prefix.push(`Failing assertions:\n${assertions.join('\n')}`);
    if (failure.typecheckErrors && failure.typecheckErrors.length > 0) {
      prefix.push(`Typecheck:\n${failure.typecheckErrors.map((line) => `- ${line}`).join('\n')}`);
    }

    let head = prefix.join('\n');
    if (head.length >= cap) return limitText(head, cap);

    const labels = head.length > 0 ? 1 : 0;
    const stdoutLabel = 'stdout:\n';
    const stderrLabel = '\nstderr:\n';
    const streamBudget = cap - head.length - labels - stdoutLabel.length - stderrLabel.length;
    const streams = fitStreams(failure.stdout, failure.stderr, Math.max(0, streamBudget));
    const parts = [
      head,
      `${stdoutLabel}${streams.stdout || '(empty)'}`,
      `stderr:\n${streams.stderr || '(empty)'}`,
    ].filter(Boolean);
    const text = parts.join('\n');
    return text.length <= cap ? text : limitText(text, cap);
  }

  /**
   * Prior attempts are one line each. The last entry includes `detail`
   * (the latest failure) clipped to the latest-failure budget.
   */
  renderAttemptHistory(attempts: readonly AttemptView[]): string {
    if (attempts.length === 0) return '';
    const prior = attempts.slice(0, -1).map((entry) => this.compactAttempt(entry));
    const latest = this.expandAttempt(attempts[attempts.length - 1]!);
    const history = this.fitHistory(prior);
    return [history, latest].filter(Boolean).join('\n\n');
  }

  /** Every entry is structural. Details, diffs, and raw streams are dropped. */
  renderPriorAttempts(attempts: readonly AttemptView[]): string {
    if (attempts.length === 0) return '';
    return this.fitHistory(attempts.map((entry) => this.compactAttempt(entry)));
  }

  /** Clip incident logs or any other side channel to a token budget. */
  limit(text: string, tokens: number): string {
    return limitText(text, charactersFor(tokens));
  }

  /**
   * Place the static prefix in the system message and the repository ahead of the failure.
   * Providers that cache a prefix can reuse zones 1 and 2 across attempts.
   */
  assemble(zones: PromptZones): AssembledPrompt {
    const staticPrefix = zones.staticPrefix;
    const repository = zones.repository;
    const dynamic = zones.dynamic;
    const user = [repository, dynamic].filter((part) => part.length > 0).join('\n\n');
    return {
      staticPrefix,
      repository,
      dynamic,
      system: staticPrefix,
      user,
      staticPromptHash: promptHash(staticPrefix),
      repoContextHash: promptHash(repository),
      failureSignature: promptHash(dynamic),
    };
  }

  private compactAttempt(entry: AttemptView): string {
    const files = entry.files.length > 0 ? entry.files.join(', ') : '(none)';
    const summary = limitText(entry.summary, 500);
    return `Attempt ${entry.attempt} — files: ${files} — ${summary}`;
  }

  private expandAttempt(entry: AttemptView): string {
    const line = this.compactAttempt(entry);
    if (!entry.detail) return line;
    const cap = charactersFor(this.budget.maxLatestFailureTokens);
    if (line.length >= cap) return limitText(line, cap);
    const detail = limitText(entry.detail, cap - line.length - 1);
    return `${line}\n${detail}`;
  }

  private fitHistory(blocks: string[]): string {
    if (blocks.length === 0) return '';
    const cap = charactersFor(this.budget.maxHistoryTokens);
    const kept: string[] = [];
    let used = 0;
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const block = blocks[index]!;
      const separator = kept.length > 0 ? 2 : 0;
      const room = cap - used - separator;
      if (room <= 0) break;
      const fitted = block.length <= room ? block : limitText(block, room);
      if (fitted.length === 0) break;
      kept.unshift(fitted);
      used += separator + fitted.length;
      if (fitted.length < block.length) break;
    }
    const omitted = blocks.length - kept.length;
    if (omitted === 0) return kept.join('\n\n');
    const note = `Omitted ${omitted} earlier attempt(s) to stay within the context budget.`;
    const separator = kept.length > 0 ? 2 : 0;
    if (note.length + separator + used <= cap) return [note, ...kept].join('\n\n');
    return limitText([note, ...kept].join('\n\n'), cap);
  }
}

function sourceHeader(file: ContextSource): string {
  if (file.writable !== undefined) {
    return `### ${file.path} (${file.writable ? 'writable' : 'read-only'})`;
  }
  if (file.kind) return `### ${file.path} (${file.kind})`;
  return `### ${file.path}`;
}

function clipFile(content: string, maxChars: number): string {
  const text = normalizeNewlines(content);
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars < 48) return text.slice(0, maxChars);
  const marker = `\n…[${text.length} chars truncated]…\n`;
  const body = maxChars - marker.length;
  const head = Math.ceil(body / 2);
  const tail = body - head;
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

/** Keeps the end of `text`. The result is never longer than `maxChars`. */
export function limitText(text: string, maxChars: number): string {
  const normalized = normalizeNewlines(text);
  if (maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;
  if (maxChars < 24) return normalized.slice(-maxChars);
  const marker = '…[truncated]…\n';
  return marker + normalized.slice(-(maxChars - marker.length));
}

function fitStreams(
  stdout: string,
  stderr: string,
  budget: number,
): { stdout: string; stderr: string } {
  const out = normalizeNewlines(stdout);
  const err = normalizeNewlines(stderr);
  if (budget <= 0) return { stdout: '', stderr: '' };
  if (out.length + err.length <= budget) return { stdout: out, stderr: err };
  const half = Math.floor(budget / 2);
  let outCap = Math.min(out.length, half);
  let errCap = Math.min(err.length, budget - outCap);
  outCap = Math.min(out.length, budget - errCap);
  return {
    stdout: limitText(out, outCap),
    stderr: limitText(err, errCap),
  };
}

function sourceBlock(file: ContextSource, perFile: number): string {
  return `${sourceHeader(file)}\n\`\`\`\n${clipFile(file.content, perFile)}\n\`\`\``;
}

function joinWithOmission(
  included: { path: string; block: string }[],
  omitted: string[],
  cap: number,
): string {
  const noteFor = (paths: string[]) =>
    `Omitted ${paths.length} file(s) to stay within the context budget: ${paths.join(', ')}`;
  const kept = [...included];
  const dropped = [...omitted];
  while (dropped.length > 0) {
    const note = noteFor(dropped);
    const body = kept.reduce(
      (sum, entry, index) => sum + entry.block.length + (index > 0 ? 2 : 0),
      0,
    );
    const separator = kept.length > 0 ? 2 : 0;
    if (body + separator + note.length <= cap) {
      return [...kept.map((entry) => entry.block), note].join('\n\n');
    }
    const last = kept.pop();
    if (!last) return limitText(note, cap);
    dropped.unshift(last.path);
  }
  return kept.map((entry) => entry.block).join('\n\n');
}
