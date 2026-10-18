import { AGENT_ROLES, type AgentRole, type MeshEvent } from '../types.ts';

type StepState = 'pending' | 'running' | 'completed' | 'failed';

interface StepView {
  state: StepState;
  attempt?: number;
}

const STEP_STYLES: Record<StepState, string> = {
  pending: 'border-slate-700 text-slate-500',
  running: 'border-sky-500 text-sky-300 shadow-[0_0_12px] shadow-sky-500/30 animate-pulse',
  completed: 'border-emerald-500 text-emerald-300',
  failed: 'border-rose-500 text-rose-300',
};

function deriveSteps(events: MeshEvent[]): Record<AgentRole, StepView> {
  const steps = Object.fromEntries(
    AGENT_ROLES.map((role) => [role, { state: 'pending' }]),
  ) as Record<AgentRole, StepView>;
  for (const event of events) {
    if (event.type === 'agent.started')
      steps[event.agent] = { state: 'running', attempt: event.attempt };
    if (event.type === 'agent.completed')
      steps[event.agent] = { state: 'completed', attempt: event.attempt };
    if (event.type === 'agent.failed')
      steps[event.agent] = { state: 'failed', attempt: event.attempt };
    // A failed verification sends the loop back to the patcher.
    if (event.type === 'patch.verification' && !event.passed) {
      steps.verifier = { state: 'failed', attempt: event.attempt };
    }
  }
  return steps;
}

export function AgentPipeline({ events }: { events: MeshEvent[] }) {
  const steps = deriveSteps(events);
  const retried = (steps.patcher.attempt ?? 0) > 1;

  return (
    <div className="space-y-2">
      <ol className="flex items-center gap-2 overflow-x-auto">
        {AGENT_ROLES.map((role, index) => {
          const step = steps[role];
          return (
            <li key={role} className="flex items-center gap-2">
              <div
                className={`min-w-28 rounded-lg border bg-slate-950 px-3 py-2 text-center ${STEP_STYLES[step.state]}`}
              >
                <div className="text-xs font-semibold">{role}</div>
                <div className="text-[10px] uppercase tracking-wider opacity-70">
                  {step.state}
                  {step.attempt ? ` · #${step.attempt}` : ''}
                </div>
              </div>
              {index < AGENT_ROLES.length - 1 && <span className="text-slate-600">→</span>}
            </li>
          );
        })}
      </ol>
      {retried && (
        <p className="text-xs text-amber-300">
          ↺ Verifier rejected an earlier patch; patcher is on attempt {steps.patcher.attempt}.
        </p>
      )}
    </div>
  );
}
