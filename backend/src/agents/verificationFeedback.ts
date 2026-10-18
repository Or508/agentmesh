import { tail } from '../lib/text.js';

export interface FailingAssertion {
  name?: string;
  message?: string;
  expected?: string;
  actual?: string;
}

export interface VerificationFeedback {
  stdout: string;
  stderr: string;
  assertions: FailingAssertion[];
  typecheckErrors: string[];
  summary: string;
}

const NOT_OK = /^(?:not ok|✖|×)\s+\d+\s+-\s+(.+)$/;
const FIELD = /^\s+(expected|actual|error|message|code):\s*(.*)$/i;
const TYPECHECK = /^(?:.+\(\d+,\d+\):\s*)?error\s+TS\d+:.+$/i;
const MAX_STREAM_CHARS = 4_000;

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

/** Pulls node:test / Jest assertion blocks and tsc diagnostics out of a sandbox run. */
export function extractVerificationFeedback(input: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut?: boolean;
}): VerificationFeedback {
  const lines = `${input.stdout}\n${input.stderr}`.split(/\r?\n/);
  const assertions: FailingAssertion[] = [];
  const typecheckErrors: string[] = [];
  let current: FailingAssertion | undefined;

  const flush = () => {
    if (!current) return;
    if (current.name || current.message || current.expected || current.actual)
      assertions.push(current);
    current = undefined;
  };

  for (const line of lines) {
    const typecheck = TYPECHECK.exec(line.trim());
    if (typecheck) {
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
    stdout: input.stdout,
    stderr: input.stderr,
    assertions,
    typecheckErrors,
    summary: summarize(input, assertions, typecheckErrors),
  };
}

function summarize(
  input: { exitCode: number | null; timedOut?: boolean },
  assertions: FailingAssertion[],
  typecheckErrors: string[],
): string {
  if (input.timedOut) return 'Verification timed out';
  const parts: string[] = [];
  if (typecheckErrors.length) parts.push(`${typecheckErrors.length} typecheck error(s)`);
  if (assertions.length) parts.push(`${assertions.length} failing assertion(s)`);
  if (parts.length === 0) parts.push(`verification failed (exit ${input.exitCode ?? 'n/a'})`);
  return parts.join('; ');
}

export function formatVerificationFeedback(feedback: VerificationFeedback): string {
  const assertions = feedback.assertions
    .map((item) => {
      const bits = [
        item.name ? `- ${item.name}` : '- assertion',
        item.message ? `  message: ${item.message}` : '',
        item.expected !== undefined ? `  expected: ${item.expected}` : '',
        item.actual !== undefined ? `  actual: ${item.actual}` : '',
      ];
      return bits.filter(Boolean).join('\n');
    })
    .join('\n');

  return [
    feedback.summary,
    assertions ? `Failing assertions:\n${assertions}` : '',
    feedback.typecheckErrors.length
      ? `Typecheck:\n${feedback.typecheckErrors.map((line) => `- ${line}`).join('\n')}`
      : '',
    feedback.stdout ? `stdout:\n${tail(feedback.stdout, MAX_STREAM_CHARS)}` : '',
    feedback.stderr ? `stderr:\n${tail(feedback.stderr, MAX_STREAM_CHARS)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
