import { AGENT_ROLES, type AgentRole, type MeshEvent } from '../types.ts';

type StepState = 'pending' | 'running' | 'completed' | 'failed';

const STEP_STYLES: Record<StepState, string> = {
  pending: 'border-slate-700 text-slate-500',
  running: 'border-sky-500 text-sky-300 shadow-[0_0_12px] shadow-sky-500/30 animate-pulse',
  completed: 'border-emerald-500 text-emerald-300',
  failed: 'border-rose-500 text-rose-300',
};

function deriveStepStates(events: MeshEvent[]): Record<AgentRole, StepState> {
  const states = Object.fromEntries(AGENT_ROLES.map((role) => [role, 'pending'])) as Record<
    AgentRole,
    StepState
  >;
  for (const event of events) {
    if (event.type === 'agent.started') states[event.agent] = 'running';
    if (event.type === 'agent.completed') states[event.agent] = 'completed';
    if (event.type === 'agent.failed') states[event.agent] = 'failed';
  }
  return states;
}

export function AgentPipeline({ events }: { events: MeshEvent[] }) {
  const states = deriveStepStates(events);

  return (
    <ol className="flex items-center gap-2 overflow-x-auto">
      {AGENT_ROLES.map((role, index) => (
        <li key={role} className="flex items-center gap-2">
          <div
            className={`min-w-28 rounded-lg border bg-slate-950 px-3 py-2 text-center ${STEP_STYLES[states[role]]}`}
          >
            <div className="text-xs font-semibold">{role}</div>
            <div className="text-[10px] uppercase tracking-wider opacity-70">{states[role]}</div>
          </div>
          {index < AGENT_ROLES.length - 1 && <span className="text-slate-600">→</span>}
        </li>
      ))}
    </ol>
  );
}
