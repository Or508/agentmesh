import { useCallback, useEffect, useState } from 'react';
import { api, type AuditEntry } from '../lib/api.ts';
import { Panel } from './Panel.tsx';

const PAGE_SIZES = [25, 50, 100] as const;

export function AuditExplorer({
  tenantId,
  onTenantId,
}: {
  tenantId: string;
  onTenantId: (tenantId: string) => void;
}) {
  const [tenantDraft, setTenantDraft] = useState(tenantId);
  const [incidentId, setIncidentId] = useState('');
  const [fromTimestamp, setFromTimestamp] = useState('');
  const [toTimestamp, setToTimestamp] = useState('');
  const [limit, setLimit] = useState<(typeof PAGE_SIZES)[number]>(25);
  const [events, setEvents] = useState<AuditEntry[]>([]);
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    api
      .audit(tenantId, {
        limit,
        ...(incidentId.trim() ? { incidentId: incidentId.trim() } : {}),
        ...(fromTimestamp ? { fromTimestamp: new Date(fromTimestamp).toISOString() } : {}),
        ...(toTimestamp ? { toTimestamp } : {}),
      })
      .then((page) => {
        const rows = page.events ?? page.entries ?? [];
        setEvents(rows);
        setCount(page.count ?? rows.length);
        setError(null);
      })
      .catch((err: unknown) => {
        setEvents([]);
        setCount(0);
        setError(err instanceof Error ? err.message : 'Audit query failed');
      })
      .finally(() => setLoading(false));
  }, [tenantId, incidentId, fromTimestamp, toTimestamp, limit]);

  useEffect(() => {
    setTenantDraft(tenantId);
  }, [tenantId]);

  useEffect(load, [load]);

  const refresh = () => {
    const next = tenantDraft.trim() || 'anonymous';
    const clearing = toTimestamp !== '';
    if (clearing) setToTimestamp('');
    if (next !== tenantId) onTenantId(next);
    else if (!clearing) load();
  };

  const oldest = events[0]?.timestamp;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-4">
      <Panel
        title="Audit & Governance"
        actions={
          <button
            type="button"
            onClick={refresh}
            className="rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
          >
            {loading ? 'Loading' : 'Refresh'}
          </button>
        }
      >
        <form
          className="mb-4 grid gap-3 md:grid-cols-[10rem_minmax(0,1fr)_12rem_6rem]"
          onSubmit={(event) => {
            event.preventDefault();
            refresh();
          }}
        >
          <label className="text-xs text-slate-400">
            Tenant
            <input
              value={tenantDraft}
              onChange={(event) => setTenantDraft(event.target.value)}
              onBlur={() => onTenantId(tenantDraft.trim() || 'anonymous')}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm text-slate-100"
            />
          </label>
          <label className="text-xs text-slate-400">
            Incident
            <input
              value={incidentId}
              onChange={(event) => setIncidentId(event.target.value)}
              placeholder="Filter by incident id"
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm text-slate-100"
            />
          </label>
          <label className="text-xs text-slate-400">
            From
            <input
              type="datetime-local"
              value={fromTimestamp}
              onChange={(event) => setFromTimestamp(event.target.value)}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-sm text-slate-100"
            />
          </label>
          <label className="text-xs text-slate-400">
            Page size
            <select
              value={limit}
              onChange={(event) =>
                setLimit(Number(event.target.value) as (typeof PAGE_SIZES)[number])
              }
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-sm text-slate-100"
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
        </form>

        {error ? <p className="mb-3 text-sm text-rose-300">{error}</p> : null}

        <div className="overflow-auto rounded-lg border border-slate-800">
          <table className="w-full min-w-[48rem] text-left text-sm">
            <thead className="bg-slate-950 text-[10px] uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-3 py-2">Timestamp</th>
                <th className="px-3 py-2">Incident</th>
                <th className="px-3 py-2">Actor</th>
                <th className="px-3 py-2">Action</th>
                <th className="px-3 py-2">Metadata</th>
              </tr>
            </thead>
            <tbody>
              {events.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-slate-500">
                    No audit entries for this tenant.
                  </td>
                </tr>
              ) : (
                events.map((entry) => (
                  <AuditRow
                    key={entry.id || `${entry.timestamp}-${entry.action}`}
                    entry={entry}
                    open={openId === entry.id}
                    onToggle={() => setOpenId(openId === entry.id ? null : entry.id)}
                    onIncident={(id) => {
                      setIncidentId(id);
                      setToTimestamp('');
                    }}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
          <span>
            {count} event{count === 1 ? '' : 's'}
            {incidentId ? ` · ${incidentId}` : ''}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!toTimestamp}
              onClick={() => setToTimestamp('')}
              className="rounded-md border border-slate-700 px-2 py-1 text-slate-300 disabled:opacity-40"
            >
              Latest
            </button>
            <button
              type="button"
              disabled={!oldest || events.length < limit}
              onClick={() => {
                if (!oldest) return;
                setToTimestamp(new Date(Date.parse(oldest) - 1).toISOString());
              }}
              className="rounded-md border border-slate-700 px-2 py-1 text-slate-300 disabled:opacity-40"
            >
              Older
            </button>
          </div>
        </div>
      </Panel>
    </div>
  );
}

function AuditRow({
  entry,
  open,
  onToggle,
  onIncident,
}: {
  entry: AuditEntry;
  open: boolean;
  onToggle: () => void;
  onIncident: (incidentId: string) => void;
}) {
  return (
    <>
      <tr className="border-t border-slate-800">
        <td className="px-3 py-2 font-mono text-xs text-slate-300">
          {formatLocal(entry.timestamp)}
        </td>
        <td className="px-3 py-2">
          <button
            type="button"
            onClick={() => onIncident(entry.incidentId)}
            className="font-mono text-xs text-sky-300 underline-offset-2 hover:underline"
          >
            {entry.incidentId}
          </button>
        </td>
        <td className="px-3 py-2">
          <Badge className={actorClass(entry.actor)}>{actorLabel(entry.actor)}</Badge>
        </td>
        <td className="px-3 py-2">
          <Badge className={actionClass(entry.action)}>{actionLabel(entry.action)}</Badge>
        </td>
        <td className="px-3 py-2">
          <button
            type="button"
            onClick={onToggle}
            className="font-mono text-[11px] text-slate-400 hover:text-slate-200"
          >
            {open ? 'Hide payload' : 'Payload'}
          </button>
        </td>
      </tr>
      {open ? (
        <tr className="border-t border-slate-800 bg-slate-950/80">
          <td colSpan={5} className="px-3 py-3">
            <p className="mb-2 font-mono text-[11px] text-slate-500">{entry.metadataHash}</p>
            <p className="mb-2 text-[11px] text-slate-500">{entry.action}</p>
            <pre className="overflow-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-200">
              {entry.metadata === undefined
                ? 'Payload retained as a hash only.'
                : JSON.stringify(entry.metadata, null, 2)}
            </pre>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function Badge({ className, children }: { className: string; children: string }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${className}`}
    >
      {children}
    </span>
  );
}

function actorLabel(actor: AuditEntry['actor']): string {
  if (actor === 'worker') return 'Worker';
  if (actor === 'user') return 'System';
  return 'Agent';
}

function actorClass(actor: AuditEntry['actor']): string {
  if (actor === 'worker') return 'bg-amber-500/15 text-amber-200';
  if (actor === 'user') return 'bg-slate-700 text-slate-200';
  return 'bg-sky-500/15 text-sky-200';
}

function actionLabel(action: string): string {
  if (action === 'healing.transition') return 'transition';
  if (action === 'ast.rejected') return 'ast_rejected';
  if (action === 'sandbox.executed') return 'sandbox_run';
  if (action.startsWith('pr.')) return 'pr_delivered';
  return action;
}

function actionClass(action: string): string {
  const label = actionLabel(action);
  if (label === 'ast_rejected') return 'bg-rose-500/15 text-rose-200';
  if (label === 'sandbox_run') return 'bg-emerald-500/15 text-emerald-200';
  if (label === 'pr_delivered') return 'bg-indigo-500/15 text-indigo-200';
  if (label === 'transition') return 'bg-violet-500/15 text-violet-200';
  return 'bg-slate-800 text-slate-300';
}

function formatLocal(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date.toLocaleString();
}
