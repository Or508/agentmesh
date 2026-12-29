import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { DelayedError } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IncidentPayload } from '../../domain/incident.js';
import { enqueueIncident } from '../../incidents/enqueue.js';
import { completeStructured } from '../../llm/structured.js';
import type { LlmClient } from '../../llm/types.js';
import { processIncidentJob } from '../../queue/processIncidentJob.js';
import { RateLimitExceededError } from '../errors.js';
import { createMemoryTenantRateLimiter, TenantRateLimiter } from '../limiter.js';
import { installModelCallLimiter } from '../modelGate.js';
import { RedisQuotaStore } from '../store.js';
import { repoOwner, resolveTenantId } from '../tenant.js';

const quotas = {
  maxConcurrentIncidents: 1,
  maxModelCallsPerMinute: 2,
  leaseMs: 1_000,
  ingestionDelayMs: 5_000,
};

describe('tenant identity', () => {
  it('uses an explicit tenant, otherwise the repository owner', () => {
    expect(repoOwner('https://github.com/acme/checkout.git')).toBe('acme');
    expect(repoOwner('acme/checkout')).toBe('acme');
    expect(resolveTenantId({ tenantId: 'team-a', repoUrl: 'acme/checkout' })).toBe('team-a');
    expect(resolveTenantId({ repoUrl: 'https://github.com/acme/checkout' })).toBe('acme');
    expect(resolveTenantId({})).toBe('anonymous');
  });
});

describe('tenant rate limits', () => {
  afterEach(() => {
    installModelCallLimiter(undefined);
  });

  it('throttles model calls and concurrency per tenant and lets the window slide', async () => {
    let now = 10_000;
    const limiter = createMemoryTenantRateLimiter(quotas, () => now);

    await limiter.consumeModelCall('acme');
    await limiter.consumeModelCall('acme');
    const blocked = await limiter.consumeModelCall('acme').catch((err: unknown) => err);
    expect(blocked).toBeInstanceOf(RateLimitExceededError);
    expect(blocked).toMatchObject({ tenantId: 'acme', kind: 'model_calls' });
    expect((blocked as RateLimitExceededError).retryAfterMs).toBeGreaterThan(0);
    await limiter.consumeModelCall('other');

    now += 60_000;
    await limiter.consumeModelCall('acme');

    const release = await limiter.acquireIncident('acme', 'inc-1');
    const concurrency = await limiter.acquireIncident('acme', 'inc-2').catch((err: unknown) => err);
    expect(concurrency).toMatchObject({ kind: 'concurrency', tenantId: 'acme' });
    await limiter.acquireIncident('other', 'inc-9');
    await release();
    await limiter.acquireIncident('acme', 'inc-2');
  });

  it('drops an expired concurrency lease without an explicit release', async () => {
    let now = 0;
    const limiter = createMemoryTenantRateLimiter(quotas, () => now);
    await limiter.acquireIncident('acme', 'inc-1');
    now = 1_000;
    await limiter.acquireIncident('acme', 'inc-2');
  });

  it('delays a BullMQ job instead of failing it when the tenant is at capacity', async () => {
    const limiter = createMemoryTenantRateLimiter(quotas);
    await limiter.acquireIncident('acme', 'held');
    const run = vi.fn();
    const moveToDelayed = vi.fn(async (_timestamp: number, _token?: string) => undefined);
    const job = {
      data: { incidentId: 'inc-2', repoUrl: 'acme/checkout' },
      updateProgress: vi.fn(async () => undefined),
      moveToDelayed,
    };

    await expect(processIncidentJob(job, run, { limiter, token: 'lock-1' })).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(run).not.toHaveBeenCalled();
    expect(job.updateProgress).not.toHaveBeenCalled();
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    const retryAt = moveToDelayed.mock.calls[0]?.[0];
    expect(retryAt).toBeGreaterThan(Date.now());
    expect(moveToDelayed.mock.calls[0]?.[1]).toBe('lock-1');
  });

  it('delays when a model call inside the job exceeds the tenant window', async () => {
    const limiter = createMemoryTenantRateLimiter({
      ...quotas,
      maxConcurrentIncidents: 4,
      maxModelCallsPerMinute: 1,
    });
    installModelCallLimiter((tenantId) => limiter.consumeModelCall(tenantId));
    const llm: LlmClient = {
      provider: 'openai',
      model: 'test',
      completeJson: vi.fn(async () => '{"ok":true}'),
    };
    const schema = z.object({ ok: z.boolean() });
    const moveToDelayed = vi.fn(async (_timestamp: number, _token?: string) => undefined);
    const job = {
      data: { incidentId: 'inc-3', repoUrl: 'https://github.com/acme/checkout' },
      updateProgress: vi.fn(async () => undefined),
      moveToDelayed,
    };

    await processIncidentJob(
      job,
      async () => {
        await completeStructured(llm, schema, { system: 's', user: 'u' });
        return { incidentId: 'inc-3', status: 'resolved', attempts: 1, phase: 'resolved' };
      },
      { limiter, token: 'lock-2' },
    );

    await expect(
      processIncidentJob(
        job,
        async () => {
          await completeStructured(llm, schema, { system: 's', user: 'u' });
          return { incidentId: 'inc-3', status: 'resolved', attempts: 1, phase: 'resolved' };
        },
        { limiter, token: 'lock-2' },
      ),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(llm.completeJson).toHaveBeenCalledTimes(1);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it('delays ingestion when the tenant already holds every concurrency slot', async () => {
    const limiter = createMemoryTenantRateLimiter(quotas);
    await limiter.acquireIncident('acme', 'busy');
    const options: Array<{ delay?: number; jobId?: string } | undefined> = [];
    const payload: IncidentPayload = {
      title: 'lag',
      source: 'manual',
      logs: '',
      failingTests: [],
      metadata: {},
      repository: { url: 'acme/checkout', ref: 'main' },
    };

    await enqueueIncident(
      {
        incidentStore: {
          async create(body: IncidentPayload) {
            return {
              id: 'inc-queued',
              title: body.title,
              source: body.source,
              status: 'queued' as const,
              createdAt: '2026-10-29T00:00:00.000Z',
              updatedAt: '2026-10-29T00:00:00.000Z',
              payload: body,
            };
          },
        },
        eventBus: { async publish() {} },
        incidentQueue: {
          async add(_name: string, _data: unknown, opts?: { delay?: number; jobId?: string }) {
            options.push(opts);
          },
        },
        tenants: limiter,
      } as unknown as Parameters<typeof enqueueIncident>[0],
      payload,
    );

    expect(options[0]).toMatchObject({ jobId: 'inc-queued', delay: 5_000 });
  });
});

describe('redis tenant window', () => {
  it('shares concurrency and model-call limits across limiter instances', async () => {
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 1,
      connectTimeout: 1_000,
      lazyConnect: true,
    });
    try {
      await redis.connect();
      await redis.ping();
    } catch {
      redis.disconnect();
      return;
    }

    const prefix = `agentmesh:tenant:test:${randomUUID()}`;
    const store = new RedisQuotaStore(redis, prefix);
    const first = new TenantRateLimiter(store, quotas);
    const second = new TenantRateLimiter(store, quotas);
    try {
      await first.consumeModelCall('acme');
      await first.consumeModelCall('acme');
      await expect(second.consumeModelCall('acme')).rejects.toMatchObject({
        name: 'RateLimitExceededError',
        kind: 'model_calls',
      });
      const release = await first.acquireIncident('acme', 'inc-1');
      await expect(second.acquireIncident('acme', 'inc-2')).rejects.toMatchObject({
        kind: 'concurrency',
      });
      await release();
      await second.acquireIncident('acme', 'inc-2');
    } finally {
      await redis.del(
        store.key('acme', 'models'),
        store.key('acme', 'active'),
        store.key('other', 'models'),
      );
      await redis.quit();
    }
  });
});
