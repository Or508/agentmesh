import { randomUUID } from 'node:crypto';
import type { RepairResult, WorkspaceFile } from '../agent/types.js';
import { HttpError } from '../http/errors.js';
import {
  RepairEventBus,
  type RepairEventInput,
  type RepairStreamEvent,
} from './events/repair.events.js';
import { RepairTraceStore, type RepairTrace } from './repair.trace.js';

/** Global cap on repairs admitted across API replicas. Worker concurrency is lower. */
export const REPAIR_ADMISSION_LIMIT = 8;
const MAX_RETAINED = 100;

export interface RepairSubmission {
  command: string | readonly string[];
  files: readonly WorkspaceFile[];
  maxIterations: number;
  timeoutMs?: number;
  goal?: string;
}

export interface RepairJobRecord {
  id: string;
  status: 'running' | 'RESOLVED' | 'FAILED';
  createdAt: string;
  updatedAt: string;
  command: string;
  goal?: string;
  maxIterations: number;
  fileCount: number;
  result?: RepairResult;
  error?: string;
}

export type RepairListener = (event: RepairStreamEvent) => void;

/**
 * Shared repair state. The in-memory store serves one process. The Redis store
 * is what API replicas and workers use.
 */
export interface RepairSessions {
  create(input: {
    command: string;
    goal?: string;
    maxIterations: number;
    fileCount: number;
  }): Promise<RepairJobRecord>;
  load(
    jobId: string,
  ): Promise<{ job: RepairJobRecord; events: readonly RepairStreamEvent[] } | undefined>;
  saveSubmission(jobId: string, submission: RepairSubmission): Promise<void>;
  submission(jobId: string): Promise<RepairSubmission | undefined>;
  publish(jobId: string, event: RepairEventInput): Promise<RepairStreamEvent>;
  emitAfterPersist(jobId: string, event: RepairEventInput): Promise<void>;
  complete(jobId: string, result: RepairResult): Promise<void>;
  fail(jobId: string, error: string): Promise<void>;
  subscribe(jobId: string, listener: RepairListener): Promise<() => void>;
}

export class RepairSessionStore implements RepairSessions {
  readonly events = new RepairEventBus();
  private readonly jobs = new Map<string, RepairJobRecord>();
  private readonly submissions = new Map<string, RepairSubmission>();

  constructor(private readonly traces = new RepairTraceStore()) {}

  async create(input: {
    command: string;
    goal?: string;
    maxIterations: number;
    fileCount: number;
  }): Promise<RepairJobRecord> {
    const running = [...this.jobs.values()].filter((job) => job.status === 'running').length;
    if (running >= REPAIR_ADMISSION_LIMIT) {
      throw new HttpError(429, 'Too many repair jobs are running');
    }
    const now = new Date().toISOString();
    const job: RepairJobRecord = {
      id: randomUUID(),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      command: input.command,
      maxIterations: input.maxIterations,
      fileCount: input.fileCount,
      ...(input.goal ? { goal: input.goal } : {}),
    };
    this.jobs.set(job.id, job);
    this.evict();
    return job;
  }

  get(jobId: string): RepairJobRecord | undefined {
    return this.jobs.get(jobId);
  }

  async load(
    jobId: string,
  ): Promise<{ job: RepairJobRecord; events: readonly RepairStreamEvent[] } | undefined> {
    const job = this.jobs.get(jobId);
    if (job) return { job, events: this.events.historyOf(jobId) };
    return this.traces.read(jobId);
  }

  async saveSubmission(jobId: string, submission: RepairSubmission): Promise<void> {
    this.submissions.set(jobId, submission);
  }

  async submission(jobId: string): Promise<RepairSubmission | undefined> {
    return this.submissions.get(jobId);
  }

  async publish(jobId: string, event: RepairEventInput): Promise<RepairStreamEvent> {
    const stored = this.events.publish(jobId, event);
    this.touch(jobId);
    this.persist(jobId);
    return stored;
  }

  async emitAfterPersist(jobId: string, event: RepairEventInput): Promise<void> {
    const stored = this.events.record(jobId, event);
    this.touch(jobId);
    this.persist(jobId);
    await this.traces.drain(jobId);
    this.events.emit(stored);
  }

  async complete(jobId: string, result: RepairResult): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') return;
    job.status = result.status;
    job.result = result;
    job.error = result.error;
    job.updatedAt = new Date().toISOString();
    this.submissions.delete(jobId);
    this.evict();
  }

  async fail(jobId: string, error: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const files = this.submissions.get(jobId)?.files ?? job.result?.files ?? [];
    if (job.status === 'running') await this.complete(jobId, failedResult(files, error));
    if (this.events.historyOf(jobId).at(-1)?.type === 'job:completed') return;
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
    return this.events.subscribe(jobId, listener);
  }

  private touch(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job) job.updatedAt = new Date().toISOString();
  }

  private persist(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const trace: RepairTrace = {
      job,
      events: [...this.events.historyOf(jobId)],
    };
    this.traces.enqueue(trace);
  }

  private evict(): void {
    if (this.jobs.size <= MAX_RETAINED) return;
    for (const [id, job] of this.jobs) {
      if (job.status === 'running') continue;
      this.jobs.delete(id);
      this.submissions.delete(id);
      this.events.forget(id);
      if (this.jobs.size <= MAX_RETAINED) return;
    }
  }
}

function failedResult(files: readonly WorkspaceFile[], error: string): RepairResult {
  const empty: RepairResult['logs'] = {
    exitCode: -1,
    stdout: '',
    stderr: '',
    output: '',
    durationMs: 0,
    timedOut: false,
    oomKilled: false,
  };
  return {
    status: 'FAILED',
    iterations: 0,
    diffs: [],
    history: [],
    baseline: empty,
    logs: empty,
    files: [...files],
    error,
  };
}
