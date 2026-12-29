import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { MeshEvent, MeshEventInput } from '../domain/events.js';
import { logger } from '../lib/logger.js';
import { eventsAfter, meshToEnvelope, readStoredEvent, type AgentMeshEvent } from './envelope.js';

const CHANNEL = 'agentmesh:events';
const HISTORY_LIMIT = 1_000;
const HISTORY_TTL_SECONDS = 60 * 60 * 24 * 7;

const streamKey = (streamId: string) => `agentmesh:stream:${streamId}:events`;
const legacyKey = (streamId: string) => `agentmesh:incident:${streamId}:events`;

export type MeshEventHandler = (event: AgentMeshEvent) => void;

/**
 * Cross-process event fan-out over Redis pub/sub. Workers publish, the API process
 * relays to WebSocket clients. Each stream keeps a capped replay buffer.
 */
export class EventBus {
  constructor(
    private readonly publisher: Redis,
    private readonly createSubscriber: () => Redis,
  ) {}

  async publish(input: MeshEventInput): Promise<AgentMeshEvent> {
    const flat = { ...input, id: randomUUID(), timestamp: new Date().toISOString() } as MeshEvent;
    return this.publishEnvelope(meshToEnvelope(flat));
  }

  async publishEnvelope(event: AgentMeshEvent): Promise<AgentMeshEvent> {
    const json = JSON.stringify(event);
    const key = streamKey(event.streamId);
    await this.publisher
      .multi()
      .rpush(key, json)
      .ltrim(key, -HISTORY_LIMIT, -1)
      .expire(key, HISTORY_TTL_SECONDS)
      .publish(CHANNEL, json)
      .exec();
    return event;
  }

  async history(streamId: string): Promise<AgentMeshEvent[]> {
    const [fresh, legacy] = await Promise.all([
      this.publisher.lrange(streamKey(streamId), 0, -1),
      this.publisher.lrange(legacyKey(streamId), 0, -1),
    ]);
    const seen = new Set<string>();
    const events: AgentMeshEvent[] = [];
    for (const entry of [...legacy, ...fresh]) {
      const event = readStoredEvent(entry);
      if (!event || seen.has(event.id)) continue;
      seen.add(event.id);
      events.push(event);
    }
    return events;
  }

  async replay(streamId: string, lastEventId?: string | null): Promise<AgentMeshEvent[]> {
    return eventsAfter(await this.history(streamId), lastEventId);
  }

  async subscribe(handler: MeshEventHandler): Promise<() => Promise<void>> {
    const subscriber = this.createSubscriber();

    subscriber.on('message', (_channel: string, message: string) => {
      const event = readStoredEvent(message);
      if (!event) {
        logger.warn('Dropping malformed mesh event');
        return;
      }
      handler(event);
    });

    await subscriber.subscribe(CHANNEL);

    return async () => {
      await subscriber.quit();
    };
  }
}
