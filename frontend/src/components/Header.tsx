import type { ConnectionState } from '../hooks/useEventStream.ts';

export type AppView = 'incidents' | 'repair' | 'automate' | 'audit';

const CONNECTION_STYLES: Record<ConnectionState, { label: string; dot: string }> = {
  open: { label: 'Live', dot: 'bg-emerald-400' },
  connecting: { label: 'Connecting', dot: 'bg-amber-400 animate-pulse' },
  closed: { label: 'Disconnected', dot: 'bg-rose-500' },
};

export function Header({
  connection,
  view,
  onView,
}: {
  connection: ConnectionState;
  view: AppView;
  onView: (view: AppView) => void;
}) {
  const style = CONNECTION_STYLES[connection];

  return (
    <header className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">AgentMesh</h1>
        <p className="text-xs text-slate-400">Autonomous multi-agent incident resolver</p>
      </div>
      <nav className="flex items-center gap-1 rounded-lg border border-slate-800 p-1 text-xs">
        {(
          [
            ['incidents', 'Incidents'],
            ['repair', 'Repair'],
            ['automate', 'Automate'],
            ['audit', 'Audit & Governance'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => onView(id)}
            className={`rounded-md px-3 py-1 ${
              view === id ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="flex items-center gap-2 rounded-full border border-slate-800 px-3 py-1 text-xs">
        <span className={`h-2 w-2 rounded-full ${style.dot}`} />
        {style.label}
      </div>
    </header>
  );
}
