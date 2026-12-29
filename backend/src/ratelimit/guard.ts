import { DelayedError } from 'bullmq';
import { RateLimitExceededError } from './errors.js';
import type { TenantRateLimiter } from './limiter.js';
import { incidentStorage, tenantStorage } from './modelGate.js';

export interface DelayableJob {
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

/**
 * Moves the active job out of the worker without failing it.
 * BullMQ treats {@link DelayedError} as a transfer, not a crash.
 */
export async function delayForRateLimit(
  job: DelayableJob,
  error: RateLimitExceededError,
  token?: string,
): Promise<never> {
  await job.moveToDelayed(Date.now() + Math.max(1, error.retryAfterMs), token);
  throw new DelayedError(error.message);
}

export function isDelayable(job: object): job is DelayableJob {
  return typeof (job as DelayableJob).moveToDelayed === 'function';
}

/**
 * Takes a concurrency slot for the job, then runs it under the tenant
 * so model calls share the same quota. An exceeded limit delays the job.
 */
export async function runWithTenantLimits<T>(options: {
  limiter: TenantRateLimiter;
  tenantId: string;
  incidentId: string;
  job?: object;
  token?: string;
  run: () => Promise<T>;
}): Promise<T> {
  let release: (() => Promise<void>) | undefined;
  try {
    release = await options.limiter.acquireIncident(options.tenantId, options.incidentId);
    return await tenantStorage.run(options.tenantId, () =>
      incidentStorage.run(options.incidentId, options.run),
    );
  } catch (err) {
    if (err instanceof RateLimitExceededError && options.job && isDelayable(options.job)) {
      await release?.();
      release = undefined;
      return delayForRateLimit(options.job, err, options.token);
    }
    throw err;
  } finally {
    if (release) await release();
  }
}
