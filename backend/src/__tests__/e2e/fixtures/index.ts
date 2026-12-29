import { fileURLToPath } from 'node:url';

/** Patch slots for every benchmark. Attempt 1 can resolve; the second slot exhausts. */
export const BENCHMARK_PATCH_RETRIES = 1;

export const BENCHMARK_TENANT = 'benchmark';

export interface BenchmarkTransition {
  previousPhase: string;
  currentPhase: string;
  action: string;
}

export interface BenchmarkFixture {
  id: 'fixture-clean-pass' | 'fixture-syntax-error' | 'fixture-budget-exhaust';
  title: string;
  directory: string;
  /** `owner/repo` accepted by the dry-run publisher. */
  repository: string;
  proposalFile: string;
  logs: string;
  failingTest: { name: string; file: string; error: string };
  expect: {
    phase: 'resolved' | 'exhausted';
    status: 'resolved' | 'failed';
    patchAttempts: number;
    sandboxPhases: readonly string[];
    transitions: readonly BenchmarkTransition[];
    auditActions: readonly string[];
    publication: 'required' | 'absent';
  };
}

const FAILING_LOG = [
  'not ok 1 - adds two numbers',
  '  error: AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '  1 !== 3',
].join('\n');

const FAILING_TEST = {
  name: 'adds two numbers',
  file: 'test/add.check.ts',
  error: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 1 !== 3',
};

function directory(id: string): string {
  return fileURLToPath(new URL(`./${id}`, import.meta.url));
}

export const FIXTURES: readonly BenchmarkFixture[] = [
  {
    id: 'fixture-clean-pass',
    title: 'Sum returns the difference of its inputs',
    directory: directory('fixture-clean-pass'),
    repository: 'benchmark/fixture-clean-pass',
    proposalFile: 'proposal/add.ts',
    logs: FAILING_LOG,
    failingTest: FAILING_TEST,
    expect: {
      phase: 'resolved',
      status: 'resolved',
      patchAttempts: 1,
      sandboxPhases: ['reproduce', 'verify', 'verify'],
      transitions: [
        { previousPhase: 'idle', currentPhase: 'baseline', action: 'start' },
        { previousPhase: 'baseline', currentPhase: 'proposing', action: 'tests_failed' },
        { previousPhase: 'proposing', currentPhase: 'verifying', action: 'diff_valid' },
        { previousPhase: 'verifying', currentPhase: 'resolved', action: 'tests_passed' },
      ],
      auditActions: ['healing.transition', 'sandbox.executed'],
      publication: 'required',
    },
  },
  {
    id: 'fixture-syntax-error',
    title: 'Proposed patch does not parse',
    directory: directory('fixture-syntax-error'),
    repository: 'benchmark/fixture-syntax-error',
    proposalFile: 'proposal/add.broken',
    logs: FAILING_LOG,
    failingTest: FAILING_TEST,
    expect: {
      phase: 'exhausted',
      status: 'failed',
      patchAttempts: 2,
      sandboxPhases: ['reproduce'],
      transitions: [
        { previousPhase: 'idle', currentPhase: 'baseline', action: 'start' },
        { previousPhase: 'baseline', currentPhase: 'proposing', action: 'tests_failed' },
        { previousPhase: 'proposing', currentPhase: 'proposing', action: 'proposal_rejected' },
        { previousPhase: 'proposing', currentPhase: 'exhausted', action: 'proposal_rejected' },
      ],
      auditActions: ['healing.transition', 'sandbox.executed', 'ast.rejected'],
      publication: 'absent',
    },
  },
  {
    id: 'fixture-budget-exhaust',
    title: 'Verification keeps failing until the patch budget is spent',
    directory: directory('fixture-budget-exhaust'),
    repository: 'benchmark/fixture-budget-exhaust',
    proposalFile: 'proposal/add.ts',
    logs: FAILING_LOG,
    failingTest: FAILING_TEST,
    expect: {
      phase: 'exhausted',
      status: 'failed',
      patchAttempts: 2,
      sandboxPhases: ['reproduce', 'verify', 'verify'],
      transitions: [
        { previousPhase: 'idle', currentPhase: 'baseline', action: 'start' },
        { previousPhase: 'baseline', currentPhase: 'proposing', action: 'tests_failed' },
        { previousPhase: 'proposing', currentPhase: 'verifying', action: 'diff_valid' },
        { previousPhase: 'verifying', currentPhase: 'proposing', action: 'tests_failed' },
        { previousPhase: 'proposing', currentPhase: 'verifying', action: 'diff_valid' },
        { previousPhase: 'verifying', currentPhase: 'exhausted', action: 'tests_failed' },
      ],
      auditActions: ['healing.transition', 'sandbox.executed'],
      publication: 'absent',
    },
  },
];

export function fixtureById(id: string): BenchmarkFixture {
  const fixture = FIXTURES.find((item) => item.id === id);
  if (!fixture) throw new Error(`Unknown benchmark fixture ${id}`);
  return fixture;
}
