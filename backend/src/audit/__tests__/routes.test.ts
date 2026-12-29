import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiKey } from '../../auth/keys.js';
import { createApp } from '../../http/app.js';
import { createMemoryTenantRateLimiter } from '../../ratelimit/limiter.js';
import type { Services } from '../../services.js';
import { AuditLogService, MemoryAuditStore, type AuditRecord } from '../service.js';

const reader: ApiKey = {
  id: 'reader',
  secret: 'reader-secret-1',
  scopes: ['incidents:read'],
};

const auditor: ApiKey = {
  id: 'auditor',
  secret: 'auditor-secret-1',
  scopes: ['audit:read'],
};

const repairOnly: ApiKey = {
  id: 'repair',
  secret: 'repair-secret-1',
  scopes: ['repair:read'],
};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('GET /api/v1/audit/:tenantId', () => {
  it('returns 200 with events and count for the requested tenant', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 100,
      retentionMs: 60_000,
    });
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'agent',
      action: 'healing.transition',
      metadata: { action: 'start' },
    });
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-2',
      actor: 'worker',
      action: 'sandbox.executed',
    });
    await audit.append({
      tenantId: 'other',
      incidentId: 'inc-9',
      actor: 'user',
      action: 'incident.opened',
    });
    const server = await listen(audit);

    const response = await fetch(`${server.url}/api/v1/audit/acme`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      tenantId: string;
      events: AuditRecord[];
      count: number;
    };
    expect(body.tenantId).toBe('acme');
    expect(body.count).toBe(2);
    expect(body.events).toHaveLength(body.count);
    expect(body.events.map((event) => event.tenantId)).toEqual(['acme', 'acme']);
    expect(body.events.map((event) => event.incidentId)).toEqual(['inc-1', 'inc-2']);
  });

  it('passes incidentId through to AuditLogService.query', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 100,
      retentionMs: 60_000,
    });
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'agent',
      action: 'healing.transition',
    });
    await audit.append({
      tenantId: 'acme',
      incidentId: 'inc-2',
      actor: 'worker',
      action: 'sandbox.executed',
    });
    const query = vi.spyOn(audit, 'query');
    const server = await listen(audit);

    const response = await fetch(`${server.url}/api/v1/audit/acme?incidentId=inc-1&limit=10`);
    expect(response.status).toBe(200);
    expect(query).toHaveBeenCalledWith('acme', { limit: 10, incidentId: 'inc-1' });
    const body = (await response.json()) as { events: AuditRecord[]; count: number };
    expect(body.count).toBe(1);
    expect(body.events[0]).toMatchObject({ tenantId: 'acme', incidentId: 'inc-1' });
  });

  it('rejects a caller that has neither audit:read nor incidents:read', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 10,
      retentionMs: 60_000,
    });
    const server = await listen(audit, [reader, auditor, repairOnly]);

    const missing = await fetch(`${server.url}/api/v1/audit/acme`);
    expect(missing.status).toBe(401);

    const wrongScope = await fetch(`${server.url}/api/v1/audit/acme`, {
      headers: { authorization: `Bearer ${repairOnly.id}.${repairOnly.secret}` },
    });
    expect(wrongScope.status).toBe(403);

    const byAudit = await fetch(`${server.url}/api/v1/audit/acme`, {
      headers: { authorization: `Bearer ${auditor.id}.${auditor.secret}` },
    });
    expect(byAudit.status).toBe(200);

    const byIncidents = await fetch(`${server.url}/api/v1/audit/acme`, {
      headers: { authorization: `Bearer ${reader.id}.${reader.secret}` },
    });
    expect(byIncidents.status).toBe(200);
  });
});

async function listen(audit: AuditLogService, keys?: readonly ApiKey[]) {
  const server = createServer(
    createApp(
      {
        audit,
        tenants: createMemoryTenantRateLimiter({
          maxConcurrentIncidents: 4,
          maxModelCallsPerMinute: 10,
        }),
        incidentStore: {},
        incidentQueue: {},
        eventBus: { publish: async () => undefined, history: async () => [] },
        executor: {
          async ping() {
            return true;
          },
        },
      } as unknown as Services,
      keys ? { keys } : undefined,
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
