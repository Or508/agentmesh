import { createHmac, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { authenticateToken, parseApiKeys, storeKeys } from './keys.js';
import { MemoryRateLimiter, RedisRateLimiter } from './rateLimit.js';
import { hasScope } from './scopes.js';
import { parseWebhookSecrets, verifyWebhookSignature } from './webhookSignature.js';

describe('API keys', () => {
  const keys = storeKeys(
    parseApiKeys('repair-bot:repair-bot-secret:repair:write,reader:reader-secret-1:incidents:read'),
  );

  it('accepts the matching secret and rejects a wrong one', () => {
    expect(authenticateToken('repair-bot.repair-bot-secret', keys)?.id).toBe('repair-bot');
    expect(authenticateToken('repair-bot.repair-bot-secret-wrong', keys)).toBeUndefined();
    expect(authenticateToken('missing.repair-bot-secret', keys)).toBeUndefined();
    expect(authenticateToken('repair-bot-secret', keys)).toBeUndefined();
  });

  it('treats write as including read and admin as every scope', () => {
    expect(hasScope(['repair:write'], 'repair:read')).toBe(true);
    expect(hasScope(['repair:write'], 'incidents:read')).toBe(false);
    expect(hasScope(['incidents:merge'], 'incidents:read')).toBe(false);
    expect(hasScope(['admin'], 'incidents:merge')).toBe(true);
  });
});

describe('webhook signatures', () => {
  const secrets = parseWebhookSecrets(
    'github:current-webhook-secret,github:previous-webhook-secret',
  );
  const body = Buffer.from('{"error":"boom"}');

  it('accepts the current and previous secrets and rejects a forged signature', () => {
    const current = sign('current-webhook-secret', body);
    const previous = sign('previous-webhook-secret', body);
    const forged = sign('someone-else-secret', body);
    expect(verifyWebhookSignature(body, [current, undefined], secrets)).toEqual({
      ok: true,
      id: 'github',
    });
    expect(verifyWebhookSignature(body, [undefined, previous], secrets)).toEqual({
      ok: true,
      id: 'github',
    });
    expect(verifyWebhookSignature(body, [forged, undefined], secrets)).toEqual({ ok: false });
    expect(verifyWebhookSignature(body, [undefined, undefined], secrets)).toEqual({ ok: false });
    expect(verifyWebhookSignature(body, ['sha256=abcd', undefined], secrets)).toEqual({ ok: false });
  });
});

describe('rate limits', () => {
  it('rejects the request that exceeds the window', async () => {
    const limiter = new MemoryRateLimiter(2, 60);
    expect((await limiter.consume('key:a')).allowed).toBe(true);
    expect((await limiter.consume('key:a')).remaining).toBe(0);
    const blocked = await limiter.consume('key:a');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect((await limiter.consume('key:b')).allowed).toBe(true);
  });

  it('shares a Redis window across limiters', async () => {
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 1,
      connectTimeout: 1_000,
      lazyConnect: true,
    });
    try {
      await redis.connect();
      await redis.ping();
    } catch {
      redis.disconnect();
      return;
    }
    const prefix = `agentmesh:ratelimit:test:${randomUUID()}`;
    try {
      const first = new RedisRateLimiter(redis, 1, 60, prefix);
      const second = new RedisRateLimiter(redis, 1, 60, prefix);
      expect((await first.consume('tenant')).allowed).toBe(true);
      expect((await second.consume('tenant')).allowed).toBe(false);
    } finally {
      const keys = await redis.keys(`${prefix}:*`);
      if (keys.length > 0) await redis.del(...keys);
      await redis.quit();
    }
  });
});

function sign(secret: string, body: Buffer): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}
