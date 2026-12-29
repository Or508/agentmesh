import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import type { IncidentSession } from '../types.ts';

const POLL_MS = 3_000;

const DOT: Record<'warm' | 'active' | 'recycling', string> = {
  warm: 'bg-slate-400',
  active: 'bg-emerald-400',
  recycling: 'bg-amber-400',
};

/** Compact lease indicator for the incident sandbox terminal. */
export function SessionBadge({
  incidentId,
  refreshKey,
}: {
  incidentId: string;
  refreshKey?: string;
}) {
  const [session, setSession] = useState<IncidentSession | null>(null);
  const [evicting, setEvicting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSession(null);
    setNotice(null);
    api
      .incidentSession(incidentId)
      .then((value) => {
        if (!cancelled) setSession(value);
      })
      .catch(() => {
        if (!cancelled) setSession(null);
      });
    return () => {
      cancelled = true;
    };
  }, [incidentId, refreshKey]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2500);
    return () => clearTimeout(timer);
  }, [notice]);

  async function evict() {
    if (evicting) return;
    setEvicting(true);
    try {
      const result = await api.evictIncidentSession(incidentId);
      if (result.evicted) {
        setSession({ active: false });
        setNotice('Session evicted');
      }
    } catch {
      setNotice(null);
    } finally {
      setEvicting(false);
    }
  }

  const leased = session && 'sessionId' in session ? session : null;
  const polling = leased?.status === 'active' && !evicting;

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (cancelled || inFlight) return;
      inFlight = true;
      api
        .incidentSession(incidentId)
        .then((value) => {
          if (!cancelled) setSession(value);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [polling, incidentId]);

  const canEvict = leased?.status === 'active' || leased?.status === 'recycling';
  const expiring =
    leased !== null && leased.inactiveSeconds > leased.ttlSeconds - 30;
  if (!session && !notice) return null;

  return (
    <span className="inline-flex items-center gap-2">
      {leased ? (
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-950/80 px-2 py-0.5 font-mono text-[11px] ${expiring ? 'text-amber-200' : 'text-slate-300'}`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${expiring ? 'bg-amber-400' : DOT[leased.status]}`}
            aria-hidden
          />
          Session: {leased.sessionId.slice(0, 8)} · idle {leased.inactiveSeconds}s / {leased.ttlSeconds}s
        </span>
      ) : session ? (
        <span className="text-[11px] text-slate-500">No active container</span>
      ) : null}
      {canEvict ? (
        <button
          type="button"
          title="Force Evict Sandbox"
          disabled={evicting}
          onClick={() => void evict()}
          className="rounded-md border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-400 hover:border-slate-500 hover:text-slate-200 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Evict
        </button>
      ) : null}
      {notice ? <span className="text-[11px] text-emerald-300/90">{notice}</span> : null}
    </span>
  );
}
