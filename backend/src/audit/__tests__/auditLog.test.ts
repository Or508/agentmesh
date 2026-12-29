import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { RedisAuditStore } from '../redisStore.js';
import { AuditLogService, MemoryAuditStore, metadataHash } from '../service.js';

const policy = { maxLen: 2, retentionMs: 1_000 };

describe('audit log', () => {
  it('appends immutable entries and queries a tenant lifecycle', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 100,
      retentionMs: 60_000,
    });
    const base = Date.now();
    const firstAt = new Date(base).toISOString();
    const secondAt = new Date(base + 1_000).toISOString();
    const first = await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'agent',
      action: 'healing.transition',
      metadata: { fromPhase: 'idle', toPhase: 'baseline' },
      timestamp: firstAt,
    });
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'worker',
      action: 'sandbox.executed',
      metadata: { exitCode: 0 },
      timestamp: secondAt,
    });
    await audit.append({
      tenantId: 'other',
      incidentId: 'inc-9',
      actor: 'user',
      action: 'pr.opened',
      metadata: { status: 'opened' },
      timestamp: new Date(base + 2_000).toISOString(),
    });

    const lifecycle = await audit.query('acme', { incidentId: 'inc-1' });
    expect(lifecycle.map((entry) => entry.action)).toEqual([
      'healing.transition',
      'sandbox.executed',
    ]);
    expect(lifecycle[0]).toMatchObject({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'agent',
      timestamp: firstAt,
      metadataHash: metadataHash({ fromPhase: 'idle', toPhase: 'baseline' }),
    });
    expect(lifecycle[0]?.metadataHash).not.toBe(
      metadataHash({ fromPhase: 'idle', toPhase: 'failed' }),
    );
    expect(first.metadataHash).toHaveLength(64);
    await expect(audit.query('other')).resolves.toHaveLength(1);
    await expect(audit.query('acme', { from: secondAt })).resolves.toEqual([
      expect.objectContaining({ action: 'sandbox.executed' }),
    ]);
  });

  it('trims by length and by age', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), policy);
    const now = Date.now();
    await audit.append(entry('old', new Date(now - 5_000).toISOString()));
    await audit.append(entry('kept-1', new Date(now).toISOString()));
    await audit.append(entry('kept-2', new Date(now + 1).toISOString()));
    const rows = await audit.query('acme');
    expect(rows.map((row) => row.action)).toEqual(['kept-1', 'kept-2']);
  });
});

describe('redis audit stream', () => {
  it('round-trips entries on agentmesh:audit:{tenant}', async () => {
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

    const prefix = `agentmesh:audit:test:${randomUUID()}`;
    const store = new RedisAuditStore(redis, prefix);
    const audit = new AuditLogService(store, { maxLen: 2, retentionMs: 60_000 });
    try {
      await audit.append({
        tenantId: 'acme',
        incidentId: 'inc-1',
        actor: 'agent',
        action: 'healing.transition',
        metadata: { step: 1 },
      });
      await audit.append({
        tenantId: 'acme',
        incidentId: 'inc-1',
        actor: 'agent',
        action: 'pr.opened',
        metadata: { step: 2 },
      });
      await audit.append({
        tenantId: 'acme',
        incidentId: 'inc-1',
        actor: 'agent',
        action: 'pr.updated',
        metadata: { step: 3 },
      });
      const rows = await audit.query('acme');
      expect(rows.map((row) => row.action)).toEqual(['pr.opened', 'pr.updated']);
      expect(rows[1]).toMatchObject({
        tenantId: 'acme',
        incidentId: 'inc-1',
        actor: 'agent',
        metadataHash: metadataHash({ step: 3 }),
      });
    } finally {
      await redis.del(store.key('acme'));
      await redis.quit();
    }
  });
});

function entry(action: string, timestamp: string) {
  return {
    tenantId: 'acme',
    incidentId: 'inc-1',
    actor: 'agent' as const,
    action,
    metadata: { action },
    timestamp,
  };
}
