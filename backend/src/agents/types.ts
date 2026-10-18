import type { AgentRole, IncidentEventInput } from '../domain/events.js';
import type { IncidentPayload, IncidentStatus } from '../domain/incident.js';
import type { SandboxRunner } from '../sandbox/sandboxRunner.js';

export interface AgentResult {
  summary: string;
  data?: Record<string, unknown>;
}

export interface AgentContext {
  readonly incidentId: string;
  readonly payload: IncidentPayload;
  readonly sandbox: SandboxRunner;
  /** Outputs of agents that already ran in this pipeline, keyed by role. */
  readonly artifacts: Partial<Record<AgentRole, AgentResult>>;
  emit(event: IncidentEventInput): Promise<void>;
}

export interface Agent {
  readonly role: AgentRole;
  /** Incident status reported while this agent is running. */
  readonly status: IncidentStatus;
  run(context: AgentContext): Promise<AgentResult>;
}
