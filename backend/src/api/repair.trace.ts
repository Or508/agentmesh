import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RepairStreamEvent } from './events/repair.events.js';
import type { RepairJobRecord } from './repair.session.js';
import { logger } from '../lib/logger.js';

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RepairTrace {
  job: RepairJobRecord;
  events: RepairStreamEvent[];
}

export function defaultRepairTraceDir(): string {
  return join(tmpdir(), 'agentmesh-repair-traces');
}

/**
 * Durable copy of a repair job. Writes are serialized per job and the
 * completed event is emitted only after the final write resolves.
 */
export class RepairTraceStore {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly dir = defaultRepairTraceDir()) {}

  enqueue(trace: RepairTrace): void {
    const copy = structuredClone(trace);
    const jobId = copy.job.id;
    const prev = this.tails.get(jobId) ?? Promise.resolve();
    const settled = prev
      .catch(() => undefined)
      .then(() => this.write(copy))
      .then(
        () => undefined,
        (err: unknown) => {
          logger.warn({ err, jobId }, 'Failed to persist repair trace');
        },
      );
    this.tails.set(jobId, settled);
  }

  drain(jobId: string): Promise<void> {
    return this.tails.get(jobId) ?? Promise.resolve();
  }

  async read(jobId: string): Promise<RepairTrace | undefined> {
    if (!JOB_ID.test(jobId)) return undefined;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file(jobId), 'utf8'));
      if (!isTrace(parsed) || parsed.job.id !== jobId) return undefined;
      return parsed;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return undefined;
      throw err;
    }
  }

  private async write(trace: RepairTrace): Promise<void> {
    const jobId = trace.job.id;
    if (!JOB_ID.test(jobId)) throw new Error('Invalid repair job id');
    await mkdir(this.dir, { recursive: true });
    const target = this.file(jobId);
    const tmp = join(this.dir, `.${jobId}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(trace));
      await rm(target, { force: true });
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private file(jobId: string): string {
    return join(this.dir, `${jobId}.json`);
  }
}

function isTrace(value: unknown): value is RepairTrace {
  if (typeof value !== 'object' || value === null) return false;
  const trace = value as RepairTrace;
  return typeof trace.job?.id === 'string' && Array.isArray(trace.events);
}
