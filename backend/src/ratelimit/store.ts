import type { Redis } from 'ioredis';

export interface QuotaDecision {
  allowed: boolean;
  count: number;
  retryAfterMs: number;
}

export interface TenantQuotaStore {
  consumeModelCall(
    tenantId: string,
    now: number,
    windowMs: number,
    limit: number,
  ): Promise<QuotaDecision>;
  acquireIncident(
    tenantId: string,
    incidentId: string,
    now: number,
    leaseMs: number,
    limit: number,
  ): Promise<QuotaDecision>;
  releaseIncident(tenantId: string, incidentId: string): Promise<void>;
  activeIncidents(tenantId: string, now: number): Promise<number>;
}

/** In-process sliding window and concurrency leases. Tests and single-node dev. */
export class MemoryQuotaStore implements TenantQuotaStore {
  private readonly models = new Map<string, number[]>();
  private readonly leases = new Map<string, Map<string, number>>();

  async consumeModelCall(
    tenantId: string,
    now: number,
    windowMs: number,
    limit: number,
  ): Promise<QuotaDecision> {
    const floor = now - windowMs;
    const hits = (this.models.get(tenantId) ?? []).filter((at) => at > floor);
    if (hits.length >= limit) {
      const oldest = Math.min(...hits);
      this.models.set(tenantId, hits);
      return {
        allowed: false,
        count: hits.length,
        retryAfterMs: Math.max(1, oldest + windowMs - now),
      };
    }
    hits.push(now);
    this.models.set(tenantId, hits);
    return { allowed: true, count: hits.length, retryAfterMs: 0 };
  }

  async acquireIncident(
    tenantId: string,
    incidentId: string,
    now: number,
    leaseMs: number,
    limit: number,
  ): Promise<QuotaDecision> {
    const held = this.live(tenantId, now);
    const existing = held.get(incidentId);
    if (existing !== undefined) {
      held.set(incidentId, now + leaseMs);
      return { allowed: true, count: held.size, retryAfterMs: 0 };
    }
    if (held.size >= limit) {
      const soonest = Math.min(...held.values());
      return {
        allowed: false,
        count: held.size,
        retryAfterMs: Math.max(1, soonest - now),
      };
    }
    held.set(incidentId, now + leaseMs);
    return { allowed: true, count: held.size, retryAfterMs: 0 };
  }

  async releaseIncident(tenantId: string, incidentId: string): Promise<void> {
    this.leases.get(tenantId)?.delete(incidentId);
  }

  async activeIncidents(tenantId: string, now: number): Promise<number> {
    return this.live(tenantId, now).size;
  }

  private live(tenantId: string, now: number): Map<string, number> {
    const held = this.leases.get(tenantId) ?? new Map<string, number>();
    for (const [id, expiry] of held) {
      if (expiry <= now) held.delete(id);
    }
    this.leases.set(tenantId, held);
    return held;
  }
}

const MODEL_WINDOW = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local member = ARGV[3]
local limit = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local count = redis.call('ZCARD', KEYS[1])
if count >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry = window
  if oldest[2] then
    retry = math.max(1, tonumber(oldest[2]) + window - now)
  end
  return {0, count, retry}
end
redis.call('ZADD', KEYS[1], now, member)
redis.call('PEXPIRE', KEYS[1], window)
return {1, count + 1, 0}
`;

const ACQUIRE_SLOT = `
local now = tonumber(ARGV[1])
local lease = tonumber(ARGV[2])
local member = ARGV[3]
local limit = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local existing = redis.call('ZSCORE', KEYS[1], member)
if existing then
  redis.call('ZADD', KEYS[1], now + lease, member)
  redis.call('PEXPIRE', KEYS[1], lease)
  return {1, redis.call('ZCARD', KEYS[1]), 0}
end
local count = redis.call('ZCARD', KEYS[1])
if count >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry = lease
  if oldest[2] then
    retry = math.max(1, tonumber(oldest[2]) - now)
  end
  return {0, count, retry}
end
redis.call('ZADD', KEYS[1], now + lease, member)
redis.call('PEXPIRE', KEYS[1], lease)
return {1, count + 1, 0}
`;

const RELEASE_SLOT = `
redis.call('ZREM', KEYS[1], ARGV[1])
return redis.call('ZCARD', KEYS[1])
`;

const ACTIVE_SLOTS = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
return redis.call('ZCARD', KEYS[1])
`;

/** Redis sorted sets: a sliding window for model calls and expiring leases for incidents. */
export class RedisQuotaStore implements TenantQuotaStore {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'agentmesh:tenant',
  ) {}

  async consumeModelCall(
    tenantId: string,
    now: number,
    windowMs: number,
    limit: number,
  ): Promise<QuotaDecision> {
    const member = `${now}:${Math.random().toString(16).slice(2)}`;
    const raw = await this.redis.eval(
      MODEL_WINDOW,
      1,
      this.key(tenantId, 'models'),
      String(now),
      String(windowMs),
      member,
      String(limit),
    );
    return decision(raw);
  }

  async acquireIncident(
    tenantId: string,
    incidentId: string,
    now: number,
    leaseMs: number,
    limit: number,
  ): Promise<QuotaDecision> {
    const raw = await this.redis.eval(
      ACQUIRE_SLOT,
      1,
      this.key(tenantId, 'active'),
      String(now),
      String(leaseMs),
      incidentId,
      String(limit),
    );
    return decision(raw);
  }

  async releaseIncident(tenantId: string, incidentId: string): Promise<void> {
    await this.redis.eval(RELEASE_SLOT, 1, this.key(tenantId, 'active'), incidentId);
  }

  async activeIncidents(tenantId: string, now: number): Promise<number> {
    const raw = await this.redis.eval(ACTIVE_SLOTS, 1, this.key(tenantId, 'active'), String(now));
    return Number(raw);
  }

  key(tenantId: string, kind: 'models' | 'active'): string {
    return `${this.prefix}:${tenantId}:${kind}`;
  }
}

function decision(raw: unknown): QuotaDecision {
  const [allowed, count, retryAfterMs] = raw as [number | string, number | string, number | string];
  return {
    allowed: Number(allowed) === 1,
    count: Number(count),
    retryAfterMs: Number(retryAfterMs),
  };
}
