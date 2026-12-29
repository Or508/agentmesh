import { formatDuration } from '../lib/format.ts';
import { AGENT_ROLES, type AgentRole, type MeshEvent } from '../types.ts';

type StepState = 'pending' | 'running' | 'completed' | 'failed';

interface StepView {
  state: StepState;
  attempt?: number;
  durationMs?: number;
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
    if (event.type === 'agent.started') {
      steps[event.agent] = { ...steps[event.agent], state: 'running', attempt: event.attempt };
    }
    if (event.type === 'agent.completed') {
      steps[event.agent] = {
        state: 'completed',
        attempt: event.attempt,
        durationMs: event.durationMs,
      };
    }
    if (event.type === 'agent.failed') {
      steps[event.agent] = {
        state: 'failed',
        attempt: event.attempt,
        durationMs: event.durationMs,
      };
    }
    if (event.type === 'patch.verification' && !event.passed) {
      steps.verifier = { ...steps.verifier, state: 'failed', attempt: event.attempt };
    }
  }
  return steps;
}

export function AgentPipeline({
  events,
  maxPatchRetries = 3,
}: {
  events: MeshEvent[];
  maxPatchRetries?: number;
}) {
  const steps = deriveSteps(events);
  const phase = [...events].reverse().find((event) => event.type === 'loop:transition');
  const currentAttempt = Math.max(steps.patcher.attempt ?? 0, steps.verifier.attempt ?? 0);
  const retriesUsed = Math.max(0, currentAttempt - 1);
  const retried = retriesUsed > 0;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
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
                  <div className="mt-0.5 text-[10px] tabular-nums opacity-80">
                    {step.durationMs != null ? formatDuration(step.durationMs) : '—'}
                  </div>
                </div>
                {index < AGENT_ROLES.length - 1 && <span className="text-slate-600">→</span>}
              </li>
            );
          })}
        </ol>
        <div className="flex shrink-0 items-center gap-2">
          {phase && (
            <div className="rounded-full border border-sky-800 bg-sky-950/40 px-2.5 py-1 text-[11px] font-medium text-sky-200">
              Phase {phase.currentPhase}
            </div>
          )}
          <div
            className={`rounded-full border px-2.5 py-1 text-[11px] font-medium ${
              retried
                ? 'border-amber-700 bg-amber-500/15 text-amber-200'
                : 'border-slate-700 bg-slate-800/60 text-slate-400'
            }`}
          >
            Retries {retriesUsed}/{maxPatchRetries}
          </div>
        </div>
      </div>
      {retried && (
        <p className="text-xs text-amber-300">
          ↺ Verifier rejected an earlier patch; patcher is on attempt {currentAttempt}.
        </p>
      )}
    </div>
  );
}
