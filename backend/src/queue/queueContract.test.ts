import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { freshHealingCursor, MemoryHealingCursorStore } from '../domain/healing/store.js';
import { incidentPayloadSchema } from '../domain/incident.js';
import { HealingInfrastructureError, InfraFailureError } from '../lib/errors.js';
import type { IncidentOutcome } from '../agents/orchestrator.js';
import {
  deadLetterData,
  parkIncidentJob,
  replayIncidentJob,
  shouldDeadLetter,
  type DlqJob,
  type IncidentJobHandle,
} from './dlq/incidentDlq.js';
import { acknowledgeDeadLetter } from './dlq/dlqWorker.js';
import { incidentJobData, type IncidentJobData } from './incidentQueue.js';
import { processIncidentJob } from './processIncidentJob.js';
import { processRepairJob } from './processRepairJob.js';
import { repairJobData } from './repairQueue.js';

function outcome(phase: IncidentOutcome['phase']): IncidentOutcome {
  return {
    incidentId: 'inc-1',
    status: phase === 'resolved' ? 'resolved' : 'failed',
    attempts: 1,
    phase,
  };
}

function progressJob(
  data: IncidentJobData = { incidentId: 'inc-1', repoUrl: 'acme/app', targetBranch: 'main' },
) {
  return {
    data,
    updateProgress: vi.fn(async () => undefined),
  };
}

class FakeHandle implements IncidentJobHandle {
  removed = false;
  constructor(
    readonly data: IncidentJobData,
    private readonly state: string,
  ) {}
  async getState(): Promise<string> {
    return this.state;
  }
  async remove(): Promise<void> {
    this.removed = true;
  }
}

class FakeDlqJob implements DlqJob {
  removed = false;
  constructor(
    readonly data: IncidentJobData & {
      failedReason: string;
      attemptsMade: number;
      failedAt: string;
    },
  ) {}
  async remove(): Promise<void> {
    this.removed = true;
  }
}

describe('queue contract', () => {
  it('keeps incident jobs to references and overrides', () => {
    const payload = incidentPayloadSchema.parse({
      title: 'coupon',
      logs: 'x'.repeat(5_000),
      repository: { url: 'acme/checkout', ref: 'release' },
    });
    const data = incidentJobData(
      { id: 'inc-1', payload },
      { maxPatchRetries: 2, timeoutMs: 30_000 },
    );
    expect(data).toEqual({
      incidentId: 'inc-1',
      repoUrl: 'acme/checkout',
      targetBranch: 'release',
      overrides: { maxPatchRetries: 2, timeoutMs: 30_000 },
    });
    expect(JSON.stringify(data)).not.toContain('xxxx');
  });

  it('keeps repair jobs to the cursor id and runtime overrides', () => {
    expect(
      repairJobData('job-1', { maxIterations: 3, timeoutMs: 1_000 }, { targetBranch: 'main' }),
    ).toEqual({
      jobId: 'job-1',
      targetBranch: 'main',
      overrides: { maxIterations: 3, timeoutMs: 1_000 },
    });
  });

  it.each(['resolved', 'exhausted'] as const)(
    'completes a %s incident without throwing and marks the job finished',
    async (phase) => {
      const job = progressJob();
      const result = await processIncidentJob(job, async () => outcome(phase));
      expect(result.phase).toBe(phase);
      expect(job.updateProgress).toHaveBeenCalledWith(100);
    },
  );

  it('rethrows an infrastructure failure as InfraFailureError and does not complete the job', async () => {
    const job = progressJob();
    const error = await processIncidentJob(job, async () => {
      throw new HealingInfrastructureError('docker down');
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(InfraFailureError);
    expect(error).toMatchObject({ name: 'InfraFailureError', message: 'docker down' });
    expect(job.updateProgress).not.toHaveBeenCalled();
  });

  it('lets configuration errors skip BullMQ backoff', async () => {
    const job = progressJob();
    await expect(
      processIncidentJob(job, async () => {
        throw new UnrecoverableError('OPENAI_API_KEY must be set');
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(job.updateProgress).not.toHaveBeenCalled();
  });

  it('leaves a runner crash retryable without relabeling it as an infrastructure failure', async () => {
    const job = progressJob();
    await expect(
      processIncidentJob(job, async () => {
        throw new Error('worker crashed');
      }),
    ).rejects.toThrow('worker crashed');
    expect(job.updateProgress).not.toHaveBeenCalled();
  });

  it('completes a repair that returns and rethrows infrastructure failures', async () => {
    const job = {
      data: repairJobData('job-1', { maxIterations: 2 }),
      updateProgress: vi.fn(async () => undefined),
    };
    const run = vi.fn(async () => undefined);
    await processRepairJob(job, run);
    expect(run).toHaveBeenCalledWith('job-1', { maxIterations: 2 });
    expect(job.updateProgress).toHaveBeenCalledWith(100);

    job.updateProgress.mockClear();
    await expect(
      processRepairJob(job, async () => {
        throw new HealingInfrastructureError('sandbox unreachable');
      }),
    ).rejects.toMatchObject({ name: 'InfraFailureError', message: 'sandbox unreachable' });
    expect(job.updateProgress).not.toHaveBeenCalled();
  });
});

describe('incident dead-letter queue', () => {
  it('parks a job only after the BullMQ attempts are spent', () => {
    expect(shouldDeadLetter(1)).toBe(false);
    expect(shouldDeadLetter(2)).toBe(false);
    expect(shouldDeadLetter(3)).toBe(true);
    const letter = deadLetterData(
      { data: { incidentId: 'inc-1', repoUrl: 'acme/app', targetBranch: 'main' }, attemptsMade: 3 },
      new InfraFailureError('docker down'),
      '2026-10-28T00:00:00.000Z',
    );
    expect(letter).toEqual({
      incidentId: 'inc-1',
      repoUrl: 'acme/app',
      targetBranch: 'main',
      failedReason: 'docker down',
      attemptsMade: 3,
      failedAt: '2026-10-28T00:00:00.000Z',
    });
  });

  it('replays a dead-lettered incident without clearing the healing cursor', async () => {
    const cursors = new MemoryHealingCursorStore();
    const cursor = freshHealingCursor(3);
    cursor.phase = 'verifying';
    cursor.budgets.patchAttempts = 1;
    await cursors.save('inc-1', cursor, '{"attempt":1}');
    const clear = vi.spyOn(cursors, 'clear');

    const failed = new FakeHandle(
      { incidentId: 'inc-1', repoUrl: 'acme/app', targetBranch: 'main' },
      'failed',
    );
    const dead = new FakeDlqJob({
      ...failed.data,
      overrides: { maxPatchRetries: 4 },
      failedReason: 'docker down',
      attemptsMade: 3,
      failedAt: '2026-10-28T00:00:00.000Z',
    });
    const added: IncidentJobData[] = [];
    const replayed = await replayIncidentJob(
      {
        incidentQueue: {
          async getJob() {
            return failed.removed ? undefined : failed;
          },
          async add(_name, data) {
            added.push(data);
          },
        },
        incidentDlq: {
          async getJob() {
            return dead.removed ? undefined : dead;
          },
        },
      },
      'inc-1',
    );

    expect(replayed).toEqual({
      incidentId: 'inc-1',
      repoUrl: 'acme/app',
      targetBranch: 'main',
      overrides: { maxPatchRetries: 4 },
    });
    expect(added).toEqual([replayed]);
    expect(failed.removed).toBe(true);
    expect(dead.removed).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    expect(await cursors.load('inc-1')).toMatchObject({
      phase: 'verifying',
      budgets: { patchAttempts: 1 },
    });
    expect(await cursors.loadAttachment('inc-1')).toBe('{"attempt":1}');
  });

  it('refuses to replay a job that is still in flight', async () => {
    const active = new FakeHandle({ incidentId: 'inc-1' }, 'active');
    await expect(
      replayIncidentJob(
        {
          incidentQueue: {
            async getJob() {
              return active;
            },
            async add() {
              throw new Error('should not enqueue');
            },
          },
          incidentDlq: {
            async getJob() {
              return undefined;
            },
          },
        },
        'inc-1',
      ),
    ).rejects.toThrow('already active');
    expect(active.removed).toBe(false);
  });

  it('replaces an existing dead letter when the same incident fails again', async () => {
    const first = new FakeDlqJob({
      incidentId: 'inc-1',
      failedReason: 'first',
      attemptsMade: 3,
      failedAt: '2026-10-28T00:00:00.000Z',
    });
    const added: unknown[] = [];
    await parkIncidentJob(
      {
        async getJob() {
          return first.removed ? undefined : first;
        },
        async add(_name, data) {
          added.push(data);
        },
      },
      { data: { incidentId: 'inc-1', targetBranch: 'main' }, attemptsMade: 3 },
      new InfraFailureError('second'),
    );
    expect(first.removed).toBe(true);
    expect(added).toMatchObject([
      { incidentId: 'inc-1', targetBranch: 'main', failedReason: 'second' },
    ]);
  });

  it('acknowledges a dead letter without throwing', async () => {
    await expect(
      acknowledgeDeadLetter({
        incidentId: 'inc-1',
        failedReason: 'docker down',
        attemptsMade: 3,
        failedAt: '2026-10-28T00:00:00.000Z',
      }),
    ).resolves.toBeUndefined();
  });
});
