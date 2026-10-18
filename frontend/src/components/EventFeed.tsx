import { useEffect, useRef } from 'react';
import type { MeshEvent } from '../types.ts';

function describe(event: MeshEvent): string {
  switch (event.type) {
    case 'incident.created':
      return `incident created: ${event.title}`;
    case 'incident.status':
      return `status → ${event.status}${event.error ? ` (${event.error})` : ''}`;
    case 'agent.started':
      return `[${event.agent}] started`;
    case 'agent.completed':
      return `[${event.agent}] ${event.summary}`;
    case 'agent.failed':
      return `[${event.agent}] failed: ${event.error}`;
    case 'sandbox.log':
      return `${event.containerId.slice(0, 12)} ${event.stream}: ${event.line}`;
    case 'patch.proposed':
      return `patch proposed for ${event.files.join(', ')}`;
  }
}

function tone(event: MeshEvent): string {
  if (event.type === 'agent.failed') return 'text-rose-400';
  if (event.type === 'sandbox.log' && event.stream === 'stderr') return 'text-amber-300';
  if (event.type === 'sandbox.log') return 'text-slate-400';
  if (event.type === 'agent.completed') return 'text-emerald-300';
  return 'text-slate-200';
}

export function EventFeed({ events }: { events: MeshEvent[] }) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [events.length]);

  if (events.length === 0) {
    return <p className="text-sm text-slate-500">Waiting for events…</p>;
  }

  return (
    <div className="space-y-0.5 font-mono text-xs">
      {events.map((event) => (
        <div key={event.id} className="flex gap-3">
          <span className="shrink-0 text-slate-600">
            {new Date(event.timestamp).toLocaleTimeString()}
          </span>
          <span className={`break-all ${tone(event)}`}>{describe(event)}</span>
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  );
}
