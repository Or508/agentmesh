import { randomUUID } from 'node:crypto';
import { applyPatch } from 'diff';
import { env } from '../config/env.js';
import {
  freshHealingCursor,
  MemoryHealingCursorStore,
  type HealingCursorStore,
} from '../domain/healing/store.js';
import { settleHealingStep } from '../domain/healing/retry.js';
import { transitionHealingLoop } from '../domain/healing/transition.js';
import {
  isTerminalPhase,
  type HealingCursor,
  type HealingPhase,
  type HealingSignal,
} from '../domain/healing/types.js';
import type { MeshEventInput } from '../domain/events.js';
import type { CursorDrain } from '../lifecycle/registry.js';
import { ConfigurationError } from '../lib/errors.js';
import { RateLimitExceededError } from '../ratelimit/errors.js';
import { logger } from '../lib/logger.js';
import { normalizeNewlines } from '../lib/text.js';
import { fileDiff } from '../patching/diff.js';
import { syntaxRejectionSummary, validateBuffers } from '../patching/syntax/apply.js';
import { createSyntaxValidator } from '../patching/syntax/composite.js';
import {
  assertSafeRelativePath,
  assertUnifiedDiffPaths,
  DEFAULT_WORKSPACE_QUOTA,
  normalizeWorkspaceFiles,
} from '../sandbox/workspacePolicy.js';
import { sandboxInfraFault } from '../sandbox/infraFault.js';
import {
  recordAstRejection,
  recordFuzzyAdjustments,
  recordHealingTransition,
} from '../telemetry/record.js';
import {
  ResilientPatchApplicator,
  type FuzzyAdjustment,
} from '../patching/fuzzy/ResilientPatchApplicator.js';
import type { SandboxPoolManager } from '../sandbox/pool/SandboxPoolManager.js';
import {
  currentSandboxLease,
  noteLease,
  runWithLeaseFrame,
  runWithSandboxLease,
  sandboxCommand,
} from '../sandbox/session/lease.js';
import type { ExecutionResult, SandboxExecutor } from '../sandbox/types.js';
import { StructuredLlmRepairProvider } from './llm.provider.js';
import {
  REPAIR_ITERATION_LIMIT,
  REPAIR_MAX_ITERATIONS,
  RepairError,
  passed,
  toExecutionLog,
  type ExecutionLog,
  type FileEdit,
  type LlmRepairProvider,
  type PatchProposal,
  type RepairContext,
  type RepairFileView,
  type RepairIterationLog,
  type RepairObserver,
  type RepairRequest,
  type RepairResult,
  type WorkspaceFile,
} from './types.js';

const TEST_PATH =
  /(^|\/)(test|tests|__tests__)\/|(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|(^|\/)[^/]+_test\.py$/;

export interface RepairServiceOptions {
  executor: SandboxExecutor;
  llm: LlmRepairProvider;
  maxIterations?: number;
  timeoutMs?: number;
  /** When omitted, cursors live in memory for this service only. */
  cursors?: HealingCursorStore;
  /** Publishes `loop:transition` after each cursor that was actually saved. */
  publish?: (event: MeshEventInput) => Promise<unknown>;
  /** Shutdown asks the in-flight step to persist the cursor it already holds. */
  inflight?: Pick<CursorDrain, 'track'>;
  /** When set, one session container serves the whole repair. */
  pool?: SandboxPoolManager;
}

/**
 * Verifies a workspace in the sandbox and, while the command fails, asks the model
 * for structured file edits. Each accepted edit is verified by a fresh `execute`.
 */
interface RepairWork {
  files: WorkspaceFile[];
  history: RepairIterationLog[];
  command: string;
  goal?: string;
  baseline?: ExecutionLog;
  logs?: ExecutionLog;
  baselineDone: boolean;
  /** Signal already produced. Kept until the transition that consumes it is saved. */
  pending?: { signal: HealingSignal };
  /** Accepted patch waiting for verification. */
  pendingApply?: {
    iteration: number;
    reasoning: string;
    diff: string;
    changedFiles: string[];
    /** Prompt context that produced this patch. Used to dirty the response cache if verification fails. */
    context?: RepairContext;
  };
}

export class RepairService {
  private readonly executor: SandboxExecutor;
  private readonly llm: LlmRepairProvider;
  private readonly maxIterations: number;
  private readonly timeoutMs: number | undefined;
  private readonly cursors: HealingCursorStore;
  private readonly publish: RepairServiceOptions['publish'];
  private readonly inflight: RepairServiceOptions['inflight'];
  private readonly pool: SandboxPoolManager | undefined;

  constructor(options: RepairServiceOptions) {
    this.executor = options.executor;
    this.llm = options.llm;
    this.maxIterations = resolveIterations(options.maxIterations, REPAIR_MAX_ITERATIONS);
    this.timeoutMs = options.timeoutMs;
    this.cursors = options.cursors ?? new MemoryHealingCursorStore();
    this.publish = options.publish;
    this.inflight = options.inflight;
    this.pool = options.pool;
  }

  async repair(request: RepairRequest): Promise<RepairResult> {
    if (!this.pool) return this.repairOnce(request);
    const jobId = request.cursorId && request.cursorId.trim().length > 0 ? request.cursorId : randomUUID();
    const frame = { dirty: false, corrupted: false };
    const session = await this.pool.acquire(jobId);
    try {
      return await runWithLeaseFrame(frame, () =>
        runWithSandboxLease(session, () => this.repairOnce(request)),
      );
    } finally {
      await this.pool.release(session, { dirty: frame.dirty, corrupted: frame.corrupted });
    }
  }

  private async repairOnce(request: RepairRequest): Promise<RepairResult> {
    if (request.signal?.aborted) {
      throw new RepairError('Repair was aborted before verification', 'aborted');
    }
    const maxIterations = resolveIterations(request.maxIterations, this.maxIterations);
    const id = request.cursorId ?? randomUUID();
    const existing = await this.cursors.load(id);
    const work = readWork(await this.cursors.loadAttachment(id), request);
    let cursor = existing ?? freshHealingCursor(maxIterations);
    const persist = (current: HealingCursor) =>
      this.cursors.save(id, current, JSON.stringify(work));
    const releaseInflight = this.inflight?.track({
      persist: () => persist(cursor),
    });

    try {
      if (!existing) {
        const previous = cursor;
        const entered = transitionHealingLoop(cursor, { type: 'start' });
        if (!entered.accepted) throw new Error('Healing loop did not enter baseline');
        cursor = entered.cursor;
        await persist(cursor);
        await this.emitTransition(id, previous, cursor, 'start');
      }

      while (!isTerminalPhase(cursor.phase)) {
        const signal = await this.nextSignal(
          cursor.phase,
          work,
          request,
          () => persist(cursor),
          cursor,
        );
        const previous = cursor;
        const result = transitionHealingLoop(cursor, signal);
        if (!result.accepted) {
          throw new Error(`Healing signal ${signal.type} is not accepted in phase ${cursor.phase}`);
        }
        cursor = await settleHealingStep(previous, signal, result.cursor, persist);
        await this.emitTransition(id, previous, cursor, signal.type);
      }
    } catch (err) {
      if (err instanceof RepairHalted) return err.result;
      throw err;
    } finally {
      releaseInflight?.();
    }

    return resultOf(cursor, work);
  }

  private async nextSignal(
    phase: HealingPhase,
    work: RepairWork,
    request: RepairRequest,
    checkpoint: () => Promise<void>,
    cursor: HealingCursor,
  ): Promise<HealingSignal> {
    if (work.pending && (phase === 'proposing' || phase === 'verifying')) {
      const signal = work.pending.signal;
      work.pending = undefined;
      return signal;
    }

    switch (phase) {
      case 'baseline':
        return this.baselineSignal(work, request, checkpoint);
      case 'proposing':
        return this.proposeSignal(work, request, checkpoint, cursor);
      case 'verifying':
        return this.verifySignal(work, request, checkpoint);
      default:
        throw new Error(`Healing phase ${phase} has no repair step`);
    }
  }

  private async baselineSignal(
    work: RepairWork,
    request: RepairRequest,
    checkpoint: () => Promise<void>,
  ): Promise<HealingSignal> {
    if (!work.baselineDone) {
      this.assertRunning(request);
      let run: ExecutionResult;
      try {
        run = await this.execute(request, work.files, 0);
      } catch (err) {
        const fault = sandboxInfraFault(err);
        if (fault) return fault;
        throw err;
      }
      const baseline = toExecutionLog(run);
      if (run.aborted) {
        throw new RepairHalted(failed(0, [], baseline, baseline, work.files, 'Repair aborted'));
      }
      work.baseline = baseline;
      work.logs = baseline;
      work.baselineDone = true;
      await checkpoint();
    }
    if (!work.baseline) throw new Error('Baseline run is missing');
    if (passed(work.baseline)) return { type: 'tests_passed' };
    if (!work.files.some((file) => isWritable(file))) {
      return { type: 'fatal_error', message: 'No writable source files in the workspace' };
    }
    return testSignal(work.baseline);
  }

  private async proposeSignal(
    work: RepairWork,
    request: RepairRequest,
    checkpoint: () => Promise<void>,
    cursor: HealingCursor,
  ): Promise<HealingSignal> {
    this.assertRunning(request);
    const iteration = work.history.length + 1;
    const logs = work.logs ?? work.baseline;
    if (!logs) throw new Error('Repair has no sandbox log to repair from');
    const context: RepairContext = {
      command: work.command,
      ...(work.goal ? { goal: work.goal } : {}),
      files: work.files.map(toView),
      failure: logs,
      history: work.history,
      ...(cursor.feedbackHistory?.length ? { feedbackHistory: cursor.feedbackHistory } : {}),
    };
    await notify(request.observer, (observer) =>
      observer.thinking({ iteration, phase: 'analyzing' }),
    );

    let proposal: PatchProposal;
    try {
      proposal = await this.llm.proposePatch(context);
    } catch (err) {
      if (err instanceof ConfigurationError || err instanceof RateLimitExceededError) throw err;
      const error = messageOf(err);
      work.history.push(rejected(iteration, logs, '', '', error));
      await notify(request.observer, (observer) =>
        observer.thinking({ iteration, phase: 'rejected', error }),
      );
      logger.warn({ iteration, err: error }, 'Repair model call failed');
      return this.hold({ type: 'model_error', message: error }, work, checkpoint);
    }

    await notify(request.observer, (observer) =>
      observer.thinking({ iteration, phase: 'proposed', reasoning: proposal.reasoning }),
    );

    let applied: AppliedPatch;
    try {
      applied = applyProposal(work.files, proposal);
    } catch (err) {
      if (!(err instanceof RepairError)) throw err;
      work.history.push(rejected(iteration, logs, proposal.reasoning, '', err.message));
      await notify(request.observer, (observer) =>
        observer.thinking({
          iteration,
          phase: 'rejected',
          reasoning: proposal.reasoning,
          error: err.message,
        }),
      );
      logger.warn({ iteration, err: err.message }, 'Repair patch rejected');
      await this.forgetProposal(context);
      return this.hold({ type: 'diff_rejected', reason: err.message }, work, checkpoint);
    }

    const syntax = await validateBuffers(
      createSyntaxValidator(),
      applied.changedFiles.map((path) => ({
        path,
        content: applied.files.find((file) => file.path === path)?.content ?? '',
      })),
    );
    if (!syntax.valid) {
      const reason = syntaxRejectionSummary(syntax);
      work.history.push(rejected(iteration, logs, proposal.reasoning, applied.diff, reason));
      await notify(request.observer, (observer) =>
        observer.thinking({
          iteration,
          phase: 'rejected',
          reasoning: proposal.reasoning,
          error: reason,
        }),
      );
      await recordAstRejection({
        tenantId: 'anonymous',
        incidentId: request.cursorId ?? 'repair',
        files: applied.changedFiles,
      });
      if (this.publish && request.cursorId) {
        try {
          await this.publish({
            type: 'patch:syntax_rejected',
            incidentId: request.cursorId,
            attempt: iteration,
            files: applied.changedFiles,
            errors: syntax.errors,
          });
        } catch (err) {
          logger.warn({ err, iteration }, 'Failed to publish syntax rejection');
        }
      }
      logger.warn({ iteration, err: reason }, 'Repair patch failed syntax validation');
      await this.forgetProposal(context);
      cursor.diff = undefined;
      return this.hold(
        { type: 'proposal_rejected', reason, files: applied.changedFiles, errors: syntax.errors },
        work,
        checkpoint,
      );
    }

    cursor.diff = undefined;
    if (applied.adjustments.length > 0) {
      cursor.diff = applied.diff;
      recordFuzzyAdjustments({ types: applied.adjustments });
      if (this.publish && request.cursorId) {
        try {
          await this.publish({
            type: 'patch:normalized',
            incidentId: request.cursorId,
            attempt: iteration,
            files: applied.changedFiles,
            adjustments: applied.adjustments,
            offsets: applied.offsets,
          });
        } catch (err) {
          logger.warn({ err, iteration }, 'Failed to publish patch normalization');
        }
      }
    }
    work.files = applied.files;
    noteLease({ dirty: true });
    work.pendingApply = {
      iteration,
      reasoning: proposal.reasoning,
      diff: applied.diff,
      changedFiles: applied.changedFiles,
      context,
    };
    await notify(request.observer, (observer) =>
      observer.diffGenerated({
        iteration,
        diff: applied.diff,
        files: applied.changedFiles.map((path) => ({
          path,
          content: applied.files.find((file) => file.path === path)?.content ?? '',
        })),
      }),
    );
    return this.hold({ type: 'diff_valid' }, work, checkpoint);
  }

  private async verifySignal(
    work: RepairWork,
    request: RepairRequest,
    checkpoint: () => Promise<void>,
  ): Promise<HealingSignal> {
    this.assertRunning(request);
    const pending = work.pendingApply;
    if (!pending) throw new Error('Verification requires a patch');
    let run: ExecutionResult;
    try {
      run = await this.execute(request, work.files, pending.iteration);
    } catch (err) {
      const fault = sandboxInfraFault(err);
      if (fault) return fault;
      throw err;
    }
    const logs = toExecutionLog(run);
    work.logs = logs;
    if (run.aborted) {
      work.history.push({
        iteration: pending.iteration,
        reasoning: pending.reasoning,
        diff: pending.diff,
        changedFiles: pending.changedFiles,
        stdout: logs.stdout,
        stderr: logs.stderr,
        exitCode: logs.exitCode,
        durationMs: logs.durationMs,
        timedOut: logs.timedOut,
        applied: true,
        error: 'Execution aborted',
      });
      throw new RepairHalted(
        failed(
          pending.iteration,
          work.history,
          baselineOf(work),
          logs,
          work.files,
          'Repair aborted',
        ),
      );
    }
    const changedFiles = pending.changedFiles;
    work.history.push({
      iteration: pending.iteration,
      reasoning: pending.reasoning,
      diff: pending.diff,
      changedFiles,
      stdout: logs.stdout,
      stderr: logs.stderr,
      exitCode: logs.exitCode,
      durationMs: logs.durationMs,
      timedOut: logs.timedOut,
      applied: true,
    });
    work.pendingApply = undefined;
    logger.info(
      {
        iteration: pending.iteration,
        exitCode: logs.exitCode,
        timedOut: logs.timedOut,
        files: changedFiles,
      },
      'Repair iteration verified',
    );
    const signal: HealingSignal = passed(logs)
      ? { type: 'tests_passed' }
      : testSignal(logs, changedFiles);
    if (signal.type !== 'tests_passed') await this.forgetProposal(pending.context);
    return this.hold(signal, work, checkpoint);
  }

  private async forgetProposal(context: RepairContext | undefined): Promise<void> {
    if (!context || !this.llm.invalidate) return;
    await this.llm.invalidate(context);
  }

  private async hold(
    signal: HealingSignal,
    work: RepairWork,
    checkpoint: () => Promise<void>,
  ): Promise<HealingSignal> {
    work.pending = { signal };
    await checkpoint();
    work.pending = undefined;
    return signal;
  }

  private assertRunning(request: RepairRequest): void {
    if (request.signal?.aborted) {
      throw new RepairError('Repair was aborted before verification', 'aborted');
    }
  }

  private async execute(
    request: RepairRequest,
    files: readonly WorkspaceFile[],
    iteration: number,
  ): Promise<ExecutionResult> {
    const command = commandText(request.command);
    await notify(request.observer, (observer) => observer.sandboxExecuting({ iteration, command }));
    const argv = typeof request.command === 'string' ? [request.command] : [...request.command];
    const executor = currentSandboxLease() ?? this.executor;
    const stop = executor.streamLogs((chunk) => {
      void notify(request.observer, (observer) =>
        observer.sandboxLog?.({
          iteration,
          stream: chunk.stream,
          data: chunk.data,
          ...(chunk.containerId ? { sandboxId: chunk.containerId } : {}),
        }),
      );
    });
    let result: ExecutionResult;
    try {
      result = await sandboxCommand(executor)(argv, {
        files: files.map((file) => ({ path: file.path, content: file.content })),
        labels: { 'repair-iteration': String(iteration) },
        ...(request.timeoutMs !== undefined
          ? { timeoutMs: request.timeoutMs }
          : this.timeoutMs !== undefined
            ? { timeoutMs: this.timeoutMs }
            : {}),
        ...(request.image ? { image: request.image } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } finally {
      stop();
    }
    if (result.oomKilled || result.timedOut) noteLease({ corrupted: true });
    await notify(request.observer, (observer) =>
      observer.sandboxResult({ iteration, result: toExecutionLog(result) }),
    );
    return result;
  }

  private async emitTransition(
    streamId: string,
    previous: HealingCursor,
    cursor: HealingCursor,
    action: HealingSignal['type'],
  ): Promise<void> {
    await recordHealingTransition({
      tenantId: 'anonymous',
      incidentId: streamId,
      fromPhase: previous.phase,
      toPhase: cursor.phase,
      action,
    });
    if (!this.publish) return;
    try {
      await this.publish({
        type: 'loop:transition',
        incidentId: streamId,
        previousPhase: previous.phase,
        currentPhase: cursor.phase,
        action,
        counters: { ...cursor.budgets },
        attempt: cursor.budgets.patchAttempts,
        phase: cursor.phase,
      });
    } catch (err) {
      logger.warn({ err, streamId }, 'Failed to publish loop transition');
    }
  }
}

export function createRepairService(
  executor: SandboxExecutor,
  cursors?: HealingCursorStore,
  publish?: RepairServiceOptions['publish'],
  inflight?: RepairServiceOptions['inflight'],
  pool?: SandboxPoolManager,
): RepairService {
  return new RepairService({
    executor,
    llm: new StructuredLlmRepairProvider(),
    maxIterations: env.REPAIR_MAX_ITERATIONS,
    timeoutMs: env.SANDBOX_ENGINE_TIMEOUT_MS,
    ...(cursors ? { cursors } : {}),
    ...(publish ? { publish } : {}),
    ...(inflight ? { inflight } : {}),
    ...(pool ? { pool } : {}),
  });
}

class RepairHalted extends Error {
  constructor(readonly result: RepairResult) {
    super(result.error ?? 'Repair halted');
  }
}

function resultOf(cursor: HealingCursor, work: RepairWork): RepairResult {
  const baseline = baselineOf(work);
  const logs = work.logs ?? baseline;
  if (cursor.phase === 'resolved') {
    return {
      status: 'RESOLVED',
      iterations: work.history.at(-1)?.iteration ?? 0,
      diffs: diffsOf(work.history),
      history: work.history,
      baseline,
      logs,
      files: work.files,
    };
  }
  const error =
    cursor.phase === 'exhausted'
      ? `Tests were still failing after ${work.history.length} repair iterations`
      : (cursor.reason ?? 'Repair failed');
  return failed(work.history.length, work.history, baseline, logs, work.files, error);
}

function readWork(raw: string | null, request: RepairRequest): RepairWork {
  if (!raw) {
    return {
      files: loadWorkspace(request.files),
      history: [],
      command: commandText(request.command),
      ...(request.goal ? { goal: request.goal } : {}),
      baselineDone: false,
    };
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isWork(parsed)) throw new Error('Repair healing checkpoint is unreadable');
  return parsed;
}

function isWork(value: unknown): value is RepairWork {
  if (!value || typeof value !== 'object') return false;
  const record = value as RepairWork;
  return (
    Array.isArray(record.files) &&
    Array.isArray(record.history) &&
    typeof record.command === 'string' &&
    typeof record.baselineDone === 'boolean'
  );
}

function baselineOf(work: RepairWork): ExecutionLog {
  return (
    work.baseline ?? {
      exitCode: -1,
      stdout: '',
      stderr: '',
      output: '',
      durationMs: 0,
      timedOut: false,
      oomKilled: false,
    }
  );
}

function testSignal(log: ExecutionLog, files?: readonly string[]): HealingSignal {
  return {
    type: 'tests_failed',
    stdout: log.stdout,
    stderr: log.stderr,
    exitCode: log.exitCode,
    ...(log.timedOut ? { timedOut: true } : {}),
    ...(files && files.length > 0 ? { files: [...files] } : {}),
  };
}

interface AppliedPatch {
  files: WorkspaceFile[];
  diff: string;
  changedFiles: string[];
  adjustments: FuzzyAdjustment[];
  offsets: number[];
}

export function applyProposal(
  files: readonly WorkspaceFile[],
  proposal: PatchProposal,
): AppliedPatch {
  if (!proposal.reasoning.trim()) throw new RepairError('Patch is missing reasoning', 'apply');
  if (proposal.edits.length === 0) throw new RepairError('Patch does not edit any file', 'apply');

  let next = files.map((file) => ({ ...file }));
  const diffs: string[] = [];
  const changedFiles: string[] = [];
  const adjustments: FuzzyAdjustment[] = [];
  const offsets: number[] = [];

  for (const edit of proposal.edits) {
    const path = normalizeEditPath(edit.path);
    const current = next.find((file) => file.path === path);
    assertEditable(path, current);
    const before = current?.content ?? '';
    const rewritten = rewrite(before, edit, path);
    adjustments.push(...rewritten.adjustments);
    offsets.push(...rewritten.offsets);
    const after = rewritten.content;
    if (after === before) continue;

    const byteLength = Buffer.byteLength(after);
    if (byteLength > DEFAULT_WORKSPACE_QUOTA.maxFileBytes) {
      throw new RepairError(
        `Edited file exceeds ${DEFAULT_WORKSPACE_QUOTA.maxFileBytes} bytes: ${path}`,
        'apply',
      );
    }
    diffs.push(fileDiff(path, before, after));
    changedFiles.push(path);
    next = upsert(next, path, after, current?.writable);
  }

  if (changedFiles.length === 0) throw new RepairError('Patch does not change any file', 'apply');
  const total = next.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
  if (total > DEFAULT_WORKSPACE_QUOTA.maxTotalBytes) {
    throw new RepairError(
      `Workspace exceeds ${DEFAULT_WORKSPACE_QUOTA.maxTotalBytes} bytes after the patch`,
      'apply',
    );
  }
  return { files: next, diff: diffs.join(''), changedFiles, adjustments, offsets };
}

function rewrite(
  before: string,
  edit: FileEdit,
  path: string,
): { content: string; adjustments: FuzzyAdjustment[]; offsets: number[] } {
  if (edit.unifiedDiff !== undefined) {
    try {
      assertUnifiedDiffPaths(edit.unifiedDiff, path);
    } catch (err) {
      throw new RepairError(messageOf(err), 'apply');
    }
    return applyUnifiedDiff(before, path, edit.unifiedDiff);
  }
  if (edit.content === undefined) {
    throw new RepairError(`Edit for "${edit.path}" has no content`, 'apply');
  }
  let after = normalizeNewlines(edit.content);
  if (before.endsWith('\n') && after.length > 0 && !after.endsWith('\n')) after += '\n';
  return { content: after, adjustments: [], offsets: [] };
}

function applyUnifiedDiff(
  before: string,
  path: string,
  diffText: string,
): { content: string; adjustments: FuzzyAdjustment[]; offsets: number[] } {
  const start = diffText.indexOf('--- ');
  const patch = start === -1 ? diffText : diffText.slice(start);
  const applied = applyPatch(normalizeNewlines(before), patch);
  if (applied !== false) return { content: applied, adjustments: [], offsets: [] };
  const fuzzy = new ResilientPatchApplicator().apply(diffText, [{ path, content: before }]);
  const content = fuzzy.files.find((file) => file.path === path)?.content;
  if (!fuzzy.applied || content === undefined) {
    throw new RepairError(fuzzy.reason ?? `Unified diff did not apply to "${path}"`, 'apply');
  }
  return { content, adjustments: fuzzy.adjustments, offsets: fuzzy.offsets };
}

function assertEditable(path: string, current: WorkspaceFile | undefined): void {
  if (current) {
    if (!isWritable(current)) {
      throw new RepairError(`Refusing to modify read-only file "${path}"`, 'apply');
    }
    return;
  }
  if (isTestPath(path)) throw new RepairError(`Refusing to create test file "${path}"`, 'apply');
}

function upsert(
  files: WorkspaceFile[],
  path: string,
  content: string,
  writable: boolean | undefined,
): WorkspaceFile[] {
  const index = files.findIndex((file) => file.path === path);
  if (index === -1)
    return [...files, { path, content, ...(writable !== undefined ? { writable } : {}) }];
  const next = files.slice();
  const existing = next[index];
  if (!existing) return next;
  next[index] = { ...existing, content };
  return next;
}

function loadWorkspace(input: readonly WorkspaceFile[]): WorkspaceFile[] {
  if (input.length === 0) throw new RepairError('Workspace has no files');
  const prepared = input.map((file) => ({
    path: file.path,
    content: typeof file.content === 'string' ? normalizeNewlines(file.content) : file.content,
    ...(file.writable !== undefined ? { writable: file.writable } : {}),
  }));
  let normalized: { path: string; content: string }[];
  try {
    normalized = normalizeWorkspaceFiles(prepared);
  } catch (err) {
    throw new RepairError(messageOf(err));
  }
  return normalized.map((file, index) => {
    const writable = prepared[index]?.writable;
    return writable === undefined ? file : { ...file, writable };
  });
}

function isWritable(file: WorkspaceFile): boolean {
  if (file.writable !== undefined) return file.writable;
  return !isTestPath(file.path);
}

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

function toView(file: WorkspaceFile): RepairFileView {
  return { path: file.path, content: file.content, writable: isWritable(file) };
}

function commandText(command: RepairRequest['command']): string {
  if (typeof command === 'string') return command.trim();
  return command.join(' ');
}

function resolveIterations(requested: number | undefined, fallback: number): number {
  const value = requested ?? fallback;
  if (!Number.isInteger(value) || value < 0 || value > REPAIR_ITERATION_LIMIT) {
    throw new RepairError(
      `maxIterations must be an integer between 0 and ${REPAIR_ITERATION_LIMIT}`,
    );
  }
  return value;
}

function normalizeEditPath(path: string): string {
  try {
    return safePath(path.replace(/^\.\//, ''));
  } catch (err) {
    if (err instanceof RepairError) throw new RepairError(err.message, 'apply');
    throw err;
  }
}

function safePath(input: string): string {
  try {
    return assertSafeRelativePath(input);
  } catch (err) {
    throw new RepairError(messageOf(err));
  }
}

function rejected(
  iteration: number,
  logs: ExecutionLog,
  reasoning: string,
  diff: string,
  error: string,
): RepairIterationLog {
  return {
    iteration,
    reasoning,
    diff,
    changedFiles: [],
    stdout: logs.stdout,
    stderr: logs.stderr,
    exitCode: logs.exitCode,
    durationMs: 0,
    timedOut: logs.timedOut,
    applied: false,
    error,
  };
}

function diffsOf(history: readonly RepairIterationLog[]): string[] {
  return history.map((entry) => entry.diff).filter((diff) => diff.length > 0);
}

function failed(
  iterations: number,
  history: RepairIterationLog[],
  baseline: ExecutionLog,
  logs: ExecutionLog,
  files: WorkspaceFile[],
  error: string,
): RepairResult {
  return {
    status: 'FAILED',
    iterations,
    diffs: diffsOf(history),
    history,
    baseline,
    logs,
    files,
    error,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function notify(
  observer: RepairRequest['observer'],
  fn: (observer: RepairObserver) => void | Promise<void>,
): Promise<void> {
  if (!observer) return;
  try {
    await fn(observer);
  } catch (err) {
    logger.warn({ err }, 'Repair observer failed');
  }
}
