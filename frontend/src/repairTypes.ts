export interface WorkspaceDraft {
  id: string;
  path: string;
  content: string;
}

export interface RepairFile {
  path: string;
  content: string;
  writable?: boolean;
}

export type RepairJobStatus = 'running' | 'RESOLVED' | 'FAILED';

export type RepairStreamEvent = { id?: string; seq: number; jobId: string; timestamp: string } & (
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
      status: 'RESOLVED' | 'FAILED';
      iterations: number;
      diffs: string[];
      files: RepairFile[];
      error?: string;
    }
);

export interface RepairJob {
  jobId: string;
  status: RepairJobStatus;
  command: string;
  goal?: string;
  iterations: number | null;
  diffs: string[];
  files: RepairFile[] | null;
  error?: string;
  logs: { exitCode: number; stdout: string; stderr: string } | null;
  baseline: { exitCode: number; stdout: string; stderr: string } | null;
}

export interface RepairRequest {
  command: string;
  files: { path: string; content: string }[];
  goal?: string;
  maxIterations?: number;
}

export type RepairUiStatus = 'idle' | 'running' | 'verifying' | 'success' | 'failed';

const STREAM_TYPES = [
  'job:started',
  'sandbox:executing',
  'sandbox:log',
  'sandbox:result',
  'agent:thinking',
  'agent:diff_generated',
  'job:completed',
] as const;

export const REPAIR_STREAM_EVENTS: readonly string[] = STREAM_TYPES;

export function repairUiStatus(
  events: readonly RepairStreamEvent[],
  pending: boolean,
): RepairUiStatus {
  const completed = [...events].reverse().find((event) => event.type === 'job:completed');
  if (completed?.type === 'job:completed') {
    return completed.status === 'RESOLVED' ? 'success' : 'failed';
  }
  if (!pending && events.length === 0) return 'idle';
  const last = events.at(-1);
  if (!last) return 'running';
  if (last.type === 'sandbox:executing' && last.iteration > 0) return 'verifying';
  if (last.type === 'agent:diff_generated') return 'verifying';
  if (last.type === 'agent:thinking' && last.phase !== 'analyzing') return 'verifying';
  if (last.type === 'sandbox:result' && last.iteration > 0) return 'verifying';
  return 'running';
}

export function currentIteration(events: readonly RepairStreamEvent[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    if (
      event.type === 'sandbox:executing' ||
      event.type === 'sandbox:log' ||
      event.type === 'sandbox:result' ||
      event.type === 'agent:thinking' ||
      event.type === 'agent:diff_generated'
    ) {
      return event.iteration;
    }
  }
  return null;
}
