import { createHash, timingSafeEqual } from 'node:crypto';
import { hasScope, isScope, type Scope } from './scopes.js';

const DUMMY_DIGEST = createHash('sha256').update('agentmesh-unmatched-api-key').digest();

export interface ApiKey {
  id: string;
  secret: string;
  scopes: readonly Scope[];
}

interface StoredKey {
  id: string;
  secretDigest: Buffer;
  scopes: readonly Scope[];
}

export interface Principal {
  id: string;
  scopes: readonly Scope[];
}

const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parseApiKeys(raw: string | undefined): ApiKey[] {
  const value = raw?.trim();
  if (!value) return [];
  const entries: unknown = value.startsWith('[') ? JSON.parse(value) : value.split(',');
  if (!Array.isArray(entries)) throw new Error('API_KEYS must be a list');
  const keys: ApiKey[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = typeof entry === 'string' ? parseLine(entry) : parseObject(entry);
    if (seen.has(key.id)) throw new Error(`Duplicate API key id ${key.id}`);
    seen.add(key.id);
    keys.push(key);
  }
  return keys;
}

export function storeKeys(keys: readonly ApiKey[]): StoredKey[] {
  return keys.map((key) => ({
    id: key.id,
    secretDigest: digest(key.secret),
    scopes: key.scopes,
  }));
}

/**
 * Bearer token format is `<keyId>.<secret>`. The secret is hashed and compared
 * with `timingSafeEqual`. Unknown ids compare against a dummy digest.
 */
export function authenticateToken(
  token: string | undefined,
  keys: readonly StoredKey[],
): Principal | undefined {
  const presented = token?.trim() ?? '';
  const dot = presented.indexOf('.');
  const id = dot === -1 ? '' : presented.slice(0, dot);
  const secret = dot === -1 ? presented : presented.slice(dot + 1);
  const record = keys.find((key) => key.id === id);
  const actual = digest(secret);
  const expected = record?.secretDigest ?? DUMMY_DIGEST;
  const matches = actual.length === expected.length && timingSafeEqual(actual, expected);
  if (!record || !matches) return undefined;
  return { id: record.id, scopes: record.scopes };
}

export function principalAllows(principal: Principal, scope: Scope): boolean {
  return hasScope(principal.scopes, scope);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function parseLine(line: string): ApiKey {
  const trimmed = line.trim();
  const idEnd = trimmed.indexOf(':');
  const secretEnd = trimmed.indexOf(':', idEnd + 1);
  const id = idEnd === -1 ? '' : trimmed.slice(0, idEnd);
  const secret = secretEnd === -1 ? '' : trimmed.slice(idEnd + 1, secretEnd);
  const scopeText = secretEnd === -1 ? '' : trimmed.slice(secretEnd + 1);
  if (!id || !secret || !scopeText) {
    throw new Error('API key entries are id:secret:scope+scope');
  }
  return buildKey(id, secret, scopeText.split('+'));
}

function parseObject(entry: unknown): ApiKey {
  if (!entry || typeof entry !== 'object') throw new Error('API key entry is not an object');
  const record = entry as { id?: unknown; secret?: unknown; scopes?: unknown };
  if (typeof record.id !== 'string' || typeof record.secret !== 'string' || !Array.isArray(record.scopes)) {
    throw new Error('API key objects require id, secret, and scopes');
  }
  return buildKey(
    record.id,
    record.secret,
    record.scopes.filter((scope): scope is string => typeof scope === 'string'),
  );
}

function buildKey(id: string, secret: string, scopes: readonly string[]): ApiKey {
  if (!KEY_ID.test(id)) throw new Error(`API key id is invalid: ${id}`);
  if (secret.length < 8) throw new Error(`API key ${id} secret must be at least 8 characters`);
  if (scopes.length === 0) throw new Error(`API key ${id} needs at least one scope`);
  const parsed: Scope[] = [];
  for (const scope of scopes) {
    if (!isScope(scope)) throw new Error(`API key ${id} has unknown scope ${scope}`);
    parsed.push(scope);
  }
  return { id, secret, scopes: parsed };
}
