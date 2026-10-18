import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { MeshEvent, MeshEventInput } from '../domain/events.js';
import { logger } from '../lib/logger.js';

const CHANNEL = 'agentmesh:events';
const HISTORY_LIMIT = 1_000;
const HISTORY_TTL_SECONDS = 60 * 60 * 24 * 7;

const historyKey = (incidentId: string) => `agentmesh:incident:${incidentId}:events`;

export type MeshEventHandler = (event: MeshEvent) => void;

/**
 * Cross-process event fan-out over Redis pub/sub. Workers publish, the API process
 * relays to WebSocket clients. Each incident also keeps a capped replay history.
 */
export class EventBus {
  constructor(
    private readonly publisher: Redis,
    private readonly createSubscriber: () => Redis,
  ) {}

  async publish(input: MeshEventInput): Promise<MeshEvent> {
    const event = { ...input, id: randomUUID(), timestamp: new Date().toISOString() } as MeshEvent;
    const json = JSON.stringify(event);
    const key = historyKey(event.incidentId);

    await this.publisher
      .multi()
      .rpush(key, json)
      .ltrim(key, -HISTORY_LIMIT, -1)
      .expire(key, HISTORY_TTL_SECONDS)
      .publish(CHANNEL, json)
      .exec();

    return event;
  }

  async history(incidentId: string): Promise<MeshEvent[]> {
    const raw = await this.publisher.lrange(historyKey(incidentId), 0, -1);
    return raw.map((entry) => JSON.parse(entry) as MeshEvent);
  }

  async subscribe(handler: MeshEventHandler): Promise<() => Promise<void>> {
    const subscriber = this.createSubscriber();

    subscriber.on('message', (_channel: string, message: string) => {
      let event: MeshEvent;
      try {
        event = JSON.parse(message) as MeshEvent;
      } catch (err) {
        logger.warn({ err }, 'Dropping malformed mesh event');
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
