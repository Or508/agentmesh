import { UnrecoverableError } from 'bullmq';
import type { RepairService } from '../agent/repair.service.js';
import { RepairError, type RepairObserver, type RepairResult } from '../agent/types.js';
import { ConfigurationError, HealingInfrastructureError } from '../lib/errors.js';
import {
  repairJobData,
  type RepairQueueJob,
  type RepairRuntimeOverrides,
} from '../queue/repairQueue.js';
import { logger } from '../lib/logger.js';
import { tail } from '../lib/text.js';
import {
  type RepairJobRecord,
  type RepairSessions,
  type RepairSubmission,
} from './repair.session.js';

const STREAM_OUTPUT_CHARS = 8_000;

export type { RepairSubmission } from './repair.session.js';

export interface RepairDispatch {
  enqueue(job: RepairQueueJob): Promise<void>;
}

/**
 * Accepts a repair request and hands it to a dispatcher. The API process
 * enqueues; a worker calls `run`. Tests use a dispatcher that runs inline.
 */
export class RepairOrchestrator {
  constructor(
    private readonly repair: RepairService,
    readonly sessions: RepairSessions,
    private readonly dispatch: RepairDispatch,
  ) {}

  async accept(input: RepairSubmission): Promise<RepairJobRecord> {
    const command = commandText(input.command);
    const job = await this.sessions.create({
      command,
      maxIterations: input.maxIterations,
      fileCount: input.files.length,
      ...(input.goal ? { goal: input.goal } : {}),
    });
    try {
      await this.sessions.saveSubmission(job.id, input);
      await this.sessions.publish(job.id, {
        type: 'job:started',
        command,
        fileCount: input.files.length,
        maxIterations: input.maxIterations,
        ...(input.goal ? { goal: input.goal } : {}),
      });
      await this.dispatch.enqueue(repairJobData(job.id, input));
    } catch (err) {
      await this.sessions.fail(job.id, err instanceof Error ? err.message : String(err));
      throw err;
    }
    return job;
  }

  async run(jobId: string, overrides?: RepairRuntimeOverrides): Promise<void> {
    const loaded = await this.sessions.load(jobId);
    if (!loaded || loaded.job.status !== 'running') return;
    const input = await this.sessions.submission(jobId);
    if (!input) {
      await this.sessions.fail(jobId, 'Repair submission is missing');
      return;
    }
    const command = commandText(input.command);
    const observer: RepairObserver = {
      sandboxExecuting: async ({ iteration }) => {
        await this.sessions.publish(jobId, { type: 'sandbox:executing', iteration, command });
      },
      sandboxLog: async ({ iteration, stream, data, sandboxId }) => {
        await this.sessions.publish(jobId, {
          type: 'sandbox:log',
          iteration,
          stream,
          data,
          ...(sandboxId ? { sandboxId } : {}),
        });
      },
      sandboxResult: async ({ iteration, result }) => {
        await this.sessions.publish(jobId, {
          type: 'sandbox:result',
          iteration,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          stdout: tail(result.stdout, STREAM_OUTPUT_CHARS),
          stderr: tail(result.stderr, STREAM_OUTPUT_CHARS),
        });
      },
      thinking: async ({ iteration, phase, reasoning, error }) => {
        await this.sessions.publish(jobId, {
          type: 'agent:thinking',
          iteration,
          phase,
          ...(reasoning ? { reasoning } : {}),
          ...(error ? { error } : {}),
        });
      },
      diffGenerated: async ({ iteration, diff, files }) => {
        await this.sessions.publish(jobId, {
          type: 'agent:diff_generated',
          iteration,
          diff,
          files,
        });
      },
    };

    try {
      const result = await this.repair.repair({
        command: input.command,
        files: input.files,
        maxIterations: overrides?.maxIterations ?? input.maxIterations,
        ...(overrides?.timeoutMs !== undefined
          ? { timeoutMs: overrides.timeoutMs }
          : input.timeoutMs !== undefined
            ? { timeoutMs: input.timeoutMs }
            : {}),
        ...(input.goal ? { goal: input.goal } : {}),
        cursorId: jobId,
        observer,
      });
      await this.finish(jobId, result);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error({ err, jobId }, 'Repair job failed');
      // Infrastructure faults and runner crashes leave the session running so a
      // BullMQ retry can resume the cursor. Permanent failures complete the job.
      if (err instanceof HealingInfrastructureError) throw err;
      if (err instanceof ConfigurationError || err instanceof RepairError) {
        await this.finish(jobId, {
          status: 'FAILED',
          iterations: 0,
          diffs: [],
          history: [],
          baseline: emptyLog(),
          logs: emptyLog(),
          files: [...input.files],
          error,
        });
        throw new UnrecoverableError(error);
      }
      throw err;
    }
  }

  private async finish(jobId: string, result: RepairResult): Promise<void> {
    await this.sessions.complete(jobId, result);
    await this.sessions.emitAfterPersist(jobId, {
      type: 'job:completed',
      status: result.status,
      iterations: result.iterations,
      diffs: result.diffs,
      files: result.files,
      ...(result.error ? { error: result.error } : {}),
    });
  }
}

function commandText(command: string | readonly string[]): string {
  return typeof command === 'string' ? command.trim() : command.join(' ');
}

function emptyLog(): RepairResult['logs'] {
  return {
    exitCode: -1,
    stdout: '',
    stderr: '',
    output: '',
    durationMs: 0,
    timedOut: false,
    oomKilled: false,
  };
}
