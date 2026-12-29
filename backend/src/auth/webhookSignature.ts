import { createHmac, timingSafeEqual } from 'node:crypto';

export interface WebhookSecret {
  /** Tenant id. The same id may appear twice while a secret is rotating. */
  id: string;
  secret: string;
}

const SECRET_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parseWebhookSecrets(raw: string | undefined): WebhookSecret[] {
  const value = raw?.trim();
  if (!value) return [];
  const entries: unknown = value.startsWith('[') ? JSON.parse(value) : value.split(',');
  if (!Array.isArray(entries)) throw new Error('WEBHOOK_SECRETS must be a list');
  return entries.map((entry) => {
    if (typeof entry === 'string') {
      const separator = entry.indexOf(':');
      const id = separator === -1 ? '' : entry.slice(0, separator).trim();
      const secret = separator === -1 ? '' : entry.slice(separator + 1).trim();
      return buildSecret(id, secret);
    }
    if (!entry || typeof entry !== 'object') throw new Error('Webhook secret entry is invalid');
    const record = entry as { id?: unknown; secret?: unknown };
    if (typeof record.id !== 'string' || typeof record.secret !== 'string') {
      throw new Error('Webhook secret objects require id and secret');
    }
    return buildSecret(record.id, record.secret);
  });
}

export interface SignatureMatch {
  ok: true;
  id: string;
}

/**
 * Verifies `sha256=<hex>` HMAC-SHA256 over the raw body.
 * Every configured secret is checked so rotation does not depend on order
 * and a mismatch does not return early.
 */
export function verifyWebhookSignature(
  body: Buffer,
  headers: readonly (string | undefined)[],
  secrets: readonly WebhookSecret[],
): SignatureMatch | { ok: false } {
  const presented = headers.map(signatureBytes);
  let matched: string | undefined;
  for (const secret of secrets) {
    const mac = createHmac('sha256', secret.secret).update(body).digest();
    for (const candidate of presented) {
      const comparable = candidate?.length === mac.length ? candidate : mac;
      const equal = timingSafeEqual(mac, comparable) && candidate?.length === mac.length;
      if (equal && matched === undefined) matched = secret.id;
    }
  }
  return matched ? { ok: true, id: matched } : { ok: false };
}

function buildSecret(id: string, secret: string): WebhookSecret {
  if (!SECRET_ID.test(id)) throw new Error(`Webhook secret id is invalid: ${id}`);
  if (secret.length < 8) throw new Error(`Webhook secret ${id} must be at least 8 characters`);
  return { id, secret };
}

function signatureBytes(header: string | undefined): Buffer | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  const hex = trimmed.startsWith('sha256=') ? trimmed.slice('sha256='.length) : trimmed;
  if (!/^[0-9a-f]{64}$/i.test(hex)) return undefined;
  return Buffer.from(hex, 'hex');
}
