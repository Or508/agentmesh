import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import { Redis as RedisClient } from 'ioredis';
import { createPrAgent } from '../../agents/prAgent.js';
import { createReproducerAgent } from '../../agents/reproducerAgent.js';
import { createTriageAgent } from '../../agents/triageAgent.js';
import { createVerifierAgent } from '../../agents/verifierAgent.js';
import type { Agent, AgentSet, PatchAttempt } from '../../agents/types.js';
import { AuditLogService, type AuditEntry } from '../../audit/service.js';
import { RedisAuditStore } from '../../audit/redisStore.js';
import { env } from '../../config/env.js';
import type { HealingCursor } from '../../domain/healing/types.js';
import type { Incident } from '../../domain/incident.js';
import { EventBus } from '../../events/eventBus.js';
import type { AgentMeshEvent } from '../../events/envelope.js';
import { parseGitHubRepo } from '../../github/repo.js';
import { createApp } from '../../http/app.js';
import { HealingCursorRepository } from '../../infra/redis/healingCursorRepository.js';
import { IncidentStore } from '../../incidents/incidentStore.js';
import { PatchValidationError, buildPatch } from '../../patching/diff.js';
import { DryRunGitHubPublisher } from '../../publishers/github/dryRun.js';
import { createIncidentDlq, type IncidentDlq } from '../../queue/dlq/incidentDlq.js';
import { startIncidentWorker } from '../../queue/incidentWorker.js';
import { createIncidentQueue, type IncidentQueue } from '../../queue/incidentQueue.js';
import { createTenantRateLimiter } from '../../ratelimit/limiter.js';
import {
  IncidentSandbox,
  type LogHandler,
  type PatchedTestRunResult,
  type TestRunResult,
} from '../../sandbox/incidentSandbox.js';
import type { SandboxExecutor, SandboxProbe } from '../../sandbox/types.js';
import type { Services } from '../../services.js';
import { observeSandbox } from '../../telemetry/observeSandbox.js';
import { bindAuditLog, resetTelemetry } from '../../telemetry/record.js';
import {
  BENCHMARK_PATCH_RETRIES,
  BENCHMARK_TENANT,
  FIXTURES,
  fixtureById,
  type BenchmarkFixture,
} from './fixtures/index.js';

const QUEUE_PREFIX = 'benchmark';

const SANDBOX_CONFIG = {
  testCommand: 'npm test',
  typecheckCommand: '',
  regressionCommand: '',
  sourceDirs: ['src'],
  testDirs: ['test'],
};

export interface SandboxCall {
  phase: string;
}

export interface BenchmarkRun {
  incident: Incident;
  cursor: HealingCursor;
  events: AgentMeshEvent[];
  audit: AuditEntry[];
  jobState: string;
  phase: string;
  sandbox: SandboxCall[];
}

export interface BenchmarkHarness {
  dispatch(fixture: BenchmarkFixture): Promise<BenchmarkRun>;
  deadLetters(): Promise<number>;
  close(): Promise<void>;
}

class FixtureWorkspace {
  constructor(
    private readonly executor: SandboxExecutor,
    private readonly current: { id: BenchmarkFixture['id'] },
  ) {}

  get sourceDirs(): readonly string[] {
    return SANDBOX_CONFIG.sourceDirs;
  }

  private sandbox(): IncidentSandbox {
    return new IncidentSandbox(
      this.executor,
      SANDBOX_CONFIG,
      fixtureById(this.current.id).directory,
    );
  }

  runTests(
    onLog?: LogHandler,
    onLifecycle?: Parameters<IncidentSandbox['runTests']>[1],
  ): Promise<TestRunResult> {
    return this.sandbox().runTests(onLog, onLifecycle);
  }

  readSources(): ReturnType<IncidentSandbox['readSources']> {
    return this.sandbox().readSources();
  }

  applyPatchAndRunTests(
    diff: string,
    onLog?: LogHandler,
    onLifecycle?: Parameters<IncidentSandbox['applyPatchAndRunTests']>[2],
  ): Promise<PatchedTestRunResult> {
    return this.sandbox().applyPatchAndRunTests(diff, onLog, onLifecycle);
  }

  get testCommand(): string {
    return SANDBOX_CONFIG.testCommand;
  }

  applyPatchAndRunCommand(
    diff: string,
    command: string,
    onLog?: LogHandler,
    onLifecycle?: Parameters<IncidentSandbox['applyPatchAndRunCommand']>[3],
    options?: Parameters<IncidentSandbox['applyPatchAndRunCommand']>[4],
  ): Promise<PatchedTestRunResult> {
    return this.sandbox().applyPatchAndRunCommand(diff, command, onLog, onLifecycle, options);
  }
}

function scriptedSandbox(
  calls: SandboxCall[],
  current: { id: BenchmarkFixture['id'] },
): SandboxExecutor &
  SandboxProbe & {
    sessionId: string;
    containerId: string;
    exec: SandboxExecutor['execute'];
    reset: () => Promise<void>;
    sync: () => Promise<void>;
    destroy: () => Promise<void>;
  } {
  const listeners = new Set<
    (chunk: { stream: 'stdout' | 'stderr'; data: string; containerId?: string }) => void
  >();

  async function run(command: string[], options?: Parameters<SandboxExecutor['execute']>[1]) {
    void command;
    const phase = options?.labels?.phase ?? 'unknown';
    calls.push({ phase });
    const fail = phase !== 'verify' || current.id !== 'fixture-clean-pass';
    const stdout = fail
      ? 'not ok 1 - adds two numbers\n  error: AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n'
      : 'ok 1 - adds two numbers\n';
    const chunk = { stream: 'stdout' as const, data: stdout.trim(), containerId: 'mock-sandbox' };
    for (const listener of listeners) listener(chunk);
    return {
      jobId: 'mock-session',
      containerId: 'mock-sandbox',
      exitCode: fail ? 1 : 0,
      timedOut: false,
      aborted: false,
      oomKilled: false,
      durationMs: 4,
      stdout,
      stderr: '',
      output: stdout,
    };
  }

  return {
    sessionId: 'mock-session',
    containerId: 'mock-sandbox',
    async ping() {
      return true;
    },
    streamLogs(onChunk) {
      listeners.add(onChunk);
      return () => listeners.delete(onChunk);
    },
    execute: run,
    exec: run,
    async reset() {},
    async sync() {},
    async destroy() {},
    async applyPatch() {
      return { applied: true, exitCode: 0, stdout: '', stderr: '' };
    },
    async cleanup() {},
  };
}

function scriptedPatcher(current: { id: BenchmarkFixture['id'] }): Agent {
  return {
    role: 'patcher',
    status: 'patching',
    async run({ state, emit }) {
      if (!state.reproduction || !state.sources || !state.rootCause) {
        throw new Error('Patching requires reproduction output, sources and a root-cause report');
      }
      const fixture = fixtureById(current.id);
      const content = await readFile(join(fixture.directory, fixture.proposalFile), 'utf8');
      const attempt: PatchAttempt = {
        attempt: state.attempt,
        explanation: `Benchmark proposal for ${fixture.id}`,
        diff: '',
        files: ['src/add.ts'],
      };
      try {
        Object.assign(
          attempt,
          buildPatch([{ path: 'src/add.ts', content }], state.sources, ['src']),
        );
      } catch (err) {
        if (!(err instanceof PatchValidationError)) throw err;
        attempt.rejection = `Patch rejected: ${err.message}`;
      }
      state.attempts.push(attempt);
      await emit({
        type: 'patch.proposed',
        attempt: attempt.attempt,
        explanation: attempt.explanation,
        diff: attempt.diff,
        files: attempt.files,
        ...(attempt.rejection ? { rejection: attempt.rejection } : {}),
      });
      return { summary: attempt.explanation };
    },
  };
}

function scriptedRootCause(): Agent {
  return {
    role: 'root-cause',
    status: 'analyzing',
    async run({ state, emit }) {
      state.rootCause = {
        summary: 'The helper combines its operands with the wrong operator.',
        rootCause: 'src/add.ts does not add its inputs.',
        suspectedFiles: ['src/add.ts'],
        confidence: 'high',
      };
      await emit({
        type: 'analysis.completed',
        rootCause: state.rootCause.rootCause,
        suspectedFiles: state.rootCause.suspectedFiles,
        confidence: 'high',
      });
      return { summary: state.rootCause.summary };
    },
  };
}

function benchmarkAgents(
  executor: SandboxExecutor,
  current: { id: BenchmarkFixture['id'] },
): AgentSet {
  const workspace = new FixtureWorkspace(executor, current);
  const configured = parseGitHubRepo(env.GITHUB_REPOSITORY);
  const allowlist = [
    ...FIXTURES.map((fixture) => fixture.repository),
    ...(configured ? [`${configured.owner}/${configured.repo}`] : []),
  ];
  return {
    triage: createTriageAgent(),
    reproducer: createReproducerAgent(workspace as unknown as IncidentSandbox),
    rootCause: scriptedRootCause(),
    patcher: scriptedPatcher(current),
    verifier: createVerifierAgent(workspace as unknown as IncidentSandbox),
    prAgent: createPrAgent(
      new DryRunGitHubPublisher({
        baseCommitSha: 'a'.repeat(40),
        baseBranch: env.GITHUB_BASE_BRANCH,
      }),
      { allowlist },
    ),
  };
}

export async function bootBenchmark(): Promise<BenchmarkHarness> {
  const redis = new RedisClient(env.REDIS_URL, {
    db: 15,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
  redis.on('error', () => undefined);
  try {
    await redis.ping();
  } catch (err) {
    redis.disconnect();
    throw new Error(
      `Benchmark Redis database 15 is not reachable (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  await redis.flushdb();

  const calls: SandboxCall[] = [];
  const current: { id: BenchmarkFixture['id'] } = { id: 'fixture-clean-pass' };
  const audit = new AuditLogService(new RedisAuditStore(redis), {
    maxLen: 1_000,
    retentionMs: 60 * 60 * 1000,
  });
  bindAuditLog(audit);
  const executor = observeSandbox(scriptedSandbox(calls, current), 'docker');
  const tenants = createTenantRateLimiter(redis, {
    maxConcurrentIncidents: 8,
    maxModelCallsPerMinute: 60,
  });
  const incidentQueue = createIncidentQueue(redis, { prefix: QUEUE_PREFIX });
  const incidentDlq = createIncidentDlq(redis, { prefix: QUEUE_PREFIX });
  const eventBus = new EventBus(redis, () => redis.duplicate());
  const incidentStore = new IncidentStore(redis);
  const cursors = new HealingCursorRepository(redis);
  const services = {
    redis,
    eventBus,
    incidentStore,
    incidentQueue,
    incidentDlq,
    executor,
    tenants,
    audit,
  } as unknown as Services;

  const worker = startIncidentWorker(services, {
    agents: benchmarkAgents(executor, current),
    connection: redis,
    prefix: QUEUE_PREFIX,
    maxPatchRetries: BENCHMARK_PATCH_RETRIES,
    concurrency: 1,
  });
  const failures: string[] = [];
  worker.on('failed', (job, err) => {
    failures.push(`${job?.id ?? 'unknown'}: ${err.message}`);
  });

  const server = createServer(createApp(services));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  await Promise.all([worker.waitUntilReady(), incidentQueue.waitUntilReady()]);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Benchmark API did not bind a port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    async dispatch(fixture) {
      current.id = fixture.id;
      calls.length = 0;
      const created = await postIncident(baseUrl, fixture);
      const jobState = await waitForJob(incidentQueue, created.id, failures);
      const cursor = await cursors.load(created.id);
      if (!cursor) throw new Error(`${fixture.id} wrote no healing cursor`);
      const incident = await incidentStore.get(created.id);
      if (!incident) throw new Error(`${fixture.id} disappeared from the incident store`);
      const job = await incidentQueue.getJob(created.id);
      return {
        incident,
        cursor,
        events: await eventBus.history(created.id),
        audit: await audit.query(BENCHMARK_TENANT, { incidentId: created.id, limit: 100 }),
        jobState,
        phase: String(job?.returnvalue && (job.returnvalue as { phase?: string }).phase),
        sandbox: [...calls],
      };
    },
    async deadLetters() {
      const counts = await incidentDlq.getJobCounts();
      const count = (value: number | undefined) => value ?? 0;
      return (
        count(counts.waiting) +
        count(counts.active) +
        count(counts.delayed) +
        count(counts.failed) +
        count(counts.completed)
      );
    },
    close: () => shutdown({ server, worker, incidentQueue, incidentDlq, redis }),
  };
}

async function postIncident(baseUrl: string, fixture: BenchmarkFixture): Promise<Incident> {
  const response = await fetch(`${baseUrl}/api/incidents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: fixture.title,
      source: 'ci',
      repository: { url: fixture.repository, ref: 'main' },
      logs: fixture.logs,
      failingTests: [fixture.failingTest],
      metadata: { tenantId: BENCHMARK_TENANT, fixture: fixture.id },
    }),
  });
  if (response.status !== 202) {
    throw new Error(`POST /api/incidents returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as Incident;
}

async function waitForJob(queue: IncidentQueue, id: string, failures: string[]): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (failures.length > 0) {
      throw new Error(`BullMQ failed the benchmark job: ${failures.join('; ')}`);
    }
    const job = await queue.getJob(id);
    const state = job ? await job.getState() : 'missing';
    if (state === 'completed' || state === 'failed') {
      if (state === 'failed') {
        throw new Error(`BullMQ failed ${id}: ${job?.failedReason ?? 'unknown reason'}`);
      }
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out waiting for incident ${id}. Worker errors: ${failures.join('; ') || 'none'}`,
  );
}

async function shutdown(resources: {
  server: Server;
  worker: { close(): Promise<void> };
  incidentQueue: IncidentQueue;
  incidentDlq: IncidentDlq;
  redis: Redis;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    resources.server.close((err) => (err ? reject(err) : resolve()));
  });
  await resources.worker.close();
  await resources.incidentQueue.close();
  await resources.incidentDlq.close();
  resetTelemetry();
  await resources.redis.flushdb();
  await resources.redis.quit();
}
