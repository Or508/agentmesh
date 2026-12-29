import { randomUUID } from 'node:crypto';
import type { ExecutionFile, ExecutionResult, SandboxExecutor } from '../sandbox/types.js';
import { normalizeWorkspaceFiles } from '../sandbox/workspacePolicy.js';
import type { AutomationPlanner } from './llmPlanner.js';
import {
  acceptPlan,
  AutomationError,
  clipOutput,
  SANDBOX_COMMAND_MODULE,
  type AutomationPlan,
} from './policy.js';
import type {
  AutomationJobView,
  AutomationResult,
  AutomationRunRequest,
  AutomationStepResult,
} from './types.js';

const JOB_LIMIT = 30;

interface StoredJob {
  view: AutomationJobView;
}

export class AutomationService {
  private readonly jobs = new Map<string, StoredJob>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly executor: SandboxExecutor,
    private readonly planner: AutomationPlanner,
  ) {}

  accept(input: AutomationRunRequest): AutomationJobView {
    const now = new Date().toISOString();
    const view: AutomationJobView = {
      jobId: randomUUID(),
      module: SANDBOX_COMMAND_MODULE,
      status: 'running',
      task: input.task,
      createdAt: now,
      updatedAt: now,
      summary: null,
      steps: [],
    };
    this.jobs.set(view.jobId, { view });
    this.trim();
    const settled = this.settle(view.jobId, input);
    this.pending.set(view.jobId, settled);
    return view;
  }

  get(jobId: string): AutomationJobView | undefined {
    return this.jobs.get(jobId)?.view;
  }

  /** Resolves when the background run for this job has stored its result. */
  wait(jobId: string): Promise<void> {
    return this.pending.get(jobId) ?? Promise.resolve();
  }

  async run(input: AutomationRunRequest): Promise<AutomationResult> {
    const files = normalizeWorkspaceFiles(input.files);
    let plan: AutomationPlan;
    try {
      plan = await this.planner.plan({
        task: input.task,
        filePaths: files.map((file) => file.path),
      });
    } catch (err) {
      return failed(err instanceof Error ? err.message : 'The planner failed');
    }

    let steps;
    try {
      steps = acceptPlan(plan);
    } catch (err) {
      return {
        status: 'rejected',
        module: SANDBOX_COMMAND_MODULE,
        summary: typeof plan.summary === 'string' ? plan.summary : '',
        steps: [],
        error: err instanceof Error ? err.message : 'Plan rejected',
      };
    }

    const executed: AutomationStepResult[] = [];
    const guests = new Set<string>();
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      if (!step) continue;
      let result: ExecutionResult;
      try {
        result = await this.executor.execute(step.argv, {
          files,
          directArgv: true,
          maxOutputBytes: 32_000,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (err) {
        executed.push(
          stopped(step, err instanceof Error ? err.message : 'Sandbox execution failed'),
        );
        executed.push(...steps.slice(index + 1).map((pending) => skipped(pending)));
        return {
          status: 'failed',
          module: SANDBOX_COMMAND_MODULE,
          summary: plan.summary.trim(),
          steps: executed,
          error: err instanceof AutomationError ? err.message : messageOf(err),
        };
      }

      executed.push(finished(step, result));
      const guest = result.containerId || result.jobId;
      if (guests.has(guest)) {
        executed.push(...steps.slice(index + 1).map((pending) => skipped(pending)));
        return {
          status: 'failed',
          module: SANDBOX_COMMAND_MODULE,
          summary: plan.summary.trim(),
          steps: executed,
          error: `A sandbox step reused guest ${guest}`,
        };
      }
      guests.add(guest);
      if (result.exitCode !== 0 || result.timedOut || result.oomKilled || result.aborted) {
        executed.push(...steps.slice(index + 1).map((pending) => skipped(pending)));
        return {
          status: 'failed',
          module: SANDBOX_COMMAND_MODULE,
          summary: plan.summary.trim(),
          steps: executed,
          error: failureReason(result),
        };
      }
    }

    return {
      status: 'completed',
      module: SANDBOX_COMMAND_MODULE,
      summary: plan.summary.trim(),
      steps: executed,
    };
  }

  private async settle(jobId: string, input: AutomationRunRequest): Promise<void> {
    try {
      const result = await this.run(input);
      this.store(jobId, result);
    } catch (err) {
      this.store(jobId, failed(err instanceof Error ? err.message : 'Automation failed'));
    } finally {
      this.pending.delete(jobId);
    }
  }

  private store(jobId: string, result: AutomationResult): void {
    const current = this.jobs.get(jobId);
    if (!current) return;
    current.view = {
      ...current.view,
      status: result.status,
      updatedAt: new Date().toISOString(),
      summary: result.summary,
      steps: result.steps,
      ...(result.error ? { error: result.error } : {}),
    };
  }

  private trim(): void {
    if (this.jobs.size <= JOB_LIMIT) return;
    for (const [id, job] of this.jobs) {
      if (job.view.status === 'running') continue;
      this.jobs.delete(id);
      if (this.jobs.size <= JOB_LIMIT) return;
    }
  }
}

function failed(error: string): AutomationResult {
  return {
    status: 'failed',
    module: SANDBOX_COMMAND_MODULE,
    summary: '',
    steps: [],
    error,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Sandbox execution failed';
}

function failureReason(result: ExecutionResult): string {
  if (result.timedOut) return 'A sandbox step timed out';
  if (result.oomKilled) return 'A sandbox step ran out of memory';
  if (result.aborted) return 'A sandbox step was aborted';
  return `A sandbox step exited ${result.exitCode}`;
}

function finished(
  step: { argv: string[]; rationale: string },
  result: ExecutionResult,
): AutomationStepResult {
  return {
    argv: step.argv,
    rationale: step.rationale,
    skipped: false,
    exitCode: result.exitCode,
    stdout: clipOutput(result.stdout),
    stderr: clipOutput(result.stderr),
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    oomKilled: result.oomKilled,
  };
}

function skipped(step: { argv: string[]; rationale: string }): AutomationStepResult {
  return {
    argv: step.argv,
    rationale: step.rationale,
    skipped: true,
    exitCode: null,
    stdout: '',
    stderr: '',
    durationMs: 0,
    timedOut: false,
    oomKilled: false,
  };
}

function stopped(step: { argv: string[]; rationale: string }, error: string): AutomationStepResult {
  return {
    argv: step.argv,
    rationale: step.rationale,
    skipped: false,
    exitCode: null,
    stdout: '',
    stderr: clipOutput(error),
    durationMs: 0,
    timedOut: false,
    oomKilled: false,
  };
}

export function workspaceFiles(files: readonly ExecutionFile[] | undefined): ExecutionFile[] {
  return normalizeWorkspaceFiles(files);
}
