import type { Job } from 'bullmq';
import type { AgentRole } from '../domain/events.js';
import type { IncidentStatus } from '../domain/incident.js';
import type { EventBus } from '../events/eventBus.js';
import type { IncidentStore } from '../incidents/incidentStore.js';
import { logger } from '../lib/logger.js';
import type { IncidentJobData } from '../queue/incidentQueue.js';
import type { SandboxRunner } from '../sandbox/sandboxRunner.js';
import type { Agent, AgentContext, AgentResult } from './types.js';

export interface OrchestratorDeps {
  eventBus: EventBus;
  incidentStore: IncidentStore;
  sandbox: SandboxRunner;
  agents: Agent[];
}

export interface IncidentOutcome {
  incidentId: string;
  status: Extract<IncidentStatus, 'resolved'>;
  results: Partial<Record<AgentRole, AgentResult>>;
}

export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

  async run(job: Job<IncidentJobData>): Promise<IncidentOutcome> {
    const { incidentId, payload } = job.data;
    const { eventBus, agents } = this.deps;
    const log = logger.child({ incidentId, jobId: job.id });

    const context: AgentContext = {
      incidentId,
      payload,
      sandbox: this.deps.sandbox,
      artifacts: {},
      emit: async (event) => {
        await eventBus.publish({ ...event, incidentId });
      },
    };

    for (const [index, agent] of agents.entries()) {
      await this.setStatus(incidentId, agent.status);
      await context.emit({ type: 'agent.started', agent: agent.role });
      log.info({ agent: agent.role }, 'Agent started');

      try {
        const result = await agent.run(context);
        context.artifacts[agent.role] = result;
        await context.emit({ type: 'agent.completed', agent: agent.role, summary: result.summary });
        await job.updateProgress(Math.round(((index + 1) / agents.length) * 100));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err, agent: agent.role }, 'Agent failed');
        await context.emit({ type: 'agent.failed', agent: agent.role, error: message });
        await this.setStatus(incidentId, 'failed', message);
        throw err;
      }
    }

    await this.setStatus(incidentId, 'resolved');
    return { incidentId, status: 'resolved', results: context.artifacts };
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
