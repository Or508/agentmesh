import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { HttpError } from '../http/errors.js';
import {
  authenticateToken,
  parseApiKeys,
  principalAllows,
  storeKeys,
  type ApiKey,
} from './keys.js';
import { MemoryRateLimiter, RedisRateLimiter, type RateLimiter } from './rateLimit.js';
import type { Scope } from './scopes.js';
import {
  parseWebhookSecrets,
  verifyWebhookSignature,
  type WebhookSecret,
} from './webhookSignature.js';

export interface ControlPlane {
  keys: readonly ApiKey[];
  webhookSecrets: readonly WebhookSecret[];
  rateLimiter: RateLimiter;
  enforceKeys: boolean;
  enforceWebhooks: boolean;
}

export interface AuthOverride {
  keys?: readonly ApiKey[];
  webhookSecrets?: readonly WebhookSecret[];
  rateLimiter?: RateLimiter;
}

export function controlPlaneFromEnv(redis?: Redis): ControlPlane {
  const configured = env.NODE_ENV !== 'test';
  const keys = configured ? parseApiKeys(env.API_KEYS) : [];
  const webhookSecrets = configured ? parseWebhookSecrets(env.WEBHOOK_SECRETS) : [];
  return {
    keys,
    webhookSecrets,
    rateLimiter: limiterFor(redis),
    enforceKeys: keys.length > 0,
    enforceWebhooks: webhookSecrets.length > 0,
  };
}

export function resolveControlPlane(
  redis: Redis | undefined,
  override?: AuthOverride,
): ControlPlane {
  const base = controlPlaneFromEnv(redis);
  const keys = override?.keys ?? base.keys;
  const webhookSecrets = override?.webhookSecrets ?? base.webhookSecrets;
  return {
    keys,
    webhookSecrets,
    rateLimiter: override?.rateLimiter ?? base.rateLimiter,
    enforceKeys: override?.keys !== undefined ? keys.length > 0 : base.enforceKeys,
    enforceWebhooks:
      override?.webhookSecrets !== undefined ? webhookSecrets.length > 0 : base.enforceWebhooks,
  };
}

/** Health stays open. Everything under `/api` requires a scope or a webhook signature. */
export function controlPlaneGuard(plane: ControlPlane): RequestHandler {
  const stored = storeKeys(plane.keys);
  return (req, res, next) => {
    void enforce(req, res, plane, stored)
      .then(() => next())
      .catch(next);
  };
}

export function tokenFromRequest(
  authorization: string | undefined,
  accessToken: string | null,
): string | undefined {
  const header = authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  return header ?? (accessToken && accessToken.length > 0 ? accessToken : undefined);
}

export function authorizeToken(token: string | undefined, plane: ControlPlane, scope: Scope) {
  if (!plane.enforceKeys) return { ok: true as const, id: 'anonymous' };
  const principal = authenticateToken(token, storeKeys(plane.keys));
  if (!principal) return { ok: false as const, status: 401 as const };
  if (!principalAllows(principal, scope)) return { ok: false as const, status: 403 as const };
  return { ok: true as const, id: principal.id };
}

async function enforce(
  req: Parameters<RequestHandler>[0],
  res: Parameters<RequestHandler>[1],
  plane: ControlPlane,
  stored: ReturnType<typeof storeKeys>,
): Promise<void> {
  const path = (req.originalUrl ?? req.url).split('?')[0] ?? '';
  const scope = requiredScope(req.method, path);
  if (!scope) return;

  if (scope === 'webhook') {
    if (!plane.enforceWebhooks) return;
    const raw = rawBody(req);
    const verdict = verifyWebhookSignature(
      raw ?? Buffer.alloc(0),
      [headerValue(req, 'x-hub-signature-256'), headerValue(req, 'x-agentmesh-signature')],
      plane.webhookSecrets,
    );
    if (!raw || !verdict.ok) throw new HttpError(401, 'Invalid webhook signature');
    await consume(res, plane.rateLimiter, `webhook:${verdict.id}`);
    return;
  }

  if (!plane.enforceKeys) return;
  const url = new URL(req.originalUrl ?? req.url, 'http://localhost');
  const token = tokenFromRequest(
    headerValue(req, 'authorization'),
    url.searchParams.get('access_token'),
  );
  stripAccessToken(req);
  const principal = authenticateToken(token, stored);
  if (!principal) throw new HttpError(401, 'Unauthorized');
  if (!allowsScope(principal, scope)) throw new HttpError(403, 'Forbidden');
  await consume(res, plane.rateLimiter, `key:${principal.id}`);
}

function allowsScope(
  principal: Parameters<typeof principalAllows>[0],
  scope: Scope | readonly Scope[],
): boolean {
  const required = Array.isArray(scope) ? scope : [scope];
  return required.some((item) => principalAllows(principal, item));
}

function requiredScope(
  method: string,
  path: string,
): Scope | readonly Scope[] | 'webhook' | undefined {
  if (method === 'POST' && path === '/api/v1/incidents/webhook') return 'webhook';
  if (method === 'GET' && /^\/api\/v1\/incidents\/[^/]+\/session$/.test(path)) {
    return 'incidents:read';
  }
  if (method === 'POST' && /^\/api\/v1\/incidents\/[^/]+\/session\/evict$/.test(path)) {
    return 'incidents:write';
  }
  if (path.startsWith('/api/repair') || path.startsWith('/api/automations')) {
    return method === 'GET' || method === 'HEAD' ? 'repair:read' : 'repair:write';
  }
  if (path.startsWith('/api/v1/audit')) {
    return method === 'GET' || method === 'HEAD' ? ['audit:read', 'incidents:read'] : undefined;
  }
  if (path.startsWith('/api/v1/telemetry')) {
    return method === 'GET' || method === 'HEAD' ? 'incidents:read' : undefined;
  }
  if (path.startsWith('/api/incidents')) {
    if (method === 'POST' && path.endsWith('/merge-pr')) return 'incidents:merge';
    if (method === 'GET' || method === 'HEAD') return 'incidents:read';
    return 'incidents:write';
  }
  return undefined;
}

async function consume(res: Parameters<RequestHandler>[1], limiter: RateLimiter, bucket: string) {
  const decision = await limiter.consume(bucket);
  res.setHeader('x-ratelimit-limit', String(decision.limit));
  res.setHeader('x-ratelimit-remaining', String(decision.remaining));
  if (!decision.allowed) {
    res.setHeader('retry-after', String(decision.retryAfterSeconds));
    throw new HttpError(429, 'Rate limit exceeded');
  }
}

function limiterFor(redis?: Redis): RateLimiter {
  if (redis) return new RedisRateLimiter(redis, env.API_RATE_LIMIT, env.API_RATE_WINDOW_SECONDS);
  return new MemoryRateLimiter(env.API_RATE_LIMIT, env.API_RATE_WINDOW_SECONDS);
}

function headerValue(req: Parameters<RequestHandler>[0], name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function rawBody(req: Parameters<RequestHandler>[0]): Buffer | undefined {
  const body = (req as { rawBody?: Buffer }).rawBody;
  return Buffer.isBuffer(body) ? body : undefined;
}

function stripAccessToken(req: Parameters<RequestHandler>[0]): void {
  const strip = (value: string) => {
    const [path, query] = value.split('?');
    if (!query) return value;
    const kept = query.split('&').filter((part) => !part.startsWith('access_token='));
    return kept.length > 0 ? `${path}?${kept.join('&')}` : (path ?? value);
  };
  req.url = strip(req.url);
  if (req.originalUrl) req.originalUrl = strip(req.originalUrl);
}
