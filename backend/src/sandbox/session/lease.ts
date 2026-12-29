import { AsyncLocalStorage } from 'node:async_hooks';
import type { SandboxPoolManager } from '../pool/SandboxPoolManager.js';
import type { SandboxExecutor, SandboxProbe } from '../types.js';

const active = new AsyncLocalStorage<SandboxExecutor>();

interface LeaseFrame {
  dirty: boolean;
  corrupted: boolean;
}

const frames = new AsyncLocalStorage<LeaseFrame>();

export function noteLease(patch: { dirty?: boolean; corrupted?: boolean }): void {
  const frame = frames.getStore();
  if (!frame) return;
  if (patch.dirty) frame.dirty = true;
  if (patch.corrupted) frame.corrupted = true;
}

export function runWithLeaseFrame<T>(frame: LeaseFrame, fn: () => Promise<T>): Promise<T> {
  return frames.run(frame, fn);
}

/** Routes `execute` to the job's leased session while `runWithSandboxLease` is on the stack. */
export function leaseAwareExecutor<T extends SandboxExecutor & SandboxProbe>(fallback: T): T {
  const current = () => active.getStore() ?? fallback;
  return {
    ping: () => fallback.ping(),
    streamLogs: (onChunk) => current().streamLogs(onChunk),
    cleanup: () => current().cleanup(),
    execute: (command, options) => sandboxCommand(current())(command, options),
    applyPatch: (diff, options) => current().applyPatch(diff, options),
  } as T;
}

export function currentSandboxLease(): SandboxExecutor | undefined {
  return active.getStore();
}

/** Prefers `exec` so repeated commands stay inside the leased container. */
export function sandboxCommand(executor: SandboxExecutor): SandboxExecutor['execute'] {
  const session = executor as SandboxExecutor & { exec?: SandboxExecutor['execute'] };
  if (typeof session.exec === 'function') return session.exec.bind(session);
  return executor.execute.bind(executor);
}

export function runWithSandboxLease<T>(
  session: SandboxExecutor,
  fn: () => Promise<T>,
): Promise<T> {
  return active.run(session, fn);
}

/** One container for an incident job. A thrown failure destroys it; a finished job resets it. */
export async function leaseJob<T>(
  pool: SandboxPoolManager,
  jobId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const session = await pool.acquire(jobId);
  let corrupted = false;
  const heartbeat = setInterval(() => pool.touch(session), 30_000);
  heartbeat.unref();
  try {
    return await runWithSandboxLease(session, fn);
  } catch (err) {
    corrupted = true;
    throw err;
  } finally {
    clearInterval(heartbeat);
    await pool.release(session, { dirty: true, corrupted });
  }
}
