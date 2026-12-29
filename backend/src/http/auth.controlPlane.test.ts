import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiKey } from '../auth/keys.js';
import { MemoryRateLimiter } from '../auth/rateLimit.js';
import type { WebhookSecret } from '../auth/webhookSignature.js';
import type { Services } from '../services.js';
import { createApp } from './app.js';

const repairWriter: ApiKey = {
  id: 'repair-bot',
  secret: 'repair-bot-secret',
  scopes: ['repair:write'],
};
const incidentReader: ApiKey = {
  id: 'reader',
  secret: 'reader-secret-1',
  scopes: ['incidents:read'],
};
const merger: ApiKey = {
  id: 'merger',
  secret: 'merger-secret-1',
  scopes: ['incidents:merge'],
};
const secrets: WebhookSecret[] = [
  { id: 'github', secret: 'current-webhook-secret' },
  { id: 'github', secret: 'previous-webhook-secret' },
];

function bearer(key: ApiKey): string {
  return `Bearer ${key.id}.${key.secret}`;
}

function services(): Services {
  return {
    incidentStore: {
      create: vi.fn(async (payload: { title: string }) => ({
        id: 'inc-auth',
        title: payload.title,
        status: 'queued',
        source: 'monitoring',
        createdAt: '2026-10-18T00:00:00.000Z',
        updatedAt: '2026-10-18T00:00:00.000Z',
        payload,
      })),
      list: vi.fn(async () => []),
      get: vi.fn(async () => null),
    },
    incidentQueue: { add: vi.fn(async () => ({ id: 'inc-auth' })) },
    eventBus: { publish: vi.fn(async () => ({})), history: vi.fn(async () => []) },
  } as unknown as Services;
}

async function listen(auth: { limit: number }) {
  const server = createServer(
    createApp(services(), {
      keys: [repairWriter, incidentReader, merger],
      webhookSecrets: secrets,
      rateLimiter: new MemoryRateLimiter(auth.limit, 60),
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('control-plane authentication', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  it('rejects missing and insufficient credentials', async () => {
    const server = await listen({ limit: 20 });
    closers.push(server.close);

    const missing = await fetch(`${server.url}/api/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(missing.status).toBe(401);

    const wrongScope = await fetch(`${server.url}/api/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: bearer(incidentReader) },
      body: '{}',
    });
    expect(wrongScope.status).toBe(403);

    const incidents = await fetch(`${server.url}/api/incidents`, {
      headers: { authorization: bearer(repairWriter) },
    });
    expect(incidents.status).toBe(403);

    const merge = await fetch(`${server.url}/api/incidents/inc-1/merge-pr`, {
      method: 'POST',
      headers: { authorization: bearer(incidentReader) },
    });
    expect(merge.status).toBe(403);

    const health = await fetch(`${server.url}/health`);
    expect(health.status).toBe(200);
  });

  it('accepts a scoped key and a stream token', async () => {
    const server = await listen({ limit: 20 });
    closers.push(server.close);

    const repair = await fetch(`${server.url}/api/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: bearer(repairWriter) },
      body: '{}',
    });
    expect(repair.status).toBe(503);

    const listed = await fetch(
      `${server.url}/api/incidents?access_token=${encodeURIComponent(`${incidentReader.id}.${incidentReader.secret}`)}`,
    );
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toEqual([]);

    const merge = await fetch(`${server.url}/api/incidents/inc-1/merge-pr`, {
      method: 'POST',
      headers: { authorization: bearer(merger) },
    });
    expect([404, 409]).toContain(merge.status);
  });

  it('verifies the current and previous webhook secrets', async () => {
    const server = await listen({ limit: 20 });
    closers.push(server.close);
    const body = JSON.stringify({
      error: 'TypeError: total is not a number',
      repository: 'acme/checkout',
      branch: 'main',
    });

    const unsigned = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(unsigned.status).toBe(401);

    const forged = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': sign('forged-webhook-secret', body),
      },
      body,
    });
    expect(forged.status).toBe(401);

    const current = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': sign('current-webhook-secret', body),
      },
      body,
    });
    expect(current.status).toBe(202);

    const previous = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agentmesh-signature': sign('previous-webhook-secret', body),
      },
      body,
    });
    expect(previous.status).toBe(202);
  });

  it('rate limits a key after the configured number of calls', async () => {
    const server = await listen({ limit: 2 });
    closers.push(server.close);
    const call = () =>
      fetch(`${server.url}/api/repair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: bearer(repairWriter) },
        body: '{}',
      });

    expect((await call()).status).toBe(503);
    expect((await call()).status).toBe(503);
    const blocked = await call();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    await expect(blocked.json()).resolves.toEqual({ error: 'Rate limit exceeded' });
  });
});

function sign(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}
