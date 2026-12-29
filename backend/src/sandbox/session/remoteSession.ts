import type { ExecutionFile, ExecutionOptions, ExecutionResult, LogChunk } from '../types.js';
import type { SandboxRunnerClient } from '../runner/client.js';
import { applyPatchInSession, type LiveSession } from './types.js';

/** API-side handle for a session that lives in the runner. No Docker socket. */
export class RemoteLiveSession implements LiveSession {
  constructor(
    private readonly client: SandboxRunnerClient,
    readonly sessionId: string,
    readonly containerId: string,
  ) {}

  static async open(client: SandboxRunnerClient, files?: readonly ExecutionFile[]): Promise<RemoteLiveSession> {
    const opened = await client.startSession({ ...(files ? { files } : {}) });
    return new RemoteLiveSession(client, opened.sessionId, opened.containerId);
  }

  async sync(files: readonly ExecutionFile[]): Promise<void> {
    await this.exec(['true'], { files: [...files] });
  }

  private readonly logListeners = new Set<(chunk: LogChunk) => void>();

  exec(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    return this.client.execSession(this.sessionId, command, {
      ...options,
      onChunk: (chunk) => {
        options?.onChunk?.(chunk);
        for (const listener of this.logListeners) listener(chunk);
      },
    });
  }

  execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    return this.exec(command, options);
  }

  reset(): Promise<void> {
    return this.client.resetSession(this.sessionId);
  }

  applyPatch(diff: string, options?: ExecutionOptions) {
    return applyPatchInSession(this, diff, options);
  }

  /** Sessions share one client, so each session forwards only its own output. */
  streamLogs(onChunk: Parameters<LiveSession['streamLogs']>[0]): () => void {
    this.logListeners.add(onChunk);
    return () => {
      this.logListeners.delete(onChunk);
    };
  }

  cleanup(): Promise<void> {
    return this.client.destroySession(this.sessionId);
  }

  destroy(): Promise<void> {
    return this.cleanup();
  }
}
