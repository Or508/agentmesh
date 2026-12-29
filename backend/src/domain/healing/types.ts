/** Phases of one patch → verify loop. Terminal phases are `resolved`, `exhausted`, and `failed`. */
export const HEALING_PHASES = [
  'idle',
  'baseline',
  'proposing',
  'verifying',
  'resolved',
  'exhausted',
  'failed',
] as const;

export type HealingPhase = (typeof HEALING_PHASES)[number];

export const TERMINAL_HEALING_PHASES = ['resolved', 'exhausted', 'failed'] as const;

export type TerminalHealingPhase = (typeof TERMINAL_HEALING_PHASES)[number];

/** Allowances for one loop. Consumed counts live on the same object and move independently. */
export interface HealingBudgets {
  /** Patches that were accepted or rejected. Infrastructure faults never increment this. */
  patchAttempts: number;
  /** Calls that asked the model for a patch, including errors and rejected diffs. */
  modelCalls: number;
  /** Sandbox and Docker faults. Compared against `maxInfraRetries`. */
  infraFaults: number;
  maxPatchAttempts: number;
  maxModelCalls: number;
  /**
   * Faults that may be absorbed while staying in the current phase.
   * The fault that pushes `infraFaults` past this value ends the loop as `failed`.
   */
  maxInfraRetries: number;
}

export interface HealingAssertion {
  name?: string;
  message?: string;
  expected?: string;
  actual?: string;
}

/** Structured test failure carried back into the next `proposing` phase. */
export interface HealingFeedback {
  summary: string;
  stdout: string;
  stderr: string;
  assertions: HealingAssertion[];
  typecheckErrors: string[];
}

/**
 * One verification failure kept for later prompts.
 * Streams stay on `HealingCursor.feedback` (the latest run only).
 */
export interface HealingFeedbackEntry {
  /** Patch attempt that failed verification. Baseline failures are not recorded. */
  attempt: number;
  summary: string;
  files: string[];
  assertions: HealingAssertion[];
  typecheckErrors: string[];
}

export interface HealingTestOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut?: boolean;
}

/**
 * Facts the loop can observe. `start` is the only way out of `idle`.
 * Configuration and missing-key failures arrive as `fatal_error`.
 */
export type HealingSignal =
  | { type: 'start' }
  | { type: 'tests_passed' }
  | ({ type: 'tests_failed'; files?: readonly string[] } & HealingTestOutput)
  | { type: 'diff_valid' }
  | { type: 'diff_rejected'; reason: string }
  | {
      type: 'proposal_rejected';
      reason: string;
      files?: readonly string[];
      errors: readonly { file: string; line?: number; column?: number; message: string }[];
    }
  | { type: 'model_error'; message: string }
  | { type: 'infra_fault'; message: string }
  | { type: 'fatal_error'; message: string };

/** Resume point for one healing loop. The transition function treats this value as immutable. */
export interface HealingCursor {
  phase: HealingPhase;
  budgets: HealingBudgets;
  /** Latest failing run. Replaced on every `tests_failed` that the loop accepts. */
  feedback?: HealingFeedback;
  /**
   * Verification failures so far, oldest first. Each entry is structural
   * (attempt, files, summary). Raw streams are not copied onto every entry.
   */
  feedbackHistory?: HealingFeedbackEntry[];
  /** Latest diff the loop refused to verify. Cleared when a diff is accepted. */
  rejection?: string;
  /**
   * Canonical unified diff for the proposal in flight.
   * Set when fuzzy recovery rewrites whitespace or hunk line numbers.
   */
  diff?: string;
  /** Why the loop is terminal, or the latest fault while it is still running. */
  reason?: string;
  /**
   * Base commit the resolved pull request was opened against.
   * A later publish appends to `agentmesh/fix-*` instead of moving this pin.
   */
  baseCommitSha?: string;
}

export interface TransitionResult {
  cursor: HealingCursor;
  /** True when `cursor.phase` is `resolved`, `exhausted`, or `failed`. */
  terminal: boolean;
  /** False when `signal` is not legal in the current phase. `cursor` is then a copy of the input. */
  accepted: boolean;
}

export function isTerminalPhase(phase: HealingPhase): phase is TerminalHealingPhase {
  return phase === 'resolved' || phase === 'exhausted' || phase === 'failed';
}

export function createHealingCursor(limits: {
  maxPatchAttempts: number;
  maxModelCalls: number;
  maxInfraRetries: number;
}): HealingCursor {
  return {
    phase: 'idle',
    budgets: {
      patchAttempts: 0,
      modelCalls: 0,
      infraFaults: 0,
      maxPatchAttempts: limits.maxPatchAttempts,
      maxModelCalls: limits.maxModelCalls,
      maxInfraRetries: limits.maxInfraRetries,
    },
  };
}
