import { UnrecoverableError, Worker } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';
import type { Services } from '../services.js';
import { processRepairJob } from './processRepairJob.js';
import { REPAIR_QUEUE_NAME, type RepairQueueJob } from './repairQueue.js';

/** Runs accepted repair jobs off the API process. One job id is never run twice. */
export function startRepairWorker(services: Services): Worker<RepairQueueJob, void> {
  const connection = createRedisConnection('repair-worker');
  const worker = new Worker<RepairQueueJob, void>(
    REPAIR_QUEUE_NAME,
    (job, token) =>
      processRepairJob(
        job,
        (jobId, overrides) => services.repairOrchestrator.run(jobId, overrides),
        { token, limiter: services.tenants },
      ),
    { connection, concurrency: env.REPAIR_CONCURRENCY },
  );

  worker.on('closed', () => void connection.quit());
  worker.on('completed', (job) => logger.info({ jobId: job.data.jobId }, 'Repair job completed'));
  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.data.jobId, err }, 'Repair job failed');
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    const lastAttempt = err instanceof UnrecoverableError || job.attemptsMade >= attempts;
    if (lastAttempt) void services.repairOrchestrator.sessions.fail(job.data.jobId, err.message);
  });
  worker.on('error', (err) => logger.error({ err }, 'Repair worker error'));

  logger.info({ concurrency: env.REPAIR_CONCURRENCY }, 'Repair worker started');
  return worker;
}
