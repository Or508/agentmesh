import type { HealingAssertion, HealingCursor } from '../../domain/healing/types.js';
import type { CommitSignStatus } from './identity.js';

export interface PullRequestSummaryInput {
  incidentId: string;
  cursor: HealingCursor;
  rootCause: string;
  files: readonly string[];
  /** Attempt whose verification passed. */
  passedAttempt: number;
  durationMs: number;
  diff: string;
  baseCommitSha: string;
  signStatus: CommitSignStatus;
}

export interface PullRequestSummary {
  title: string;
  body: string;
}

/** Title and Markdown body. Attempt count, assertions, and the base pin come from the cursor. */
export function buildPullRequestSummary(input: PullRequestSummaryInput): PullRequestSummary {
  const assertions = resolvedAssertions(input.cursor);
  const files = input.files.length
    ? input.files.map((file) => `- \`${file}\``).join('\n')
    : '- (none)';
  const assertionList = assertions.length
    ? assertions.map((line) => `- ${line}`).join('\n')
    : '- None recorded';

  const body = [
    '## Incident Root Cause',
    '',
    input.rootCause.trim() || 'Not recorded',
    '',
    '## Files Touched',
    '',
    files,
    '',
    '## Verification Status',
    '',
    `Pass on attempt ${input.passedAttempt}`,
    '',
    '## Failing Assertions Resolved',
    '',
    assertionList,
    '',
    '## Unified Diff',
    '',
    '<details>',
    '<summary>Unified diff</summary>',
    '',
    '```diff',
    input.diff.trimEnd(),
    '```',
    '',
    '</details>',
    '',
    '## Metadata',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Base SHA | \`${input.baseCommitSha}\` |`,
    `| Attempt count | ${input.cursor.budgets.patchAttempts} |`,
    `| Duration | ${input.durationMs} ms |`,
    `| Commit sign status | ${input.signStatus} |`,
    '',
  ].join('\n');

  return {
    title: `fix(autofix): resolve incident ${input.incidentId}`,
    body,
  };
}

export function resolvedAssertions(cursor: HealingCursor): string[] {
  const history = (cursor.feedbackHistory ?? []).flatMap((entry) =>
    entry.assertions.map(formatAssertion),
  );
  const latest = (cursor.feedback?.assertions ?? []).map(formatAssertion);
  return [...new Set([...history, ...latest])];
}

function formatAssertion(item: HealingAssertion): string {
  const name = item.name ?? item.message ?? 'assertion';
  if (item.expected === undefined && item.actual === undefined) return name;
  return `${name}: expected ${item.expected ?? '?'}, actual ${item.actual ?? '?'}`;
}
