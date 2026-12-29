import type { Redis } from 'ioredis';
import { env } from './config/env.js';
import { RepairOrchestrator } from './api/repair.orchestrator.js';
import { RedisRepairSessionStore } from './api/repair.redis.js';
import { EventBus } from './events/eventBus.js';
import { IncidentStore } from './incidents/incidentStore.js';
import { createRedisConnection } from './lib/redis.js';
import { createIncidentDlq, type IncidentDlq } from './queue/dlq/incidentDlq.js';
import { createIncidentQueue, type IncidentQueue } from './queue/incidentQueue.js';
import { createRepairQueue, type RepairQueue } from './queue/repairQueue.js';
import { LLMResponseCache, bindLlmResponseCache } from './agent/cache/llmResponseCache.js';
import { createRepairService, RepairService } from './agent/repair.service.js';
import { StructuredAutomationPlanner } from './automation/llmPlanner.js';
import { AutomationService } from './automation/service.js';
import { HealingCursorRepository } from './infra/redis/healingCursorRepository.js';
import { cursorDrain, sandboxTracker } from './lifecycle/registry.js';
import { createTenantRateLimiter, type TenantRateLimiter } from './ratelimit/limiter.js';
import { installModelCallLimiter } from './ratelimit/modelGate.js';
import { RedisAuditStore } from './audit/redisStore.js';
import { AuditLogService } from './audit/service.js';
import { createDevSandbox } from './sandbox/devSandbox.js';
import { SandboxPoolManager } from './sandbox/pool/SandboxPoolManager.js';
import { reapOrphanedWorkspaces } from './sandbox/pool/reaper.js';
import { createSandboxRunnerClient, type SandboxRunnerClient } from './sandbox/runner/client.js';
import { leaseAwareExecutor } from './sandbox/session/lease.js';
import { MemorySessionEngine } from './sandbox/session/memorySession.js';
import { RemoteLiveSession } from './sandbox/session/remoteSession.js';
import type { LiveSession } from './sandbox/session/types.js';
import { observeSandbox } from './telemetry/observeSandbox.js';
import { bindAuditLog } from './telemetry/record.js';
import type { SandboxExecutor, SandboxProbe } from './sandbox/types.js';

export interface Services {
  redis: Redis;
  eventBus: EventBus;
  incidentStore: IncidentStore;
  incidentQueue: IncidentQueue;
  incidentDlq: IncidentDlq;
  /** Remote execution engine. Incident runs and repair jobs both call `execute`. */
  executor: SandboxExecutor & SandboxProbe;
  /** Verify a workspace in the engine and patch it until the command passes. */
  repair: RepairService;
  /** Plans a task with the LLM and runs the accepted commands in the sandbox. */
  automation: AutomationService;
  /** Shared by the API and the repair worker. Accept enqueues; `run` executes. */
  repairOrchestrator: RepairOrchestrator;
  repairQueue: RepairQueue;
  /** Per-tenant incident concurrency and model-call window. */
  tenants: TenantRateLimiter;
  /** Append-only operational audit stream. */
  audit: AuditLogService;
  /** Pre-warmed sandboxes. `acquire` leases one; `release` recycles or replaces it. */
  pool: SandboxPoolManager;
  close(): Promise<void>;
}

export async function createServices(): Promise<Services> {
  const redis = createRedisConnection('main');
  const incidentQueue = createIncidentQueue(redis);
  const incidentDlq = createIncidentDlq(redis);

  const eventBus = new EventBus(redis, () => createRedisConnection('event-subscriber'));
  const executor = leaseAwareExecutor(observeSandbox(createDevSandbox(), env.SANDBOX_BACKEND));
  sandboxTracker.track(executor);
  const audit = new AuditLogService(new RedisAuditStore(redis), {
    maxLen: env.AUDIT_STREAM_MAXLEN,
    retentionMs: env.AUDIT_RETENTION_MS,
  });
  bindAuditLog(audit);
  bindLlmResponseCache(new LLMResponseCache(redis, env.LLM_CACHE_TTL_SECONDS));
  const tenants = createTenantRateLimiter(redis, {
    maxConcurrentIncidents: env.TENANT_MAX_CONCURRENT_INCIDENTS,
    maxModelCallsPerMinute: env.TENANT_MODEL_CALLS_PER_MINUTE,
  });
  installModelCallLimiter((tenantId) => tenants.consumeModelCall(tenantId));
  const pool = new SandboxPoolManager({
    minIdle: env.SANDBOX_POOL_MIN_IDLE,
    maxIdle: env.SANDBOX_POOL_MAX_IDLE,
    acquireTimeoutMs: env.SANDBOX_POOL_ACQUIRE_TIMEOUT_MS,
    executionTtlMs: env.SANDBOX_POOL_EXECUTION_TTL_MS,
    reaperIntervalMs: env.SANDBOX_POOL_REAPER_INTERVAL_MS,
    create: createPooledSandbox,
    reapResources: async (maxAgeMs) => {
      await reapOrphanedWorkspaces(maxAgeMs);
    },
  });
  await pool.start();
  const cursors = new HealingCursorRepository(redis);
  const repair = createRepairService(
    executor,
    cursors,
    (event) => eventBus.publish(event),
    cursorDrain,
    pool,
  );
  const repairEvents = createRedisConnection('repair-events');
  const repairQueue = createRepairQueue(redis);
  const automation = new AutomationService(executor, new StructuredAutomationPlanner());
  const repairOrchestrator = new RepairOrchestrator(
    repair,
    new RedisRepairSessionStore(redis, repairEvents, 'agentmesh:repair', eventBus),
    {
      async enqueue(job) {
        await repairQueue.add('run', job, { jobId: job.jobId });
      },
    },
  );

  return {
    redis,
    eventBus,
    incidentStore: new IncidentStore(redis),
    incidentQueue,
    incidentDlq,
    executor,
    repair,
    automation,
    repairOrchestrator,
    repairQueue,
    tenants,
    audit,
    pool,
    async close() {
      await pool.close();
      await runnerClient?.cleanup();
      await repairQueue.close();
      await incidentQueue.close();
      await incidentDlq.close();
      await repairEvents.quit();
      await redis.quit();
    },
  };
}

let runnerClient: SandboxRunnerClient | undefined;
const memorySessions = new MemorySessionEngine();

function usesMemorySessions(): boolean {
  if (env.SANDBOX_BACKEND !== 'docker') return true;
  if (env.NODE_ENV !== 'production' && (env.MOCK_SANDBOX || env.SANDBOX_INSECURE_LOCAL))
    return true;
  return false;
}

function createPooledSandbox(): Promise<LiveSession> {
  const opened = usesMemorySessions()
    ? memorySessions.start()
    : RemoteLiveSession.open((runnerClient ??= createSandboxRunnerClient()));
  return opened.then((session) => trackSession(session));
}

function trackSession(session: LiveSession): LiveSession {
  let stopTracking = (): void => undefined;
  const tracked: LiveSession = {
    sessionId: session.sessionId,
    containerId: session.containerId,
    exec: (command, options) => session.exec(command, options),
    execute: (command, options) => session.exec(command, options),
    reset: () => session.reset(),
    sync: (files) => session.sync(files),
    applyPatch: (diff, options) => session.applyPatch(diff, options),
    streamLogs: (onChunk) => session.streamLogs(onChunk),
    async cleanup() {
      stopTracking();
      await session.cleanup();
    },
    destroy() {
      return this.cleanup();
    },
  };
  stopTracking = sandboxTracker.track(tracked);
  return tracked;
}
