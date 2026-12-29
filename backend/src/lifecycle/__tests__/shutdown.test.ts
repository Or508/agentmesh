import { describe, expect, it, vi } from 'vitest';
import { freshHealingCursor, MemoryHealingCursorStore } from '../../domain/healing/store.js';
import { CursorDrain } from '../registry.js';
import { gracefulShutdown, installSignalHandlers, type ManagedWorker } from '../shutdown.js';

describe('graceful shutdown', () => {
  it('SIGTERM stops new jobs, persists the healing cursor, and cleans sandboxes', async () => {
    const order: string[] = [];
    const cursors = new MemoryHealingCursorStore();
    const cursor = freshHealingCursor(3);
    cursor.phase = 'verifying';
    const drain = new CursorDrain();
    drain.track({
      persist: async () => {
        order.push('cursor');
        await cursors.save('inc-1', cursor);
      },
    });
    const worker = fakeWorker(order);
    const sandbox = {
      cleanup: vi.fn(async () => {
        order.push('cleanup');
      }),
    };

    let report: Awaited<ReturnType<typeof gracefulShutdown>> | undefined;
    let finished!: () => void;
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const stop = installSignalHandlers(async (signal) => {
      expect(signal).toBe('SIGTERM');
      report = await gracefulShutdown({
        workers: [worker],
        sandboxes: [sandbox],
        persistCursors: () => drain.persistAll(),
        graceMs: 15_000,
      });
      finished();
    });

    process.emit('SIGTERM');
    await done;
    stop();

    expect(order).toEqual(['pause', 'cursor', 'cleanup', 'close']);
    expect(worker.pause).toHaveBeenCalledWith(true);
    expect(worker.close).toHaveBeenCalledWith(false);
    expect(sandbox.cleanup).toHaveBeenCalledOnce();
    expect(report).toMatchObject({ timedOut: false, cursorsPersisted: true, cleaned: 1 });
    await expect(cursors.load('inc-1')).resolves.toMatchObject({ phase: 'verifying' });
  });

  it('cleans sandboxes after the grace period even if the cursor write does not finish', async () => {
    const order: string[] = [];
    let release!: () => void;
    const hung = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = fakeWorker(order);
    const report = await gracefulShutdown({
      workers: [worker],
      sandboxes: [
        {
          async cleanup() {
            order.push('cleanup');
          },
        },
      ],
      persistCursors: () => hung,
      graceMs: 20,
    });
    release();

    expect(report.timedOut).toBe(true);
    expect(report.cursorsPersisted).toBe(false);
    expect(order).toEqual(['pause', 'cleanup', 'close']);
    expect(worker.close).toHaveBeenCalledWith(true);
  });
});

function fakeWorker(order: string[]): ManagedWorker & {
  pause: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  return {
    pause: vi.fn(async () => {
      order.push('pause');
    }),
    close: vi.fn(async () => {
      order.push('close');
    }),
  };
}
