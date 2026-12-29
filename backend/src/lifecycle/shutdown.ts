import { logger } from '../lib/logger.js';
import type { TrackedSandbox } from './registry.js';

/** In-flight steps may finish persisting a cursor for this long, then sandboxes are cleaned up. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;

export interface ManagedWorker {
  pause(doNotWaitActive?: boolean): Promise<void>;
  close(force?: boolean): Promise<void>;
}

export interface ShutdownDeps {
  workers?: ManagedWorker[];
  sandboxes?: TrackedSandbox[];
  persistCursors?: () => Promise<void>;
  graceMs?: number;
}

export interface ShutdownReport {
  paused: number;
  cleaned: number;
  cursorsPersisted: boolean;
  timedOut: boolean;
}

/**
 * Stops new BullMQ jobs, waits for the current cursor write, then destroys
 * tracked Docker containers and cloud sessions.
 */
export async function gracefulShutdown(deps: ShutdownDeps = {}): Promise<ShutdownReport> {
  const workers = deps.workers ?? [];
  const sandboxes = deps.sandboxes ?? [];
  const graceMs = deps.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

  await Promise.all(workers.map((worker) => worker.pause(true)));

  let timedOut = false;
  let cursorsPersisted = false;
  if (deps.persistCursors) {
    const outcome = await Promise.race([
      deps.persistCursors().then(() => 'persisted' as const),
      wait(graceMs).then(() => 'timeout' as const),
    ]);
    timedOut = outcome === 'timeout';
    cursorsPersisted = outcome === 'persisted';
  }

  await Promise.all(sandboxes.map((sandbox) => sandbox.cleanup()));
  await Promise.all(workers.map((worker) => worker.close(timedOut)));

  return {
    paused: workers.length,
    cleaned: sandboxes.length,
    cursorsPersisted,
    timedOut,
  };
}

/** Registers SIGTERM and SIGINT. The returned function removes the listeners. */
export function installSignalHandlers(
  run: (signal: NodeJS.Signals) => Promise<void>,
  signals: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT'],
): () => void {
  let started = false;
  const listeners = signals.map((signal) => {
    const listener = () => {
      if (started) return;
      started = true;
      logger.info({ signal }, 'Shutting down');
      void run(signal);
    };
    process.once(signal, listener);
    return { signal, listener };
  });
  return () => {
    for (const entry of listeners) process.removeListener(entry.signal, entry.listener);
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}
