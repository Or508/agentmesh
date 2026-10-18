import { Worker } from 'bullmq';
import { Orchestrator, type IncidentOutcome } from '../agents/orchestrator.js';
import { createDefaultAgents } from '../agents/pipeline.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';
import { SandboxWorkspace } from '../sandbox/sandboxWorkspace.js';
import type { Services } from '../services.js';
import { INCIDENT_QUEUE_NAME, type IncidentJobData } from './incidentQueue.js';

export function startIncidentWorker(services: Services): Worker<IncidentJobData, IncidentOutcome> {
  const orchestrator = new Orchestrator({
    eventBus: services.eventBus,
    incidentStore: services.incidentStore,
    agents: createDefaultAgents(new SandboxWorkspace(services.sandbox)),
    maxPatchRetries: env.PATCH_MAX_RETRIES,
  });

  const connection = createRedisConnection('worker');
  const worker = new Worker<IncidentJobData, IncidentOutcome>(
    INCIDENT_QUEUE_NAME,
    (job) => orchestrator.run(job),
    { connection, concurrency: env.WORKER_CONCURRENCY },
  );

  worker.on('closed', () => void connection.quit());
  worker.on('completed', (job, outcome) =>
    logger.info({ jobId: job.id, ...outcome }, 'Incident job completed'),
  );
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, attempts: job?.attemptsMade, err }, 'Incident job failed'),
  );
  worker.on('error', (err) => logger.error({ err }, 'Incident worker error'));

  logger.info({ concurrency: env.WORKER_CONCURRENCY }, 'Incident worker started');
  return worker;
}
