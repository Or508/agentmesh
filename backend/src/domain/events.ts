import type { IncidentStatus } from './incident.js';

export const AGENT_ROLES = [
  'triage',
  'reproducer',
  'root-cause',
  'patcher',
  'verifier',
  'pr-agent',
] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export type SandboxPhase = 'reproduce' | 'inspect' | 'verify' | 'regression';

interface EventBase {
  id: string;
  incidentId: string;
  timestamp: string;
}

export type MeshEvent = EventBase &
  (
    | { type: 'incident.created'; title: string }
    | { type: 'incident.status'; status: IncidentStatus; error?: string }
    | { type: 'pipeline.started'; maxPatchRetries: number }
    | { type: 'agent.started'; agent: AgentRole; attempt?: number }
    | {
        type: 'agent.completed';
        agent: AgentRole;
        summary: string;
        attempt?: number;
        durationMs: number;
      }
    | {
        type: 'agent.failed';
        agent: AgentRole;
        error: string;
        attempt?: number;
        durationMs: number;
      }
    | {
        type: 'sandbox.started';
        phase: SandboxPhase;
        containerId: string;
        command: string;
        attempt?: number;
      }
    | {
        type: 'sandbox.completed';
        phase: SandboxPhase;
        containerId: string;
        command: string;
        exitCode: number;
        durationMs: number;
        attempt?: number;
      }
    | {
        type: 'sandbox.timed_out';
        phase: SandboxPhase;
        containerId: string;
        command: string;
        exitCode: number;
        durationMs: number;
        attempt?: number;
      }
    | {
        type: 'sandbox.log';
        phase: SandboxPhase;
        containerId: string;
        stream: 'stdout' | 'stderr';
        line: string;
        attempt?: number;
      }
    | {
        type: 'triage.vision_analyzed';
        defect: string;
        texts: string[];
        suspectedFiles: string[];
        keywords: string[];
      }
    | {
        type: 'reproduction.completed';
        reproduced: boolean;
        exitCode: number;
        timedOut: boolean;
        durationMs: number;
      }
    | {
        type: 'analysis.completed';
        rootCause: string;
        suspectedFiles: string[];
        confidence: 'low' | 'medium' | 'high';
      }
    | {
        type: 'patch.proposed';
        attempt: number;
        explanation: string;
        diff: string;
        files: string[];
        rejection?: string;
      }
    | {
        type: 'patch.verification';
        attempt: number;
        passed: boolean;
        applied: boolean;
        exitCode: number | null;
        timedOut: boolean;
        durationMs: number;
        reason?: string;
      }
    | {
        type: 'pr.opened';
        url: string;
        number: number;
        branch: string;
        title: string;
      }
  );

export type MeshEventType = MeshEvent['type'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type MeshEventInput = DistributiveOmit<MeshEvent, 'id' | 'timestamp'>;
export type IncidentEventInput = DistributiveOmit<MeshEventInput, 'incidentId'>;
