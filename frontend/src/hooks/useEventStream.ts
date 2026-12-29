import { useEffect, useRef, useState } from 'react';
import { asMeshEvent } from '../events/project.ts';
import { eventStreamUrl } from '../lib/api.ts';
import type { MeshEvent } from '../types.ts';

export type ConnectionState = 'connecting' | 'open' | 'closed';

const MAX_RECONNECT_DELAY_MS = 30_000;

/** `undefined` tails every stream. `null` stays idle. A string replays that stream. */
export function useEventStream(streamId?: string | null, maxEvents = 1_000) {
  const [events, setEvents] = useState<MeshEvent[]>([]);
  const [connection, setConnection] = useState<ConnectionState>(
    streamId === null ? 'closed' : 'connecting',
  );
  const lastEventId = useRef<string | undefined>(undefined);

  useEffect(() => {
    setEvents([]);
    lastEventId.current = undefined;
    if (streamId === null) {
      setConnection('closed');
      return;
    }

    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let disposed = false;

    const connect = () => {
      setConnection('connecting');
      socket = new WebSocket(eventStreamUrl(streamId, lastEventId.current));

      socket.onopen = () => {
        attempt = 0;
        setConnection('open');
      };
      socket.onmessage = (message: MessageEvent<string>) => {
        const parsed: unknown = JSON.parse(message.data);
        const event = asMeshEvent(parsed);
        if (!event) return;
        if (event.id) lastEventId.current = event.id;
        setEvents((previous) => {
          if (previous.some((item) => item.id === event.id)) return previous;
          return [...previous.slice(-(maxEvents - 1)), event];
        });
      };
      socket.onclose = () => {
        setConnection('closed');
        if (disposed) return;
        const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1_000 * 2 ** attempt++);
        reconnectTimer = setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      disposed = true;
      clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [maxEvents, streamId]);

  return { events, connection };
}
