import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { leaseJob } from './lease.js';
import { MemorySessionEngine } from './memorySession.js';
import { reapOrphanedWorkspaces, sessionWorkspacePrefix } from '../pool/reaper.js';
import { SandboxPoolManager } from '../pool/SandboxPoolManager.js';
import type { SandboxRunnerClient } from '../runner/client.js';
import type { ExecutionOptions } from '../types.js';
import { RemoteLiveSession } from './remoteSession.js';
import { blankResult } from './types.js';

describe('sandbox sessions', () => {
  it('keeps the workspace of a live session out of the orphan sweep', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentmesh-reaper-'));
    try {
      const live = `${sessionWorkspacePrefix()}abc`;
      await mkdir(join(root, live));
      await mkdir(join(root, 'agentmesh-sandbox-1-stale'));
      expect(await reapOrphanedWorkspaces(0, root)).toBe(1);
      expect(await readdir(root)).toEqual([live]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('streams only the output of its own remote session', async () => {
    const client = {
      async execSession(sessionId: string, _command: string[], options?: ExecutionOptions) {
        options?.onChunk?.({ stream: 'stdout', data: sessionId, containerId: sessionId });
        return blankResult(sessionId, sessionId);
      },
    } as unknown as SandboxRunnerClient;
    const first = new RemoteLiveSession(client, 'one', 'one');
    const second = new RemoteLiveSession(client, 'two', 'two');
    const seen: string[] = [];
    first.streamLogs((chunk) => seen.push(chunk.data));
    await second.exec(['true']);
    await first.exec(['true']);
    expect(seen).toEqual(['one']);
  });

  it('keeps a job lease alive while the job waits on a model', async () => {
    vi.useFakeTimers();
    const engine = new MemorySessionEngine();
    const pool = new SandboxPoolManager({
      create: () => engine.start(),
      minIdle: 1,
      executionTtlMs: 60_000,
      enableReaper: false,
      reapResources: async () => undefined,
    });
    try {
      await pool.start();
      await leaseJob(pool, 'job', async () => {
        await vi.advanceTimersByTimeAsync(150_000);
        await pool.reap();
        expect(pool.activeCount()).toBe(1);
      });
      expect(engine.destroyed).toBe(0);
    } finally {
      await pool.close();
      vi.useRealTimers();
    }
  });

  it('reports a failed warm-up without an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', record);
    try {
      const pool = new SandboxPoolManager({
        create: async () => {
          throw new Error('no runner');
        },
        enableReaper: false,
      });
      await expect(pool.start()).rejects.toThrow('no runner');
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });
});
