import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { QUEUE_ATTEMPTS, type IncidentJobData } from '../incidentQueue.js';

export const INCIDENT_DLQ_NAME = 'agentmesh-incidents-dlq';

/** Slim incident reference plus why the BullMQ attempts were used up. */
export interface IncidentDeadLetter extends IncidentJobData {
  failedReason: string;
  attemptsMade: number;
  failedAt: string;
}

export type IncidentDlq = Queue<IncidentDeadLetter>;

const ACTIVE_STATES = new Set(['active', 'waiting', 'delayed', 'prioritized']);

export interface DlqJob {
  data: IncidentDeadLetter | IncidentJobData;
  remove(): Promise<void>;
  getState?(): Promise<string>;
}

export interface IncidentJobHandle {
  data: IncidentJobData;
  remove(): Promise<void>;
  getState?(): Promise<string>;
}

export interface ReplayQueues {
  incidentQueue: {
    getJob(id: string): Promise<IncidentJobHandle | undefined>;
    add(name: string, data: IncidentJobData, opts: { jobId: string }): Promise<unknown>;
  };
  incidentDlq: {
    getJob(id: string): Promise<DlqJob | undefined>;
  };
}

export function createIncidentDlq(connection: Redis, options?: { prefix?: string }): IncidentDlq {
  return new Queue<IncidentDeadLetter>(INCIDENT_DLQ_NAME, {
    connection,
    ...(options?.prefix ? { prefix: options.prefix } : {}),
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { age: 60 * 60 * 24 * 7, count: 1_000 },
      removeOnFail: { age: 60 * 60 * 24 * 7 },
    },
  });
}

/** True once BullMQ will not run the job again. */
export function shouldDeadLetter(attemptsMade: number, maxAttempts = QUEUE_ATTEMPTS): boolean {
  return attemptsMade >= maxAttempts;
}

export function deadLetterData(
  job: { data: IncidentJobData; attemptsMade: number },
  err: Error,
  failedAt = new Date().toISOString(),
): IncidentDeadLetter {
  return {
    ...slimJobData(job.data),
    failedReason: err.message,
    attemptsMade: job.attemptsMade,
    failedAt,
  };
}

/**
 * Park a job that used its BullMQ attempts. The healing cursor is not read or cleared.
 */
export async function parkIncidentJob(
  dlq: {
    getJob(id: string): Promise<DlqJob | undefined>;
    add(name: string, data: IncidentDeadLetter, opts: { jobId: string }): Promise<unknown>;
  },
  job: { data: IncidentJobData; attemptsMade: number },
  err: Error,
): Promise<void> {
  const incidentId = job.data.incidentId;
  const existing = await dlq.getJob(incidentId);
  if (existing) await existing.remove();
  await dlq.add('dead-letter', deadLetterData(job, err), { jobId: incidentId });
}

/**
 * Put a failed incident back on the work queue. Cursor history is left untouched
 * so the next attempt resumes at the saved phase.
 */
export async function replayIncidentJob(
  deps: ReplayQueues,
  incidentId: string,
): Promise<IncidentJobData> {
  if (!incidentId.trim()) throw new Error('incidentId is required');
  const dead = await deps.incidentDlq.getJob(incidentId);
  const current = await deps.incidentQueue.getJob(incidentId);
  const source = dead?.data ?? current?.data;
  if (!source || source.incidentId !== incidentId) {
    throw new Error(`No failed incident job to replay: ${incidentId}`);
  }
  if (current) await releaseTerminalJob(current, incidentId);
  const data = slimJobData(source);
  await deps.incidentQueue.add('resolve-incident', data, { jobId: incidentId });
  if (dead) await dead.remove();
  return data;
}

export function slimJobData(data: IncidentJobData): IncidentJobData {
  return {
    incidentId: data.incidentId,
    ...(data.repoUrl ? { repoUrl: data.repoUrl } : {}),
    ...(data.targetBranch ? { targetBranch: data.targetBranch } : {}),
    ...(data.overrides ? { overrides: { ...data.overrides } } : {}),
  };
}

async function releaseTerminalJob(job: IncidentJobHandle, incidentId: string): Promise<void> {
  const state = job.getState ? await job.getState() : 'failed';
  if (ACTIVE_STATES.has(state)) {
    throw new Error(`Incident ${incidentId} is already ${state}`);
  }
  await job.remove();
}
