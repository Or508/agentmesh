import { useState, type FormEvent } from 'react';
import { api } from '../lib/api.ts';
import type { IncidentSummary } from '../types.ts';

export function IncidentForm({ onCreated }: { onCreated: (incident: IncidentSummary) => void }) {
  const [title, setTitle] = useState('');
  const [logs, setLogs] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const incident = await api.createIncident({ title, logs, source: 'manual' });
      onCreated(incident);
      setTitle('');
      setLogs('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Incident title, e.g. checkout total goes negative"
        required
        className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-sky-500"
      />
      <textarea
        value={logs}
        onChange={(e) => setLogs(e.target.value)}
        placeholder="Paste failing test output or incident logs"
        rows={5}
        className="w-full resize-y rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs outline-none focus:border-sky-500"
      />
      {error && <p className="text-xs text-rose-400">{error}</p>}
      <button
        type="submit"
        disabled={submitting || !title.trim()}
        className="w-full rounded-md bg-sky-600 px-3 py-2 text-sm font-medium hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitting ? 'Submitting…' : 'Submit incident'}
      </button>
    </form>
  );
}
