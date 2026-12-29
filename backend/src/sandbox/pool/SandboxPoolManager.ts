import { randomUUID } from 'node:crypto';
import { ConfigurationError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import {
  sandboxPoolAcquisitions,
  sandboxPoolActive,
  sandboxPoolIdle,
  sandboxPoolRecycleDuration,
} from '../../telemetry/metrics/instruments.js';
import type { SessionLease } from '../session/types.js';
import type { SessionInspection } from './types.js';
import type { ExecutionOptions, ExecutionResult, SandboxExecutor } from '../types.js';
import {
  SandboxPoolClosedError,
  SandboxPoolError,
  SandboxPoolTimeoutError,
  type SandboxDiscardReason,
  type SandboxReleaseOptions,
} from './errors.js';
import {
  DEFAULT_EXECUTION_TTL_MS,
  DEFAULT_REAPER_INTERVAL_MS,
  SandboxResourceReaper,
  reapOrphanedWorkspaces,
} from './reaper.js';
import { SANDBOX_HEALTH_COMMAND, probeSandbox, sanitizeWorkspace } from './sanitize.js';

const LABELS = {};

export interface SandboxPoolManagerOptions {
  /** Builds one sandbox. Called for the warm set and for replacements. */
  create: () => SandboxExecutor | Promise<SandboxExecutor>;
  /** Idle instances kept ready. Default 2. */
  minIdle?: number;
  /** Idle instances kept at most. Defaults to `minIdle`. */
  maxIdle?: number;
  /** Cold-create budget when the idle set is empty. Default 15s. */
  acquireTimeoutMs?: number;
  /** Leases silent longer than this are destroyed. An `exec` refreshes the clock. */
  executionTtlMs?: number;
  /** Reaper cadence. Default 60s. */
  reaperIntervalMs?: number;
  /** Tests that call {@link SandboxPoolManager.reap} pass `false`. */
  enableReaper?: boolean;
  now?: () => number;
  workspaceRoot?: string;
  sanitize?: (executor: SandboxExecutor) => Promise<void>;
  healthCheck?: (executor: SandboxExecutor) => Promise<boolean>;
  /**
   * Orphan sweep invoked on each reaper tick with the execution TTL.
   * The default removes stale `agentmesh-sandbox-*` directories.
   * The runner process sweeps engine containers on the same cadence; the API
   * process does not open the Docker socket.
   */
  reapResources?: (maxAgeMs: number) => Promise<void>;
}

type SlotState = 'idle' | 'leased' | 'dead';

interface Slot {
  id: string;
  inner: SandboxExecutor;
  facade: SessionLease;
  state: SlotState;
  fault?: SandboxDiscardReason;
  jobId?: string;
  acquiredAt?: number;
  lastActivityAt?: number;
  /** Set while a dirty release resets the workspace in place. */
  recycling?: boolean;
  tail: Promise<void>;
}

/**
 * Bounded set of pre-warmed sandboxes.
 * `acquire` leases an idle instance, or creates one when the warm set is exhausted.
 * A clean `release` parks the instance again. A dirty release resets the worktree
 * first. OOM, timeout, and failed recycles destroy the instance and warm a replacement.
 */
export class SandboxPoolManager {
  readonly reaperIntervalMs: number;
  private readonly create: SandboxPoolManagerOptions['create'];
  private readonly minIdle: number;
  private readonly maxIdle: number;
  private readonly acquireTimeoutMs: number;
  private readonly executionTtlMs: number;
  private readonly now: () => number;
  private readonly sanitize: (executor: SandboxExecutor) => Promise<void>;
  private readonly healthCheck: (executor: SandboxExecutor) => Promise<boolean>;
  private readonly reapResources: (maxAgeMs: number) => Promise<void>;
  private readonly reaper: SandboxResourceReaper;
  private readonly enableReaper: boolean;
  private readonly idle: Slot[] = [];
  private readonly active = new Map<SandboxExecutor, Slot>();
  private readonly births = new Set<Promise<unknown>>();
  private warmTail: Promise<void> = Promise.resolve();
  private starting: Promise<void> | undefined;
  private closed = false;

  constructor(options: SandboxPoolManagerOptions) {
    const minIdle = options.minIdle ?? 2;
    const maxIdle = options.maxIdle ?? minIdle;
    if (!Number.isInteger(minIdle) || minIdle < 0) {
      throw new ConfigurationError('Sandbox pool minIdle must be an integer >= 0');
    }
    if (!Number.isInteger(maxIdle) || maxIdle < minIdle) {
      throw new ConfigurationError('Sandbox pool maxIdle must be an integer >= minIdle');
    }
    this.create = options.create;
    this.minIdle = minIdle;
    this.maxIdle = maxIdle;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 15_000;
    this.executionTtlMs = options.executionTtlMs ?? DEFAULT_EXECUTION_TTL_MS;
    this.reaperIntervalMs = options.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.sanitize = options.sanitize ?? sanitizeWorkspace;
    this.healthCheck = options.healthCheck ?? probeSandbox;
    this.reapResources =
      options.reapResources ??
      (async (maxAgeMs) => {
        await reapOrphanedWorkspaces(maxAgeMs, options.workspaceRoot);
      });
    this.enableReaper = options.enableReaper !== false;
    this.reaper = new SandboxResourceReaper(this.reaperIntervalMs, () => this.reap());
  }

  /** Warms `minIdle` instances and starts the orphan reaper. */
  start(): Promise<void> {
    this.starting ??= this.boot();
    return this.starting;
  }

  /**
   * Leases a sandbox for `jobId`. A warm instance is returned without creating one.
   * Otherwise a sandbox is created and must become ready within `timeoutMs`.
   */
  async acquire(jobId: string, timeoutMs = this.acquireTimeoutMs): Promise<SessionLease> {
    if (this.closed) throw new SandboxPoolClosedError('Sandbox pool is closed');
    if (jobId.trim().length === 0) throw new SandboxPoolError('jobId is required');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new SandboxPoolError('timeoutMs must be a positive number');
    }

    const warm = this.idle.pop();
    if (warm) {
      sandboxPoolAcquisitions.inc({ status: 'warm_hit' });
      return this.lease(warm, jobId);
    }

    const slot = await this.createWithin(timeoutMs, jobId);
    if (this.closed) {
      await this.destroy(slot);
      throw new SandboxPoolClosedError('Sandbox pool is closed');
    }
    sandboxPoolAcquisitions.inc({ status: 'cold_created' });
    return this.lease(slot, jobId);
  }

  /**
   * Returns a leased sandbox to the pool.
   * Clean leases are parked immediately. Dirty leases reset git state, purge `/tmp`,
   * and pass a health check. OOM, timeout, and corruption destroy the instance and
   * warm a replacement without blocking on that create.
   */
  async release(executor: SandboxExecutor, options: SandboxReleaseOptions): Promise<void> {
    const slot = this.active.get(executor);
    if (!slot) return;
    await this.exclusive(slot, () => this.finishLease(slot, options));
  }

  /**
   * Reclaims leases that have been silent past the command budget.
   * An `exec` during a healing loop refreshes `lastActivityAt`, so a long job
   * is not evicted between commands. Idle warm sessions are kept.
   */
  async reap(): Promise<void> {
    await this.keepaliveIdle();
    const expired = [...this.active.values()].filter((slot) => {
      const stamp = slot.lastActivityAt ?? slot.acquiredAt;
      return stamp !== undefined && this.now() - stamp >= this.executionTtlMs;
    });
    let replaced = false;
    for (const slot of expired) {
      await this.exclusive(slot, async () => {
        if (slot.state !== 'leased') return;
        logger.warn(
          { sandboxId: slot.id, jobId: slot.jobId },
          'Reclaiming sandbox lease past execution TTL',
        );
        await this.destroy(slot);
        replaced = true;
      });
    }
    if (replaced) this.warmReplacement();
    try {
      await this.reapResources(this.executionTtlMs);
    } catch (err) {
      logger.warn({ err }, 'Sandbox orphan sweep failed');
    }
  }

  /** Marks a lease as still in use while its job waits outside the sandbox, such as on a model call. */
  touch(executor: SandboxExecutor): void {
    const slot = this.active.get(executor);
    if (slot) this.beat(slot);
  }

  /** Resolves when in-flight replacement creates have settled. */
  settled(): Promise<void> {
    return this.warmTail;
  }

  idleCount(): number {
    return this.idle.length;
  }

  activeCount(): number {
    return this.active.size;
  }

  /**
   * The session leased to `jobId`, or `null` when that job has no container.
   * Idle warm instances are not tied to a job, so they are omitted.
   */
  inspectSession(jobId: string): SessionInspection | null {
    const slot = [...this.active.values()].find(
      (candidate) => candidate.jobId === jobId && candidate.state === 'leased',
    );
    if (!slot?.jobId) return null;
    const inner = slot.inner as { sessionId?: unknown };
    const stamp = slot.lastActivityAt ?? slot.acquiredAt ?? this.now();
    const inactiveSeconds = Math.max(0, Math.floor((this.now() - stamp) / 1000));
    return {
      sessionId: typeof inner.sessionId === 'string' ? inner.sessionId : slot.id,
      jobId: slot.jobId,
      status: slot.recycling ? 'recycling' : 'active',
      lastActivityAt: new Date(stamp).toISOString(),
      inactiveSeconds,
      ttlSeconds: Math.floor(this.executionTtlMs / 1000),
    };
  }

  /**
   * Destroys the container leased to `jobId` and warms a replacement.
   * Returns `null` when that job has no lease.
   */
  async evictSession(jobId: string): Promise<{ sessionId: string } | null> {
    const slot = [...this.active.values()].find(
      (candidate) => candidate.jobId === jobId && candidate.state === 'leased',
    );
    if (!slot) return null;
    const inner = slot.inner as { sessionId?: unknown };
    const sessionId = typeof inner.sessionId === 'string' ? inner.sessionId : slot.id;
    await this.release(slot.facade, { dirty: true, corrupted: true });
    return { sessionId };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.reaper.stop();
    await Promise.allSettled([...this.births]);
    await this.warmTail;
    const slots = [...this.idle.splice(0), ...this.active.values()];
    this.active.clear();
    await Promise.all(slots.map((slot) => this.destroy(slot)));
    this.publishGauges();
  }

  private async boot(): Promise<void> {
    if (this.enableReaper) this.reaper.start();
    try {
      await this.scheduleWarm();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private lease(slot: Slot, jobId: string): SessionLease {
    slot.state = 'leased';
    slot.jobId = jobId;
    slot.acquiredAt = this.now();
    slot.lastActivityAt = slot.acquiredAt;
    slot.recycling = false;
    slot.fault = undefined;
    this.active.set(slot.facade, slot);
    this.publishGauges();
    return slot.facade;
  }

  private async finishLease(slot: Slot, options: SandboxReleaseOptions): Promise<void> {
    if (slot.state !== 'leased') return;
    const fault = options.fault ?? (options.corrupted ? 'corrupted' : undefined) ?? slot.fault;
    if (fault) {
      logger.warn(
        { sandboxId: slot.id, jobId: slot.jobId, fault },
        'Replacing a failed sandbox',
      );
      await this.destroy(slot);
      this.warmReplacement();
      return;
    }
    if (this.closed) {
      await this.destroy(slot);
      return;
    }
    let recycleStarted: number | undefined;
    if (options.dirty) {
      recycleStarted = this.now();
      slot.recycling = true;
      try {
        const reset = (slot.inner as { reset?: () => Promise<void> }).reset;
        if (typeof reset === 'function') await reset.call(slot.inner);
        else await this.sanitize(slot.inner);
        const healthy = await this.healthCheck(slot.inner);
        if (!healthy) throw new SandboxPoolError('Sandbox health check failed');
      } catch (err) {
        logger.warn({ err, sandboxId: slot.id, jobId: slot.jobId }, 'Dirty sandbox recycle failed');
        await this.destroy(slot);
        this.warmReplacement();
        return;
      }
    }
    if (this.closed) {
      await this.destroy(slot);
      return;
    }
    await this.park(slot, recycleStarted);
  }

  /**
   * The capacity check and the idle push do not await, so concurrent releases
   * cannot exceed `maxIdle`.
   */
  private async park(slot: Slot, recycleStarted?: number): Promise<void> {
    this.active.delete(slot.facade);
    slot.jobId = undefined;
    slot.acquiredAt = undefined;
    slot.lastActivityAt = undefined;
    slot.recycling = false;
    slot.fault = undefined;
    if (this.idle.length >= this.maxIdle) {
      await this.destroy(slot);
      return;
    }
    if (recycleStarted !== undefined) {
      sandboxPoolRecycleDuration.observe(LABELS, Math.max(0, this.now() - recycleStarted) / 1000);
    }
    slot.state = 'idle';
    this.idle.push(slot);
    this.publishGauges();
  }

  private async createWithin(timeoutMs: number, jobId: string): Promise<Slot> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const built = this.openSlot();
    try {
      return await Promise.race([
        built,
        new Promise<never>((resolve, reject) => {
          void resolve;
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new SandboxPoolTimeoutError(
                `Timed out acquiring a sandbox for ${jobId} after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } catch (err) {
      if (timedOut) {
        void built.then(
          (slot) => this.destroy(slot),
          () => undefined,
        );
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private openSlot(): Promise<Slot> {
    const created = this.instantiate();
    this.births.add(created);
    const forget = () => {
      this.births.delete(created);
    };
    void created.then(forget, forget);
    return created;
  }

  private async instantiate(): Promise<Slot> {
    const inner = await this.create();
    const slot: Slot = {
      id: randomUUID(),
      inner,
      facade: rejectedFacade() as SessionLease,
      state: 'idle',
      tail: Promise.resolve(),
    };
    slot.facade = this.facadeFor(slot);
    return slot;
  }

  private facadeFor(slot: Slot): SessionLease {
    return {
      exec: (command, options) => this.run(slot, command, options),
      execute: (command, options) => this.run(slot, command, options),
      applyPatch: async (diff, options) => {
        this.assertUsable(slot);
        this.beat(slot);
        try {
          const result = await slot.inner.applyPatch(diff, options);
          this.beat(slot);
          return result;
        } catch (err) {
          this.beat(slot);
          slot.fault = 'corrupted';
          throw err;
        }
      },
      streamLogs: (onChunk) => {
        this.assertUsable(slot);
        return slot.inner.streamLogs(onChunk);
      },
      cleanup: async () => {
        let destroyed = false;
        await this.exclusive(slot, async () => {
          if (slot.state === 'dead') return;
          await this.destroy(slot);
          destroyed = true;
        });
        if (destroyed) this.warmReplacement();
      },
    };
  }

  private async run(
    slot: Slot,
    command: string[],
    options?: ExecutionOptions,
  ): Promise<ExecutionResult> {
    this.assertUsable(slot);
    this.beat(slot);
    const inner = slot.inner as SandboxExecutor & { exec?: SandboxExecutor['execute'] };
    const invoke =
      typeof inner.exec === 'function' ? inner.exec.bind(inner) : inner.execute.bind(inner);
    try {
      const result = await invoke(command, options);
      this.beat(slot);
      this.noteResult(slot, result);
      return result;
    } catch (err) {
      this.beat(slot);
      slot.fault = 'corrupted';
      throw err;
    }
  }

  private beat(slot: Slot): void {
    if (slot.state === 'leased') slot.lastActivityAt = this.now();
  }

  /** Confirms idle toolchain containers are still alive without counting as job activity. */
  private async keepaliveIdle(): Promise<void> {
    for (const slot of [...this.idle]) {
      const exec = (slot.inner as { exec?: SandboxExecutor['execute'] }).exec;
      if (typeof exec !== 'function') {
        slot.lastActivityAt = this.now();
        continue;
      }
      try {
        const result = await exec.call(slot.inner, ['sh', '-c', SANDBOX_HEALTH_COMMAND]);
        slot.lastActivityAt = this.now();
        if (result.exitCode !== 0 || result.oomKilled || result.timedOut || result.aborted) {
          throw new SandboxPoolError('Warm session keepalive failed');
        }
      } catch (err) {
        logger.warn({ err, sandboxId: slot.id }, 'Replacing a silent warm session');
        await this.destroy(slot);
        this.warmReplacement();
      }
    }
  }

  private noteResult(slot: Slot, result: ExecutionResult): void {
    if (result.oomKilled) slot.fault = 'oom';
    else if (result.timedOut) slot.fault = 'timeout';
    else if (result.aborted) slot.fault = 'corrupted';
  }

  private assertUsable(slot: Slot): void {
    if (slot.state === 'dead') throw new SandboxPoolError('Sandbox lease was reclaimed');
    if (slot.state !== 'leased') throw new SandboxPoolError('Sandbox is not leased');
  }

  private async destroy(slot: Slot): Promise<void> {
    if (slot.state === 'dead') return;
    slot.state = 'dead';
    slot.fault = undefined;
    slot.recycling = false;
    const parked = this.idle.indexOf(slot);
    if (parked >= 0) this.idle.splice(parked, 1);
    this.active.delete(slot.facade);
    try {
      await slot.inner.cleanup();
    } catch (err) {
      logger.warn({ err, sandboxId: slot.id }, 'Sandbox cleanup failed');
    }
    this.publishGauges();
  }

  private scheduleWarm(): Promise<void> {
    const run = this.warmTail.then(() => this.fill());
    this.warmTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private warmReplacement(): void {
    if (this.closed) return;
    void this.scheduleWarm().catch((err: unknown) => {
      logger.warn({ err }, 'Failed to warm a replacement sandbox');
    });
  }

  private async fill(): Promise<void> {
    while (!this.closed && this.idle.length < this.minIdle) {
      const slot = await this.openSlot();
      if (this.closed || this.idle.length >= this.maxIdle) {
        await this.destroy(slot);
        return;
      }
      this.idle.push(slot);
      this.publishGauges();
    }
    this.publishGauges();
  }

  private async exclusive(slot: Slot, fn: () => Promise<void>): Promise<void> {
    const previous = slot.tail;
    let release: () => void = () => undefined;
    slot.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await fn();
    } finally {
      release();
    }
  }

  private publishGauges(): void {
    sandboxPoolIdle.set(LABELS, this.idle.length);
    sandboxPoolActive.set(LABELS, this.active.size);
  }
}

function rejectedFacade(): SandboxExecutor {
  const fail = () => Promise.reject(new SandboxPoolError('Sandbox is still opening'));
  return {
    execute: fail,
    applyPatch: fail,
    streamLogs: () => () => undefined,
    cleanup: async () => undefined,
  };
}
