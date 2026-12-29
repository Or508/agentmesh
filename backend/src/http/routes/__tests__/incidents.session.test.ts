import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxPoolManager } from '../../../sandbox/pool/SandboxPoolManager.js';
import type { SessionInspection } from '../../../sandbox/pool/types.js';
import { MemorySessionEngine } from '../../../sandbox/session/memorySession.js';
import type { Services } from '../../../services.js';
import { createApp } from '../../app.js';

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function listen(pool: {
  inspectSession?: (jobId: string) => SessionInspection | null;
  evictSession?: (jobId: string) => Promise<{ sessionId: string } | null>;
}) {
  const server = createServer(
    createApp({
      pool,
    } as unknown as Services),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  closers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  );
  return `http://127.0.0.1:${address.port}`;
}

describe('GET /api/v1/incidents/:id/session', () => {
  it('returns the leased session', async () => {
    const pool = new SandboxPoolManager({
      minIdle: 1,
      maxIdle: 1,
      enableReaper: false,
      create: () => new MemorySessionEngine().start(),
    });
    closers.push(() => pool.close());
    await pool.start();
    await pool.acquire('inc-1');
    const url = await listen(pool);

    const response = await fetch(`${url}/api/v1/incidents/inc-1/session`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as SessionInspection;
    expect(body.jobId).toBe('inc-1');
    expect(body.status).toBe('active');
    expect(body.inactiveSeconds).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(body.inactiveSeconds)).toBe(true);
    expect(body.ttlSeconds).toBe(135);
  });

  it('returns inactive when the incident has no lease', async () => {
    const inspectSession = vi.fn(() => null);
    const url = await listen({ inspectSession });

    const response = await fetch(`${url}/api/v1/incidents/inc-missing/session`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ active: false });
    expect(inspectSession).toHaveBeenCalledWith('inc-missing');
  });
});

describe('POST /api/v1/incidents/:id/session/evict', () => {
  it('evicts an active lease and asks the pool to replace it', async () => {
    const engine = new MemorySessionEngine();
    const pool = new SandboxPoolManager({
      minIdle: 1,
      maxIdle: 1,
      enableReaper: false,
      create: () => engine.start(),
    });
    closers.push(() => pool.close());
    await pool.start();
    await pool.acquire('inc-1');
    const leased = pool.inspectSession('inc-1');
    const url = await listen(pool);

    const response = await fetch(`${url}/api/v1/incidents/inc-1/session/evict`, { method: 'POST' });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      evicted: true,
      sessionId: leased?.sessionId,
    });
    await pool.settled();
    expect(engine.destroyed).toBe(1);
    expect(engine.starts).toBe(2);
    expect(engine.resets).toBe(0);
    expect(pool.activeCount()).toBe(0);
    expect(pool.idleCount()).toBe(1);
  });

  it('returns 404 when the incident has no lease', async () => {
    const engine = new MemorySessionEngine();
    const pool = new SandboxPoolManager({
      minIdle: 1,
      maxIdle: 1,
      enableReaper: false,
      create: () => engine.start(),
    });
    closers.push(() => pool.close());
    await pool.start();
    const url = await listen(pool);

    const response = await fetch(`${url}/api/v1/incidents/inc-missing/session/evict`, {
      method: 'POST',
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      evicted: false,
      message: 'No active session',
    });
    expect(engine.destroyed).toBe(0);
    expect(engine.starts).toBe(1);
  });
});
