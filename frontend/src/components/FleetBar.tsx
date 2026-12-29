import { useEffect, useState } from 'react';
import { api, type FleetSummary } from '../lib/api.ts';

export function FleetBar({ tenantId }: { tenantId: string }) {
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    const load = () => {
      api
        .fleetSummary(tenantId)
        .then((next) => {
          if (!disposed) {
            setSummary(next);
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (!disposed) setError(err instanceof Error ? err.message : 'Telemetry unavailable');
        });
    };
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [tenantId]);

  return (
    <section className="grid grid-cols-2 gap-3 border-b border-slate-800 px-4 py-3 lg:grid-cols-4">
      <Card
        label="Tenant concurrency"
        value={concurrency(summary)}
        detail={summary ? `${summary.quota.maxModelCallsPerMinute} model calls / min` : 'quota'}
      />
      <Card
        label="Estimated tokens"
        value={summary ? summary.tokens.total.toLocaleString() : '—'}
        detail={
          summary
            ? `${summary.tokens.prompt.toLocaleString()} prompt · ${summary.tokens.completion.toLocaleString()} completion`
            : 'prompt + completion'
        }
      />
      <Card
        label="Healing success"
        value={rate(summary)}
        detail={
          summary
            ? `${summary.healing.resolved} resolved · ${summary.healing.exhausted + summary.healing.failed} unfinished`
            : 'resolved vs exhausted/failed'
        }
      />
      <Card
        label="Execution backend"
        value={summary?.backend ?? '—'}
        detail={error ?? 'docker or cloud'}
      />
    </section>
  );
}

function Card({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{label}</p>
      <p className="mt-1 font-mono text-lg text-slate-100">{value}</p>
      <p className="truncate text-[11px] text-slate-500">{detail}</p>
    </div>
  );
}

function concurrency(summary: FleetSummary | null): string {
  if (!summary) return '—';
  const active = summary.quota.activeIncidents;
  const max = summary.quota.maxConcurrentIncidents;
  return active === null ? `0 / ${max}` : `${active} / ${max}`;
}

function rate(summary: FleetSummary | null): string {
  if (!summary || summary.healing.successRate === null) return '—';
  return `${Math.round(summary.healing.successRate * 100)}%`;
}
