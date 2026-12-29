export class SandboxPoolError extends Error {
  override name: string = 'SandboxPoolError';
}

export class SandboxPoolTimeoutError extends SandboxPoolError {
  override name = 'SandboxPoolTimeoutError';
}

export class SandboxPoolClosedError extends SandboxPoolError {
  override name = 'SandboxPoolClosedError';
}

/** A leased instance that must be destroyed instead of returned to the idle pool. */
export type SandboxDiscardReason = 'oom' | 'timeout' | 'corrupted';

export interface SandboxReleaseOptions {
  /** `true` when the lease applied a diff or otherwise wrote the workspace. */
  dirty: boolean;
  /** Skips recycle and warms a replacement. Observed OOM and timeouts set this too. */
  fault?: SandboxDiscardReason;
  /** Same as `fault: 'corrupted'`. Set when the job hit OOM or the command budget. */
  corrupted?: boolean;
}
