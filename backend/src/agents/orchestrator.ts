import { UnrecoverableError, type Job } from 'bullmq';
import type { IncidentEventInput } from '../domain/events.js';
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
  type HealingSignal,
} from '../domain/healing/types.js';
import type { IncidentResolution, IncidentStatus } from '../domain/incident.js';
import type { EventBus } from '../events/eventBus.js';
import type { IncidentStore } from '../incidents/incidentStore.js';
import type { CursorDrain } from '../lifecycle/registry.js';
import { ConfigurationError, HealingInfrastructureError, errorMessage } from '../lib/errors.js';
import { RateLimitExceededError } from '../ratelimit/errors.js';
import { logger } from '../lib/logger.js';
import type { IncidentJobData } from '../queue/incidentQueue.js';
import { TestImpactMapper } from '../context/impact/TestImpactMapper.js';
import { recoverProposal } from '../patching/fuzzy/ResilientPatchApplicator.js';
import { screenProposal, syntaxRejectionSummary } from '../patching/syntax/apply.js';
import { invalidateCachedProposal } from '../agent/cache/llmResponseCache.js';
import { sandboxInfraFault } from '../sandbox/infraFault.js';
import {
  recordAstRejection,
  recordFuzzyAdjustments,
  recordHealingTransition,
  tenantFromPayload,
} from '../telemetry/record.js';
import type { Agent, AgentContext, AgentSet, PatchAttempt, PipelineState } from './types.js';

export interface OrchestratorDeps {
  eventBus: Pick<EventBus, 'publish'>;
  incidentStore: Pick<IncidentStore, 'get' | 'updateStatus' | 'setResolution'>;
  agents: AgentSet;
  maxPatchRetries: number;
  /** When omitted, cursors live in memory for this process only. */
  cursors?: HealingCursorStore;
  /** Shutdown asks the in-flight step to persist the cursor it already holds. */
  inflight?: Pick<CursorDrain, 'track'>;
}

export interface IncidentOutcome {
  incidentId: string;
  status: Extract<IncidentStatus, 'resolved' | 'unreproducible' | 'failed'>;
  attempts: number;
  /** Healing exit. An infrastructure `failed` phase is thrown so BullMQ retries the job. */
  phase: 'resolved' | 'exhausted';
}

type ProgressJob = Pick<Job<IncidentJobData>, 'id' | 'data' | 'updateProgress'>;

/**
 * Drives the agent pipeline:
 *   triage → reproducer → root-cause → (patcher → verifier) until the healing
 *   cursor is terminal → pr-agent (after a verified patch)
 *
 * The patch loop is the healing state machine. Each accepted signal is persisted
 * before the next step, so a restarted worker resumes at the saved phase.
 */
export class Orchestrator {
  private readonly cursors: HealingCursorStore;

  constructor(private readonly deps: OrchestratorDeps) {
    this.cursors = deps.cursors ?? new MemoryHealingCursorStore();
  }

  async run(job: ProgressJob): Promise<IncidentOutcome> {
    const { incidentId } = job.data;
    const incident = await this.deps.incidentStore.get(incidentId);
    if (!incident) throw new UnrecoverableError(`Incident ${incidentId} was not found`);
    const { payload } = incident;
    const maxPatchRetries = job.data.overrides?.maxPatchRetries ?? this.deps.maxPatchRetries;
    const log = logger.child({ incidentId, jobId: job.id });
    const maxAttempts = 1 + maxPatchRetries;
    const tenantId = tenantFromPayload(payload);

    const emit = async (event: IncidentEventInput) => {
      await this.deps.eventBus.publish({ ...event, incidentId });
    };
    const existing = await this.cursors.load(incidentId);
    const context: AgentContext = {
      incidentId,
      payload,
      state: readPipeline(await this.cursors.loadAttachment(incidentId)),
      emit,
      emitNonBlocking: (event) => {
        emit(event).catch((err: unknown) => log.warn({ err }, 'Failed to publish event'));
      },
    };
    let cursor = existing ?? freshHealingCursor(maxAttempts);
    const progress = (fraction: number) => job.updateProgress(Math.round(fraction * 100));
    const persist = (current: HealingCursor) =>
      this.cursors.save(incidentId, current, JSON.stringify(context.state));
    const releaseInflight = this.deps.inflight?.track({
      persist: () => persist(cursor),
    });

    try {
      try {
        if (!existing) await emit({ type: 'pipeline.started', maxPatchRetries });

        while (!isTerminalPhase(cursor.phase)) {
          const signal = await this.step(cursor, context, persist);
          const previous = cursor;
          const result = transitionHealingLoop(cursor, signal);
          if (!result.accepted) {
            throw new Error(
              `Healing signal ${signal.type} is not accepted in phase ${cursor.phase}`,
            );
          }
          cursor = await settleHealingStep(
            previous,
            signal,
            result.cursor,
            persist,
            async (reason) => {
              await this.setStatus(incidentId, 'failed', reason);
            },
          );
          await this.emitTransition(emit, previous, cursor, signal.type, tenantId, incidentId);
          await progress(fraction(cursor));
          if (signal.type === 'tests_failed' && cursor.phase === 'proposing') {
            log.info(
              { attempt: cursor.budgets.patchAttempts, maxAttempts },
              'Patch failed verification',
            );
          }
        }
      } catch (err) {
        if (err instanceof RateLimitExceededError) throw err;
        if (err instanceof HealingInfrastructureError) throw err;
        if (err instanceof ConfigurationError) {
          const result = transitionHealingLoop(cursor, {
            type: 'fatal_error',
            message: err.message,
          });
          if (result.accepted) {
            const previous = cursor;
            cursor = result.cursor;
            await persist(cursor);
            await this.emitTransition(emit, previous, cursor, 'fatal_error', tenantId, incidentId);
          }
          await this.setStatus(incidentId, 'failed', err.message);
          throw new UnrecoverableError(err.message);
        }
        const message = errorMessage(err);
        log.error({ err }, 'Incident pipeline failed');
        await this.setStatus(incidentId, 'failed', message);
        throw err;
      }

      return await this.finishFrom(cursor, context);
    } finally {
      releaseInflight?.();
    }
  }

  private async step(
    cursor: HealingCursor,
    context: AgentContext,
    persist: (current: HealingCursor) => Promise<void>,
  ): Promise<HealingSignal> {
    const { agents } = this.deps;
    const { state } = context;

    switch (cursor.phase) {
      case 'idle':
        if (!state.triage) {
          await this.runAgent(agents.triage, context);
          await persist(cursor);
        }
        return { type: 'start' };
      case 'baseline':
        if (!state.reproduction) {
          const fault = await this.runSandbox(agents.reproducer, context);
          if (fault) return fault;
          await persist(cursor);
        }
        if (!state.reproduction) throw new Error('Reproducer produced no result');
        if (state.reproduction.passed) return { type: 'tests_passed' };
        if (!state.rootCause) {
          await this.runAgent(agents.rootCause, context);
          await persist(cursor);
        }
        return testSignal(state.reproduction);
      case 'proposing': {
        if (cursor.feedbackHistory) state.feedbackHistory = cursor.feedbackHistory;
        if (cursor.feedback) state.latestFeedback = cursor.feedback;
        let attempt = unsignaledAttempt(state, cursor);
        if (!attempt) {
          state.attempt = cursor.budgets.patchAttempts + 1;
          await this.runAgent(agents.patcher, context);
          await persist(cursor);
          attempt = state.attempts.at(-1);
        }
        if (!attempt) throw new Error('Patcher produced no attempt');
        if (attempt.rejection) {
          await this.dropCached(attempt);
          return { type: 'diff_rejected', reason: attempt.rejection };
        }
        const syntax = await screenProposal({
          sources: (state.sources ?? []).map((file) => ({
            path: file.path,
            content: file.content,
          })),
          diff: attempt.diff,
          ...(attempt.contents ? { contents: attempt.contents } : {}),
        });
        const recovered = await recoverProposal({
          diff: attempt.diff,
          sources: (state.sources ?? []).map((file) => ({
            path: file.path,
            content: file.content,
          })),
          syntax,
        });
        if (recovered.status === 'syntax') {
          const reason = syntaxRejectionSummary(recovered.result);
          attempt.rejection = reason;
          const files = [...new Set(recovered.result.errors.map((error) => error.file))];
          await context.emit({
            type: 'patch:syntax_rejected',
            attempt: attempt.attempt,
            files,
            errors: recovered.result.errors,
          });
          await recordAstRejection({
            tenantId: tenantFromPayload(context.payload),
            incidentId: context.incidentId,
            files,
          });
          await this.dropCached(attempt);
          return {
            type: 'proposal_rejected',
            reason,
            files: attempt.files,
            errors: recovered.result.errors,
          };
        }
        if (recovered.status === 'rejected') {
          attempt.rejection = recovered.reason;
          await this.dropCached(attempt);
          cursor.diff = undefined;
          return { type: 'diff_rejected', reason: recovered.reason };
        }
        cursor.diff = undefined;
        if (recovered.status === 'adjusted') {
          attempt.diff = recovered.diff;
          attempt.contents = recovered.files;
          cursor.diff = recovered.diff;
          recordFuzzyAdjustments({
            tenantId: tenantFromPayload(context.payload),
            types: recovered.adjustments,
          });
          await context.emit({
            type: 'patch:normalized',
            attempt: attempt.attempt,
            files: attempt.files,
            adjustments: recovered.adjustments,
            offsets: recovered.offsets,
          });
        }
        return { type: 'diff_valid' };
      }
      case 'verifying': {
        const attempt = state.attempts.at(-1);
        if (!attempt) throw new Error('Verification requires a patch attempt');
        if (!attempt.verification) {
          state.verificationPlan = new TestImpactMapper().map({
            modified: attempt.files,
            files: state.sources ?? [],
            failingTests: context.payload.failingTests,
          });
          const fault = await this.runSandbox(agents.verifier, context);
          if (fault) return fault;
          await persist(cursor);
        }
        if (!attempt.verification) throw new Error('Verifier produced no report');
        if (attempt.verification.passed) return { type: 'tests_passed' };
        await this.dropCached(attempt);
        return testSignal(attempt.verification, attempt.files);
      }
      default:
        throw new Error(`Healing phase ${cursor.phase} has no incident step`);
    }
  }

  private async finishFrom(cursor: HealingCursor, context: AgentContext): Promise<IncidentOutcome> {
    const { incidentId, state } = context;
    if (cursor.phase === 'resolved' && state.reproduction?.passed && state.attempts.length === 0) {
      await this.finish(incidentId, 'unreproducible', { verified: false, attempts: 0 });
      return { incidentId, status: 'unreproducible', attempts: 0, phase: 'resolved' };
    }

    if (cursor.phase === 'resolved') {
      const latest = [...state.attempts].reverse().find((attempt) => attempt.verification?.passed);
      if (!latest) throw new Error('Resolved healing cursor has no verified patch');
      if (!state.pullRequest) {
        state.healingCursor = cursor;
        if (cursor.baseCommitSha) state.baseCommitSha = cursor.baseCommitSha;
        try {
          await this.runAgent(this.deps.agents.prAgent, context);
        } catch (err) {
          logger
            .child({ incidentId })
            .warn({ err }, 'PR agent failed; the verified patch is still kept');
        }
        const baseCommitSha = pinnedBase(state);
        const saved = baseCommitSha ? { ...cursor, baseCommitSha } : cursor;
        await this.cursors.save(incidentId, saved, JSON.stringify(state));
      }
      await this.finish(incidentId, 'resolved', this.resolution(context, latest, true));
      return { incidentId, status: 'resolved', attempts: state.attempts.length, phase: 'resolved' };
    }

    const latest = state.attempts.at(-1);
    const resolution = latest
      ? this.resolution(context, latest, false)
      : { verified: false, attempts: 0 };
    if (cursor.phase === 'failed') {
      const message = cursor.reason ?? 'Healing loop failed';
      await this.finish(incidentId, 'failed', resolution, message);
      throw new HealingInfrastructureError(message);
    }

    const message = `No patch passed verification after ${state.attempts.length} attempt(s)`;
    await this.finish(incidentId, 'failed', resolution, message);
    return { incidentId, status: 'failed', attempts: state.attempts.length, phase: 'exhausted' };
  }

  /** A rejected proposal must not be served again for the same failure signature. */
  private async dropCached(attempt: PatchAttempt): Promise<void> {
    await invalidateCachedProposal(attempt.cacheKey);
  }

  /** Sandbox failures stay on the current phase and do not spend a patch attempt. */
  private async runSandbox(
    agent: Agent,
    context: AgentContext,
  ): Promise<HealingSignal | undefined> {
    try {
      await this.runAgent(agent, context);
      return undefined;
    } catch (err) {
      const fault = sandboxInfraFault(err);
      if (fault) return fault;
      throw err;
    }
  }

  private async runAgent(agent: Agent, context: AgentContext) {
    const attempt = context.state.attempt > 0 ? { attempt: context.state.attempt } : {};
    const started = Date.now();
    await this.setStatus(context.incidentId, agent.status);
    await context.emit({ type: 'agent.started', agent: agent.role, ...attempt });

    try {
      const result = await agent.run(context);
      await context.emit({
        type: 'agent.completed',
        agent: agent.role,
        summary: result.summary,
        durationMs: Date.now() - started,
        ...attempt,
      });
    } catch (err) {
      if (!(err instanceof RateLimitExceededError)) {
        await context.emit({
          type: 'agent.failed',
          agent: agent.role,
          error: errorMessage(err),
          durationMs: Date.now() - started,
          ...attempt,
        });
      }
      throw err;
    }
  }

  private resolution(
    context: AgentContext,
    attempt: PatchAttempt,
    verified: boolean,
  ): IncidentResolution {
    return {
      verified,
      attempts: context.state.attempts.length,
      ...(context.state.rootCause && { rootCause: context.state.rootCause.rootCause }),
      explanation: attempt.explanation,
      diff: attempt.diff,
      changedFiles: attempt.files,
      ...(context.state.pullRequest && { pullRequest: context.state.pullRequest }),
    };
  }

  private async finish(
    incidentId: string,
    status: IncidentOutcome['status'],
    resolution: IncidentResolution,
    error?: string,
  ) {
    await this.deps.incidentStore.setResolution(incidentId, resolution);
    await this.setStatus(incidentId, status, error);
  }

  private async emitTransition(
    emit: (event: IncidentEventInput) => Promise<void>,
    previous: HealingCursor,
    cursor: HealingCursor,
    action: HealingSignal['type'],
    tenantId: string,
    incidentId: string,
  ): Promise<void> {
    await emit({
      type: 'loop:transition',
      previousPhase: previous.phase,
      currentPhase: cursor.phase,
      action,
      counters: { ...cursor.budgets },
      attempt: cursor.budgets.patchAttempts,
      phase: cursor.phase,
    });
    await recordHealingTransition({
      tenantId,
      incidentId,
      fromPhase: previous.phase,
      toPhase: cursor.phase,
      action,
    });
  }

  private async setStatus(incidentId: string, status: IncidentStatus, error?: string) {
    await this.deps.incidentStore.updateStatus(incidentId, status, error);
    await this.deps.eventBus.publish({
      type: 'incident.status',
      incidentId,
      status,
      ...(error !== undefined && { error }),
    });
  }
}

function unsignaledAttempt(state: PipelineState, cursor: HealingCursor): PatchAttempt | undefined {
  const latest = state.attempts.at(-1);
  if (!latest || latest.verification) return undefined;
  if (latest.attempt <= cursor.budgets.patchAttempts) return undefined;
  return latest;
}

function testSignal(
  run: {
    stdout?: string;
    stderr?: string;
    output?: string;
    exitCode: number | null;
    timedOut?: boolean;
  },
  files?: readonly string[],
): HealingSignal {
  return {
    type: 'tests_failed',
    stdout: run.stdout || run.output || '',
    stderr: run.stderr ?? '',
    exitCode: run.exitCode,
    ...(run.timedOut ? { timedOut: true } : {}),
    ...(files && files.length > 0 ? { files: [...files] } : {}),
  };
}

function pinnedBase(state: PipelineState): string | undefined {
  return state.pullRequest?.baseCommitSha ?? state.baseCommitSha;
}

function readPipeline(raw: string | null): PipelineState {
  if (!raw) return { attempt: 0, attempts: [] };
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as PipelineState).attempts)) {
    throw new Error('Healing pipeline checkpoint is unreadable');
  }
  return parsed as PipelineState;
}

function fraction(cursor: HealingCursor): number {
  const max = Math.max(1, cursor.budgets.maxPatchAttempts);
  switch (cursor.phase) {
    case 'idle':
      return 0.1;
    case 'baseline':
      return 0.25;
    case 'proposing':
      return 0.4;
    case 'verifying':
      return 0.4 + (0.5 * cursor.budgets.patchAttempts) / max;
    default:
      return 1;
  }
}
