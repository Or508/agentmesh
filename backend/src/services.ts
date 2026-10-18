import type { Redis } from 'ioredis';
import { EventBus } from './events/eventBus.js';
import { IncidentStore } from './incidents/incidentStore.js';
import { createRedisConnection } from './lib/redis.js';
import { createIncidentQueue, type IncidentQueue } from './queue/incidentQueue.js';
import { SandboxRunner } from './sandbox/sandboxRunner.js';

export interface Services {
  redis: Redis;
  eventBus: EventBus;
  incidentStore: IncidentStore;
  incidentQueue: IncidentQueue;
  sandbox: SandboxRunner;
  close(): Promise<void>;
}

export function createServices(): Services {
  const redis = createRedisConnection('main');
  const incidentQueue = createIncidentQueue(redis);

  return {
    redis,
    eventBus: new EventBus(redis, () => createRedisConnection('event-subscriber')),
    incidentStore: new IncidentStore(redis),
    incidentQueue,
    sandbox: new SandboxRunner(),
    async close() {
      await incidentQueue.close();
      await redis.quit();
    },
  };
}
