import type { Redis } from 'ioredis';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  consume(bucket: string): Promise<RateLimitDecision>;
}

const SLIDE = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
return { n, ttl }
`;

/** Fixed window counter. The key expires with the window, including across API replicas. */
export class RedisRateLimiter implements RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly limit: number,
    private readonly windowSeconds: number,
    private readonly prefix = 'agentmesh:ratelimit',
  ) {}

  async consume(bucket: string): Promise<RateLimitDecision> {
    const raw = await this.redis.eval(
      SLIDE,
      1,
      `${this.prefix}:${bucket}`,
      String(this.windowSeconds),
    );
    const [count, ttl] = raw as [number | string, number | string];
    return decision(Number(count), Number(ttl), this.limit, this.windowSeconds);
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowSeconds: number,
  ) {}

  async consume(bucket: string): Promise<RateLimitDecision> {
    const now = Date.now();
    const current = this.buckets.get(bucket);
    if (!current || current.resetAt <= now) {
      this.buckets.set(bucket, { count: 1, resetAt: now + this.windowSeconds * 1000 });
      return decision(1, this.windowSeconds, this.limit, this.windowSeconds);
    }
    current.count += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    return decision(current.count, retryAfterSeconds, this.limit, this.windowSeconds);
  }
}

function decision(
  count: number,
  ttlSeconds: number,
  limit: number,
  windowSeconds: number,
): RateLimitDecision {
  const retryAfterSeconds = ttlSeconds > 0 ? ttlSeconds : windowSeconds;
  return {
    allowed: count <= limit,
    limit,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds,
  };
}
