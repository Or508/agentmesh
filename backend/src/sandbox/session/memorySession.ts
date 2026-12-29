import { randomUUID } from 'node:crypto';
import { SandboxJobError, type ExecutionFile, type ExecutionOptions } from '../types.js';
import { TMP_PURGE_COMMAND, WORKSPACE_RESET_COMMAND } from '../pool/sanitize.js';
import {
  applyPatchInSession,
  blankResult,
  type LiveSession,
  type SessionEngine,
  type SessionStartRequest,
} from './types.js';

interface MemoryRecord {
  sessionId: string;
  containerId: string;
  files: ExecutionFile[];
  destroyed: boolean;
  lastActivityAt: number;
  resets: number;
}

/**
 * In-process session host. Every `exec` on a live session returns the same
 * container id. Used by unit tests and by the API when the Docker runner is not
 * the selected backend.
 */
export class MemorySessionEngine implements SessionEngine {
  readonly containerIds: string[] = [];
  private readonly records = new Map<string, MemoryRecord>();
  starts = 0;
  destroyed = 0;
  resets = 0;
  readonly resetCommands: string[] = [];

  async start(request: SessionStartRequest = {}): Promise<LiveSession> {
    const sessionId = randomUUID();
    const containerId = `mem-${sessionId}`;
    this.starts += 1;
    this.containerIds.push(containerId);
    const record: MemoryRecord = {
      sessionId,
      containerId,
      files: request.files ? [...request.files] : [],
      destroyed: false,
      lastActivityAt: Date.now(),
      resets: 0,
    };
    this.records.set(sessionId, record);
    return new MemoryLiveSession(this, record);
  }

  async reapIdle(maxAgeMs: number): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    for (const record of [...this.records.values()]) {
      if (record.destroyed || record.lastActivityAt >= cutoff) continue;
      await this.destroy(record);
    }
  }

  touch(record: MemoryRecord): void {
    record.lastActivityAt = Date.now();
  }

  async destroy(record: MemoryRecord): Promise<void> {
    if (record.destroyed) return;
    record.destroyed = true;
    this.destroyed += 1;
    this.records.delete(record.sessionId);
  }
}

class MemoryLiveSession implements LiveSession {
  constructor(
    private readonly engine: MemorySessionEngine,
    private readonly record: MemoryRecord,
  ) {}

  get sessionId(): string {
    return this.record.sessionId;
  }

  get containerId(): string {
    return this.record.containerId;
  }

  async sync(files: readonly ExecutionFile[]): Promise<void> {
    this.assertLive();
    this.record.files = [...files];
    this.engine.touch(this.record);
  }

  async exec(command: string[], options?: ExecutionOptions) {
    this.assertLive();
    if (options?.files) this.record.files = [...options.files];
    this.engine.touch(this.record);
    const line = command.join(' ');
    options?.onChunk?.({
      stream: 'stdout',
      data: line,
      containerId: this.record.containerId,
    });
    return blankResult(this.record.sessionId, this.record.containerId, {
      stdout: line,
      output: line,
      ...(options?.signal?.aborted ? { aborted: true, exitCode: -1 } : {}),
    });
  }

  execute(command: string[], options?: ExecutionOptions): ReturnType<LiveSession['execute']> {
    return this.exec(command, options);
  }

  async reset(): Promise<void> {
    this.assertLive();
    this.record.resets += 1;
    this.engine.resets += 1;
    this.engine.resetCommands.push(WORKSPACE_RESET_COMMAND, TMP_PURGE_COMMAND);
    this.engine.touch(this.record);
  }

  async applyPatch(diff: string, options?: ExecutionOptions) {
    return applyPatchInSession(this, diff, options);
  }

  streamLogs(): () => void {
    return () => undefined;
  }

  async cleanup(): Promise<void> {
    await this.engine.destroy(this.record);
  }

  destroy(): Promise<void> {
    return this.cleanup();
  }

  private assertLive(): void {
    if (this.record.destroyed) {
      throw new SandboxJobError('Sandbox session was destroyed');
    }
  }
}
