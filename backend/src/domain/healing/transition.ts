import { tail } from '../../lib/text.js';
import {
  isTerminalPhase,
  type HealingAssertion,
  type HealingBudgets,
  type HealingCursor,
  type HealingFeedback,
  type HealingPhase,
  type HealingSignal,
  type HealingTestOutput,
  type TransitionResult,
} from './types.js';

const NOT_OK = /^(?:not ok|✖|×)\s+\d+\s+-\s+(.+)$/;
const FIELD = /^\s+(expected|actual|error|message|code):\s*(.*)$/i;
const TYPECHECK = /^(?:.+\(\d+,\d+\):\s*)?error\s+TS\d+:.+$/i;
const MAX_STREAM_CHARS = 4_000;

/**
 * Advance a healing cursor by one signal.
 *
 * - Infrastructure faults increment `infraFaults` only.
 * - `fatal_error` (missing keys, bad config) ends in `failed`.
 * - A spent patch or model budget ends in `exhausted`.
 * - A failing verification stores structured feedback and returns to `proposing`
 *   while both of those budgets still have room.
 *
 * The input cursor is never mutated.
 */
export function transitionHealingLoop(
  cursor: HealingCursor,
  signal: HealingSignal,
): TransitionResult {
  if (isTerminalPhase(cursor.phase)) return refuse(cursor);

  switch (signal.type) {
    case 'start':
      return cursor.phase === 'idle' ? accept(move(cursor, 'baseline')) : refuse(cursor);
    case 'fatal_error':
      return accept(fail(cursor, signal.message));
    case 'infra_fault':
      return accept(applyInfra(cursor, signal.message));
    case 'tests_passed':
      return passTests(cursor);
    case 'tests_failed':
      return failTests(cursor, signal);
    case 'diff_valid':
      return propose(cursor, 'valid');
    case 'diff_rejected':
      return propose(cursor, 'rejected', signal.reason);
    case 'proposal_rejected':
      return rejectProposal(cursor, signal);
    case 'model_error':
      return propose(cursor, 'error', signal.message);
    default:
      return assertNever(signal);
  }
}

/** Pulls node:test / Jest assertions and tsc diagnostics out of a sandbox run. */
export function extractHealingFeedback(output: HealingTestOutput): HealingFeedback {
  const lines = `${output.stdout}\n${output.stderr}`.split(/\r?\n/);
  const assertions: HealingAssertion[] = [];
  const typecheckErrors: string[] = [];
  let current: HealingAssertion | undefined;

  const flush = () => {
    if (!current) return;
    if (current.name || current.message || current.expected || current.actual) {
      assertions.push(current);
    }
    current = undefined;
  };

  for (const line of lines) {
    if (TYPECHECK.test(line.trim())) {
      typecheckErrors.push(line.trim());
      continue;
    }

    const failed = NOT_OK.exec(line.trim());
    if (failed) {
      flush();
      current = { name: failed[1]?.trim() };
      continue;
    }

    const field = FIELD.exec(line);
    if (field && current) {
      const key = field[1]!.toLowerCase();
      const value = unquote(field[2] ?? '');
      if (key === 'expected') current.expected = value;
      else if (key === 'actual') current.actual = value;
      else if (!current.message) current.message = value;
    }
  }
  flush();

  return {
    summary: summarize(output, assertions, typecheckErrors),
    stdout: tail(output.stdout, MAX_STREAM_CHARS),
    stderr: tail(output.stderr, MAX_STREAM_CHARS),
    assertions,
    typecheckErrors,
  };
}

function passTests(cursor: HealingCursor): TransitionResult {
  if (cursor.phase !== 'baseline' && cursor.phase !== 'verifying') return refuse(cursor);
  const next = cloneCursor(cursor);
  next.phase = 'resolved';
  next.reason = cursor.phase === 'baseline' ? 'Baseline tests passed' : 'Verification passed';
  return accept(next);
}

function failTests(
  cursor: HealingCursor,
  signal: Extract<HealingSignal, { type: 'tests_failed' }>,
): TransitionResult {
  if (cursor.phase !== 'baseline' && cursor.phase !== 'verifying') return refuse(cursor);
  const next = cloneCursor(cursor);
  next.feedback = extractHealingFeedback(signal);
  next.rejection = undefined;
  if (cursor.phase === 'verifying') {
    next.feedbackHistory = [
      ...(next.feedbackHistory ?? []),
      {
        attempt: cursor.budgets.patchAttempts,
        summary: next.feedback.summary,
        files: [...(signal.files ?? [])],
        assertions: next.feedback.assertions.map((item) => ({ ...item })),
        typecheckErrors: [...next.feedback.typecheckErrors],
      },
    ];
  }
  if (budgetsSpent(next.budgets)) {
    next.phase = 'exhausted';
    next.reason = exhaustionReason(next.budgets);
    return accept(next);
  }
  next.phase = 'proposing';
  next.reason = next.feedback.summary;
  return accept(next);
}

/**
 * A valid diff still enters `verifying` when this call spends the last attempt.
 * A rejection or model error that spends the last attempt ends as `exhausted`.
 * A signal that arrives after the budget is already spent does not increment counts.
 */
function propose(
  cursor: HealingCursor,
  kind: 'valid' | 'rejected' | 'error',
  detail?: string,
): TransitionResult {
  if (cursor.phase !== 'proposing') return refuse(cursor);
  if (budgetsSpent(cursor.budgets)) return accept(exhaust(cursor));

  const next = cloneCursor(cursor);
  next.budgets = {
    ...next.budgets,
    modelCalls: next.budgets.modelCalls + 1,
    patchAttempts: kind === 'error' ? next.budgets.patchAttempts : next.budgets.patchAttempts + 1,
  };

  if (kind === 'valid') {
    next.phase = 'verifying';
    next.rejection = undefined;
    next.reason = undefined;
    return accept(next);
  }

  if (kind === 'rejected') next.rejection = detail ?? '';
  if (budgetsSpent(next.budgets)) {
    next.phase = 'exhausted';
    next.reason = exhaustionReason(next.budgets);
    return accept(next);
  }

  next.phase = 'proposing';
  next.reason = detail;
  return accept(next);
}

/**
 * A parse failure spends a model call and a proposal slot, then stays in `proposing`.
 * `infraFaults` is the sandbox budget and is left unchanged: the runner is not started.
 * The parse errors are stored as compressed feedback for the next prompt.
 */
function rejectProposal(
  cursor: HealingCursor,
  signal: Extract<HealingSignal, { type: 'proposal_rejected' }>,
): TransitionResult {
  if (cursor.phase !== 'proposing') return refuse(cursor);
  if (budgetsSpent(cursor.budgets)) return accept(exhaust(cursor));

  const next = cloneCursor(cursor);
  next.budgets = {
    ...next.budgets,
    modelCalls: next.budgets.modelCalls + 1,
    patchAttempts: next.budgets.patchAttempts + 1,
  };
  const typecheckErrors = signal.errors.map((error) => formatSyntaxError(error));
  const files = [
    ...new Set([...(signal.files ?? []), ...signal.errors.map((error) => error.file)]),
  ].filter((file) => file !== 'patch');
  next.feedback = {
    summary: signal.reason,
    stdout: '',
    stderr: typecheckErrors.join('\n'),
    assertions: [],
    typecheckErrors,
  };
  next.feedbackHistory = [
    ...(next.feedbackHistory ?? []),
    {
      attempt: next.budgets.patchAttempts,
      summary: signal.reason,
      files,
      assertions: [],
      typecheckErrors,
    },
  ];
  next.rejection = signal.reason;
  if (budgetsSpent(next.budgets)) {
    next.phase = 'exhausted';
    next.reason = exhaustionReason(next.budgets);
    return accept(next);
  }
  next.phase = 'proposing';
  next.reason = signal.reason;
  return accept(next);
}

function formatSyntaxError(error: {
  file: string;
  line?: number;
  column?: number;
  message: string;
}): string {
  const line = error.line !== undefined ? `:${error.line}` : '';
  const column = error.column !== undefined ? `:${error.column}` : '';
  return `${error.file}${line}${column}: ${error.message}`;
}

function applyInfra(cursor: HealingCursor, message: string): HealingCursor {
  const infraFaults = cursor.budgets.infraFaults + 1;
  const next = cloneCursor(cursor);
  next.budgets = { ...next.budgets, infraFaults };
  if (infraFaults > next.budgets.maxInfraRetries) {
    next.phase = 'failed';
    next.reason = `Infrastructure retry budget exhausted: ${message}`;
    return next;
  }
  next.reason = message;
  return next;
}

function fail(cursor: HealingCursor, message: string): HealingCursor {
  const next = cloneCursor(cursor);
  next.phase = 'failed';
  next.reason = message;
  return next;
}

function exhaust(cursor: HealingCursor): HealingCursor {
  const next = cloneCursor(cursor);
  next.phase = 'exhausted';
  next.reason = exhaustionReason(next.budgets);
  return next;
}

function move(cursor: HealingCursor, phase: HealingPhase): HealingCursor {
  const next = cloneCursor(cursor);
  next.phase = phase;
  next.reason = undefined;
  return next;
}

function budgetsSpent(budgets: HealingBudgets): boolean {
  return (
    budgets.patchAttempts >= budgets.maxPatchAttempts || budgets.modelCalls >= budgets.maxModelCalls
  );
}

function exhaustionReason(budgets: HealingBudgets): string {
  const patch = budgets.patchAttempts >= budgets.maxPatchAttempts;
  const model = budgets.modelCalls >= budgets.maxModelCalls;
  if (patch && model) return 'Patch attempt and model call budgets exhausted';
  if (patch) return 'Patch attempt budget exhausted';
  return 'Model call budget exhausted';
}

function accept(cursor: HealingCursor): TransitionResult {
  return { cursor, terminal: isTerminalPhase(cursor.phase), accepted: true };
}

function refuse(cursor: HealingCursor): TransitionResult {
  return {
    cursor: cloneCursor(cursor),
    terminal: isTerminalPhase(cursor.phase),
    accepted: false,
  };
}

function cloneCursor(cursor: HealingCursor): HealingCursor {
  return {
    phase: cursor.phase,
    budgets: { ...cursor.budgets },
    ...(cursor.feedback ? { feedback: structuredClone(cursor.feedback) } : {}),
    ...(cursor.feedbackHistory ? { feedbackHistory: structuredClone(cursor.feedbackHistory) } : {}),
    ...(cursor.rejection !== undefined ? { rejection: cursor.rejection } : {}),
    ...(cursor.diff !== undefined ? { diff: cursor.diff } : {}),
    ...(cursor.reason !== undefined ? { reason: cursor.reason } : {}),
    ...(cursor.baseCommitSha !== undefined ? { baseCommitSha: cursor.baseCommitSha } : {}),
  };
}

function summarize(
  output: HealingTestOutput,
  assertions: readonly HealingAssertion[],
  typecheckErrors: readonly string[],
): string {
  if (output.timedOut) return 'Tests timed out';
  const parts: string[] = [];
  if (typecheckErrors.length > 0) parts.push(`${typecheckErrors.length} typecheck error(s)`);
  if (assertions.length > 0) parts.push(`${assertions.length} failing assertion(s)`);
  if (parts.length === 0) parts.push(`tests failed (exit ${output.exitCode ?? 'n/a'})`);
  return parts.join('; ');
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function assertNever(value: never): never {
  throw new Error(`Unknown healing signal: ${JSON.stringify(value)}`);
}
