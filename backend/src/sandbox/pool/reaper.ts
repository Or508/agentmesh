import { lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../../lib/logger.js';
import { SANDBOX_ENGINE_MAX_TIMEOUT_MS } from '../types.js';

/**
 * Host workspaces created by the execution engine. Kept in step with
 * `WORKSPACE_PREFIX` in `sandbox.service.ts`.
 */
export const SANDBOX_WORKSPACE_PREFIX = 'agentmesh-sandbox-';

/** Background sweep cadence. Leases older than the execution TTL are reclaimed on this tick. */
export const DEFAULT_REAPER_INTERVAL_MS = 60_000;

/** Matches the engine stale cap: the hard 120s timeout plus a grace period. */
export const DEFAULT_EXECUTION_TTL_MS = SANDBOX_ENGINE_MAX_TIMEOUT_MS + 15_000;

/** Session workspaces live as long as the process that owns them. */
export function sessionWorkspacePrefix(pid = process.pid): string {
  return `${SANDBOX_WORKSPACE_PREFIX}session-${pid}-`;
}

export function isLiveSessionWorkspace(name: string): boolean {
  const match = /^agentmesh-sandbox-session-(\d+)-/.exec(name);
  if (!match?.[1]) return false;
  try {
    process.kill(Number(match[1]), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Deletes `agentmesh-sandbox-*` directories older than `maxAgeMs`.
 * `maxAgeMs` of 0 deletes every match. Returns how many directories were removed.
 */
export async function reapOrphanedWorkspaces(
  maxAgeMs: number,
  root: string = tmpdir(),
): Promise<number> {
  const names = await readdir(root).catch(() => [] as string[]);
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  await Promise.all(
    names.map(async (name) => {
      if (!name.startsWith(SANDBOX_WORKSPACE_PREFIX) || isLiveSessionWorkspace(name)) return;
      const full = join(root, name);
      const stat = await lstat(full).catch(() => undefined);
      if (!stat?.isDirectory()) return;
      if (maxAgeMs > 0 && stat.mtimeMs > cutoff) return;
      try {
        await rm(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        removed += 1;
      } catch (err) {
        logger.warn({ err, workspace: full }, 'Failed to reap sandbox workspace');
      }
    }),
  );
  return removed;
}

/** Interval driver for lease and workspace reclamation. */
export class SandboxResourceReaper {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly intervalMs: number,
    private readonly tick: () => Promise<void>,
  ) {}

  start(): void {
    if (this.timer) return;
    const timer = setInterval(() => {
      void this.tick().catch((err: unknown) => {
        logger.warn({ err }, 'Sandbox reaper failed');
      });
    }, this.intervalMs);
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
