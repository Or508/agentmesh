import type { MeshEvent } from '../domain/events.js';
import { HEALING_PHASES, type HealingPhase } from '../domain/healing/types.js';

/**
 * One wire format for incident and repair streams.
 * `streamId` is the incident id or the repair job id.
 */
export interface AgentMeshEvent<T = unknown> {
  id: string;
  timestamp: string;
  streamId: string;
  attempt?: number;
  phase?: HealingPhase;
  sandboxId?: string;
  type: string;
  payload: T;
}

const CANONICAL_TYPES: Record<string, string> = {
  'sandbox.log': 'sandbox:log',
  'patch.proposed': 'patch:proposed',
};

const LEGACY_TYPES: Record<string, string> = {
  'sandbox:log': 'sandbox.log',
  'patch:proposed': 'patch.proposed',
};

export function canonicalType(type: string): string {
  return CANONICAL_TYPES[type] ?? type;
}

export function legacyType(type: string): string {
  return LEGACY_TYPES[type] ?? type;
}

export function isAgentMeshEvent(value: unknown): value is AgentMeshEvent {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.timestamp === 'string' &&
    typeof record.streamId === 'string' &&
    typeof record.type === 'string' &&
    'payload' in record
  );
}

/** Recent buffer entries strictly after `lastEventId`. An unknown id replays the buffer. */
export function eventsAfter<T>(
  events: readonly AgentMeshEvent<T>[],
  lastEventId?: string | null,
): AgentMeshEvent<T>[] {
  if (!lastEventId) return [...events];
  const index = events.findIndex((event) => event.id === lastEventId);
  if (index === -1) return [...events];
  return events.slice(index + 1);
}

/** Lift a stored incident event onto the shared envelope. */
export function meshToEnvelope(event: MeshEvent): AgentMeshEvent {
  const record: Record<string, unknown> = { ...(event as unknown as Record<string, unknown>) };
  const id = String(record.id);
  const timestamp = String(record.timestamp);
  const streamId = String(record.incidentId);
  const type = canonicalType(String(record.type));
  delete record.id;
  delete record.timestamp;
  delete record.incidentId;
  delete record.type;
  const attempt = typeof record.attempt === 'number' ? record.attempt : undefined;
  const sandboxId = typeof record.containerId === 'string' ? record.containerId : undefined;
  const phase =
    type === 'loop:transition' && isHealingPhase(record.phase) ? record.phase : undefined;
  return {
    id,
    timestamp,
    streamId,
    ...(attempt !== undefined ? { attempt } : {}),
    ...(phase ? { phase } : {}),
    ...(sandboxId ? { sandboxId } : {}),
    type,
    payload: record,
  };
}

function isHealingPhase(value: unknown): value is HealingPhase {
  return typeof value === 'string' && (HEALING_PHASES as readonly string[]).includes(value);
}

export function readStoredEvent(raw: string): AgentMeshEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (isAgentMeshEvent(parsed)) return parsed;
  if (isLegacyMesh(parsed)) return meshToEnvelope(parsed);
  return null;
}

function isLegacyMesh(value: unknown): value is MeshEvent {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.timestamp === 'string' &&
    typeof record.incidentId === 'string' &&
    typeof record.type === 'string' &&
    !('streamId' in record)
  );
}
