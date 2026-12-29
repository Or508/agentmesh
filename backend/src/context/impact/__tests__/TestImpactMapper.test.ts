import { describe, expect, it, vi } from 'vitest';
import { env } from '../../../config/env.js';
import type { MeshEventInput } from '../../../domain/events.js';
import { incidentPayloadSchema } from '../../../domain/incident.js';
import { IncidentSandbox, type SourceFile } from '../../../sandbox/incidentSandbox.js';
import type {
  ExecutionOptions,
  ExecutionResult,
  PatchResult,
  SandboxExecutor,
} from '../../../sandbox/types.js';
import { renderMetrics, resetMetrics } from '../../../telemetry/metrics/instruments.js';
import { Orchestrator } from '../../../agents/orchestrator.js';
import { createVerifierAgent } from '../../../agents/verifierAgent.js';
import type { AgentSet } from '../../../agents/types.js';
import { TestImpactMapper, targetedTestCommand } from '../TestImpactMapper.js';

const pricing = 'export function price() { return 1; }\n';
const money =
  "import { price } from './pricing.js';\nexport function total() { return price(); }\n";
const pricingTest = "import { price } from '../src/pricing.js';\n";
const moneyTest = "import { total } from '../src/money.js';\n";
const refundTest = 'test("refund stays non-negative", () => {});\n';
const unrelated = 'test("renders the banner", () => {});\n';

function files(): SourceFile[] {
  return [
    { path: 'src/pricing.js', content: pricing, kind: 'source' },
    { path: 'src/money.js', content: money, kind: 'source' },
    { path: 'test/pricing.test.js', content: pricingTest, kind: 'test' },
    { path: 'test/money.test.js', content: moneyTest, kind: 'test' },
    { path: 'test/refund.test.js', content: refundTest, kind: 'test' },
    { path: 'test/unrelated.test.js', content: unrelated, kind: 'test' },
  ];
}

describe('TestImpactMapper', () => {
  const mapper = new TestImpactMapper();

  it('selects the failing specs and the tests that import a modified module', () => {
    const plan = mapper.map({
      modified: ['src/pricing.js'],
      files: files(),
      failingTests: [{ name: 'refund stays non-negative', file: 'test/refund.test.js' }],
    });

    expect(plan.fallback).toBe(false);
    expect(plan.tests).toEqual(['test/refund.test.js', 'test/pricing.test.js']);
    expect(plan.tests).not.toContain('test/money.test.js');
    expect(targetedTestCommand('npm test', plan.tests)).toBe(
      'npm test -- test/refund.test.js test/pricing.test.js',
    );
  });

  it('resolves a TypeScript module imported through a .js specifier', () => {
    const plan = mapper.map({
      modified: ['src/add.ts'],
      files: [
        {
          path: 'src/add.ts',
          content: 'export function add(a, b) { return a + b; }\n',
          kind: 'source',
        },
        {
          path: 'test/add.check.ts',
          content: "import { add } from '../src/add.js';\n",
          kind: 'test',
        },
      ],
    });

    expect(plan).toEqual({ fallback: false, tests: ['test/add.check.ts'] });
  });

  it('falls back to the full suite when no dependent spec can be named', () => {
    expect(
      mapper.map({
        modified: ['src/pricing.js'],
        files: [{ path: 'src/pricing.js', content: pricing, kind: 'source' }],
      }),
    ).toEqual({ fallback: true, tests: [] });

    expect(
      mapper.map({
        modified: ['src/pricing.js'],
        files: files(),
        failingTests: [{ name: 'missing', file: 'test/does-not-exist.test.js' }],
      }).tests,
    ).not.toContain('test/does-not-exist.test.js');

    expect(
      mapper.map({
        modified: ['README.md'],
        files: files(),
      }),
    ).toEqual({ fallback: true, tests: [] });
  });
});

class ScriptedExecutor implements SandboxExecutor {
  readonly commands: string[] = [];
  readonly timeouts: Array<number | undefined> = [];

  constructor(
    private readonly script: Array<Pick<ExecutionResult, 'exitCode' | 'stdout' | 'timedOut'>>,
  ) {}

  async execute(_command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    const next = this.script.shift();
    if (!next) throw new Error('sandbox executor called more times than scripted');
    this.commands.push(options?.env?.AGENTMESH_TEST_COMMAND ?? '');
    this.timeouts.push(options?.timeoutMs);
    return {
      jobId: 'job',
      containerId: 'sandbox',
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

function pipeline(executor: ScriptedExecutor) {
  const workspace = new IncidentSandbox(executor, {
    testCommand: 'npm test',
    typecheckCommand: '',
    regressionCommand: '',
    sourceDirs: ['src'],
    testDirs: ['test'],
  });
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
        state.sources = [
          { path: 'src/pricing.js', content: pricing, kind: 'source' },
          { path: 'test/pricing.test.js', content: pricingTest, kind: 'test' },
          { path: 'test/unrelated.test.js', content: unrelated, kind: 'test' },
        ];
        return { summary: 'reproduced' };
      },
    },
    rootCause: {
      role: 'root-cause',
      status: 'analyzing',
      run: async ({ state }) => {
        state.rootCause = {
          summary: 's',
          rootCause: 'price',
          suspectedFiles: ['src/pricing.js'],
          confidence: 'high',
        };
        return { summary: 'analysed' };
      },
    },
    patcher: {
      role: 'patcher',
      status: 'patching',
      run: async ({ state }) => {
        state.attempts.push({
          attempt: state.attempt,
          explanation: 'try',
          diff: 'not a unified diff',
          files: ['src/pricing.js'],
          contents: [
            { path: 'src/pricing.js', content: 'export function price() { return 0; }\n' },
          ],
        });
        return { summary: 'patched' };
      },
    },
    verifier: createVerifierAgent(workspace),
    prAgent: { role: 'pr-agent', status: 'publishing', run: async () => ({ summary: 'pr' }) },
  };
  const events: MeshEventInput[] = [];
  const orchestrator = new Orchestrator({
    eventBus: {
      publish: vi.fn(async (event: MeshEventInput) => (events.push(event), event as never)),
    },
    incidentStore: {
      get: vi.fn(async () => ({
        id: 'inc',
        title: 'price',
        source: 'manual' as const,
        status: 'queued' as const,
        createdAt: '2026-10-18T00:00:00.000Z',
        updatedAt: '2026-10-18T00:00:00.000Z',
        payload: incidentPayloadSchema.parse({
          title: 'price',
          metadata: { tenantId: 'shop' },
        }),
      })),
      updateStatus: vi.fn(async () => null),
      setResolution: vi.fn(async () => null),
    },
    agents,
    maxPatchRetries: 0,
  });
  const job = {
    id: 'job',
    data: { incidentId: 'inc' },
    updateProgress: vi.fn(async () => undefined),
  };
  return { orchestrator, job, events };
}

describe('two-tier verification', () => {
  it('stops after a targeted failure and does not run the full suite', async () => {
    resetMetrics();
    const executor = new ScriptedExecutor([
      { exitCode: 1, stdout: 'not ok 1 - price\n', timedOut: false },
    ]);
    const { orchestrator, job, events } = pipeline(executor);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ phase: 'exhausted' });

    expect(executor.commands).toEqual(['npm test -- test/pricing.test.js']);
    expect(executor.timeouts).toEqual([15_000]);
    expect(events.some((event) => event.type === 'test:targeted_passed')).toBe(false);
    const body = renderMetrics();
    const saved = Math.max(0, env.SANDBOX_TIMEOUT_MS - 15) / 1000;
    expect(body).toContain(
      'agentmesh_targeted_test_runs_total{outcome="failed",tenantId="shop"} 1',
    );
    if (saved > 0) {
      expect(body).toContain(`agentmesh_test_time_saved_seconds_total{tenantId="shop"} ${saved}`);
    }
  });

  it('runs the full suite only after the targeted specs pass', async () => {
    resetMetrics();
    const executor = new ScriptedExecutor([
      { exitCode: 0, stdout: 'ok targeted\n', timedOut: false },
      { exitCode: 0, stdout: 'ok suite\n', timedOut: false },
    ]);
    const { orchestrator, job, events } = pipeline(executor);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved', attempts: 1 });

    expect(executor.commands).toEqual(['npm test -- test/pricing.test.js', 'npm test']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'test:targeted_passed',
        attempt: 1,
        files: ['test/pricing.test.js'],
        durationMs: 15,
      }),
    );
    expect(renderMetrics()).not.toMatch(/^agentmesh_test_time_saved_seconds_total\{/m);
    expect(renderMetrics()).toContain(
      'agentmesh_targeted_test_runs_total{outcome="passed",tenantId="shop"} 1',
    );
  });
});
