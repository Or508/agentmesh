import type { IncidentStatus } from '../types.ts';

const STATUS_STYLES: Record<IncidentStatus, string> = {
  queued: 'bg-slate-700/60 text-slate-300',
  triaging: 'bg-sky-500/15 text-sky-300',
  reproducing: 'bg-sky-500/15 text-sky-300',
  analyzing: 'bg-violet-500/15 text-violet-300',
  patching: 'bg-amber-500/15 text-amber-300',
  verifying: 'bg-amber-500/15 text-amber-300',
  publishing: 'bg-indigo-500/15 text-indigo-300',
  resolved: 'bg-emerald-500/15 text-emerald-300',
  unreproducible: 'bg-amber-500/15 text-amber-200',
  failed: 'bg-rose-500/15 text-rose-300',
};

export function StatusBadge({ status }: { status: IncidentStatus }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLES[status]}`}>
      {status}
    </span>
  );
}
