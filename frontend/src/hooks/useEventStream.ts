import { useEffect, useState } from 'react';
import { eventStreamUrl } from '../lib/api.ts';
import type { MeshEvent } from '../types.ts';

export type ConnectionState = 'connecting' | 'open' | 'closed';

const MAX_RECONNECT_DELAY_MS = 30_000;

export function useEventStream(maxEvents = 1_000) {
  const [events, setEvents] = useState<MeshEvent[]>([]);
  const [connection, setConnection] = useState<ConnectionState>('connecting');

  useEffect(() => {
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let disposed = false;

    const connect = () => {
      setConnection('connecting');
      socket = new WebSocket(eventStreamUrl());

      socket.onopen = () => {
        attempt = 0;
        setConnection('open');
      };
      socket.onmessage = (message: MessageEvent<string>) => {
        const event = JSON.parse(message.data) as MeshEvent;
        setEvents((previous) => [...previous.slice(-(maxEvents - 1)), event]);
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
  }, [maxEvents]);

  return { events, connection };
}
