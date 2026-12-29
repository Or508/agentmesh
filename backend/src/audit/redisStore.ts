import type { Redis } from 'ioredis';
import type { AuditActor, AuditEntry, AuditStore, RetentionPolicy } from './service.js';

/** Redis stream `agentmesh:audit:{tenantId}`. Writes are append-only aside from retention trim. */
export class RedisAuditStore implements AuditStore {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'agentmesh:audit',
  ) {}

  async append(entry: AuditEntry, policy: RetentionPolicy): Promise<void> {
    const key = this.key(entry.tenantId);
    const id = await this.redis.xadd(
      key,
      'MAXLEN',
      String(policy.maxLen),
      '*',
      'timestamp',
      entry.timestamp,
      'tenantId',
      entry.tenantId,
      'incidentId',
      entry.incidentId,
      'actor',
      entry.actor,
      'action',
      entry.action,
      'metadataHash',
      entry.metadataHash,
      'metadata',
      metadataField(entry.metadata),
    );
    entry.id = id ?? entry.id;
    const minId = `${Date.now() - policy.retentionMs}-0`;
    await this.redis.xtrim(key, 'MINID', minId);
  }

  async query(tenantId: string): Promise<AuditEntry[]> {
    const rows = (await this.redis.xrange(this.key(tenantId), '-', '+')) ?? [];
    return rows.map(([id, fields]) => fromFields(id, fields));
  }

  key(tenantId: string): string {
    return `${this.prefix}:${tenantId}`;
  }
}

function fromFields(id: string, fields: string[]): AuditEntry {
  const record: Record<string, string> = {};
  for (let index = 0; index < fields.length; index += 2) {
    const name = fields[index];
    const value = fields[index + 1];
    if (name && value !== undefined) record[name] = value;
  }
  return {
    id,
    timestamp: record.timestamp ?? '',
    tenantId: record.tenantId ?? '',
    incidentId: record.incidentId ?? '',
    actor: (record.actor ?? 'agent') as AuditActor,
    action: record.action ?? '',
    metadataHash: record.metadataHash ?? '',
    ...(record.metadata ? { metadata: parseMetadata(record.metadata) } : {}),
  };
}

function metadataField(metadata: unknown): string {
  if (metadata === undefined) return '';
  try {
    return JSON.stringify(metadata);
  } catch {
    return '';
  }
}

function parseMetadata(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}
