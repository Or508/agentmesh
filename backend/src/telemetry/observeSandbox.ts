import type { SandboxBackend } from '../sandbox/factory.js';
import type { ExecutionFile, SandboxExecutor, SandboxProbe } from '../sandbox/types.js';
import { recordSandboxExecution } from './record.js';

/** Records docker and cloud command durations. The mock backend is not a production series. */
export function observeSandbox<T extends SandboxExecutor & SandboxProbe>(
  inner: T,
  backend: SandboxBackend,
): T {
  if (backend !== 'docker' && backend !== 'cloud') return inner;
  const observed = {
    ping: () => inner.ping(),
    streamLogs: (onChunk: Parameters<SandboxExecutor['streamLogs']>[0]) =>
      inner.streamLogs(onChunk),
    cleanup: () => inner.cleanup(),
    async execute(command: string[], options?: Parameters<SandboxExecutor['execute']>[1]) {
      const result = await inner.execute(command, options);
      await recordSandboxExecution({
        backend,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
      });
      return result;
    },
    async applyPatch(diff: string, options?: Parameters<SandboxExecutor['applyPatch']>[1]) {
      return inner.applyPatch(diff, options);
    },
  };
  const session = inner as T & {
    exec?: SandboxExecutor['execute'];
    reset?: () => Promise<void>;
    sync?: (files: readonly ExecutionFile[]) => Promise<void>;
    destroy?: () => Promise<void>;
    sessionId?: string;
    containerId?: string;
  };
  const forwarded: Record<string, unknown> = observed;
  if (typeof session.exec === 'function') {
    const exec = session.exec.bind(session);
    forwarded.exec = async (command: string[], options?: Parameters<SandboxExecutor['execute']>[1]) => {
      const result = await exec(command, options);
      await recordSandboxExecution({
        backend,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
      });
      return result;
    };
  }
  if (typeof session.reset === 'function') {
    const reset = session.reset.bind(session);
    forwarded.reset = () => reset();
  }
  if (typeof session.sync === 'function') {
    const sync = session.sync.bind(session);
    forwarded.sync = (files: readonly ExecutionFile[]) => sync(files);
  }
  if (typeof session.destroy === 'function') {
    const destroy = session.destroy.bind(session);
    forwarded.destroy = () => destroy();
  }
  if (session.sessionId !== undefined) forwarded.sessionId = session.sessionId;
  if (session.containerId !== undefined) forwarded.containerId = session.containerId;
  return forwarded as T;
}
