import type { AgentRole, EventOf, IncidentStatus, MeshEvent } from '../types.ts';

export interface AttemptView {
  attempt: number;
  proposal?: EventOf<'patch.proposed'>;
  verification?: EventOf<'patch.verification'>;
}

export interface StageTiming {
  agent: AgentRole;
  durationMs: number;
  attempt?: number;
}

export interface ResolutionView {
  reproduction?: EventOf<'reproduction.completed'>;
  analysis?: EventOf<'analysis.completed'>;
  pullRequest?: EventOf<'pr.opened'>;
  attempts: AttemptView[];
  timings: StageTiming[];
  maxPatchRetries: number;
  status?: IncidentStatus;
  error?: string;
}

/** Folds an incident's event stream into the latest reproduction, analysis and patch attempts. */
export function deriveResolution(events: MeshEvent[]): ResolutionView {
  const view: ResolutionView = { attempts: [], timings: [], maxPatchRetries: 2 };
  const attempts = new Map<number, AttemptView>();
  const attemptFor = (n: number) => {
    let entry = attempts.get(n);
    if (!entry) attempts.set(n, (entry = { attempt: n }));
    return entry;
  };

  for (const event of events) {
    switch (event.type) {
      case 'pipeline.started':
        view.maxPatchRetries = event.maxPatchRetries;
        break;
      case 'reproduction.completed':
        view.reproduction = event;
        break;
      case 'analysis.completed':
        view.analysis = event;
        break;
      case 'pr.opened':
        view.pullRequest = event;
        break;
      case 'patch.proposed':
        attemptFor(event.attempt).proposal = event;
        break;
      case 'patch.verification':
        attemptFor(event.attempt).verification = event;
        break;
      case 'agent.completed':
      case 'agent.failed':
        view.timings.push({
          agent: event.agent,
          durationMs: event.durationMs,
          ...(event.attempt !== undefined && { attempt: event.attempt }),
        });
        break;
      case 'incident.status':
        view.status = event.status;
        view.error = event.error;
        break;
    }
  }

  view.attempts = [...attempts.values()].sort((a, b) => a.attempt - b.attempt);
  return view;
}
