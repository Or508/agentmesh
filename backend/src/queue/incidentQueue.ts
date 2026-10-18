import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { IncidentPayload } from '../domain/incident.js';

export const INCIDENT_QUEUE_NAME = 'agentmesh-incidents';

export interface IncidentJobData {
  incidentId: string;
  payload: IncidentPayload;
}

export type IncidentQueue = Queue<IncidentJobData>;

export function createIncidentQueue(connection: Redis): IncidentQueue {
  return new Queue<IncidentJobData>(INCIDENT_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 60 * 60 * 24, count: 1_000 },
      removeOnFail: { age: 60 * 60 * 24 * 7 },
    },
  });
}
