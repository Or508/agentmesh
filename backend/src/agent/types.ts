import type { HealingFeedbackEntry } from '../domain/healing/types.js';
import type { ExecutionResult } from '../sandbox/types.js';

export const REPAIR_MAX_ITERATIONS = 3;
export const REPAIR_ITERATION_LIMIT = 10;

export type RepairStatus = 'RESOLVED' | 'FAILED';

export interface WorkspaceFile {
  /** Relative POSIX path inside the sandbox workspace. */
  path: string;
  content: string;
  /**
   * When omitted, test paths are frozen and every other file is writable.
   * The model is never allowed to edit a frozen file.
   */
  writable?: boolean;
}

/** One structured edit. Exactly one of `content` or `unifiedDiff` is set. */
export interface FileEdit {
  path: string;
  /** Complete replacement for the file. */
  content?: string;
  /** Unified diff applied to the file's current content. */
  unifiedDiff?: string;
}

export interface PatchProposal {
  reasoning: string;
  edits: FileEdit[];
}

export interface RepairObserver {
  sandboxExecuting(event: { iteration: number; command: string }): void;
  sandboxResult(event: { iteration: number; result: ExecutionLog }): void;
  /** Live stdout/stderr while the command is still running. */
  sandboxLog?(event: {
    iteration: number;
    stream: 'stdout' | 'stderr';
    data: string;
    sandboxId?: string;
  }): void;
  thinking(event: {
    iteration: number;
    phase: 'analyzing' | 'proposed' | 'rejected';
    reasoning?: string;
    error?: string;
  }): void;
  diffGenerated(event: {
    iteration: number;
    diff: string;
    files: { path: string; content: string }[];
  }): void;
}

export interface RepairRequest {
  /** Shell command or argv executed by `SandboxExecutor.execute` on every verification. */
  command: string | readonly string[];
  files: readonly WorkspaceFile[];
  /** Patch attempts after the initial verification. Defaults to 3. Zero verifies once and stops. */
  maxIterations?: number;
  /** Wall-clock limit passed through to each sandbox run. */
  timeoutMs?: number;
  image?: string;
  signal?: AbortSignal;
  /** Extra instruction shown to the model, such as the bug the tests are pinning. */
  goal?: string;
  /** Progress hook. Failures inside the observer do not fail the repair. */
  observer?: RepairObserver;
  /**
   * Stable id for the healing cursor. A restarted worker that passes the same
   * id resumes at the saved phase instead of repeating completed model calls.
   */
  cursorId?: string;
}

export interface ExecutionLog {
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  durationMs: number;
  timedOut: boolean;
  oomKilled: boolean;
}

export interface RepairIterationLog {
  /** 1-based patch attempt. The initial verification is `baseline`, not an iteration. */
  iteration: number;
  reasoning: string;
  /** Unified diff of the edits that were applied. Empty when the proposal was rejected. */
  diff: string;
  changedFiles: string[];
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  /** False when the proposal was rejected and the sandbox was not re-run. */
  applied: boolean;
  /** Model, validation, or apply failure for this attempt. */
  error?: string;
}

export interface RepairResult {
  status: RepairStatus;
  /** Patch attempts performed. Zero when the initial verification already passed. */
  iterations: number;
  diffs: string[];
  history: RepairIterationLog[];
  /** First sandbox run, before any patch. */
  baseline: ExecutionLog;
  /** Last sandbox run. Equal to `baseline` when no patch was applied. */
  logs: ExecutionLog;
  files: WorkspaceFile[];
  error?: string;
}

export interface RepairFileView {
  path: string;
  content: string;
  writable: boolean;
}

/** What the model sees for one repair attempt. */
export interface RepairContext {
  command: string;
  goal?: string;
  files: readonly RepairFileView[];
  failure: ExecutionLog;
  history: readonly RepairIterationLog[];
  /** Structural verification failures from the healing cursor. Preferred over raw history dumps. */
  feedbackHistory?: readonly HealingFeedbackEntry[];
}

export interface LlmRepairProvider {
  proposePatch(context: RepairContext): Promise<PatchProposal>;
  /** Forget a cached proposal after the syntax filter or the sandbox rejects it. */
  invalidate?(context: RepairContext): Promise<void>;
}

export class RepairError extends Error {
  override readonly name = 'RepairError';

  constructor(
    message: string,
    readonly code: 'invalid-request' | 'aborted' | 'apply' = 'invalid-request',
  ) {
    super(message);
  }
}

export function toExecutionLog(result: ExecutionResult): ExecutionLog {
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.output,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    oomKilled: result.oomKilled,
  };
}

export function passed(log: Pick<ExecutionLog, 'exitCode' | 'timedOut'>): boolean {
  return log.exitCode === 0 && !log.timedOut;
}
