import { describe, expect, it } from 'vitest';
import { createHealingCursor, type HealingCursor } from '../../../domain/healing/types.js';
import { buildPullRequestSummary } from '../summary.js';

const INCIDENT = '11111111-2222-4333-8444-555555555555';
const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function cursor(patch: Partial<HealingCursor> = {}): HealingCursor {
  return {
    ...createHealingCursor({ maxPatchAttempts: 4, maxModelCalls: 4, maxInfraRetries: 2 }),
    phase: 'resolved',
    budgets: {
      patchAttempts: 2,
      modelCalls: 2,
      infraFaults: 0,
      maxPatchAttempts: 4,
      maxModelCalls: 4,
      maxInfraRetries: 2,
    },
    feedbackHistory: [
      {
        attempt: 1,
        summary: 'totals mismatch',
        files: ['src/pricing.js'],
        assertions: [{ name: 'percent coupon', expected: '180', actual: '190' }],
        typecheckErrors: [],
      },
    ],
    ...patch,
  };
}

describe('buildPullRequestSummary', () => {
  it('builds the title and the required sections from the healing cursor', () => {
    const summary = buildPullRequestSummary({
      incidentId: INCIDENT,
      cursor: cursor(),
      rootCause: 'Percent coupons are applied to the pre-discount total.',
      files: ['src/pricing.js'],
      passedAttempt: 2,
      durationMs: 583,
      diff: 'diff --git a/src/pricing.js b/src/pricing.js\n+fixed\n',
      baseCommitSha: BASE,
      signStatus: 'unsigned',
    });

    expect(summary.title).toBe(`fix(autofix): resolve incident ${INCIDENT}`);
    expect(summary.body).toContain('## Incident Root Cause');
    expect(summary.body).toContain('Percent coupons are applied to the pre-discount total.');
    expect(summary.body).toContain('## Files Touched');
    expect(summary.body).toContain('- `src/pricing.js`');
    expect(summary.body).toContain('## Verification Status');
    expect(summary.body).toContain('Pass on attempt 2');
    expect(summary.body).toContain('## Failing Assertions Resolved');
    expect(summary.body).toContain('- percent coupon: expected 180, actual 190');
    expect(summary.body).toContain('<details>');
    expect(summary.body).toContain('<summary>Unified diff</summary>');
    expect(summary.body).toContain('```diff');
    expect(summary.body).toContain('+fixed');
    expect(summary.body).toContain(`| Base SHA | \`${BASE}\` |`);
    expect(summary.body).toContain('| Attempt count | 2 |');
    expect(summary.body).toContain('| Duration | 583 ms |');
    expect(summary.body).toContain('| Commit sign status | unsigned |');
  });

  it.each([
    { signStatus: 'gpg' as const },
    { signStatus: 'ssh' as const },
    { signStatus: 'unsigned' as const },
  ])('records commit sign status $signStatus', ({ signStatus }) => {
    const summary = buildPullRequestSummary({
      incidentId: INCIDENT,
      cursor: cursor({ feedbackHistory: [] }),
      rootCause: 'cause',
      files: [],
      passedAttempt: 1,
      durationMs: 10,
      diff: '',
      baseCommitSha: BASE,
      signStatus,
    });
    expect(summary.body).toContain(`| Commit sign status | ${signStatus} |`);
    expect(summary.body).toContain('- None recorded');
    expect(summary.body).toContain('- (none)');
  });
});
