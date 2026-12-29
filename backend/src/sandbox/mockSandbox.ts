import type {
  ExecutionOptions,
  ExecutionResult,
  LogChunk,
  PatchResult,
  SandboxExecutor,
  SandboxProbe,
} from './types.js';

/**
 * In-process sandbox used when `MOCK_SANDBOX` or `SANDBOX_INSECURE_LOCAL` is set.
 * It does not open Docker or the mTLS runner.
 */
export function createMockSandbox(): SandboxExecutor & SandboxProbe {
  const listeners = new Set<(chunk: LogChunk) => void>();

  return {
    async ping() {
      return true;
    },

    streamLogs(onChunk) {
      listeners.add(onChunk);
      return () => listeners.delete(onChunk);
    },

    async execute(command: string[], _options?: ExecutionOptions): Promise<ExecutionResult> {
      const line = `mock sandbox: ${command.join(' ')}`;
      const chunk: LogChunk = { stream: 'stdout', data: line, containerId: 'mock-sandbox' };
      for (const listener of listeners) listener(chunk);
      return {
        jobId: 'mock-job',
        containerId: 'mock-sandbox',
        exitCode: 0,
        timedOut: false,
        aborted: false,
        oomKilled: false,
        durationMs: 1,
        stdout: line,
        stderr: '',
        output: line,
      };
    },

    async applyPatch(): Promise<PatchResult> {
      return { applied: true, exitCode: 0, stdout: '', stderr: '' };
    },

    async cleanup() {},
  };
}
