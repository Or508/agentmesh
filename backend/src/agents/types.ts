import type { AgentRole, IncidentEventInput } from '../domain/events.js';
import type { IncidentPayload, IncidentStatus } from '../domain/incident.js';
import type { OpenedPullRequest } from '../github/publisher.js';
import type { FileChange } from '../patching/diff.js';
import type { SourceFile, TestRunResult } from '../sandbox/sandboxWorkspace.js';
import type { VerificationFeedback } from './verificationFeedback.js';
import type { VisionInsight } from './vision.js';

export interface TriageReport {
  failingTests: string[];
  errorSignatures: string[];
  /** Present when the incident included a screenshot. */
  vision?: VisionInsight;
  /** Sandbox paths ranked against the vision insight. Filled once sources are loaded. */
  matchedFiles?: string[];
}

export interface RootCauseReport {
  summary: string;
  rootCause: string;
  suspectedFiles: string[];
  confidence: 'low' | 'medium' | 'high';
}

export interface VerificationReport {
  passed: boolean;
  applied: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  stdout?: string;
  stderr?: string;
  /** Structured sandbox failure fed back into the next patcher attempt. */
  feedback?: VerificationFeedback;
  reason?: string;
}

export interface PatchAttempt {
  attempt: number;
  explanation: string;
  diff: string;
  files: string[];
  contents?: FileChange[];
  /** Set when the proposal was invalid (e.g. touched tests) and never reached the sandbox. */
  rejection?: string;
  verification?: VerificationReport;
}

/** Shared, typed scratchpad that agents read from and write to as the pipeline progresses. */
export interface PipelineState {
  attempt: number;
  triage?: TriageReport;
  reproduction?: TestRunResult;
  sources?: SourceFile[];
  rootCause?: RootCauseReport;
  attempts: PatchAttempt[];
  pullRequest?: OpenedPullRequest;
}

export interface AgentResult {
  summary: string;
}

export interface AgentContext {
  readonly incidentId: string;
  readonly payload: IncidentPayload;
  readonly state: PipelineState;
  emit(event: IncidentEventInput): Promise<void>;
  /** Fire-and-forget emit for high-volume events (log lines); failures are logged, not thrown. */
  emitNonBlocking(event: IncidentEventInput): void;
}

export interface Agent {
  readonly role: AgentRole;
  /** Incident status reported while this agent is running. */
  readonly status: IncidentStatus;
  run(context: AgentContext): Promise<AgentResult>;
}

export interface AgentSet {
  triage: Agent;
  reproducer: Agent;
  rootCause: Agent;
  patcher: Agent;
  verifier: Agent;
  prAgent: Agent;
}
