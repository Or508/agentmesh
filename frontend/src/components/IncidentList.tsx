import type { IncidentSummary } from '../types.ts';
import { StatusBadge } from './StatusBadge.tsx';

interface IncidentListProps {
  incidents: IncidentSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function IncidentList({ incidents, selectedId, onSelect }: IncidentListProps) {
  if (incidents.length === 0) {
    return <p className="text-sm text-slate-500">No incidents yet.</p>;
  }

  return (
    <ul className="space-y-1.5">
      {incidents.map((incident) => (
        <li key={incident.id}>
          <button
            onClick={() => onSelect(incident.id)}
            className={`w-full rounded-md border px-3 py-2 text-left transition ${
              incident.id === selectedId
                ? 'border-sky-600 bg-sky-950/40'
                : 'border-slate-800 hover:border-slate-700 hover:bg-slate-800/40'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-sm">{incident.title}</span>
              <StatusBadge status={incident.status} />
            </div>
            <span className="text-[11px] text-slate-500">
              {new Date(incident.createdAt).toLocaleString()} · {incident.source}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
