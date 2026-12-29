import { createServer } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateLiveness, probeDisk } from '../probes.js';
import { healthProbeRouter, type HealthRouteDeps } from '../routes.js';

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('health probes', () => {
  it('fails liveness when the event loop or resident memory leaves the threshold', () => {
    const lag = evaluateLiveness(
      { eventLoopLagMs: 1_500, rssBytes: 64 * 1024 * 1024 },
      { maxEventLoopLagMs: 1_000, maxRssBytes: 2_048 * 1024 * 1024 },
    );
    expect(lag.statusCode).toBe(503);
    expect(lag.body.checks.eventLoop.status).toBe('down');
    expect(lag.body.checks.memory.status).toBe('up');

    const memory = evaluateLiveness(
      { eventLoopLagMs: 2, rssBytes: 3_000 * 1024 * 1024 },
      { maxEventLoopLagMs: 1_000, maxRssBytes: 2_048 * 1024 * 1024 },
    );
    expect(memory.statusCode).toBe(503);
    expect(memory.body.status).toBe('unavailable');
    expect(memory.body.checks.memory.status).toBe('down');
  });

  it('returns 503 when Redis is unreachable', async () => {
    const server = await listen({
      redis: {
        async ping() {
          throw new Error('connection dropped');
        },
      },
      executor: {
        async ping() {
          return true;
        },
      },
      backend: 'docker',
      disk: async () => ({ ok: true }),
    });

    const response = await fetch(`${server.url}/readyz`);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: 'unavailable',
      checks: {
        redis: { status: 'down', detail: 'connection dropped' },
        sandbox: { status: 'up', backend: 'docker' },
        disk: { status: 'up' },
      },
    });
  });

  it('returns 503 when the active sandbox ping fails', async () => {
    const server = await listen({
      redis: {
        async ping() {
          return 'PONG';
        },
      },
      executor: {
        async ping() {
          return false;
        },
      },
      backend: 'cloud',
      disk: async () => ({ ok: true }),
    });

    const response = await fetch(`${server.url}/readyz`);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: 'unavailable',
      checks: {
        redis: { status: 'up' },
        sandbox: { status: 'down', backend: 'cloud', detail: 'sandbox ping failed' },
        disk: { status: 'up' },
      },
    });
  });

  it('returns 200 when Redis, the sandbox, and the temp directory are usable', async () => {
    const disk = await probeDisk();
    expect(disk.ok).toBe(true);

    const server = await listen({
      redis: {
        async ping() {
          return 'PONG';
        },
      },
      executor: {
        async ping() {
          return true;
        },
      },
      backend: 'docker',
      sample: async () => ({ eventLoopLagMs: 1, rssBytes: 32 * 1024 * 1024 }),
      thresholds: { maxEventLoopLagMs: 1_000, maxRssBytes: 2_048 * 1024 * 1024 },
    });

    const ready = await fetch(`${server.url}/readyz`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ status: 'ready' });

    const live = await fetch(`${server.url}/healthz`);
    expect(live.status).toBe(200);
    await expect(live.json()).resolves.toMatchObject({
      status: 'ok',
      checks: { eventLoop: { status: 'up' }, memory: { status: 'up' } },
    });
  });

  it('returns 503 from liveness when the injected sample is outside the threshold', async () => {
    const server = await listen({
      redis: {
        async ping() {
          return 'PONG';
        },
      },
      executor: {
        async ping() {
          return true;
        },
      },
      backend: 'mock',
      sample: async () => ({ eventLoopLagMs: 5_000, rssBytes: 1024 }),
      thresholds: { maxEventLoopLagMs: 1_000, maxRssBytes: 2_048 * 1024 * 1024 },
    });
    const live = await fetch(`${server.url}/healthz`);
    expect(live.status).toBe(503);
    await expect(live.json()).resolves.toMatchObject({
      status: 'unavailable',
      checks: { eventLoop: { status: 'down' } },
    });
  });
});

async function listen(deps: HealthRouteDeps) {
  const app = express();
  app.use(healthProbeRouter(deps));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  closers.push(close);
  return { url: `http://127.0.0.1:${address.port}` };
}
