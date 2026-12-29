import { useEffect, useState } from 'react';
import { asRepairEvent } from '../events/project.ts';
import { repairStreamUrl } from '../lib/api.ts';
import { REPAIR_STREAM_EVENTS, type RepairStreamEvent } from '../repairTypes.ts';

export type RepairConnection = 'idle' | 'open' | 'closed';

export function useRepairStream(jobId: string | null) {
  const [events, setEvents] = useState<RepairStreamEvent[]>([]);
  const [connection, setConnection] = useState<RepairConnection>('idle');

  useEffect(() => {
    setEvents([]);
    if (!jobId) {
      setConnection('idle');
      return;
    }

    const source = new EventSource(repairStreamUrl(jobId));
    let finished = false;
    setConnection('open');

    const push = (message: MessageEvent<string>) => {
      const event = asRepairEvent(JSON.parse(message.data) as unknown);
      if (!event) return;
      setEvents((previous) => {
        if (previous.some((item) => item.id === event.id || item.seq === event.seq))
          return previous;
        return [...previous, event];
      });
      if (event.type === 'job:completed') {
        finished = true;
        source.close();
        setConnection('closed');
      }
    };

    for (const type of REPAIR_STREAM_EVENTS) source.addEventListener(type, push);
    source.onerror = () => {
      if (finished) return;
      setConnection(source.readyState === EventSource.CLOSED ? 'closed' : 'open');
    };

    return () => {
      finished = true;
      source.close();
    };
  }, [jobId]);

  return { events, connection };
}
