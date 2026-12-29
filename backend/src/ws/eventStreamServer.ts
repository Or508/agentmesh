import type { Server } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { authorizeToken, tokenFromRequest, type ControlPlane } from '../auth/guard.js';
import type { AgentMeshEvent } from '../events/envelope.js';
import type { EventBus } from '../events/eventBus.js';
import { logger } from '../lib/logger.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

interface ClientState {
  alive: boolean;
  /** When set, only events for this incident or repair are forwarded. */
  streamId: string | null;
  seen: Set<string>;
  /** Live events wait here until the replay buffer has been sent. */
  replaying: boolean;
  buffer: AgentMeshEvent[];
}

export interface EventStreamServer {
  close(): Promise<void>;
}

/**
 * Streams mesh events to dashboard clients at `/ws`.
 * `streamId` or `incidentId` replays that buffer, then live events.
 * `lastEventId` skips events the client already has.
 */
export async function attachEventStream(
  server: Server,
  eventBus: EventBus,
  plane?: ControlPlane,
): Promise<EventStreamServer> {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Map<WebSocket, ClientState>();

  wss.on('connection', (socket, req) => {
    void admit(socket, req, plane).then(async (admitted) => {
      if (admitted === undefined) return;
      if (socket.readyState !== WebSocket.OPEN) return;
      const state: ClientState = {
        alive: true,
        streamId: admitted.streamId,
        seen: new Set(),
        replaying: admitted.streamId !== null,
        buffer: [],
      };
      clients.set(socket, state);
      if (!admitted.streamId) return;
      try {
        const past = await eventBus.replay(admitted.streamId, admitted.lastEventId);
        if (socket.readyState !== WebSocket.OPEN) return;
        for (const event of past) send(socket, state, event);
        state.replaying = false;
        for (const event of state.buffer) send(socket, state, event);
        state.buffer = [];
      } catch (err) {
        logger.warn({ err, streamId: admitted.streamId }, 'Event replay failed');
        state.replaying = false;
      }
    });

    socket.on('pong', () => {
      const state = clients.get(socket);
      if (state) state.alive = true;
    });
    socket.on('close', () => clients.delete(socket));
    socket.on('error', (err) => logger.warn({ err }, 'WebSocket client error'));
  });

  const unsubscribe = await eventBus.subscribe((event) => {
    for (const [socket, state] of clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (state.streamId && state.streamId !== event.streamId) continue;
      if (state.replaying) {
        state.buffer.push(event);
        continue;
      }
      send(socket, state, event);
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

function send(socket: WebSocket, state: ClientState, event: AgentMeshEvent): void {
  if (state.seen.has(event.id)) return;
  state.seen.add(event.id);
  socket.send(JSON.stringify(event));
}

/** `null` streamId means the socket receives every live stream and does not replay. */
async function admit(
  socket: WebSocket,
  req: IncomingMessage,
  plane: ControlPlane | undefined,
): Promise<{ streamId: string | null; lastEventId: string | null } | undefined> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const streamId = url.searchParams.get('streamId') ?? url.searchParams.get('incidentId');
  const lastHeader = req.headers['last-event-id'];
  const lastEventId =
    url.searchParams.get('lastEventId') ??
    (Array.isArray(lastHeader) ? lastHeader[0] : lastHeader) ??
    null;
  if (!plane?.enforceKeys) return { streamId, lastEventId };
  const header = req.headers.authorization;
  const verdict = authorizeToken(
    tokenFromRequest(
      Array.isArray(header) ? header[0] : header,
      url.searchParams.get('access_token'),
    ),
    plane,
    'incidents:read',
  );
  if (!verdict.ok) {
    socket.close(1008, verdict.status === 403 ? 'Forbidden' : 'Unauthorized');
    return undefined;
  }
  const decision = await plane.rateLimiter.consume(`key:${verdict.id}`);
  if (!decision.allowed) {
    socket.close(1008, 'Rate limit exceeded');
    return undefined;
  }
  return { streamId, lastEventId };
}
