import { env } from '../config/env.js';
import type { TenantRateLimiter } from '../ratelimit/limiter.js';
import { resolveTenantId } from '../ratelimit/tenant.js';
import type { SandboxBackend } from '../sandbox/factory.js';
import { metricsRegistry } from './metrics/registry.js';

export interface FleetSummary {
  backend: SandboxBackend;
  quota: {
    tenantId: string | null;
    maxConcurrentIncidents: number;
    maxModelCallsPerMinute: number;
    activeIncidents: number | null;
  };
  tokens: { prompt: number; completion: number; total: number };
  healing: {
    resolved: number;
    exhausted: number;
    failed: number;
    /** Resolved divided by every terminal incident. Null when nothing has finished. */
    successRate: number | null;
  };
}

export async function fleetSummary(input: {
  backend: SandboxBackend;
  tenants?: Pick<TenantRateLimiter, 'activeIncidents' | 'limits'>;
  tenantId?: string;
}): Promise<FleetSummary> {
  const limits = input.tenants?.limits() ?? {
    maxConcurrentIncidents: env.TENANT_MAX_CONCURRENT_INCIDENTS,
    maxModelCallsPerMinute: env.TENANT_MODEL_CALLS_PER_MINUTE,
  };
  const tenantId = input.tenantId ? resolveTenantId({ tenantId: input.tenantId }) : null;
  const activeIncidents =
    tenantId && input.tenants ? await input.tenants.activeIncidents(tenantId) : null;
  const tokens = tokenTotals();
  const healing = healingTotals();
  const finished = healing.resolved + healing.exhausted + healing.failed;
  return {
    backend: input.backend,
    quota: { tenantId, ...limits, activeIncidents },
    tokens,
    healing: {
      ...healing,
      successRate: finished === 0 ? null : healing.resolved / finished,
    },
  };
}

function tokenTotals(): FleetSummary['tokens'] {
  const samples = metricsRegistry.readCounter('agentmesh_llm_token_usage_total');
  const prompt = sum(samples.filter((sample) => sample.labels.type === 'prompt'));
  const completion = sum(samples.filter((sample) => sample.labels.type === 'completion'));
  return { prompt, completion, total: prompt + completion };
}

function healingTotals(): Pick<FleetSummary['healing'], 'resolved' | 'exhausted' | 'failed'> {
  const samples = metricsRegistry.readHistogram('agentmesh_incident_duration_seconds');
  return {
    resolved: countStatus(samples, 'resolved'),
    exhausted: countStatus(samples, 'exhausted'),
    failed: countStatus(samples, 'failed'),
  };
}

function sum(samples: Array<{ value: number }>): number {
  return samples.reduce((total, sample) => total + sample.value, 0);
}

function countStatus(
  samples: Array<{ labels: Readonly<Record<string, string>>; count: number }>,
  status: string,
): number {
  return samples
    .filter((sample) => sample.labels.status === status)
    .reduce((total, sample) => total + sample.count, 0);
}
