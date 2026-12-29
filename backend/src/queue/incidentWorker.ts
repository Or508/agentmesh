import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { Orchestrator, type IncidentOutcome } from '../agents/orchestrator.js';
import { createDefaultAgents } from '../agents/pipeline.js';
import type { AgentSet } from '../agents/types.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { HealingCursorRepository } from '../infra/redis/healingCursorRepository.js';
import { cursorDrain } from '../lifecycle/registry.js';
import { createRedisConnection } from '../lib/redis.js';
import { leaseJob } from '../sandbox/session/lease.js';
import type { Services } from '../services.js';
import { parkIncidentJob, shouldDeadLetter } from './dlq/incidentDlq.js';
import { INCIDENT_QUEUE_NAME, QUEUE_ATTEMPTS, type IncidentJobData } from './incidentQueue.js';
import { processIncidentJob } from './processIncidentJob.js';

export interface IncidentWorkerOptions {
  /** Replaces the default LLM-backed pipeline. The healing loop itself stays the same. */
  agents?: AgentSet;
  /** Queue connection. The worker opens a duplicate and closes that duplicate. */
  connection?: Redis;
  prefix?: string;
  maxPatchRetries?: number;
  concurrency?: number;
}

export function startIncidentWorker(
  services: Services,
  options: IncidentWorkerOptions = {},
): Worker<IncidentJobData, IncidentOutcome> {
  const orchestrator = new Orchestrator({
    eventBus: services.eventBus,
    incidentStore: services.incidentStore,
    agents: options.agents ?? createDefaultAgents(services.executor),
    maxPatchRetries: options.maxPatchRetries ?? env.MAX_PATCH_RETRIES,
    cursors: new HealingCursorRepository(services.redis),
    inflight: cursorDrain,
  });

  const connection = options.connection
    ? options.connection.duplicate()
    : createRedisConnection('worker');
  const worker = new Worker<IncidentJobData, IncidentOutcome>(
    INCIDENT_QUEUE_NAME,
    (job, token) => {
      const handle = () =>
        processIncidentJob(job, (current) => orchestrator.run(current), {
          token,
          limiter: services.tenants,
        });
      if (!services.pool) return handle();
      return leaseJob(services.pool, job.data.incidentId, handle);
    },
    {
      connection,
      concurrency: options.concurrency ?? env.WORKER_CONCURRENCY,
      ...(options.prefix ? { prefix: options.prefix } : {}),
    },
  );

  worker.on('closed', () => void connection.quit());
  worker.on('completed', (job, outcome) =>
    logger.info({ jobId: job.id, ...outcome }, 'Incident job completed'),
  );
  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, attempts: job?.attemptsMade, err }, 'Incident job failed');
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? QUEUE_ATTEMPTS;
    if (!shouldDeadLetter(job.attemptsMade, maxAttempts)) return;
    void parkIncidentJob(services.incidentDlq, job, err).catch((parkErr: unknown) => {
      logger.error(
        { err: parkErr, jobId: job.id },
        'Failed to park incident in the dead-letter queue',
      );
    });
  });
  worker.on('error', (err) => logger.error({ err }, 'Incident worker error'));

  logger.info({ concurrency: env.WORKER_CONCURRENCY }, 'Incident worker started');
  return worker;
}
