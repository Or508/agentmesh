import type { AgentRole } from '../domain/events.js';
import type { IncidentStatus } from '../domain/incident.js';
import type { Agent } from './types.js';

function placeholderAgent(role: AgentRole, status: IncidentStatus, purpose: string): Agent {
  return {
    role,
    status,
    async run() {
      return { summary: `${purpose} (placeholder: not yet implemented)` };
    },
  };
}

/** Ordered pipeline executed for every incident. Replace placeholders with real agents. */
export function createDefaultAgents(): Agent[] {
  return [
    placeholderAgent('triage', 'triaging', 'Classify incident and extract failing signals'),
    placeholderAgent('reproducer', 'reproducing', 'Reproduce the failure inside a sandbox'),
    placeholderAgent('root-cause', 'analyzing', 'Identify the root cause from logs and code'),
    placeholderAgent('patcher', 'patching', 'Generate a candidate patch'),
    placeholderAgent('verifier', 'verifying', 'Apply the patch and re-run tests in a sandbox'),
  ];
}
