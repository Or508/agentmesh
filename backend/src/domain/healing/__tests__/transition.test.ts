import { describe, expect, it } from 'vitest';
import { transitionHealingLoop } from '../transition.js';
import {
  createHealingCursor,
  HEALING_PHASES,
  type HealingBudgets,
  type HealingCursor,
  type HealingPhase,
  type HealingSignal,
} from '../types.js';

const FAILURE_OUTPUT = [
  'not ok 1 - applies percentage coupons',
  '  expected: 180',
  '  actual: 190',
  '  error: ERR_ASSERTION',
  "src/pricing.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
].join('\n');

interface Step {
  name: string;
  phase: HealingPhase;
  budgets?: Partial<HealingBudgets>;
  signal: HealingSignal;
  accepted: boolean;
  terminal: boolean;
  next: HealingPhase;
  patchAttempts: number;
  modelCalls: number;
  infraFaults: number;
  reason?: string;
  feedback?: string;
  /** When set, the cursor must carry this rejection. */
  rejection?: string;
  /** When true, a previous rejection was cleared. */
  clearsRejection?: boolean;
  keepsFeedback?: boolean;
}

function cursor(phase: HealingPhase, budgets: Partial<HealingBudgets> = {}): HealingCursor {
  return {
    phase,
    budgets: {
      patchAttempts: 0,
      modelCalls: 0,
      infraFaults: 0,
      maxPatchAttempts: 3,
      maxModelCalls: 3,
      maxInfraRetries: 2,
      ...budgets,
    },
    feedback: {
      summary: 'previous failure',
      stdout: 'old',
      stderr: '',
      assertions: [],
      typecheckErrors: [],
    },
    rejection: 'previous rejection',
    reason: 'previous reason',
  };
}

const failedTests: HealingSignal = {
  type: 'tests_failed',
  stdout: FAILURE_OUTPUT,
  stderr: 'ERR_ASSERTION',
  exitCode: 1,
};

const steps: Step[] = [
  {
    name: 'start moves idle to baseline without spending a budget',
    phase: 'idle',
    signal: { type: 'start' },
    accepted: true,
    terminal: false,
    next: 'baseline',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
  },
  {
    name: 'baseline tests passing resolve with no model call',
    phase: 'baseline',
    signal: { type: 'tests_passed' },
    accepted: true,
    terminal: true,
    next: 'resolved',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    reason: 'Baseline tests passed',
    keepsFeedback: true,
  },
  {
    name: 'baseline failure enters proposing and extracts feedback',
    phase: 'baseline',
    signal: failedTests,
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    reason: '1 typecheck error(s); 1 failing assertion(s)',
    feedback: '1 typecheck error(s); 1 failing assertion(s)',
    clearsRejection: true,
  },
  {
    name: 'a valid diff spends one patch attempt and one model call, then verifies',
    phase: 'proposing',
    signal: { type: 'diff_valid' },
    accepted: true,
    terminal: false,
    next: 'verifying',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 0,
    keepsFeedback: true,
    clearsRejection: true,
  },
  {
    name: 'a rejected diff stays in proposing and spends both patch and model budgets',
    phase: 'proposing',
    signal: { type: 'diff_rejected', reason: 'diff touches a test file' },
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 0,
    reason: 'diff touches a test file',
    rejection: 'diff touches a test file',
    keepsFeedback: true,
  },
  {
    name: 'a model error spends a model call and does not spend a patch attempt',
    phase: 'proposing',
    signal: { type: 'model_error', message: 'provider timed out' },
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 0,
    modelCalls: 1,
    infraFaults: 0,
    reason: 'provider timed out',
    keepsFeedback: true,
  },
  {
    name: 'verification passing resolves and keeps the attempt counts',
    phase: 'verifying',
    budgets: { patchAttempts: 1, modelCalls: 1 },
    signal: { type: 'tests_passed' },
    accepted: true,
    terminal: true,
    next: 'resolved',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 0,
    reason: 'Verification passed',
    keepsFeedback: true,
  },
  {
    name: 'verification failure returns to proposing with fresh feedback',
    phase: 'verifying',
    budgets: { patchAttempts: 1, modelCalls: 1 },
    signal: failedTests,
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 0,
    feedback: '1 typecheck error(s); 1 failing assertion(s)',
    reason: '1 typecheck error(s); 1 failing assertion(s)',
    clearsRejection: true,
  },
  {
    name: 'a timed-out verification still returns to proposing',
    phase: 'verifying',
    budgets: { patchAttempts: 1, modelCalls: 1 },
    signal: { type: 'tests_failed', stdout: '', stderr: '', exitCode: null, timedOut: true },
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 0,
    feedback: 'Tests timed out',
    reason: 'Tests timed out',
    clearsRejection: true,
  },
  {
    name: 'an infra fault during baseline burns only infraFaults',
    phase: 'baseline',
    budgets: { patchAttempts: 2, modelCalls: 2 },
    signal: { type: 'infra_fault', message: 'docker daemon unavailable' },
    accepted: true,
    terminal: false,
    next: 'baseline',
    patchAttempts: 2,
    modelCalls: 2,
    infraFaults: 1,
    reason: 'docker daemon unavailable',
    keepsFeedback: true,
  },
  {
    name: 'an infra fault during verification stays on the same attempt',
    phase: 'verifying',
    budgets: { patchAttempts: 2, modelCalls: 2, infraFaults: 1 },
    signal: { type: 'infra_fault', message: 'container oom' },
    accepted: true,
    terminal: false,
    next: 'verifying',
    patchAttempts: 2,
    modelCalls: 2,
    infraFaults: 2,
    reason: 'container oom',
    keepsFeedback: true,
  },
  {
    name: 'an infra fault during proposing does not burn a patch attempt',
    phase: 'proposing',
    budgets: { patchAttempts: 1, modelCalls: 1 },
    signal: { type: 'infra_fault', message: 'workspace mount failed' },
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 1,
    reason: 'workspace mount failed',
    keepsFeedback: true,
  },
  {
    name: 'the infra fault past maxInfraRetries fails the loop',
    phase: 'verifying',
    budgets: { patchAttempts: 1, modelCalls: 1, infraFaults: 2, maxInfraRetries: 2 },
    signal: { type: 'infra_fault', message: 'docker down' },
    accepted: true,
    terminal: true,
    next: 'failed',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 3,
    reason: 'Infrastructure retry budget exhausted: docker down',
    keepsFeedback: true,
  },
  {
    name: 'a missing key from baseline is a terminal failure',
    phase: 'baseline',
    budgets: { patchAttempts: 1, modelCalls: 1, infraFaults: 1 },
    signal: { type: 'fatal_error', message: 'GEMINI_API_KEY is not configured' },
    accepted: true,
    terminal: true,
    next: 'failed',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 1,
    reason: 'GEMINI_API_KEY is not configured',
    keepsFeedback: true,
  },
  {
    name: 'a missing key from idle is a terminal failure',
    phase: 'idle',
    signal: { type: 'fatal_error', message: 'SANDBOX_RUNNER_URL is not configured' },
    accepted: true,
    terminal: true,
    next: 'failed',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    reason: 'SANDBOX_RUNNER_URL is not configured',
    keepsFeedback: true,
  },
  {
    name: 'a model budget of zero refuses the first proposal and does not increment',
    phase: 'proposing',
    budgets: { maxModelCalls: 0 },
    signal: { type: 'diff_valid' },
    accepted: true,
    terminal: true,
    next: 'exhausted',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    reason: 'Model call budget exhausted',
    keepsFeedback: true,
  },
  {
    name: 'the last valid diff still enters verifying',
    phase: 'proposing',
    budgets: { patchAttempts: 2, modelCalls: 2, maxPatchAttempts: 3, maxModelCalls: 3 },
    signal: { type: 'diff_valid' },
    accepted: true,
    terminal: false,
    next: 'verifying',
    patchAttempts: 3,
    modelCalls: 3,
    infraFaults: 0,
    keepsFeedback: true,
    clearsRejection: true,
  },
  {
    name: 'verification failure after the last attempt is exhausted and keeps feedback',
    phase: 'verifying',
    budgets: { patchAttempts: 3, modelCalls: 3 },
    signal: failedTests,
    accepted: true,
    terminal: true,
    next: 'exhausted',
    patchAttempts: 3,
    modelCalls: 3,
    infraFaults: 0,
    feedback: '1 typecheck error(s); 1 failing assertion(s)',
    reason: 'Patch attempt and model call budgets exhausted',
    clearsRejection: true,
  },
  {
    name: 'a rejected diff that spends the patch budget is exhausted while model calls remain',
    phase: 'proposing',
    budgets: { maxPatchAttempts: 1, maxModelCalls: 5 },
    signal: { type: 'diff_rejected', reason: 'empty diff' },
    accepted: true,
    terminal: true,
    next: 'exhausted',
    patchAttempts: 1,
    modelCalls: 1,
    infraFaults: 0,
    reason: 'Patch attempt budget exhausted',
    rejection: 'empty diff',
    keepsFeedback: true,
  },
  {
    name: 'a model error that spends the model budget is exhausted while patch attempts remain',
    phase: 'proposing',
    budgets: { maxPatchAttempts: 5, maxModelCalls: 1 },
    signal: { type: 'model_error', message: 'rate limited' },
    accepted: true,
    terminal: true,
    next: 'exhausted',
    patchAttempts: 0,
    modelCalls: 1,
    infraFaults: 0,
    reason: 'Model call budget exhausted',
    keepsFeedback: true,
  },
  {
    name: 'a signal after the patch budget is already spent does not increment',
    phase: 'proposing',
    budgets: { patchAttempts: 3, modelCalls: 1, maxPatchAttempts: 3, maxModelCalls: 5 },
    signal: { type: 'diff_valid' },
    accepted: true,
    terminal: true,
    next: 'exhausted',
    patchAttempts: 3,
    modelCalls: 1,
    infraFaults: 0,
    reason: 'Patch attempt budget exhausted',
    keepsFeedback: true,
  },
  {
    name: 'baseline failure with no patch budget is exhausted and still extracts feedback',
    phase: 'baseline',
    budgets: { maxPatchAttempts: 0, maxModelCalls: 3 },
    signal: failedTests,
    accepted: true,
    terminal: true,
    next: 'exhausted',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    feedback: '1 typecheck error(s); 1 failing assertion(s)',
    reason: 'Patch attempt budget exhausted',
    clearsRejection: true,
  },
  {
    name: 'an exit-only failure summarizes the exit code',
    phase: 'baseline',
    signal: { type: 'tests_failed', stdout: 'boom', stderr: '', exitCode: 2 },
    accepted: true,
    terminal: false,
    next: 'proposing',
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    feedback: 'tests failed (exit 2)',
    reason: 'tests failed (exit 2)',
    clearsRejection: true,
  },
];

const illegal: Step[] = [
  step('idle ignores tests_passed', 'idle', { type: 'tests_passed' }),
  step('idle ignores tests_failed', 'idle', failedTests),
  step('idle ignores a valid diff', 'idle', { type: 'diff_valid' }),
  step('baseline ignores start', 'baseline', { type: 'start' }),
  step('baseline ignores a valid diff', 'baseline', { type: 'diff_valid' }),
  step('baseline ignores a rejected diff', 'baseline', { type: 'diff_rejected', reason: 'no' }),
  step('baseline ignores a model error', 'baseline', { type: 'model_error', message: 'no' }),
  step('proposing ignores start', 'proposing', { type: 'start' }),
  step('proposing ignores tests_passed', 'proposing', { type: 'tests_passed' }),
  step('proposing ignores tests_failed', 'proposing', failedTests),
  step('verifying ignores start', 'verifying', { type: 'start' }),
  step('verifying ignores a valid diff', 'verifying', { type: 'diff_valid' }),
  step('verifying ignores a rejected diff', 'verifying', {
    type: 'diff_rejected',
    reason: 'no',
  }),
  step('verifying ignores a model error', 'verifying', { type: 'model_error', message: 'no' }),
  step('resolved ignores a later failure', 'resolved', failedTests, true),
  step('exhausted ignores another proposal', 'exhausted', { type: 'diff_valid' }, true),
  step('failed ignores a retry', 'failed', { type: 'start' }, true),
  step('failed ignores a fatal error', 'failed', { type: 'fatal_error', message: 'again' }, true),
];

function step(
  name: string,
  phase: HealingPhase,
  signal: HealingSignal,
  terminal = false,
): Step {
  return {
    name,
    phase,
    signal,
    accepted: false,
    terminal,
    next: phase,
    patchAttempts: 0,
    modelCalls: 0,
    infraFaults: 0,
    reason: 'previous reason',
    rejection: 'previous rejection',
    keepsFeedback: true,
  };
}

describe('transitionHealingLoop', () => {
  it.each(steps)('$name', (spec) => {
    const result = transitionHealingLoop(cursor(spec.phase, spec.budgets), spec.signal);

    expect(result.accepted).toBe(spec.accepted);
    expect(result.terminal).toBe(spec.terminal);
    expect(result.cursor.phase).toBe(spec.next);
    expect(result.cursor.budgets).toMatchObject({
      patchAttempts: spec.patchAttempts,
      modelCalls: spec.modelCalls,
      infraFaults: spec.infraFaults,
    });
    if (spec.reason === undefined) expect(result.cursor.reason).toBeUndefined();
    else expect(result.cursor.reason).toBe(spec.reason);
    if (spec.feedback) expect(result.cursor.feedback?.summary).toBe(spec.feedback);
    if (spec.keepsFeedback) expect(result.cursor.feedback?.summary).toBe('previous failure');
    if (spec.rejection !== undefined) expect(result.cursor.rejection).toBe(spec.rejection);
    else if (spec.clearsRejection) expect(result.cursor.rejection).toBeUndefined();
    else expect(result.cursor.rejection).toBe('previous rejection');
  });

  it.each(illegal)('$name', (spec) => {
    const result = transitionHealingLoop(cursor(spec.phase, spec.budgets), spec.signal);

    expect(result.accepted).toBe(false);
    expect(result.terminal).toBe(spec.terminal);
    expect(result.cursor.phase).toBe(spec.phase);
    expect(result.cursor.budgets.patchAttempts).toBe(0);
    expect(result.cursor.budgets.modelCalls).toBe(0);
    expect(result.cursor.budgets.infraFaults).toBe(0);
    expect(result.cursor.reason).toBe('previous reason');
    expect(result.cursor.rejection).toBe('previous rejection');
    expect(result.cursor.feedback?.summary).toBe('previous failure');
  });

  it('parses assertions and typecheck diagnostics onto the cursor', () => {
    const result = transitionHealingLoop(cursor('verifying', { patchAttempts: 1, modelCalls: 1 }), {
      type: 'tests_failed',
      stdout: FAILURE_OUTPUT,
      stderr: '',
      exitCode: 1,
    });

    expect(result.cursor.phase).toBe('proposing');
    expect(result.cursor.feedback).toMatchObject({
      summary: '1 typecheck error(s); 1 failing assertion(s)',
      assertions: [
        {
          name: 'applies percentage coupons',
          expected: '180',
          actual: '190',
          message: 'ERR_ASSERTION',
        },
      ],
      typecheckErrors: [
        "src/pricing.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      ],
    });
  });

  it('does not mutate the cursor it was given', () => {
    const input = cursor('verifying', { patchAttempts: 1, modelCalls: 1 });
    const snapshot = structuredClone(input);

    transitionHealingLoop(input, { type: 'infra_fault', message: 'docker down' });

    expect(input).toEqual(snapshot);
  });

  it('walks two attempts, then resolves, without counting an infra fault as a patch', () => {
    let current = createHealingCursor({
      maxPatchAttempts: 2,
      maxModelCalls: 3,
      maxInfraRetries: 2,
    });

    current = apply(current, { type: 'start' });
    current = apply(current, {
      type: 'tests_failed',
      stdout: 'not ok 1 - totals\n  expected: 1\n  actual: 2',
      stderr: '',
      exitCode: 1,
    });
    expect(current.phase).toBe('proposing');
    expect(current.budgets.patchAttempts).toBe(0);
    expect(current.feedback?.assertions[0]?.name).toBe('totals');

    current = apply(current, { type: 'diff_valid' });
    current = apply(current, { type: 'infra_fault', message: 'docker restart' });
    expect(current.phase).toBe('verifying');
    expect(current.budgets).toMatchObject({ patchAttempts: 1, modelCalls: 1, infraFaults: 1 });

    current = apply(current, {
      type: 'tests_failed',
      stdout: 'not ok 1 - totals',
      stderr: '',
      exitCode: 1,
    });
    expect(current.phase).toBe('proposing');
    expect(current.budgets.patchAttempts).toBe(1);

    current = apply(current, { type: 'model_error', message: 'overloaded' });
    expect(current.phase).toBe('proposing');
    expect(current.budgets).toMatchObject({ patchAttempts: 1, modelCalls: 2, infraFaults: 1 });

    current = apply(current, { type: 'diff_valid' });
    current = apply(current, { type: 'tests_passed' });
    expect(current.phase).toBe('resolved');
    expect(current.reason).toBe('Verification passed');
    expect(current.budgets).toMatchObject({ patchAttempts: 2, modelCalls: 3, infraFaults: 1 });
  });

  it('covers every phase in the domain union', () => {
    expect(HEALING_PHASES).toEqual([
      'idle',
      'baseline',
      'proposing',
      'verifying',
      'resolved',
      'exhausted',
      'failed',
    ]);
  });
});

function apply(cursor: HealingCursor, signal: HealingSignal): HealingCursor {
  const result = transitionHealingLoop(cursor, signal);
  expect(result.accepted).toBe(true);
  return result.cursor;
}
