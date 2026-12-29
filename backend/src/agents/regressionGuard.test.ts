import { describe, expect, it, vi } from 'vitest';
import type { MeshEventInput } from '../domain/events.js';
import { incidentPayloadSchema } from '../domain/incident.js';
import { IncidentSandbox } from '../sandbox/incidentSandbox.js';
import type {
  ExecutionOptions,
  ExecutionResult,
  PatchResult,
  SandboxExecutor,
} from '../sandbox/types.js';
import { Orchestrator } from './orchestrator.js';
import { createVerifierAgent } from './verifierAgent.js';
import type { AgentSet, PipelineState } from './types.js';

const regressionFailure = `not ok 1 - keeps refund totals non-negative
  expected: 10
  actual: 9
`;

class ScriptedExecutor implements SandboxExecutor {
  readonly commands: string[] = [];
  constructor(
    private readonly script: Array<
      Pick<ExecutionResult, 'containerId' | 'exitCode' | 'stdout' | 'timedOut'>
    >,
  ) {}

  async execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    const next = this.script.shift();
    if (!next) throw new Error('sandbox executor called more times than scripted');
    const text =
      options?.env?.AGENTMESH_TEST_COMMAND ??
      (command.length === 1 ? command[0] : command.join(' '));
    this.commands.push(text ?? '');
    return {
      jobId: 'job',
      containerId: next.containerId,
      exitCode: next.exitCode,
      timedOut: next.timedOut,
      aborted: false,
      oomKilled: false,
      durationMs: 15,
      stdout: next.stdout,
      stderr: '',
      output: next.stdout,
    };
  }

  async applyPatch(): Promise<PatchResult> {
    return { applied: false, exitCode: 1, stdout: '', stderr: '' };
  }

  streamLogs(): () => void {
    return () => undefined;
  }

  async cleanup(): Promise<void> {}
}

function result(
  containerId: string,
  exitCode: number,
  stdout: string,
  timedOut = false,
): Pick<ExecutionResult, 'containerId' | 'exitCode' | 'stdout' | 'timedOut'> {
  return { containerId, exitCode, timedOut, stdout };
}

const workspaceConfig = {
  workingDir: '/workspace',
  testCommand: 'npm test',
  typecheckCommand: '',
  regressionCommand: 'npm run test:regression',
  sourceDirs: ['src'],
  testDirs: ['test'],
};

function pipeline(executor: ScriptedExecutor) {
  const workspace = new IncidentSandbox(executor, workspaceConfig);
  const seenByPatcher: PipelineState[] = [];
  const agents: AgentSet = {
    triage: { role: 'triage', status: 'triaging', run: async () => ({ summary: 'triaged' }) },
    reproducer: {
      role: 'reproducer',
      status: 'reproducing',
      run: async ({ state }) => {
        state.reproduction = {
          containerId: 'repro',
          exitCode: 1,
          timedOut: false,
          durationMs: 15,
          stdout: 'not ok 1 - bug',
          stderr: '',
          output: 'not ok 1 - bug',
          passed: false,
        };
        state.sources = [];
        return { summary: 'reproduced' };
      },
    },
    rootCause: {
      role: 'root-cause',
      status: 'analyzing',
      run: async ({ state }) => {
        state.rootCause = {
          summary: 's',
          rootCause: 'coupon math',
          suspectedFiles: ['src/pricing.js'],
          confidence: 'high',
        };
        return { summary: 'analysed' };
      },
    },
    patcher: {
      role: 'patcher',
      status: 'patching',
      run: vi.fn(async ({ state }) => {
        seenByPatcher.push(structuredClone(state));
        state.attempts.push({
          attempt: state.attempt,
          explanation: 'try',
          diff: `diff ${state.attempt}`,
          files: ['src/pricing.js'],
          contents: [{ path: 'src/pricing.js', content: 'fixed' }],
        });
        return { summary: 'patched' };
      }),
    },
    verifier: createVerifierAgent(workspace),
    prAgent: {
      role: 'pr-agent',
      status: 'publishing',
      run: vi.fn(async () => ({ summary: 'pr' })),
    },
  };
  const events: MeshEventInput[] = [];
  const orchestrator = new Orchestrator({
    eventBus: {
      publish: vi.fn(async (event: MeshEventInput) => (events.push(event), event as never)),
    },
    incidentStore: {
      get: vi.fn(async () => ({
        id: 'inc',
        title: 'coupon',
        source: 'manual' as const,
        status: 'queued' as const,
        createdAt: '2026-10-18T00:00:00.000Z',
        updatedAt: '2026-10-18T00:00:00.000Z',
        payload: incidentPayloadSchema.parse({ title: 'coupon' }),
      })),
      updateStatus: vi.fn(async () => null),
      setResolution: vi.fn(async () => null),
    },
    agents,
    maxPatchRetries: 3,
  });
  const job = {
    id: 'job',
    data: { incidentId: 'inc' },
    updateProgress: vi.fn(async () => undefined),
  };
  return { orchestrator, job, agents, events, seenByPatcher };
}

describe('zero-regression guard', () => {
  it('retries the patcher with regression failure feedback when the target tests pass', async () => {
    const runner = new ScriptedExecutor([
      result('v1', 0, 'ok target'),
      result('r1', 1, regressionFailure),
      result('v2', 0, 'ok target'),
      result('r2', 0, 'ok suite'),
    ]);
    const { orchestrator, job, agents, events, seenByPatcher } = pipeline(runner);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved', attempts: 2 });

    const feedback = seenByPatcher[1]?.attempts[0]?.verification;
    expect(feedback?.passed).toBe(false);
    expect(feedback?.reason).toContain('regression suite failed');
    expect(feedback?.feedback?.assertions[0]).toMatchObject({ expected: '10', actual: '9' });
    expect(feedback?.stdout).toContain('--- regression ---');
    expect(agents.prAgent.run).toHaveBeenCalledTimes(1);
    expect(runner.commands).toEqual([
      'npm test',
      'npm run test:regression',
      'npm test',
      'npm run test:regression',
    ]);
    expect(events.filter((event) => event.type === 'sandbox.completed')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'verify', exitCode: 0, durationMs: 15, attempt: 1 }),
        expect.objectContaining({ phase: 'regression', exitCode: 1, durationMs: 15, attempt: 1 }),
      ]),
    );
  });

  it('passes verification only when the target and the regression suite both succeed', async () => {
    const runner = new ScriptedExecutor([
      result('v1', 0, 'ok target'),
      result('r1', 0, 'ok suite'),
    ]);
    const { orchestrator, job, agents, events } = pipeline(runner);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved', attempts: 1 });
    expect(agents.patcher.run).toHaveBeenCalledTimes(1);
    expect(agents.prAgent.run).toHaveBeenCalledTimes(1);
    expect(
      events.some((event) => event.type === 'sandbox.started' && event.phase === 'regression'),
    ).toBe(true);
  });

  it('does not run the regression suite when the target tests fail', async () => {
    const runner = new ScriptedExecutor([
      result('v1', 1, 'not ok 1 - still broken\n  expected: 1\n  actual: 2'),
      result('v2', 0, 'ok target'),
      result('r2', 0, 'ok suite'),
    ]);
    const { orchestrator, job } = pipeline(runner);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved', attempts: 2 });
    expect(runner.commands).toEqual(['npm test', 'npm test', 'npm run test:regression']);
  });
});
