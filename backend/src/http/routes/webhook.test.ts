import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Services } from '../../services.js';
import { createApp } from '../app.js';

function services(overrides?: { create?: () => Promise<unknown> }) {
  const created = vi.fn(
    overrides?.create ??
      (async (payload: { title: string }) => ({
        id: 'inc-webhook',
        title: payload.title,
        status: 'queued',
        source: 'monitoring',
        createdAt: '2026-10-18T00:00:00.000Z',
        updatedAt: '2026-10-18T00:00:00.000Z',
        payload,
      })),
  );
  const publish = vi.fn(async () => ({ id: 'evt', timestamp: '', incidentId: 'inc-webhook' }));
  const add = vi.fn(async () => ({ id: 'inc-webhook' }));
  return {
    created,
    publish,
    add,
    api: {
      incidentStore: { create: created, list: vi.fn(async () => []), get: vi.fn(async () => null) },
      incidentQueue: { add },
      eventBus: { publish, history: vi.fn(async () => []) },
    } as unknown as Services,
  };
}

async function listen(deps: Services) {
  const server = createServer(createApp(deps));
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

describe('POST /api/v1/incidents/webhook', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  it('accepts a generic alert and enqueues the pipeline', async () => {
    const deps = services();
    const server = await listen(deps.api);
    closers.push(server.close);

    const response = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        error: 'TypeError: total is not a number',
        stackTrace: 'at calculateTotal (src/pricing.js:12:5)',
        repository: 'acme/checkout',
        branch: 'main',
        service: 'checkout',
        metadata: { alertId: 'a1' },
      }),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ incidentId: 'inc-webhook', status: 'queued' });
    expect(deps.created).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'monitoring',
        repository: { url: 'acme/checkout', ref: 'main' },
        metadata: expect.objectContaining({
          service: 'checkout',
          alertId: 'a1',
          ingress: 'webhook',
        }),
      }),
    );
    expect(deps.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'incident.created', incidentId: 'inc-webhook' }),
    );
    expect(deps.add).toHaveBeenCalledWith(
      'resolve-incident',
      { incidentId: 'inc-webhook', repoUrl: 'acme/checkout', targetBranch: 'main' },
      { jobId: 'inc-webhook' },
    );
  });

  it('accepts a Sentry issue alert', async () => {
    const deps = services();
    const server = await listen(deps.api);
    closers.push(server.close);

    const response = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'created',
        data: {
          issue: {
            id: '42',
            title: 'TypeError: Cannot read properties of undefined',
            culprit: 'calculateTotal',
            project: { slug: 'checkout' },
          },
        },
      }),
    });

    expect(response.status).toBe(202);
    expect(deps.created).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          ingress: 'sentry',
          sentryIssueId: '42',
          service: 'checkout',
        }),
      }),
    );
  });

  it.each([{}, { error: '   ' }, { action: 'created', data: {} }, []])(
    'returns 400 for invalid payload %j',
    async (body) => {
      const deps = services();
      const server = await listen(deps.api);
      closers.push(server.close);

      const response = await fetch(`${server.url}/api/v1/incidents/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(400);
      expect(deps.add).not.toHaveBeenCalled();
    },
  );

  it('returns 400 for malformed JSON', async () => {
    const deps = services();
    const server = await listen(deps.api);
    closers.push(server.close);

    const response = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Malformed JSON' });
  });

  it('returns 500 when enqueueing fails', async () => {
    const deps = services({
      create: async () => {
        throw new Error('redis down');
      },
    });
    const server = await listen(deps.api);
    closers.push(server.close);

    const response = await fetch(`${server.url}/api/v1/incidents/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'boom' }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Internal Server Error' });
  });
});
