import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { RepairStatus, WorkspaceFile } from '../../agent/types.js';
import type { AgentMeshEvent } from '../../events/envelope.js';

interface RepairEventBase {
  id: string;
  seq: number;
  jobId: string;
  timestamp: string;
}

export type RepairStreamEvent = RepairEventBase &
  (
    | {
        type: 'job:started';
        command: string;
        fileCount: number;
        maxIterations: number;
        goal?: string;
      }
    | { type: 'sandbox:executing'; iteration: number; command: string }
    | {
        type: 'sandbox:log';
        iteration: number;
        stream: 'stdout' | 'stderr';
        data: string;
        sandboxId?: string;
      }
    | {
        type: 'sandbox:result';
        iteration: number;
        exitCode: number;
        durationMs: number;
        timedOut: boolean;
        stdout: string;
        stderr: string;
      }
    | {
        type: 'agent:thinking';
        iteration: number;
        phase: 'analyzing' | 'proposed' | 'rejected';
        reasoning?: string;
        error?: string;
      }
    | {
        type: 'agent:diff_generated';
        iteration: number;
        diff: string;
        files: { path: string; content: string }[];
      }
    | {
        type: 'job:completed';
        status: RepairStatus;
        iterations: number;
        diffs: string[];
        files: WorkspaceFile[];
        error?: string;
      }
  );

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type RepairEventInput = DistributiveOmit<
  RepairStreamEvent,
  'id' | 'seq' | 'jobId' | 'timestamp'
>;

/** Repair progress on the shared envelope. Attempt is the iteration; sandbox logs carry the container id. */
export function repairToEnvelope(event: RepairStreamEvent): AgentMeshEvent<RepairStreamEvent> {
  const attempt = attemptOf(event);
  const sandboxId = event.type === 'sandbox:log' ? event.sandboxId : undefined;
  return {
    id: event.id,
    timestamp: event.timestamp,
    streamId: event.jobId,
    ...(attempt !== undefined ? { attempt } : {}),
    ...(sandboxId ? { sandboxId } : {}),
    type: event.type,
    payload: event,
  };
}

function attemptOf(event: RepairStreamEvent): number | undefined {
  switch (event.type) {
    case 'sandbox:executing':
    case 'sandbox:log':
    case 'sandbox:result':
    case 'agent:thinking':
    case 'agent:diff_generated':
      return event.iteration;
    default:
      return undefined;
  }
}

type Listener = (event: RepairStreamEvent) => void;

/** In-process pub/sub for one API process. Late subscribers replay `history`. */
export class RepairEventBus {
  private readonly emitter = new EventEmitter();
  private readonly history = new Map<string, RepairStreamEvent[]>();
  private seq = 0;

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  /** Appends to history without notifying subscribers. */
  record(jobId: string, event: RepairEventInput): RepairStreamEvent {
    const stored = {
      ...event,
      id: randomUUID(),
      jobId,
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
    } as RepairStreamEvent;
    const list = this.history.get(jobId) ?? [];
    list.push(stored);
    this.history.set(jobId, list);
    return stored;
  }

  emit(event: RepairStreamEvent): void {
    this.emitter.emit(event.jobId, event);
  }

  publish(jobId: string, event: RepairEventInput): RepairStreamEvent {
    const stored = this.record(jobId, event);
    this.emit(stored);
    return stored;
  }

  historyOf(jobId: string): readonly RepairStreamEvent[] {
    return this.history.get(jobId) ?? [];
  }

  subscribe(jobId: string, listener: Listener): () => void {
    this.emitter.on(jobId, listener);
    return () => this.emitter.off(jobId, listener);
  }

  forget(jobId: string): void {
    this.history.delete(jobId);
    this.emitter.removeAllListeners(jobId);
  }
}
