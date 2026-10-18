import type { ConnectionState } from '../hooks/useEventStream.ts';

const CONNECTION_STYLES: Record<ConnectionState, { label: string; dot: string }> = {
  open: { label: 'Live', dot: 'bg-emerald-400' },
  connecting: { label: 'Connecting', dot: 'bg-amber-400 animate-pulse' },
  closed: { label: 'Disconnected', dot: 'bg-rose-500' },
};

export function Header({ connection }: { connection: ConnectionState }) {
  const style = CONNECTION_STYLES[connection];

  return (
    <header className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">AgentMesh</h1>
        <p className="text-xs text-slate-400">Autonomous multi-agent incident resolver</p>
      </div>
      <div className="flex items-center gap-2 rounded-full border border-slate-800 px-3 py-1 text-xs">
        <span className={`h-2 w-2 rounded-full ${style.dot}`} />
        {style.label}
      </div>
    </header>
  );
}
