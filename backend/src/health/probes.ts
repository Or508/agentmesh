import { randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../lib/errors.js';
import type { SandboxBackend } from '../sandbox/factory.js';

export interface ComponentCheck {
  status: 'up' | 'down';
  detail?: string;
}

export interface LivenessSample {
  eventLoopLagMs: number;
  rssBytes: number;
}

export interface LivenessThresholds {
  maxEventLoopLagMs: number;
  maxRssBytes: number;
}

export interface LivenessReport {
  statusCode: 200 | 503;
  body: {
    status: 'ok' | 'unavailable';
    checks: {
      eventLoop: ComponentCheck & { lagMs: number };
      memory: ComponentCheck & { rssMb: number };
    };
  };
}

export interface ReadinessInput {
  redisOk: boolean;
  redisDetail?: string;
  sandboxOk: boolean;
  sandboxDetail?: string;
  diskOk: boolean;
  diskDetail?: string;
  backend: SandboxBackend;
}

export interface ReadinessReport {
  statusCode: 200 | 503;
  body: {
    status: 'ready' | 'unavailable';
    checks: {
      redis: ComponentCheck;
      sandbox: ComponentCheck & { backend: SandboxBackend };
      disk: ComponentCheck;
    };
  };
}

export const DEFAULT_LIVENESS_THRESHOLDS: LivenessThresholds = {
  maxEventLoopLagMs: 1_000,
  maxRssBytes: 2_048 * 1024 * 1024,
};

/** 200 only when the event loop and resident memory are inside the thresholds. */
export function evaluateLiveness(
  sample: LivenessSample,
  thresholds: LivenessThresholds = DEFAULT_LIVENESS_THRESHOLDS,
): LivenessReport {
  const lagOk = sample.eventLoopLagMs <= thresholds.maxEventLoopLagMs;
  const memoryOk = sample.rssBytes <= thresholds.maxRssBytes;
  const ok = lagOk && memoryOk;
  const rssMb = Math.round(sample.rssBytes / (1024 * 1024));
  return {
    statusCode: ok ? 200 : 503,
    body: {
      status: ok ? 'ok' : 'unavailable',
      checks: {
        eventLoop: {
          status: lagOk ? 'up' : 'down',
          lagMs: roundMs(sample.eventLoopLagMs),
          ...(!lagOk ? { detail: `event loop lag ${roundMs(sample.eventLoopLagMs)}ms` } : {}),
        },
        memory: {
          status: memoryOk ? 'up' : 'down',
          rssMb,
          ...(!memoryOk ? { detail: `rss ${rssMb}MB` } : {}),
        },
      },
    },
  };
}

/** 503 when Redis, the active sandbox, or the temp directory cannot be used. */
export function evaluateReadiness(input: ReadinessInput): ReadinessReport {
  const ok = input.redisOk && input.sandboxOk && input.diskOk;
  return {
    statusCode: ok ? 200 : 503,
    body: {
      status: ok ? 'ready' : 'unavailable',
      checks: {
        redis: check(input.redisOk, input.redisDetail),
        sandbox: {
          ...check(input.sandboxOk, input.sandboxDetail ?? 'sandbox ping failed'),
          backend: input.backend,
        },
        disk: check(input.diskOk, input.diskDetail),
      },
    },
  };
}

export async function sampleLiveness(): Promise<LivenessSample> {
  const start = performance.now();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return {
    eventLoopLagMs: performance.now() - start,
    rssBytes: process.memoryUsage().rss,
  };
}

export async function probeDisk(directory: string = tmpdir()): Promise<{
  ok: boolean;
  detail?: string;
}> {
  const file = join(directory, `agentmesh-ready-${randomUUID()}.tmp`);
  try {
    await writeFile(file, 'ok', { flag: 'wx' });
    await unlink(file);
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  }
}

export async function probeRedis(redis: {
  ping(): Promise<string>;
}): Promise<{ ok: boolean; detail?: string }> {
  try {
    const reply = await redis.ping();
    if (reply === 'PONG') return { ok: true };
    return { ok: false, detail: `unexpected ping reply ${reply}` };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  }
}

export async function probeSandbox(executor: {
  ping(): Promise<boolean>;
}): Promise<{ ok: boolean; detail?: string }> {
  try {
    const ok = await executor.ping();
    return ok ? { ok: true } : { ok: false, detail: 'sandbox ping failed' };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  }
}

function check(ok: boolean, detail: string | undefined): ComponentCheck {
  if (ok) return { status: 'up' };
  return { status: 'down', ...(detail ? { detail } : {}) };
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}
