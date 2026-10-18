import type { IncidentStatus } from './incident.js';

export const AGENT_ROLES = ['triage', 'reproducer', 'root-cause', 'patcher', 'verifier'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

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

export type MeshEventType = MeshEvent['type'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type MeshEventInput = DistributiveOmit<MeshEvent, 'id' | 'timestamp'>;
export type IncidentEventInput = DistributiveOmit<MeshEventInput, 'incidentId'>;
