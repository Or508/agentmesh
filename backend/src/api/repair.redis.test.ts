import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { RedisRepairSessionStore } from './repair.redis.js';
import { REPAIR_ADMISSION_LIMIT } from './repair.session.js';

const closers: Redis[] = [];

afterEach(async () => {
  await Promise.all(
    closers.splice(0).map((connection) => connection.quit().catch(() => connection.disconnect())),
  );
});

async function open(): Promise<Redis | undefined> {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: 1,
    connectTimeout: 1_000,
    lazyConnect: true,
  });
  try {
    await redis.connect();
    await redis.ping();
    return redis;
  } catch {
    redis.disconnect();
    return undefined;
  }
}

async function removePrefix(redis: Redis, prefix: string): Promise<void> {
  const keys = await redis.keys(`${prefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2_000) throw new Error('timed out waiting for a repair event');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('Redis repair sessions', () => {
  it('shares a job and live events across stores', async () => {
    const publisher = await open();
    if (!publisher) return;
    closers.push(publisher);
    const prefix = `agentmesh:repair:test:${randomUUID()}`;
    const leftSub = publisher.duplicate();
    const rightSub = publisher.duplicate();
    closers.push(leftSub, rightSub);
    const left = new RedisRepairSessionStore(publisher, leftSub, prefix);
    const right = new RedisRepairSessionStore(publisher, rightSub, prefix);
    try {
      const job = await left.create({ command: 'npm test', maxIterations: 1, fileCount: 1 });
      await left.saveSubmission(job.id, {
        command: 'npm test',
        files: [{ path: 'src/ok.js', content: 'ok' }],
        maxIterations: 1,
      });
      const seen: string[] = [];
      await right.subscribe(job.id, (event) => seen.push(event.type));
      await left.publish(job.id, { type: 'sandbox:executing', iteration: 0, command: 'npm test' });
      await waitFor(() => seen.includes('sandbox:executing'));

      const loaded = await right.load(job.id);
      expect(loaded?.job.command).toBe('npm test');
      expect(loaded?.events.map((event) => event.type)).toEqual(['sandbox:executing']);
      expect((await right.submission(job.id))?.files[0]?.path).toBe('src/ok.js');

      await left.fail(job.id, 'stopped');
      await waitFor(() => seen.includes('job:completed'));
      expect((await right.load(job.id))?.job.status).toBe('FAILED');
      expect(await publisher.sismember(`${prefix}:active`, job.id)).toBe(0);
    } finally {
      await removePrefix(publisher, prefix);
    }
  });

  it('rejects admission once the global cap is reached', async () => {
    const publisher = await open();
    if (!publisher) return;
    closers.push(publisher);
    const prefix = `agentmesh:repair:test:${randomUUID()}`;
    const subscriber = publisher.duplicate();
    closers.push(subscriber);
    const store = new RedisRepairSessionStore(publisher, subscriber, prefix);
    try {
      for (let index = 0; index < REPAIR_ADMISSION_LIMIT; index += 1) {
        await store.create({ command: 'npm test', maxIterations: 1, fileCount: 0 });
      }
      await expect(
        store.create({ command: 'npm test', maxIterations: 1, fileCount: 0 }),
      ).rejects.toMatchObject({ status: 429 });
    } finally {
      await removePrefix(publisher, prefix);
    }
  });
});
