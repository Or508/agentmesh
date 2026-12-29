/** Numeric user that `Dockerfile.sandbox` creates. The engine refuses to run as root. */
export const SANDBOX_ENGINE_UID = 10001;
export const SANDBOX_ENGINE_GID = 10001;
export const SANDBOX_ENGINE_USER = `${SANDBOX_ENGINE_UID}:${SANDBOX_ENGINE_GID}`;

/** Image produced by `npm run sandbox:engine:build`. Contains a toolchain, not application code. */
export const SANDBOX_ENGINE_IMAGE = 'agentmesh-sandbox-runner:latest';

export const SANDBOX_ENGINE_TIMEOUT_MS = 15_000;
export const SANDBOX_ENGINE_MEMORY_MB = 512;
export const SANDBOX_ENGINE_CPUS = 1;
export const SANDBOX_ENGINE_WORKSPACE = '/workspace';

export const SANDBOX_ENGINE_MIN_TIMEOUT_MS = 100;
export const SANDBOX_ENGINE_MAX_TIMEOUT_MS = 120_000;
export const SANDBOX_ENGINE_MIN_MEMORY_MB = 64;
export const SANDBOX_ENGINE_MAX_MEMORY_MB = 512;
export const SANDBOX_ENGINE_MIN_CPUS = 0.1;
export const SANDBOX_ENGINE_MAX_CPUS = 1;

/** Rejected before a container or workspace is created. */
export class SandboxJobError extends Error {
  override readonly name = 'SandboxJobError';
}

export interface ExecutionFile {
  /** Relative POSIX path written under `/workspace`. */
  path: string;
  content: string;
}

export interface ExecutionParams {
  /**
   * Command to run inside the container.
   * A string is executed with `sh -c` (`npm test`, `pytest`, `node script.js`).
   * An argv array is executed directly, with no shell.
   */
  command: string | readonly string[];
  /** Defaults to `agentmesh-sandbox-runner:latest`. */
  image?: string;
  /** Files copied into an isolated workspace mounted at `/workspace`. */
  files?: readonly ExecutionFile[];
  env?: Readonly<Record<string, string>>;
  /** Wall-clock limit for the running process. Defaults to 15s and is capped at 120s. */
  timeoutMs?: number;
  /** Hard memory ceiling in mebibytes. Defaults to 512 and cannot be raised above 512. */
  memoryMb?: number;
  /** CPU quota. Defaults to 1 and cannot be raised above 1. */
  cpus?: number;
  /** Aborts a running job with SIGTERM, then SIGKILL. Independent of the timeout. */
  signal?: AbortSignal;
  /** Per-stream capture limit. Output past the cap is discarded; the process keeps running. */
  maxOutputBytes?: number;
  /** Extra container labels. Keys under `agentmesh.` are reserved. */
  labels?: Readonly<Record<string, string>>;
  /** Absolute path inside the container. Must stay under `/workspace`. */
  workingDir?: string;
  /** Called as each output line arrives. Not part of the runner wire format. */
  onChunk?: (chunk: LogChunk) => void;
  /**
   * A one-element argv is the program name, not a shell string.
   * Not part of the runner wire format.
   */
  directArgv?: boolean;
}

export interface LogChunk {
  stream: 'stdout' | 'stderr';
  data: string;
  containerId?: string;
}

/** `ExecutionParams` without the command. A one-element `execute` argv is a shell string. */
export type ExecutionOptions = Omit<ExecutionParams, 'command'>;

export interface ExecutionResult {
  jobId: string;
  containerId: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  oomKilled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr interleaved in arrival order. */
  output: string;
}

export interface PatchResult {
  applied: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Execution port for the API and workers. The Docker socket stays behind the
 * runner. A one-element command is a shell string; a longer argv runs directly.
 */
export interface SandboxExecutor {
  execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult>;
  applyPatch(diff: string, options?: ExecutionOptions): Promise<PatchResult>;
  streamLogs(onChunk: (chunk: LogChunk) => void): () => void;
  cleanup(): Promise<void>;
}

/** Reachability check used by the runner health route. Execution does not depend on it. */
export interface SandboxProbe {
  ping(): Promise<boolean>;
}
