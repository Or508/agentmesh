import type { ExecutionOptions, ExecutionResult, PatchResult, SandboxExecutor } from './types.js';

/** Fills the port around a one-shot `execute`. Listeners are not fed unless `execute` does it. */
export function portExecutor(
  execute: (command: string[], options?: ExecutionOptions) => Promise<ExecutionResult>,
): SandboxExecutor {
  return {
    execute,
    async applyPatch(): Promise<PatchResult> {
      return { applied: false, exitCode: 1, stdout: '', stderr: '' };
    },
    streamLogs() {
      return () => undefined;
    },
    async cleanup() {},
  };
}
