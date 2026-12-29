import type { Redis } from 'ioredis';
import type { AssembledPrompt } from '../../context/renderer.js';
import { promptHash } from '../../context/renderer.js';
import { logger } from '../../lib/logger.js';

export const DEFAULT_LLM_CACHE_TTL_SECONDS = 86_400;
export const LLM_CACHE_PREFIX = 'agentmesh:llm-cache:';

const SECRET =
  /(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|Bearer\s+\S+|xox[baprs]-[A-Za-z0-9-]{10,})/g;

export interface CacheFingerprint {
  modelName: string;
  staticPromptHash: string;
  repoContextHash: string;
  failureSignature: string;
}

interface StoredCompletion {
  dirty?: boolean;
  diff: string;
  value: unknown;
}

/** SHA-256 of the model, the two prefix hashes, and the failure signature. */
export function proposalFingerprint(
  modelName: string,
  prompt: Pick<AssembledPrompt, 'staticPromptHash' | 'repoContextHash' | 'failureSignature'>,
): CacheFingerprint {
  return {
    modelName,
    staticPromptHash: prompt.staticPromptHash,
    repoContextHash: prompt.repoContextHash,
    failureSignature: prompt.failureSignature,
  };
}

export function cacheDigest(fingerprint: CacheFingerprint): string {
  return promptHash(
    JSON.stringify([
      fingerprint.modelName,
      fingerprint.staticPromptHash,
      fingerprint.repoContextHash,
      fingerprint.failureSignature,
    ]),
  );
}

/**
 * Redis cache of sanitized model proposals.
 * A signature marked dirty stays dirty until it expires, so a failed patch cannot be served again.
 */
export class LLMResponseCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds = DEFAULT_LLM_CACHE_TTL_SECONDS,
    private readonly prefix = LLM_CACHE_PREFIX,
  ) {}

  storageKey(fingerprint: CacheFingerprint): string {
    return `${this.prefix}${cacheDigest(fingerprint)}`;
  }

  async get<T>(fingerprint: CacheFingerprint): Promise<T | undefined> {
    const stored = await this.read(this.storageKey(fingerprint));
    if (!stored || stored.dirty) return undefined;
    return stored.value as T;
  }

  async put(fingerprint: CacheFingerprint, value: unknown, diff: string): Promise<void> {
    const key = this.storageKey(fingerprint);
    const existing = await this.read(key);
    if (existing?.dirty) return;
    const stored: StoredCompletion = {
      dirty: false,
      diff: redact(diff),
      value: redactValue(value),
    };
    await this.redis.set(key, JSON.stringify(stored), 'EX', this.ttlSeconds);
  }

  /** Mark this signature dirty. A missing key becomes a tombstone so a later write cannot revive it. */
  async invalidate(fingerprint: CacheFingerprint): Promise<void> {
    await this.invalidateKey(this.storageKey(fingerprint));
  }

  async invalidateKey(key: string): Promise<void> {
    const existing = await this.read(key);
    const ttl = await this.redis.ttl(key);
    const seconds = ttl > 0 ? ttl : this.ttlSeconds;
    const stored: StoredCompletion = {
      dirty: true,
      diff: existing?.diff ?? '',
      value: existing?.value ?? null,
    };
    await this.redis.set(key, JSON.stringify(stored), 'EX', seconds);
  }

  private async read(key: string): Promise<StoredCompletion | undefined> {
    const raw = await this.redis.get(key);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as StoredCompletion;
      if (!parsed || typeof parsed !== 'object') return undefined;
      return parsed;
    } catch (err) {
      logger.warn({ err }, 'LLM response cache entry was not JSON');
      return undefined;
    }
  }
}

let active: LLMResponseCache | undefined;

/** Installed when the API process starts. Absent in unit tests unless a test binds one. */
export function bindLlmResponseCache(cache: LLMResponseCache | undefined): void {
  active = cache;
}

export function llmResponseCache(): LLMResponseCache | undefined {
  return active;
}

export async function readCachedProposal<T>(
  cache: LLMResponseCache,
  fingerprint: CacheFingerprint,
): Promise<T | undefined> {
  try {
    return await cache.get<T>(fingerprint);
  } catch (err) {
    logger.warn({ err }, 'LLM response cache read failed');
    return undefined;
  }
}

export async function writeCachedProposal(
  cache: LLMResponseCache,
  fingerprint: CacheFingerprint,
  value: unknown,
  diff: string,
): Promise<void> {
  try {
    await cache.put(fingerprint, value, diff);
  } catch (err) {
    logger.warn({ err }, 'LLM response cache write failed');
  }
}

export async function invalidateCachedProposal(cacheKey: string | undefined): Promise<void> {
  const cache = active;
  if (!cache || !cacheKey) return;
  try {
    await cache.invalidateKey(cacheKey);
  } catch (err) {
    logger.warn({ err }, 'LLM response cache invalidation failed');
  }
}

function redact(value: string): string {
  return value.replace(SECRET, '[redacted]');
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        redactValue(entry),
      ]),
    );
  }
  return value;
}
