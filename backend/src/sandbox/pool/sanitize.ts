import type { ExecutionResult, SandboxExecutor } from '../types.js';
import { SandboxPoolError } from './errors.js';

/** Dirty workspaces are returned to this commit before the instance is leased again. */
export const WORKSPACE_RESET_COMMAND = 'git reset --hard && git clean -fd';

/** Drops patch artifacts and test output left under the sandbox temp directory. */
export const TMP_PURGE_COMMAND = 'rm -rf /tmp/* /tmp/.[!.]* /tmp/..?*';

export const SANDBOX_HEALTH_COMMAND = 'true';

/** Resets the git worktree and purges `/tmp`. A failed step means the instance is not reusable. */
export async function sanitizeWorkspace(executor: SandboxExecutor): Promise<void> {
  const reset = await executor.execute(['sh', '-c', WORKSPACE_RESET_COMMAND]);
  assertRecycled(reset, 'git reset');
  const purged = await executor.execute(['sh', '-c', TMP_PURGE_COMMAND]);
  assertRecycled(purged, 'tmp purge');
}

/** Cheap probe run after a dirty recycle. `false` retires the instance. */
export async function probeSandbox(executor: SandboxExecutor): Promise<boolean> {
  try {
    const result = await executor.execute(['sh', '-c', SANDBOX_HEALTH_COMMAND]);
    return reusable(result);
  } catch {
    return false;
  }
}

function assertRecycled(result: ExecutionResult, step: string): void {
  if (result.oomKilled) throw new SandboxPoolError(`${step} was oom-killed`);
  if (result.timedOut) throw new SandboxPoolError(`${step} timed out`);
  if (result.aborted) throw new SandboxPoolError(`${step} was aborted`);
  if (result.exitCode !== 0) {
    throw new SandboxPoolError(`${step} exited ${result.exitCode}`);
  }
}

function reusable(result: ExecutionResult): boolean {
  return result.exitCode === 0 && !result.oomKilled && !result.timedOut && !result.aborted;
}
