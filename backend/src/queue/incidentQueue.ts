import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Incident } from '../domain/incident.js';

export const INCIDENT_QUEUE_NAME = 'agentmesh-incidents';

/** BullMQ attempts reserved for infrastructure failures. Patch retries stay in the healing loop. */
export const QUEUE_ATTEMPTS = 3;
export const QUEUE_BACKOFF_MS = 5_000;

/** Knobs a caller may set per job. The incident body and cursor are not copied onto the job. */
export interface IncidentRuntimeOverrides {
  maxPatchRetries?: number;
  timeoutMs?: number;
}

/**
 * The incident body, cursor, and logs live in the incident store and the
 * healing-cursor hash. The job carries only the references a worker needs.
 */
export interface IncidentJobData {
  incidentId: string;
  repoUrl?: string;
  targetBranch?: string;
  overrides?: IncidentRuntimeOverrides;
}

export type IncidentQueue = Queue<IncidentJobData>;

/** References copied onto the queue. Logs, screenshots, and the cursor are omitted. */
export function incidentJobData(
  incident: Pick<Incident, 'id' | 'payload'>,
  overrides?: IncidentRuntimeOverrides,
): IncidentJobData {
  const repository = incident.payload.repository;
  return {
    incidentId: incident.id,
    ...(repository?.url ? { repoUrl: repository.url } : {}),
    ...(repository?.ref ? { targetBranch: repository.ref } : {}),
    ...(overrides ? { overrides } : {}),
  };
}

export function createIncidentQueue(
  connection: Redis,
  options?: { prefix?: string },
): IncidentQueue {
  return new Queue<IncidentJobData>(INCIDENT_QUEUE_NAME, {
    connection,
    ...(options?.prefix ? { prefix: options.prefix } : {}),
    defaultJobOptions: {
      // Patch and model retries stay inside the healing loop. These attempts
      // fire only when the worker throws InfraFailureError or a crash.
      // A resolved or exhausted loop returns, and the job completes.
      attempts: QUEUE_ATTEMPTS,
      backoff: { type: 'exponential', delay: QUEUE_BACKOFF_MS },
      removeOnComplete: { age: 60 * 60 * 24, count: 1_000 },
      removeOnFail: { age: 60 * 60 * 24 * 7 },
    },
  });
}
