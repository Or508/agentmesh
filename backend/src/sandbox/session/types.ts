import type {
  ExecutionFile,
  ExecutionOptions,
  ExecutionResult,
  PatchResult,
  SandboxExecutor,
} from '../types.js';

export interface SessionStartRequest {
  files?: readonly ExecutionFile[];
  env?: Readonly<Record<string, string>>;
  labels?: Readonly<Record<string, string>>;
}

/**
 * One running toolchain container. `exec` does not create another container.
 * `reset` sanitizes the workspace in place. `destroy` removes the container.
 */
export interface LiveSession extends SandboxExecutor {
  readonly sessionId: string;
  readonly containerId: string;
  exec(command: string[], options?: ExecutionOptions): Promise<ExecutionResult>;
  reset(): Promise<void>;
  sync(files: readonly ExecutionFile[]): Promise<void>;
  destroy(): Promise<void>;
}

/** Pool handle. `exec` heartbeats the lease and stays on the same container. */
export interface SessionLease extends SandboxExecutor {
  exec(command: string[], options?: ExecutionOptions): Promise<ExecutionResult>;
}

export interface SessionEngine {
  start(request?: SessionStartRequest): Promise<LiveSession>;
  /** Drops session containers that have been silent longer than `maxAgeMs`. */
  reapIdle(maxAgeMs: number): Promise<void>;
}

export function blankResult(
  sessionId: string,
  containerId: string,
  overrides: Partial<ExecutionResult> = {},
): ExecutionResult {
  return {
    jobId: sessionId,
    containerId,
    exitCode: 0,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 1,
    stdout: '',
    stderr: '',
    output: '',
    ...overrides,
  };
}

export async function applyPatchInSession(
  session: Pick<LiveSession, 'exec'>,
  diff: string,
  options?: ExecutionOptions,
): Promise<PatchResult> {
  const result = await session.exec(
    [
      'sh',
      '-c',
      'printf "%s" "$AGENTMESH_PATCH_B64" | base64 -d > /tmp/agentmesh.patch && git -c safe.directory=\'*\' apply --whitespace=nowarn /tmp/agentmesh.patch',
    ],
    {
      ...options,
      env: {
        ...options?.env,
        AGENTMESH_PATCH_B64: Buffer.from(diff, 'utf8').toString('base64'),
      },
    },
  );
  return {
    applied: result.exitCode === 0 && !result.timedOut && !result.aborted,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
