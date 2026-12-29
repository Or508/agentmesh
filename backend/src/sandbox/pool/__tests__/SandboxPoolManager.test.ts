import { access, mkdtemp, mkdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../../lib/errors.js';
import { renderMetrics, resetMetrics } from '../../../telemetry/metrics/instruments.js';
import { MemorySessionEngine } from '../../session/memorySession.js';
import type { ExecutionResult, PatchResult, SandboxExecutor } from '../../types.js';
import {
  SandboxPoolClosedError,
  SandboxPoolError,
  SandboxPoolManager,
  SandboxPoolTimeoutError,
  TMP_PURGE_COMMAND,
  WORKSPACE_RESET_COMMAND,
  type SandboxPoolManagerOptions,
} from '../index.js';
import {
  DEFAULT_REAPER_INTERVAL_MS,
  SANDBOX_WORKSPACE_PREFIX,
  reapOrphanedWorkspaces,
} from '../reaper.js';

const pools: SandboxPoolManager[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
  resetMetrics();
});

describe('SandboxPoolManager', () => {
  it('leases a warm sandbox without waiting on the factory', async () => {
    let created = 0;
    const pool = open({
      minIdle: 2,
      maxIdle: 2,
      create: async () => {
        created += 1;
        await delay(200);
        return new FakeSandbox();
      },
    });

    await pool.start();
    expect(created).toBe(2);
    expect(pool.idleCount()).toBe(2);

    const started = performance.now();
    const first = await pool.acquire('job-1');
    const second = await pool.acquire('job-2');
    expect(performance.now() - started).toBeLessThan(150);
    expect(created).toBe(2);
    expect(first).not.toBe(second);
    expect(renderMetrics()).toContain('agentmesh_sandbox_pool_acquisitions_total{status="warm_hit"} 2');
    expect(renderMetrics()).toContain('agentmesh_sandbox_pool_active_count 2');
    expect(renderMetrics()).toContain('agentmesh_sandbox_pool_idle_count 0');

    await pool.release(first, { dirty: false });
    const again = await pool.acquire('job-3');
    expect(again).toBe(first);
    await expect(second.execute(['npm', 'test'])).resolves.toMatchObject({ exitCode: 0 });
  });

  it('gives concurrent callers distinct sandboxes and cold-creates past the warm set', async () => {
    let created = 0;
    const pool = open({
      minIdle: 2,
      maxIdle: 2,
      create: async () => {
        created += 1;
        await delay(15);
        return new FakeSandbox();
      },
    });
    await pool.start();

    const leases = await Promise.all([
      pool.acquire('a'),
      pool.acquire('b'),
      pool.acquire('c'),
      pool.acquire('d'),
    ]);

    expect(new Set(leases).size).toBe(4);
    expect(created).toBe(4);
    expect(pool.activeCount()).toBe(4);
    const body = renderMetrics();
    expect(body).toContain('agentmesh_sandbox_pool_acquisitions_total{status="warm_hit"} 2');
    expect(body).toContain('agentmesh_sandbox_pool_acquisitions_total{status="cold_created"} 2');
  });

  it('resets a dirty workspace, purges /tmp, and records the recycle', async () => {
    let clock = 5_000;
    const sandbox = new FakeSandbox(async () => {
      clock += 500;
      return execution();
    });
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      now: () => clock,
      create: async () => sandbox,
    });
    await pool.start();
    const leased = await pool.acquire('job-dirty');

    await pool.release(leased, { dirty: true });

    expect(sandbox.commands).toEqual([
      `sh -c ${WORKSPACE_RESET_COMMAND}`,
      `sh -c ${TMP_PURGE_COMMAND}`,
      'sh -c true',
    ]);
    expect(sandbox.cleaned).toBe(0);
    expect(await pool.acquire('job-again')).toBe(leased);
    const body = renderMetrics();
    expect(body).toContain('agentmesh_sandbox_pool_recycle_duration_seconds_count 1');
    expect(body).toContain('agentmesh_sandbox_pool_recycle_duration_seconds_sum 1.5');
    expect(body).toContain('agentmesh_sandbox_pool_recycle_duration_seconds_bucket{le="1"} 0');
    expect(body).toContain('agentmesh_sandbox_pool_recycle_duration_seconds_bucket{le="2.5"} 1');
  });

  it('keeps the idle pool bounded when dirty releases overlap', async () => {
    const sandboxes: FakeSandbox[] = [];
    const pool = open({
      minIdle: 2,
      maxIdle: 2,
      create: async () => {
        const sandbox = new FakeSandbox(async () => execution());
        sandboxes.push(sandbox);
        return sandbox;
      },
    });
    await pool.start();
    const leases = await Promise.all([1, 2, 3, 4].map((job) => pool.acquire(`job-${job}`)));

    await Promise.all(leases.map((executor) => pool.release(executor, { dirty: true })));

    expect(pool.idleCount()).toBe(2);
    expect(pool.activeCount()).toBe(0);
    const resets = sandboxes.reduce(
      (count, sandbox) =>
        count + sandbox.commands.filter((line) => line.includes(WORKSPACE_RESET_COMMAND)).length,
      0,
    );
    expect(resets).toBe(4);
    expect(sandboxes.filter((sandbox) => sandbox.cleaned === 1)).toHaveLength(2);
  });

  it('replaces a sandbox when recycle or the health check fails', async () => {
    const sandboxes: FakeSandbox[] = [];
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      healthCheck: async () => false,
      create: async () => {
        const sandbox = new FakeSandbox(async () => execution());
        sandboxes.push(sandbox);
        return sandbox;
      },
    });
    await pool.start();
    const leased = await pool.acquire('job');

    await pool.release(leased, { dirty: true });
    await pool.settled();

    expect(sandboxes[0]?.cleaned).toBe(1);
    expect(sandboxes).toHaveLength(2);
    expect(pool.idleCount()).toBe(1);
    expect(renderMetrics()).not.toContain('agentmesh_sandbox_pool_recycle_duration_seconds_count');
    expect(await pool.acquire('next')).not.toBe(leased);
  });

  it.each([
    ['oom', { oomKilled: true }],
    ['timeout', { timedOut: true }],
    ['aborted', { aborted: true }],
  ] as const)('replaces a sandbox after an %s execution', async (fault, outcome) => {
    const sandboxes: FakeSandbox[] = [];
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      create: async () => {
        const sandbox = new FakeSandbox(async () => execution(outcome));
        sandboxes.push(sandbox);
        return sandbox;
      },
    });
    await pool.start();
    const leased = await pool.acquire(fault);
    await leased.execute(['npm', 'test']);

    await pool.release(leased, { dirty: false });
    await pool.settled();

    expect(sandboxes[0]?.cleaned).toBe(1);
    expect(sandboxes[0]?.commands.some((line) => line.includes('git reset'))).toBe(false);
    expect(sandboxes).toHaveLength(2);
    expect(pool.idleCount()).toBe(1);
    const replacement = await pool.acquire('next');
    expect(replacement).not.toBe(leased);
    await expect(leased.execute(['npm', 'test'])).rejects.toThrow(/reclaimed|not leased/);
  });

  it('destroys a corrupted sandbox and warms a replacement', async () => {
    const sandboxes: FakeSandbox[] = [];
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      create: async () => {
        const sandbox = new FakeSandbox();
        sandboxes.push(sandbox);
        return sandbox;
      },
    });
    await pool.start();
    const leased = await pool.acquire('job');

    await pool.release(leased, { dirty: true, fault: 'corrupted' });
    await pool.settled();

    expect(sandboxes[0]?.commands).toEqual([]);
    expect(sandboxes[0]?.cleaned).toBe(1);
    expect(sandboxes).toHaveLength(2);
    expect(await pool.acquire('next')).not.toBe(leased);
  });

  it('discards a sandbox that becomes ready after acquire times out', async () => {
    const sandboxes: FakeSandbox[] = [];
    const pool = open({
      minIdle: 0,
      maxIdle: 1,
      acquireTimeoutMs: 40,
      create: async () => {
        await delay(200);
        const sandbox = new FakeSandbox();
        sandboxes.push(sandbox);
        return sandbox;
      },
    });
    await pool.start();

    await expect(pool.acquire('late')).rejects.toBeInstanceOf(SandboxPoolTimeoutError);
    await delay(280);

    expect(sandboxes).toHaveLength(1);
    expect(sandboxes[0]?.cleaned).toBe(1);
    expect(renderMetrics()).not.toMatch(/^agentmesh_sandbox_pool_acquisitions_total\{/m);
  });

  it('refuses a second use until the sandbox is leased again', async () => {
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      create: async () => new FakeSandbox(),
    });
    await pool.start();
    const leased = await pool.acquire('job');
    await pool.release(leased, { dirty: false });
    await expect(leased.execute(['npm', 'test'])).rejects.toBeInstanceOf(SandboxPoolError);
    const next = await pool.acquire('job-2');
    expect(next).toBe(leased);
    await expect(next.execute(['npm', 'test'])).resolves.toMatchObject({ exitCode: 0 });
  });

  it('reclaims leases and orphaned workspaces past the execution TTL', async () => {
    let now = 0;
    const sandboxes: FakeSandbox[] = [];
    const root = await mkdtemp(join(tmpdir(), 'agentmesh-pool-'));
    directories.push(root);
    const stale = join(root, `${SANDBOX_WORKSPACE_PREFIX}stale`);
    const fresh = join(root, `${SANDBOX_WORKSPACE_PREFIX}fresh`);
    const unrelated = join(root, 'keep-me');
    await mkdir(stale);
    await mkdir(fresh);
    await mkdir(unrelated);
    const old = new Date(Date.now() - 60_000);
    await utimes(stale, old, old);

    const swept: number[] = [];
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      executionTtlMs: 1_000,
      now: () => now,
      workspaceRoot: root,
      reapResources: async (maxAgeMs) => {
        swept.push(maxAgeMs);
        await reapOrphanedWorkspaces(maxAgeMs, root);
      },
      create: async () => {
        const sandbox = new FakeSandbox();
        sandboxes.push(sandbox);
        return sandbox;
      },
    });
    await pool.start();
    const leased = await pool.acquire('stuck');
    now = 1_000;

    await pool.reap();
    await pool.settled();

    expect(sandboxes[0]?.cleaned).toBe(1);
    expect(sandboxes).toHaveLength(2);
    expect(pool.idleCount()).toBe(1);
    expect(swept).toEqual([1_000]);
    expect(await exists(stale)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(unrelated)).toBe(true);
    await expect(leased.execute(['npm', 'test'])).rejects.toThrow(/reclaimed/);
  });

  it('runs the reaper on its interval, defaulting to 60s', async () => {
    expect(DEFAULT_REAPER_INTERVAL_MS).toBe(60_000);
    let sweeps = 0;
    const pool = open({
      minIdle: 0,
      maxIdle: 0,
      enableReaper: true,
      reaperIntervalMs: 25,
      create: async () => new FakeSandbox(),
      reapResources: async () => {
        sweeps += 1;
      },
    });
    expect(pool.reaperIntervalMs).toBe(25);

    await pool.start();
    await delay(180);

    expect(sweeps).toBeGreaterThanOrEqual(1);
    const defaults = open({
      minIdle: 0,
      maxIdle: 0,
      create: async () => new FakeSandbox(),
    });
    expect(defaults.reaperIntervalMs).toBe(60_000);
  });

  it('rejects acquire after close and destroys idle sandboxes', async () => {
    const sandbox = new FakeSandbox();
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      create: async () => sandbox,
    });
    await pool.start();
    await pool.close();
    expect(sandbox.cleaned).toBe(1);
    await expect(pool.acquire('job')).rejects.toBeInstanceOf(SandboxPoolClosedError);
    expect(renderMetrics()).toContain('agentmesh_sandbox_pool_idle_count 0');
    expect(renderMetrics()).toContain('agentmesh_sandbox_pool_active_count 0');
  });

  it('runs every exec in one container and resets a dirty session in place', async () => {
    const engine = new MemorySessionEngine();
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      create: () => engine.start(),
    });
    await pool.start();
    const leased = await pool.acquire('job');
    const first = await leased.exec(['npm', 'test']);
    const second = await leased.exec(['node', '--test']);

    expect(engine.starts).toBe(1);
    expect(first.containerId).toBe(second.containerId);
    expect(first.containerId.length).toBeGreaterThan(0);

    await pool.release(leased, { dirty: true });

    expect(engine.destroyed).toBe(0);
    expect(engine.resets).toBe(1);
    expect(engine.resetCommands).toEqual([WORKSPACE_RESET_COMMAND, TMP_PURGE_COMMAND]);
    expect(pool.idleCount()).toBe(1);
    const again = await pool.acquire('next');
    const third = await again.exec(['true']);
    expect(third.containerId).toBe(first.containerId);
  });

  it('destroys a corrupted session instead of resetting it', async () => {
    const engine = new MemorySessionEngine();
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      create: () => engine.start(),
    });
    await pool.start();
    const leased = await pool.acquire('job');

    await pool.release(leased, { dirty: true, corrupted: true });
    await pool.settled();

    expect(engine.resets).toBe(0);
    expect(engine.destroyed).toBe(1);
    expect(engine.starts).toBe(2);
    expect(pool.idleCount()).toBe(1);
  });

  it('keeps a lease that heartbeats inside the command budget', async () => {
    let now = 0;
    const pool = open({
      minIdle: 1,
      maxIdle: 1,
      executionTtlMs: 1_000,
      now: () => now,
      create: async () => new FakeSandbox(),
    });
    await pool.start();
    const leased = await pool.acquire('job');
    now = 900;
    await leased.execute(['npm', 'test']);
    now = 1_500;

    await pool.reap();

    expect(pool.activeCount()).toBe(1);
    await expect(leased.execute(['npm', 'test'])).resolves.toMatchObject({ exitCode: 0 });
    now = 2_500;
    await pool.reap();
    await pool.settled();
    expect(pool.activeCount()).toBe(0);
    await expect(leased.execute(['npm', 'test'])).rejects.toThrow(/reclaimed/);
  });

  it('rejects a maxIdle below minIdle', () => {
    expect(
      () =>
        new SandboxPoolManager({
          minIdle: 2,
          maxIdle: 1,
          enableReaper: false,
          create: () => new FakeSandbox(),
        }),
    ).toThrow(ConfigurationError);
  });
});

function open(options: SandboxPoolManagerOptions): SandboxPoolManager {
  const pool = new SandboxPoolManager({ enableReaper: false, ...options });
  pools.push(pool);
  return pool;
}

class FakeSandbox implements SandboxExecutor {
  cleaned = 0;
  readonly commands: string[] = [];

  constructor(
    private readonly onExecute?: (command: string[]) => ExecutionResult | Promise<ExecutionResult>,
  ) {}

  async execute(command: string[]): Promise<ExecutionResult> {
    this.commands.push(command.join(' '));
    return this.onExecute ? this.onExecute(command) : execution();
  }

  async applyPatch(): Promise<PatchResult> {
    return { applied: true, exitCode: 0, stdout: '', stderr: '' };
  }

  streamLogs(): () => void {
    return () => undefined;
  }

  async cleanup(): Promise<void> {
    this.cleaned += 1;
  }
}

function execution(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    jobId: 'job',
    containerId: 'container',
    exitCode: 0,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 1,
    stdout: '',
    stderr: '',
    output: '',
    ...overrides,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
