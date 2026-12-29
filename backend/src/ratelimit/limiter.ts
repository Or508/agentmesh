import type { Redis } from 'ioredis';
import { RateLimitExceededError } from './errors.js';
import {
  MemoryQuotaStore,
  RedisQuotaStore,
  type QuotaDecision,
  type TenantQuotaStore,
} from './store.js';

const MODEL_WINDOW_MS = 60_000;
const DEFAULT_LEASE_MS = 15 * 60_000;
const DEFAULT_INGESTION_DELAY_MS = 5_000;

export interface TenantQuotas {
  maxConcurrentIncidents: number;
  maxModelCallsPerMinute: number;
  /** How long a concurrency slot survives if the worker dies before release. */
  leaseMs?: number;
  /** Minimum delay used when ingestion finds the tenant already at the concurrency cap. */
  ingestionDelayMs?: number;
}

/** Token bucket for concurrent incidents and a one-minute sliding window for model calls. */
export class TenantRateLimiter {
  private readonly leaseMs: number;
  private readonly ingestionDelayMs: number;

  constructor(
    private readonly store: TenantQuotaStore,
    private readonly quotas: TenantQuotas,
    private readonly now: () => number = Date.now,
  ) {
    this.leaseMs = quotas.leaseMs ?? DEFAULT_LEASE_MS;
    this.ingestionDelayMs = quotas.ingestionDelayMs ?? DEFAULT_INGESTION_DELAY_MS;
  }

  /**
   * Delay to apply when admitting a job. Zero when a slot is free.
   * The slot itself is taken when the worker starts, not at enqueue.
   */
  async ingestionDelay(tenantId: string): Promise<number> {
    const active = await this.store.activeIncidents(tenantId, this.now());
    if (active < this.quotas.maxConcurrentIncidents) return 0;
    return this.ingestionDelayMs;
  }

  /** Holds one active-incident slot until `release` or the lease expires. */
  async acquireIncident(tenantId: string, incidentId: string): Promise<() => Promise<void>> {
    const decision = await this.store.acquireIncident(
      tenantId,
      incidentId,
      this.now(),
      this.leaseMs,
      this.quotas.maxConcurrentIncidents,
    );
    if (!decision.allowed) throw denied(tenantId, 'concurrency', decision);
    return () => this.store.releaseIncident(tenantId, incidentId);
  }

  limits(): { maxConcurrentIncidents: number; maxModelCallsPerMinute: number } {
    return {
      maxConcurrentIncidents: this.quotas.maxConcurrentIncidents,
      maxModelCallsPerMinute: this.quotas.maxModelCallsPerMinute,
    };
  }

  async activeIncidents(tenantId: string): Promise<number> {
    return this.store.activeIncidents(tenantId, this.now());
  }

  async consumeModelCall(tenantId: string): Promise<void> {
    const decision = await this.store.consumeModelCall(
      tenantId,
      this.now(),
      MODEL_WINDOW_MS,
      this.quotas.maxModelCallsPerMinute,
    );
    if (!decision.allowed) throw denied(tenantId, 'model_calls', decision);
  }
}

export function createTenantRateLimiter(redis: Redis, quotas: TenantQuotas): TenantRateLimiter {
  return new TenantRateLimiter(new RedisQuotaStore(redis), quotas);
}

export function createMemoryTenantRateLimiter(
  quotas: TenantQuotas,
  now?: () => number,
): TenantRateLimiter {
  return new TenantRateLimiter(new MemoryQuotaStore(), quotas, now);
}

function denied(
  tenantId: string,
  kind: 'concurrency' | 'model_calls',
  decision: QuotaDecision,
): RateLimitExceededError {
  const subject = kind === 'concurrency' ? 'active incidents' : 'model calls';
  return new RateLimitExceededError(
    `Tenant ${tenantId} exceeded ${subject}`,
    tenantId,
    kind,
    Math.max(1, decision.retryAfterMs),
  );
}
