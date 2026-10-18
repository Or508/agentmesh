import { UnrecoverableError, type Job } from 'bullmq';
import type { IncidentEventInput } from '../domain/events.js';
import type { IncidentResolution, IncidentStatus } from '../domain/incident.js';
import type { EventBus } from '../events/eventBus.js';
import type { IncidentStore } from '../incidents/incidentStore.js';
import { ConfigurationError, errorMessage } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { IncidentJobData } from '../queue/incidentQueue.js';
import type { Agent, AgentContext, AgentSet, PatchAttempt } from './types.js';

export interface OrchestratorDeps {
  eventBus: Pick<EventBus, 'publish'>;
  incidentStore: Pick<IncidentStore, 'updateStatus' | 'setResolution'>;
  agents: AgentSet;
  maxPatchRetries: number;
}

export interface IncidentOutcome {
  incidentId: string;
  status: Extract<IncidentStatus, 'resolved' | 'unreproducible' | 'failed'>;
  attempts: number;
}

type ProgressJob = Pick<Job<IncidentJobData>, 'id' | 'data' | 'updateProgress'>;

/**
 * Drives the agent pipeline:
 *   triage → reproducer → root-cause → (patcher → verifier) × (1 + maxPatchRetries)
 *   → pr-agent (after a verified patch)
 */
export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

  async run(job: ProgressJob): Promise<IncidentOutcome> {
    const { incidentId, payload } = job.data;
    const { agents, maxPatchRetries } = this.deps;
    const log = logger.child({ incidentId, jobId: job.id });
    const maxAttempts = 1 + maxPatchRetries;

    const emit = async (event: IncidentEventInput) => {
      await this.deps.eventBus.publish({ ...event, incidentId });
    };
    const context: AgentContext = {
      incidentId,
      payload,
      state: { attempt: 0, attempts: [] },
      emit,
      emitNonBlocking: (event) => {
        emit(event).catch((err: unknown) => log.warn({ err }, 'Failed to publish event'));
      },
    };
    const progress = (fraction: number) => job.updateProgress(Math.round(fraction * 100));

    try {
      await emit({ type: 'pipeline.started', maxPatchRetries });
      await this.runAgent(agents.triage, context);
      await progress(0.1);

      await this.runAgent(agents.reproducer, context);
      await progress(0.25);
      if (context.state.reproduction?.passed) {
        await this.finish(incidentId, 'unreproducible', { verified: false, attempts: 0 });
        return { incidentId, status: 'unreproducible', attempts: 0 };
      }

      await this.runAgent(agents.rootCause, context);
      await progress(0.4);

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        context.state.attempt = attempt;
        await this.runAgent(agents.patcher, context);
        await this.runAgent(agents.verifier, context);
        await progress(0.4 + (0.5 * attempt) / maxAttempts);

        const latest = context.state.attempts.at(-1);
        if (latest?.verification?.passed) {
          try {
            await this.runAgent(agents.prAgent, context);
          } catch (err) {
            log.warn({ err }, 'PR agent failed; the verified patch is still kept');
          }
          await this.finish(incidentId, 'resolved', this.resolution(context, latest, true));
          return { incidentId, status: 'resolved', attempts: attempt };
        }
        log.info({ attempt, maxAttempts }, 'Patch failed verification');
      }

      const message = `No patch passed verification after ${maxAttempts} attempt(s)`;
      const latest = context.state.attempts.at(-1);
      await this.finish(
        incidentId,
        'failed',
        latest ? this.resolution(context, latest, false) : { verified: false, attempts: 0 },
        message,
      );
      return { incidentId, status: 'failed', attempts: maxAttempts };
    } catch (err) {
      const message = errorMessage(err);
      log.error({ err }, 'Incident pipeline failed');
      await this.setStatus(incidentId, 'failed', message);
      throw err instanceof ConfigurationError ? new UnrecoverableError(message) : err;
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
      await context.emit({
        type: 'agent.failed',
        agent: agent.role,
        error: errorMessage(err),
        durationMs: Date.now() - started,
        ...attempt,
      });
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
