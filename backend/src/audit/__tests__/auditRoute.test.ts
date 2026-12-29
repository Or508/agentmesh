import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiKey } from '../../auth/keys.js';
import { env } from '../../config/env.js';
import { createApp } from '../../http/app.js';
import { createMemoryTenantRateLimiter } from '../../ratelimit/limiter.js';
import type { Services } from '../../services.js';
import {
  recordHealingTransition,
  recordLlmTokens,
  resetTelemetry,
} from '../../telemetry/record.js';
import { AuditLogService, MemoryAuditStore } from '../service.js';

const reader: ApiKey = {
  id: 'reader',
  secret: 'reader-secret-1',
  scopes: ['incidents:read'],
};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  resetTelemetry();
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('audit and telemetry routes', () => {
  it('returns a tenant audit page and rejects invalid query parameters', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 100,
      retentionMs: 60_000,
    });
    const base = Date.now();
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'agent',
      action: 'healing.transition',
      metadata: { fromPhase: 'idle', toPhase: 'baseline', action: 'start' },
      timestamp: new Date(base).toISOString(),
    });
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-2',
      actor: 'worker',
      action: 'sandbox.executed',
      metadata: { backend: 'docker', exitCode: 0 },
      timestamp: new Date(base + 1_000).toISOString(),
    });
    const server = await listen(audit);

    const page = await fetch(`${server.url}/api/v1/audit/acme?incidentId=inc-1&limit=10`);
    expect(page.status).toBe(200);
    const body = (await page.json()) as {
      tenantId: string;
      entries: Array<{ incidentId: string; metadataHash: string; metadata: { action: string } }>;
    };
    expect(body.tenantId).toBe('acme');
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      incidentId: 'inc-1',
      actor: 'agent',
      action: 'healing.transition',
      metadata: { action: 'start' },
    });
    expect(body.entries[0]?.metadataHash).toHaveLength(64);

    const older = await fetch(
      `${server.url}/api/v1/audit/acme?toTimestamp=${encodeURIComponent(new Date(base).toISOString())}`,
    );
    expect(older.status).toBe(200);
    await expect(older.json()).resolves.toMatchObject({
      entries: [{ incidentId: 'inc-1' }],
    });

    expect((await fetch(`${server.url}/api/v1/audit/not a tenant`)).status).toBe(400);
    expect((await fetch(`${server.url}/api/v1/audit/acme?limit=0`)).status).toBe(400);
    expect((await fetch(`${server.url}/api/v1/audit/acme?fromTimestamp=yesterday`)).status).toBe(
      400,
    );
  });

  it('requires incidents:read when API keys are enforced', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 10,
      retentionMs: 60_000,
    });
    const server = await listen(audit, true);
    const missing = await fetch(`${server.url}/api/v1/audit/acme`);
    expect(missing.status).toBe(401);
    const allowed = await fetch(`${server.url}/api/v1/audit/acme`, {
      headers: { authorization: `Bearer ${reader.id}.${reader.secret}` },
    });
    expect(allowed.status).toBe(200);
  });

  it('summarizes quota, token spend, healing rate, and the active backend', async () => {
    const tenants = createMemoryTenantRateLimiter({
      maxConcurrentIncidents: 2,
      maxModelCallsPerMinute: 5,
    });
    await tenants.acquireIncident('acme', 'inc-1');
    await recordHealingTransition({
      tenantId: 'acme',
      incidentId: 'inc-1',
      fromPhase: 'idle',
      toPhase: 'baseline',
      action: 'start',
      now: 1_000,
    });
    await recordHealingTransition({
      tenantId: 'acme',
      incidentId: 'inc-1',
      fromPhase: 'verifying',
      toPhase: 'resolved',
      action: 'tests_passed',
      now: 2_000,
    });
    await recordHealingTransition({
      tenantId: 'other',
      incidentId: 'inc-9',
      fromPhase: 'proposing',
      toPhase: 'exhausted',
      action: 'tests_failed',
      now: 3_000,
    });
    recordLlmTokens({ tenantId: 'acme', model: 'gpt-test', promptTokens: 4, completionTokens: 2 });

    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 10,
      retentionMs: 60_000,
    });
    const server = await listen(audit, false, tenants);
    const response = await fetch(`${server.url}/api/v1/telemetry/summary?tenantId=acme`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      backend: env.SANDBOX_BACKEND,
      quota: {
        tenantId: 'acme',
        maxConcurrentIncidents: 2,
        maxModelCallsPerMinute: 5,
        activeIncidents: 1,
      },
      tokens: { prompt: 4, completion: 2, total: 6 },
      healing: { resolved: 1, exhausted: 1, failed: 0, successRate: 0.5 },
    });
  });
});

async function listen(
  audit: AuditLogService,
  enforce = false,
  tenants = createMemoryTenantRateLimiter({
    maxConcurrentIncidents: 4,
    maxModelCallsPerMinute: 10,
  }),
) {
  const server = createServer(
    createApp(
      {
        audit,
        tenants,
        incidentStore: {},
        incidentQueue: {},
        eventBus: { publish: async () => undefined, history: async () => [] },
        executor: {
          async ping() {
            return true;
          },
        },
      } as unknown as Services,
      enforce ? { keys: [reader] } : undefined,
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  closers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  return { url: `http://127.0.0.1:${address.port}` };
}
