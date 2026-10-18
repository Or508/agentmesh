import { describe, expect, it } from 'vitest';
import { extractVerificationFeedback, formatVerificationFeedback } from './verificationFeedback.js';

const nodeTest = `
# Subtest: applies percentage coupons
not ok 3 - applies percentage coupons as a percentage of the subtotal
  error: '190 !== 180'
  code: 'ERR_ASSERTION'
  expected: 180
  actual: 190
# Subtest: never produces a negative total
not ok 4 - never produces a negative total for fixed coupons
  expected: 0
  actual: -30
`;

describe('extractVerificationFeedback', () => {
  it('captures assertion expected/actual pairs and both streams', () => {
    const feedback = extractVerificationFeedback({
      stdout: nodeTest,
      stderr: 'npm ERR! Test failed',
      exitCode: 1,
    });

    expect(feedback.assertions).toEqual([
      {
        name: 'applies percentage coupons as a percentage of the subtotal',
        message: '190 !== 180',
        expected: '180',
        actual: '190',
      },
      {
        name: 'never produces a negative total for fixed coupons',
        expected: '0',
        actual: '-30',
      },
    ]);
    expect(feedback.stderr).toContain('npm ERR!');
    expect(feedback.summary).toBe('2 failing assertion(s)');
  });

  it('captures TypeScript diagnostics separately from test failures', () => {
    const feedback = extractVerificationFeedback({
      stdout:
        "src/pricing.ts(12,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      stderr: '',
      exitCode: 2,
    });

    expect(feedback.typecheckErrors).toEqual([
      "src/pricing.ts(12,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
    expect(feedback.summary).toBe('1 typecheck error(s)');
  });
});

describe('formatVerificationFeedback', () => {
  it('renders a structured block the patcher can consume', () => {
    const text = formatVerificationFeedback(
      extractVerificationFeedback({ stdout: nodeTest, stderr: '', exitCode: 1 }),
    );
    expect(text).toContain('expected: 180');
    expect(text).toContain('actual: 190');
    expect(text).toContain('stdout:');
  });
});
