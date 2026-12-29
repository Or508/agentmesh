import { DelayedError, UnrecoverableError } from 'bullmq';
import { InfraFailureError } from '../lib/errors.js';
import { RateLimitExceededError } from '../ratelimit/errors.js';
import { delayForRateLimit, isDelayable, runWithTenantLimits } from '../ratelimit/guard.js';
import type { TenantRateLimiter } from '../ratelimit/limiter.js';
import { resolveTenantId } from '../ratelimit/tenant.js';
import type { RepairQueueJob, RepairRuntimeOverrides } from './repairQueue.js';

export interface RepairQueueMessage {
  data: RepairQueueJob;
  updateProgress(progress: number): Promise<void>;
}

export interface RepairJobOptions {
  token?: string;
  limiter?: TenantRateLimiter;
}

/**
 * A repair that returns has finished resolved or exhausted and completes the
 * BullMQ job. Infrastructure failures are rethrown as {@link InfraFailureError}.
 * A tenant rate limit delays the job instead of failing the worker.
 */
export async function processRepairJob(
  job: RepairQueueMessage,
  run: (jobId: string, overrides?: RepairRuntimeOverrides) => Promise<void>,
  options?: RepairJobOptions,
): Promise<void> {
  try {
    if (options?.limiter) {
      await runWithTenantLimits({
        limiter: options.limiter,
        tenantId: resolveTenantId({ repoUrl: job.data.repoUrl }),
        incidentId: job.data.jobId,
        job,
        ...(options.token !== undefined ? { token: options.token } : {}),
        run: () => run(job.data.jobId, job.data.overrides),
      });
    } else {
      await run(job.data.jobId, job.data.overrides);
    }
    await job.updateProgress(100);
  } catch (err) {
    if (err instanceof DelayedError) throw err;
    if (err instanceof RateLimitExceededError && isDelayable(job)) {
      return delayForRateLimit(job, err, options?.token);
    }
    if (err instanceof UnrecoverableError) throw err;
    if (err instanceof InfraFailureError) throw new InfraFailureError(err.message);
    throw err;
  }
}
