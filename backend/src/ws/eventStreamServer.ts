import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { EventBus } from '../events/eventBus.js';
import { logger } from '../lib/logger.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

interface ClientState {
  alive: boolean;
  /** When set, only events for this incident are forwarded. */
  incidentId: string | null;
}

export interface EventStreamServer {
  close(): Promise<void>;
}

/**
 * Streams mesh events to dashboard clients at `/ws`.
 * Optional `?incidentId=<id>` narrows the stream to a single incident.
 */
export async function attachEventStream(
  server: Server,
  eventBus: EventBus,
): Promise<EventStreamServer> {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Map<WebSocket, ClientState>();

  wss.on('connection', (socket, req) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    clients.set(socket, { alive: true, incidentId: url.searchParams.get('incidentId') });

    socket.on('pong', () => {
      const state = clients.get(socket);
      if (state) state.alive = true;
    });
    socket.on('close', () => clients.delete(socket));
    socket.on('error', (err) => logger.warn({ err }, 'WebSocket client error'));
  });

  const unsubscribe = await eventBus.subscribe((event) => {
    const message = JSON.stringify(event);
    for (const [socket, state] of clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (state.incidentId && state.incidentId !== event.incidentId) continue;
      socket.send(message);
    }
  });

  const heartbeat = setInterval(() => {
    for (const [socket, state] of clients) {
      if (!state.alive) {
        socket.terminate();
        clients.delete(socket);
        continue;
      }
      state.alive = false;
      socket.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  return {
    async close() {
      clearInterval(heartbeat);
      await unsubscribe();
      for (const socket of clients.keys()) socket.close(1001, 'Server shutting down');
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
