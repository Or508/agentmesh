import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { QUEUE_ATTEMPTS, QUEUE_BACKOFF_MS } from './incidentQueue.js';

export const REPAIR_QUEUE_NAME = 'agentmesh-repairs';

/** Per-job knobs. Workspace files and the healing cursor stay out of the queue. */
export interface RepairRuntimeOverrides {
  maxIterations?: number;
  timeoutMs?: number;
}

export interface RepairQueueJob {
  jobId: string;
  repoUrl?: string;
  targetBranch?: string;
  overrides?: RepairRuntimeOverrides;
}

export type RepairQueue = Queue<RepairQueueJob>;

/** Cursor id plus runtime overrides. The workspace itself stays in the repair session. */
export function repairJobData(
  jobId: string,
  submission: { maxIterations?: number; timeoutMs?: number },
  reference?: { repoUrl?: string; targetBranch?: string },
): RepairQueueJob {
  const overrides: RepairRuntimeOverrides = {};
  if (submission.maxIterations !== undefined) overrides.maxIterations = submission.maxIterations;
  if (submission.timeoutMs !== undefined) overrides.timeoutMs = submission.timeoutMs;
  return {
    jobId,
    ...(reference?.repoUrl ? { repoUrl: reference.repoUrl } : {}),
    ...(reference?.targetBranch ? { targetBranch: reference.targetBranch } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

export function createRepairQueue(connection: Redis): RepairQueue {
  return new Queue<RepairQueueJob>(REPAIR_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      // Patch retries stay inside the healing loop. These attempts fire only
      // when the worker throws InfraFailureError or a crash. A resolved or
      // exhausted repair returns, and the job completes.
      attempts: QUEUE_ATTEMPTS,
      backoff: { type: 'exponential', delay: QUEUE_BACKOFF_MS },
      removeOnComplete: { age: 60 * 60, count: 1_000 },
      removeOnFail: { age: 60 * 60 * 24 },
    },
  });
}
