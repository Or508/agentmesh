import { describe, expect, it } from 'vitest';
import { renderRepairPrompt } from '../agent/llm.provider.js';
import type { RepairContext } from '../agent/types.js';
import { patcherPrompt } from '../agents/prompts.js';
import type { PatchAttempt } from '../agents/types.js';
import { incidentPayloadSchema } from '../domain/incident.js';
import { cursorForInfrastructureRetry } from '../domain/healing/retry.js';
import { transitionHealingLoop } from '../domain/healing/transition.js';
import { createHealingCursor } from '../domain/healing/types.js';
import {
  charactersFor,
  ContextRenderer,
  DEFAULT_CONTEXT_BUDGET,
  type ContextSource,
} from './renderer.js';

const payload = incidentPayloadSchema.parse({ title: 'coupon' });
const rootCause = {
  summary: 's',
  rootCause: 'coupon math',
  suspectedFiles: ['src/pricing.js'],
  confidence: 'high' as const,
};

describe('ContextRenderer ranking', () => {
  it('orders suspected files, mentions, then the import neighbourhood', () => {
    const files: ContextSource[] = [
      { path: 'src/unused.js', content: 'export const unused = 1;\n', kind: 'source' },
      { path: 'src/edit.js', content: 'export const edit = 1;\n', kind: 'source', writable: true },
      { path: 'src/money.js', content: 'export function money() { return 1; }\n', kind: 'source' },
      {
        path: 'src/pricing.js',
        content:
          "import { money } from './money.js';\nexport function price() { return money(); }\n",
        kind: 'source',
      },
      {
        path: 'test/pricing.test.js',
        content: "import { price } from '../src/pricing.js';\n",
        kind: 'test',
      },
      { path: 'src/mentioned.js', content: 'export const mentioned = 1;\n', kind: 'source' },
    ];

    const ranked = new ContextRenderer().rank(files, {
      suspected: ['src/pricing.js'],
      mentions: 'TypeError in mentioned.js',
    });

    expect(ranked.map((file) => file.path)).toEqual([
      'src/pricing.js',
      'src/mentioned.js',
      'src/money.js',
      'test/pricing.test.js',
      'src/edit.js',
      'src/unused.js',
    ]);
  });
});

describe('ContextRenderer budgets', () => {
  it('clips a file to the per-file cap and omits files that do not fit', () => {
    const renderer = new ContextRenderer({
      ...DEFAULT_CONTEXT_BUDGET,
      maxTokens: 50,
      maxFileTokens: 20,
    });
    const rendered = renderer.renderSources([
      { path: 'a.js', content: 'a'.repeat(200), kind: 'source' },
      { path: 'b.js', content: 'b'.repeat(200), kind: 'source' },
      { path: 'c.js', content: 'c'.repeat(200), kind: 'source' },
    ]);

    expect(rendered).toContain('### a.js');
    expect(rendered).toContain('chars truncated');
    expect(rendered).not.toContain('a'.repeat(200));
    expect(rendered).not.toContain('### b.js');
    expect(rendered).not.toContain('### c.js');
    expect(rendered).toContain('Omitted');
    expect(rendered).toContain('b.js');
    expect(rendered.length).toBeLessThanOrEqual(charactersFor(50));
  });

  it('keeps the latest failure and drops raw output from earlier attempts', () => {
    const text = new ContextRenderer().renderAttemptHistory([
      {
        attempt: 1,
        files: ['src/a.js'],
        summary: 'assertion mismatch',
        detail: 'OLD_STDERR_DUMP\nDIFF_SHOULD_NOT_APPEAR',
      },
      {
        attempt: 2,
        files: ['src/b.js'],
        summary: 'still failing',
        detail: 'expected: 180\nactual: 190',
      },
    ]);

    expect(text).toContain('Attempt 1');
    expect(text).toContain('src/a.js');
    expect(text).toContain('assertion mismatch');
    expect(text).toContain('actual: 190');
    expect(text).not.toContain('OLD_STDERR_DUMP');
    expect(text).not.toContain('DIFF_SHOULD_NOT_APPEAR');
  });

  it('drops every detail when rendering prior attempts only', () => {
    const text = new ContextRenderer().renderPriorAttempts([
      {
        attempt: 1,
        files: ['src/a.js'],
        summary: 'exit 1',
        detail: 'FULL_DIFF_AND_STDERR',
      },
    ]);

    expect(text).toContain('Attempt 1');
    expect(text).toContain('src/a.js');
    expect(text).toContain('exit 1');
    expect(text).not.toContain('FULL_DIFF_AND_STDERR');
  });
});

describe('prompt callers', () => {
  it('keeps the latest sandbox assertion and omits earlier diffs', () => {
    const attempts: PatchAttempt[] = [
      {
        attempt: 1,
        explanation: 'first',
        diff: 'DIFF_SHOULD_NOT_APPEAR',
        files: ['src/pricing.js'],
        verification: {
          passed: false,
          applied: true,
          exitCode: 1,
          timedOut: false,
          durationMs: 1,
          output: 'OLD_STDERR_DUMP',
          stdout: 'OLD_STDERR_DUMP',
          stderr: 'OLD_STDERR_DUMP',
          feedback: {
            summary: '1 failing assertion(s)',
            stdout: 'OLD_STDERR_DUMP',
            stderr: 'OLD_STDERR_DUMP',
            assertions: [{ name: 'old', expected: '1', actual: '9' }],
            typecheckErrors: [],
          },
        },
      },
      {
        attempt: 2,
        explanation: 'second',
        diff: 'LATEST_DIFF_SHOULD_NOT_APPEAR',
        files: ['src/pricing.js'],
        verification: {
          passed: false,
          applied: true,
          exitCode: 1,
          timedOut: false,
          durationMs: 1,
          output: 'actual: 190',
          feedback: {
            summary: '1 failing assertion(s)',
            stdout: 'actual: 190',
            stderr: '',
            assertions: [{ name: 'coupons', expected: '180', actual: '190' }],
            typecheckErrors: [],
          },
        },
      },
    ];

    const prompt = patcherPrompt(payload, 'baseline output', [], rootCause, attempts);

    expect(prompt).toContain('actual: 190');
    expect(prompt).toContain('src/pricing.js');
    expect(prompt).not.toContain('DIFF_SHOULD_NOT_APPEAR');
    expect(prompt).not.toContain('LATEST_DIFF_SHOULD_NOT_APPEAR');
    expect(prompt).not.toContain('OLD_STDERR_DUMP');
    expect(prompt).not.toContain('actual: 9');
  });

  it('renders cursor feedback history instead of raw attempt diffs', () => {
    const prompt = patcherPrompt(
      payload,
      'baseline output',
      [],
      rootCause,
      [
        {
          attempt: 1,
          explanation: 'ignored',
          diff: 'DIFF_SHOULD_NOT_APPEAR',
          files: ['src/pricing.js'],
        },
      ],
      undefined,
      [
        {
          attempt: 1,
          summary: '1 failing assertion(s)',
          files: ['src/old.js'],
          assertions: [],
          typecheckErrors: [],
        },
        {
          attempt: 2,
          summary: '1 failing assertion(s)',
          files: ['src/pricing.js'],
          assertions: [{ name: 'coupons', expected: '180', actual: '190' }],
          typecheckErrors: [],
        },
      ],
      {
        summary: '1 failing assertion(s)',
        stdout: 'not ok 1 - coupons\n  actual: 190',
        stderr: '',
        assertions: [{ name: 'coupons', expected: '180', actual: '190' }],
        typecheckErrors: [],
      },
    );

    expect(prompt).toContain('actual: 190');
    expect(prompt).toContain('src/old.js');
    expect(prompt).toContain('Attempt 1');
    expect(prompt).not.toContain('DIFF_SHOULD_NOT_APPEAR');
  });

  it('compacts repair history and keeps the latest stderr', () => {
    const context: RepairContext = {
      command: 'npm test',
      files: [{ path: 'src/a.js', content: 'module.exports = 1;\n', writable: true }],
      failure: {
        exitCode: 1,
        stdout: '',
        stderr: 'LATEST_STDERR_MARKER',
        output: '',
        durationMs: 4,
        timedOut: false,
        oomKilled: false,
      },
      history: [
        {
          iteration: 1,
          reasoning: 'tried a rewrite',
          diff: 'DIFF_MARKER_SHOULD_NOT_APPEAR',
          changedFiles: ['src/a.js'],
          stdout: '',
          stderr: 'OLD_STDERR_MARKER',
          exitCode: 1,
          durationMs: 3,
          timedOut: false,
          applied: true,
        },
      ],
      feedbackHistory: [
        {
          attempt: 1,
          summary: '1 failing assertion(s)',
          files: ['src/a.js'],
          assertions: [{ name: 'totals', expected: '1', actual: '2' }],
          typecheckErrors: [],
        },
      ],
    };

    const prompt = renderRepairPrompt(context);

    expect(prompt).toContain('LATEST_STDERR_MARKER');
    expect(prompt).toContain('1 failing assertion(s)');
    expect(prompt).toContain('src/a.js');
    expect(prompt).not.toContain('DIFF_MARKER_SHOULD_NOT_APPEAR');
    expect(prompt).not.toContain('OLD_STDERR_MARKER');
    expect(prompt).not.toContain('tried a rewrite');
  });
});

describe('healing cursor feedback history', () => {
  it('records structural verification failures and leaves the input cursor unchanged', () => {
    let cursor = createHealingCursor({
      maxPatchAttempts: 3,
      maxModelCalls: 3,
      maxInfraRetries: 1,
    });
    cursor = transitionHealingLoop(cursor, { type: 'start' }).cursor;
    cursor = transitionHealingLoop(cursor, {
      type: 'tests_failed',
      stdout: 'BASELINE_RAW',
      stderr: '',
      exitCode: 1,
    }).cursor;
    expect(cursor.feedbackHistory).toBeUndefined();

    cursor = transitionHealingLoop(cursor, { type: 'diff_valid' }).cursor;
    const before = structuredClone(cursor);
    const failed = transitionHealingLoop(cursor, {
      type: 'tests_failed',
      stdout: 'not ok 1 - totals\n  actual: 190',
      stderr: 'FIRST_RAW_STDERR',
      exitCode: 1,
      files: ['src/pricing.js'],
    });

    expect(cursor).toEqual(before);
    expect(failed.cursor.feedbackHistory).toEqual([
      {
        attempt: 1,
        summary: '1 failing assertion(s)',
        files: ['src/pricing.js'],
        assertions: [{ name: 'totals', actual: '190' }],
        typecheckErrors: [],
      },
    ]);
    expect(failed.cursor.feedback?.stderr).toBe('FIRST_RAW_STDERR');
    expect(failed.cursor.feedbackHistory?.[0]).not.toHaveProperty('stdout');

    const rewound = cursorForInfrastructureRetry(failed.cursor, 'docker down');
    expect(rewound.feedbackHistory).toEqual(failed.cursor.feedbackHistory);
    expect(rewound.budgets.infraFaults).toBe(0);
  });
});
