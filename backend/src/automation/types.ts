import type { ExecutionFile } from '../sandbox/types.js';
import type { SANDBOX_COMMAND_MODULE } from './policy.js';

export type AutomationStatus = 'running' | 'completed' | 'failed' | 'rejected';

export interface AutomationRunRequest {
  task: string;
  files: readonly ExecutionFile[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AutomationStepResult {
  argv: string[];
  rationale: string;
  skipped: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  oomKilled: boolean;
}

export interface AutomationResult {
  status: Exclude<AutomationStatus, 'running'>;
  module: typeof SANDBOX_COMMAND_MODULE;
  summary: string;
  steps: AutomationStepResult[];
  error?: string;
}

export interface AutomationJobView {
  jobId: string;
  module: typeof SANDBOX_COMMAND_MODULE;
  status: AutomationStatus;
  task: string;
  createdAt: string;
  updatedAt: string;
  summary: string | null;
  steps: AutomationStepResult[];
  error?: string;
}
