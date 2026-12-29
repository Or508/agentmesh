import { DelayedError, UnrecoverableError } from 'bullmq';
import type { IncidentOutcome } from '../agents/orchestrator.js';
import { InfraFailureError } from '../lib/errors.js';
import { RateLimitExceededError } from '../ratelimit/errors.js';
import { delayForRateLimit, isDelayable, runWithTenantLimits } from '../ratelimit/guard.js';
import type { TenantRateLimiter } from '../ratelimit/limiter.js';
import { resolveTenantId } from '../ratelimit/tenant.js';
import type { IncidentJobData } from './incidentQueue.js';

export interface IncidentQueueJob {
  data: IncidentJobData;
  updateProgress(progress: number): Promise<void>;
}

export interface IncidentJobOptions {
  token?: string;
  limiter?: TenantRateLimiter;
}

/**
 * Completes the BullMQ job when the healing loop ends resolved or exhausted.
 * An infrastructure failure is rethrown as {@link InfraFailureError} so BullMQ
 * applies exponential backoff. A tenant rate limit delays the job instead of
 * failing it. Other errors, including unrecoverable configuration, propagate.
 */
export async function processIncidentJob<TJob extends IncidentQueueJob>(
  job: TJob,
  run: (job: TJob) => Promise<IncidentOutcome>,
  options?: IncidentJobOptions,
): Promise<IncidentOutcome> {
  try {
    const outcome = options?.limiter
      ? await runWithTenantLimits({
          limiter: options.limiter,
          tenantId: resolveTenantId({ repoUrl: job.data.repoUrl }),
          incidentId: job.data.incidentId,
          job,
          ...(options.token !== undefined ? { token: options.token } : {}),
          run: () => run(job),
        })
      : await run(job);
    if (outcome.phase === 'resolved' || outcome.phase === 'exhausted') {
      await job.updateProgress(100);
      return outcome;
    }
    throw new InfraFailureError(`Incident ${job.data.incidentId} did not settle`);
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
