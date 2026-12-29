import { CHARS_PER_TOKEN } from '../context/renderer.js';
import { logger } from '../lib/logger.js';
import { incidentStorage, tenantStorage } from '../ratelimit/modelGate.js';
import { resolveTenantId } from '../ratelimit/tenant.js';
import { AuditLogService, type AuditActor } from '../audit/service.js';
import { languageOf } from './language.js';
import {
  astRejections,
  healingTransitions,
  incidentDuration,
  llmCacheHits,
  llmTokens,
  patchFuzzyAdjustments,
  prDeliveries,
  resetMetrics,
  sandboxDuration,
  targetedTestRuns,
  testTimeSaved,
} from './metrics/instruments.js';

const TERMINAL = new Set(['resolved', 'exhausted', 'failed']);
const starts = new Map<string, number>();

let audit: AuditLogService | undefined;

/** Installed at process start. Absent in unit tests unless a test binds one. */
export function bindAuditLog(service: AuditLogService | undefined): void {
  audit = service;
}

export function resetTelemetry(): void {
  resetMetrics();
  starts.clear();
  audit = undefined;
}

export async function recordHealingTransition(input: {
  tenantId: string;
  incidentId: string;
  fromPhase: string;
  toPhase: string;
  action: string;
  now?: number;
}): Promise<void> {
  const tenantId = resolveTenantId({ tenantId: input.tenantId });
  healingTransitions.inc({
    fromPhase: input.fromPhase,
    toPhase: input.toPhase,
    action: input.action,
  });
  const now = input.now ?? Date.now();
  if (!starts.has(input.incidentId)) starts.set(input.incidentId, now);
  if (TERMINAL.has(input.toPhase)) {
    const started = starts.get(input.incidentId) ?? now;
    incidentDuration.observe(
      { tenantId, status: input.toPhase },
      Math.max(0, now - started) / 1000,
    );
    starts.delete(input.incidentId);
  }
  await writeAudit({
    tenantId,
    incidentId: input.incidentId,
    actor: 'agent',
    action: 'healing.transition',
    metadata: { fromPhase: input.fromPhase, toPhase: input.toPhase, action: input.action },
  });
}

export async function recordSandboxExecution(input: {
  backend: 'docker' | 'cloud';
  exitCode: number;
  durationMs: number;
  tenantId?: string;
  incidentId?: string;
}): Promise<void> {
  const tenantId = resolveTenantId({
    tenantId: input.tenantId ?? tenantStorage.getStore(),
  });
  const incidentId = input.incidentId ?? incidentStorage.getStore() ?? 'unscoped';
  sandboxDuration.observe(
    { backend: input.backend, exitCode: String(input.exitCode) },
    Math.max(0, input.durationMs) / 1000,
  );
  await writeAudit({
    tenantId,
    incidentId,
    actor: 'worker',
    action: 'sandbox.executed',
    metadata: {
      backend: input.backend,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
    },
  });
}

export function estimateTokens(chars: number): number {
  if (chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** A cache hit still counts as a logical model step. Tokens are labeled cached, not prompt or completion. */
export async function recordLlmCacheHit(input: {
  tenantId?: string;
  incidentId?: string;
  model: string;
  cachedTokens: number;
}): Promise<void> {
  const tenantId = resolveTenantId({ tenantId: input.tenantId ?? tenantStorage.getStore() });
  const model = input.model || 'unknown';
  llmCacheHits.inc({ tenantId, model });
  if (input.cachedTokens > 0) {
    llmTokens.inc({ tenantId, model, type: 'cached' }, input.cachedTokens);
  }
  await writeAudit({
    tenantId,
    incidentId: input.incidentId ?? incidentStorage.getStore() ?? 'unscoped',
    actor: 'agent',
    action: 'llm.cache_hit',
    metadata: { cache_hit: true, model, cachedTokens: input.cachedTokens },
  });
}

export function recordLlmTokens(input: {
  tenantId?: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
}): void {
  const tenantId = resolveTenantId({ tenantId: input.tenantId ?? tenantStorage.getStore() });
  const model = input.model || 'unknown';
  if (input.promptTokens > 0) {
    llmTokens.inc({ tenantId, model, type: 'prompt' }, input.promptTokens);
  }
  if (input.completionTokens > 0) {
    llmTokens.inc({ tenantId, model, type: 'completion' }, input.completionTokens);
  }
}

/** One sample per adjustment kind used to make a drifted diff apply. */
export function recordFuzzyAdjustments(input: {
  tenantId?: string;
  types: readonly ('whitespace' | 'offset')[];
}): void {
  const tenantId = resolveTenantId({ tenantId: input.tenantId ?? tenantStorage.getStore() });
  for (const type of new Set(input.types)) {
    patchFuzzyAdjustments.inc({ tenantId, type });
  }
}

export async function recordAstRejection(input: {
  tenantId: string;
  incidentId: string;
  files: readonly string[];
}): Promise<void> {
  const tenantId = resolveTenantId({ tenantId: input.tenantId });
  const files = input.files.length > 0 ? input.files : ['unknown'];
  const languages = files.map((file) => languageOf(file));
  for (const language of languages) {
    astRejections.inc({ tenantId, language });
  }
  await writeAudit({
    tenantId,
    incidentId: input.incidentId,
    actor: 'agent',
    action: 'ast.rejected',
    metadata: { languages },
  });
}

export async function recordPrDelivery(input: {
  tenantId: string;
  incidentId: string;
  status: 'opened' | 'updated' | 'skipped';
  reason?: string;
}): Promise<void> {
  const tenantId = resolveTenantId({ tenantId: input.tenantId });
  prDeliveries.inc({ tenantId, status: input.status });
  await writeAudit({
    tenantId,
    incidentId: input.incidentId,
    actor: 'agent',
    action: `pr.${input.status}`,
    metadata: { status: input.status, ...(input.reason ? { reason: input.reason } : {}) },
  });
}

/** Counts a targeted run. Saved seconds are the full-suite budget not consumed when that run fails. */
export function recordTargetedTestRun(input: {
  tenantId?: string;
  passed: boolean;
  savedSeconds?: number;
}): void {
  const tenantId = resolveTenantId({ tenantId: input.tenantId });
  targetedTestRuns.inc({ tenantId, outcome: input.passed ? 'passed' : 'failed' });
  if (input.savedSeconds !== undefined && input.savedSeconds > 0) {
    testTimeSaved.inc({ tenantId }, input.savedSeconds);
  }
}

export function tenantFromPayload(payload: {
  metadata?: Record<string, unknown>;
  repository?: { url?: string };
}): string {
  const raw = payload.metadata?.tenantId;
  return resolveTenantId({
    tenantId: typeof raw === 'string' ? raw : undefined,
    repoUrl: payload.repository?.url,
  });
}

async function writeAudit(input: {
  tenantId: string;
  incidentId: string;
  actor: AuditActor;
  action: string;
  metadata: unknown;
}): Promise<void> {
  if (!audit) return;
  try {
    await audit.append(input);
  } catch (err) {
    logger.warn({ err, action: input.action }, 'Audit append failed');
  }
}
