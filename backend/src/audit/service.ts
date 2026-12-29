import { createHash } from 'node:crypto';
import { resolveTenantId } from '../ratelimit/tenant.js';

export type AuditActor = 'agent' | 'worker' | 'user';

/** One governance timeline row. Same shape the audit stream stores. */
export type AuditRecord = AuditEntry;

export interface AuditEntry {
  id: string;
  timestamp: string;
  tenantId: string;
  incidentId: string;
  actor: AuditActor;
  action: string;
  metadataHash: string;
  /** Operational metadata that was hashed. Absent on rows written before payloads were retained. */
  metadata?: unknown;
}

export interface AuditAppend {
  tenantId: string;
  incidentId: string;
  actor: AuditActor;
  action: string;
  metadata?: unknown;
  timestamp?: string;
}

export interface AuditQuery {
  /** Most recent matches, returned oldest-first so a lifecycle reads forward. */
  limit?: number;
  incidentId?: string;
  from?: string;
  to?: string;
}

export interface RetentionPolicy {
  maxLen: number;
  retentionMs: number;
}

export interface AuditStore {
  append(entry: AuditEntry, policy: RetentionPolicy): Promise<void>;
  query(tenantId: string): Promise<AuditEntry[]>;
}

export const DEFAULT_AUDIT_LIMIT = 100;

/** Append-only milestone log. Each row keeps a SHA-256 of the payload and the payload itself. */
export class AuditLogService {
  constructor(
    private readonly store: AuditStore,
    private readonly policy: RetentionPolicy,
  ) {}

  async append(input: AuditAppend): Promise<AuditEntry> {
    const tenantId = resolveTenantId({ tenantId: input.tenantId });
    const entry: AuditEntry = {
      id: '',
      timestamp: input.timestamp ?? new Date().toISOString(),
      tenantId,
      incidentId: input.incidentId,
      actor: input.actor,
      action: input.action,
      metadataHash: metadataHash(input.metadata ?? {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    await this.store.append(entry, this.policy);
    return entry;
  }

  async query(tenantId: string, options: AuditQuery = {}): Promise<AuditEntry[]> {
    const limit = clampLimit(options.limit);
    const from = options.from ? Date.parse(options.from) : undefined;
    const to = options.to ? Date.parse(options.to) : undefined;
    const rows = await this.store.query(resolveTenantId({ tenantId }));
    const matched = rows.filter((entry) => {
      if (options.incidentId && entry.incidentId !== options.incidentId) return false;
      const at = Date.parse(entry.timestamp);
      if (from !== undefined && !Number.isNaN(from) && at < from) return false;
      if (to !== undefined && !Number.isNaN(to) && at > to) return false;
      return true;
    });
    return matched.slice(-limit);
  }
}

export function metadataHash(metadata: unknown): string {
  return createHash('sha256').update(stableStringify(metadata)).digest('hex');
}

export class MemoryAuditStore implements AuditStore {
  private readonly streams = new Map<string, AuditEntry[]>();
  private sequence = 0;

  async append(entry: AuditEntry, policy: RetentionPolicy): Promise<void> {
    const rows = this.streams.get(entry.tenantId) ?? [];
    this.sequence += 1;
    const id = `${Date.parse(entry.timestamp)}-${this.sequence}`;
    rows.push({ ...entry, id });
    const cutoff = Date.now() - policy.retentionMs;
    const fresh = rows.filter((item) => Date.parse(item.timestamp) >= cutoff);
    const kept = fresh.slice(-policy.maxLen);
    this.streams.set(entry.tenantId, kept);
    entry.id = kept.find((item) => item.id === id)?.id ?? id;
  }

  async query(tenantId: string): Promise<AuditEntry[]> {
    return (this.streams.get(tenantId) ?? []).map((entry) => ({ ...entry }));
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_AUDIT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return 1;
  return Math.min(limit, 1_000);
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
