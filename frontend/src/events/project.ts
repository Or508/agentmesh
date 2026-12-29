import type { MeshEvent } from '../types.ts';
import type { RepairStreamEvent } from '../repairTypes.ts';

export interface AgentMeshEvent<T = unknown> {
  id: string;
  timestamp: string;
  streamId: string;
  attempt?: number;
  phase?: string;
  sandboxId?: string;
  type: string;
  payload: T;
}

const LEGACY_TYPES: Record<string, string> = {
  'sandbox:log': 'sandbox.log',
  'patch:proposed': 'patch.proposed',
};

const INCIDENT_TYPES = new Set([
  'incident.created',
  'incident.status',
  'pipeline.started',
  'agent.started',
  'agent.completed',
  'agent.failed',
  'sandbox.started',
  'sandbox.completed',
  'sandbox.timed_out',
  'sandbox.log',
  'sandbox:log',
  'triage.vision_analyzed',
  'reproduction.completed',
  'analysis.completed',
  'patch.proposed',
  'patch:proposed',
  'patch.verification',
  'patch:syntax_rejected',
  'patch:normalized',
  'test:targeted_passed',
  'pr.opened',
  'pr:opened',
  'pr:updated',
  'pr.merged',
  'pr:skipped',
  'loop:transition',
]);

export function isAgentMeshEvent(value: unknown): value is AgentMeshEvent {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.streamId === 'string' &&
    typeof record.type === 'string' &&
    'payload' in record
  );
}

export function asMeshEvent(raw: unknown): MeshEvent | null {
  if (isAgentMeshEvent(raw)) {
    if (!INCIDENT_TYPES.has(raw.type)) return null;
    const payload =
      raw.payload && typeof raw.payload === 'object' ? { ...(raw.payload as object) } : {};
    const record = payload as Record<string, unknown>;
    if (raw.attempt !== undefined && record.attempt === undefined) record.attempt = raw.attempt;
    if (raw.sandboxId && record.containerId === undefined) record.containerId = raw.sandboxId;
    return {
      id: raw.id,
      timestamp: raw.timestamp,
      incidentId: raw.streamId,
      ...record,
      type: LEGACY_TYPES[raw.type] ?? raw.type,
    } as MeshEvent;
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.incidentId === 'string' && typeof record.type === 'string') {
    return raw as MeshEvent;
  }
  return null;
}

export function asRepairEvent(raw: unknown): RepairStreamEvent | null {
  if (isAgentMeshEvent(raw)) {
    const payload = raw.payload;
    if (!payload || typeof payload !== 'object') return null;
    return {
      ...(payload as RepairStreamEvent),
      type: raw.type,
      jobId: raw.streamId,
      timestamp: raw.timestamp,
    } as RepairStreamEvent;
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.jobId === 'string' && typeof record.type === 'string') {
    return raw as RepairStreamEvent;
  }
  return null;
}
