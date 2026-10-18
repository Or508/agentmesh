// Mirrors backend/src/domain. Keep in sync until a shared package is introduced.

export const AGENT_ROLES = ['triage', 'reproducer', 'root-cause', 'patcher', 'verifier'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export type IncidentStatus =
  | 'queued'
  | 'triaging'
  | 'reproducing'
  | 'analyzing'
  | 'patching'
  | 'verifying'
  | 'resolved'
  | 'failed';

export interface IncidentSummary {
  id: string;
  title: string;
  source: 'ci' | 'monitoring' | 'manual';
  status: IncidentStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface CreateIncidentInput {
  title: string;
  source?: IncidentSummary['source'];
  logs?: string;
  failingTests?: { name: string; file?: string; error?: string }[];
}

interface EventBase {
  id: string;
  incidentId: string;
  timestamp: string;
}

export type MeshEvent = EventBase &
  (
    | { type: 'incident.created'; title: string }
    | { type: 'incident.status'; status: IncidentStatus; error?: string }
    | { type: 'agent.started'; agent: AgentRole }
    | { type: 'agent.completed'; agent: AgentRole; summary: string }
    | { type: 'agent.failed'; agent: AgentRole; error: string }
    | { type: 'sandbox.log'; containerId: string; stream: 'stdout' | 'stderr'; line: string }
    | { type: 'patch.proposed'; diff: string; files: string[] }
  );
