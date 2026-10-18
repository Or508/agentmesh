import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type {
  Incident,
  IncidentPayload,
  IncidentResolution,
  IncidentStatus,
  IncidentSummary,
} from '../domain/incident.js';

const INDEX_KEY = 'agentmesh:incidents';
const recordKey = (id: string) => `agentmesh:incident:${id}`;

function toSummary({ payload: _payload, ...summary }: Incident): IncidentSummary {
  return summary;
}

export class IncidentStore {
  constructor(private readonly redis: Redis) {}

  async create(payload: IncidentPayload): Promise<Incident> {
    const now = new Date().toISOString();
    const incident: Incident = {
      id: randomUUID(),
      title: payload.title,
      source: payload.source,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      payload,
    };

    await this.redis
      .multi()
      .set(recordKey(incident.id), JSON.stringify(incident))
      .zadd(INDEX_KEY, Date.now(), incident.id)
      .exec();

    return incident;
  }

  async get(id: string): Promise<Incident | null> {
    const raw = await this.redis.get(recordKey(id));
    return raw ? (JSON.parse(raw) as Incident) : null;
  }

  async list(limit = 50): Promise<IncidentSummary[]> {
    const ids = await this.redis.zrevrange(INDEX_KEY, 0, limit - 1);
    if (ids.length === 0) return [];

    const records = await this.redis.mget(ids.map(recordKey));
    return records
      .filter((raw): raw is string => raw !== null)
      .map((raw) => toSummary(JSON.parse(raw) as Incident));
  }

  async updateStatus(id: string, status: IncidentStatus, error?: string): Promise<Incident | null> {
    return this.update(id, { status, ...(error !== undefined && { error }) });
  }

  async setResolution(id: string, resolution: IncidentResolution): Promise<Incident | null> {
    return this.update(id, { resolution });
  }

  private async update(
    id: string,
    changes: Partial<Pick<Incident, 'status' | 'error' | 'resolution'>>,
  ): Promise<Incident | null> {
    const incident = await this.get(id);
    if (!incident) return null;

    const updated: Incident = { ...incident, ...changes, updatedAt: new Date().toISOString() };
    await this.redis.set(recordKey(id), JSON.stringify(updated));
    return updated;
  }
}
