import type { IncidentEventInput, SandboxPhase } from '../domain/events.js';

export interface SandboxLifecycle {
  type: 'started' | 'completed' | 'timed_out';
  containerId: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
}

export function sandboxEvent(
  phase: SandboxPhase,
  event: SandboxLifecycle,
  attempt?: number,
): IncidentEventInput {
  const base = {
    phase,
    containerId: event.containerId,
    command: event.command,
    ...(attempt !== undefined && { attempt }),
  };
  if (event.type === 'started') return { type: 'sandbox.started', ...base };
  if (event.type === 'timed_out') {
    return {
      type: 'sandbox.timed_out',
      ...base,
      exitCode: event.exitCode ?? -1,
      durationMs: event.durationMs,
    };
  }
  return {
    type: 'sandbox.completed',
    ...base,
    exitCode: event.exitCode ?? -1,
    durationMs: event.durationMs,
  };
}
