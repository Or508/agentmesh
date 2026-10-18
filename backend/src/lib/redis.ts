import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export function createRedisConnection(name: string): Redis {
  const connection = new Redis(env.REDIS_URL, {
    connectionName: `agentmesh:${name}`,
    // Required by BullMQ for blocking commands used by workers.
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });

  connection.on('error', (err) =>
    logger.error({ err, connection: name }, 'Redis connection error'),
  );

  return connection;
}
