/** Dashboard view of one pooled toolchain session. */
export interface SessionInspection {
  sessionId: string;
  jobId: string;
  status: 'warm' | 'active' | 'recycling';
  lastActivityAt: string;
  /** Whole seconds since the last `exec` heartbeat. */
  inactiveSeconds: number;
  /** Command-budget lease TTL, in whole seconds. */
  ttlSeconds: number;
}
