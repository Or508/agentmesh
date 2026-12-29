import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { RepairResult } from '../agent/types.js';
import { HttpError } from '../http/errors.js';
import { logger } from '../lib/logger.js';
import type { EventBus } from '../events/eventBus.js';
import {
  repairToEnvelope,
  type RepairEventInput,
  type RepairStreamEvent,
} from './events/repair.events.js';
import {
  REPAIR_ADMISSION_LIMIT,
  type RepairJobRecord,
  type RepairListener,
  type RepairSessions,
  type RepairSubmission,
} from './repair.session.js';

const TTL_SECONDS = 60 * 60 * 24;

const ADMIT = `
local n = redis.call('SCARD', KEYS[1])
if n >= tonumber(ARGV[1]) then
  return 0
end
redis.call('SADD', KEYS[1], ARGV[2])
return 1
`;

/**
 * Repair jobs, submissions, and the event log live in Redis. Every API replica
 * can read them, and workers publish progress on one channel.
 */
export class RedisRepairSessionStore implements RepairSessions {
  readonly ready: Promise<unknown>;
  private readonly listeners = new Map<string, Set<RepairListener>>();

  constructor(
    private readonly redis: Redis,
    private readonly subscriber: Redis,
    private readonly prefix = 'agentmesh:repair',
    private readonly mesh?: Pick<EventBus, 'publishEnvelope'>,
  ) {
    this.subscriber.on('message', (_channel, message) => {
      let event: RepairStreamEvent;
      try {
        event = JSON.parse(message) as RepairStreamEvent;
      } catch (err) {
        logger.warn({ err }, 'Dropping malformed repair event');
        return;
      }
      const listeners = this.listeners.get(event.jobId);
      if (!listeners) return;
      for (const listener of listeners) listener(event);
    });
    this.ready = this.subscriber.subscribe(this.channel());
  }

  async create(input: {
    command: string;
    goal?: string;
    maxIterations: number;
    fileCount: number;
  }): Promise<RepairJobRecord> {
    const id = randomUUID();
    const admitted = await this.redis.eval(
      ADMIT,
      1,
      this.activeKey(),
      String(REPAIR_ADMISSION_LIMIT),
      id,
    );
    if (Number(admitted) !== 1) {
      throw new HttpError(429, 'Too many repair jobs are running');
    }
    const now = new Date().toISOString();
    const job: RepairJobRecord = {
      id,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      command: input.command,
      maxIterations: input.maxIterations,
      fileCount: input.fileCount,
      ...(input.goal ? { goal: input.goal } : {}),
    };
    try {
      await this.writeJob(job);
    } catch (err) {
      await this.redis.srem(this.activeKey(), id);
      throw err;
    }
    return job;
  }

  async load(
    jobId: string,
  ): Promise<{ job: RepairJobRecord; events: readonly RepairStreamEvent[] } | undefined> {
    const data = await this.redis.hgetall(this.jobKey(jobId));
    const job = jobFromHash(data);
    if (!job) return undefined;
    const raw = await this.redis.lrange(this.eventsKey(jobId), 0, -1);
    const events: RepairStreamEvent[] = [];
    for (const entry of raw) {
      try {
        events.push(JSON.parse(entry) as RepairStreamEvent);
      } catch (err) {
        logger.warn({ err, jobId }, 'Skipping unreadable repair event');
      }
    }
    return { job, events };
  }

  async saveSubmission(jobId: string, submission: RepairSubmission): Promise<void> {
    await this.redis.set(this.submissionKey(jobId), JSON.stringify(submission), 'EX', TTL_SECONDS);
  }

  async submission(jobId: string): Promise<RepairSubmission | undefined> {
    const raw = await this.redis.get(this.submissionKey(jobId));
    if (!raw) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSubmission(parsed) ? parsed : undefined;
    } catch (err) {
      logger.warn({ err, jobId }, 'Repair submission is unreadable');
      return undefined;
    }
  }

  async publish(jobId: string, event: RepairEventInput): Promise<RepairStreamEvent> {
    return this.append(jobId, event);
  }

  async emitAfterPersist(jobId: string, event: RepairEventInput): Promise<void> {
    await this.append(jobId, event);
  }

  async complete(jobId: string, result: RepairResult): Promise<void> {
    const loaded = await this.load(jobId);
    if (!loaded || loaded.job.status !== 'running') return;
    const job: RepairJobRecord = {
      ...loaded.job,
      status: result.status,
      result,
      updatedAt: new Date().toISOString(),
      ...(result.error ? { error: result.error } : {}),
    };
    await this.writeJob(job);
    await this.redis.srem(this.activeKey(), jobId);
    await this.redis.del(this.submissionKey(jobId));
  }

  async fail(jobId: string, error: string): Promise<void> {
    const loaded = await this.load(jobId);
    if (!loaded) return;
    const files = (await this.submission(jobId))?.files ?? loaded.job.result?.files ?? [];
    if (loaded.job.status === 'running') {
      const empty: RepairResult['logs'] = {
        exitCode: -1,
        stdout: '',
        stderr: '',
        output: '',
        durationMs: 0,
        timedOut: false,
        oomKilled: false,
      };
      await this.complete(jobId, {
        status: 'FAILED',
        iterations: 0,
        diffs: [],
        history: [],
        baseline: empty,
        logs: empty,
        files: [...files],
        error,
      });
    }
    const fresh = await this.load(jobId);
    if (fresh?.events.at(-1)?.type === 'job:completed') return;
    await this.emitAfterPersist(jobId, {
      type: 'job:completed',
      status: 'FAILED',
      iterations: 0,
      diffs: [],
      files: [...files],
      error,
    });
  }

  async subscribe(jobId: string, listener: RepairListener): Promise<() => void> {
    await this.ready;
    const set = this.listeners.get(jobId) ?? new Set<RepairListener>();
    set.add(listener);
    this.listeners.set(jobId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(jobId);
    };
  }

  private async append(jobId: string, event: RepairEventInput): Promise<RepairStreamEvent> {
    const seq = await this.redis.incr(this.seqKey(jobId));
    const stored = {
      ...event,
      id: randomUUID(),
      jobId,
      seq,
      timestamp: new Date().toISOString(),
    } as RepairStreamEvent;
    const payload = JSON.stringify(stored);
    await this.redis
      .multi()
      .rpush(this.eventsKey(jobId), payload)
      .expire(this.eventsKey(jobId), TTL_SECONDS)
      .expire(this.seqKey(jobId), TTL_SECONDS)
      .hset(this.jobKey(jobId), 'updatedAt', stored.timestamp)
      .publish(this.channel(), payload)
      .exec();
    if (this.mesh) await this.mesh.publishEnvelope(repairToEnvelope(stored));
    return stored;
  }

  private async writeJob(job: RepairJobRecord): Promise<void> {
    const fields: Record<string, string> = {
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      command: job.command,
      maxIterations: String(job.maxIterations),
      fileCount: String(job.fileCount),
    };
    if (job.goal) fields.goal = job.goal;
    if (job.error) fields.error = job.error;
    if (job.result) fields.result = JSON.stringify(job.result);
    await this.redis.hset(this.jobKey(job.id), fields);
    await this.redis.expire(this.jobKey(job.id), TTL_SECONDS);
  }

  private channel(): string {
    return `${this.prefix}:channel`;
  }

  private activeKey(): string {
    return `${this.prefix}:active`;
  }

  private jobKey(jobId: string): string {
    return `${this.prefix}:job:${jobId}`;
  }

  private eventsKey(jobId: string): string {
    return `${this.prefix}:events:${jobId}`;
  }

  private seqKey(jobId: string): string {
    return `${this.prefix}:seq:${jobId}`;
  }

  private submissionKey(jobId: string): string {
    return `${this.prefix}:submission:${jobId}`;
  }
}

function jobFromHash(data: Record<string, string>): RepairJobRecord | undefined {
  if (
    !data.id ||
    (data.status !== 'running' && data.status !== 'RESOLVED' && data.status !== 'FAILED')
  ) {
    return undefined;
  }
  const maxIterations = Number(data.maxIterations);
  const fileCount = Number(data.fileCount);
  if (!Number.isInteger(maxIterations) || !Number.isInteger(fileCount)) return undefined;
  let result: RepairResult | undefined;
  if (data.result) {
    try {
      result = JSON.parse(data.result) as RepairResult;
    } catch {
      return undefined;
    }
  }
  return {
    id: data.id,
    status: data.status,
    createdAt: data.createdAt ?? '',
    updatedAt: data.updatedAt ?? '',
    command: data.command ?? '',
    maxIterations,
    fileCount,
    ...(data.goal ? { goal: data.goal } : {}),
    ...(data.error ? { error: data.error } : {}),
    ...(result ? { result } : {}),
  };
}

function isSubmission(value: unknown): value is RepairSubmission {
  if (!value || typeof value !== 'object') return false;
  const record = value as RepairSubmission;
  const commandOk =
    typeof record.command === 'string' ||
    (Array.isArray(record.command) && record.command.every((part) => typeof part === 'string'));
  const filesOk =
    Array.isArray(record.files) &&
    record.files.every(
      (file) =>
        !!file &&
        typeof file === 'object' &&
        typeof file.path === 'string' &&
        typeof file.content === 'string',
    );
  return commandOk && filesOk && typeof record.maxIterations === 'number';
}
