export const AGENTMESH_BOT = {
  name: 'AgentMesh Bot',
  email: 'bot@agentmesh.local',
} as const;

export const UNSIGNED_SIGNOFF = 'Signed-off-by: AgentMesh (unsigned)';

export type CommitSignStatus = 'gpg' | 'ssh' | 'unsigned';

export interface GitIdentity {
  name: string;
  email: string;
  /** Unix seconds. */
  timestamp: number;
  timezone: string;
}

/** Subject line plus the unsigned footer when no signing key is configured. */
export function commitMessage(title: string, signStatus: CommitSignStatus): string {
  const subject = title.trim();
  if (signStatus === 'unsigned') return `${subject}\n\n${UNSIGNED_SIGNOFF}\n`;
  return `${subject}\n`;
}

export function botIdentity(timestamp: number): GitIdentity {
  return {
    name: AGENTMESH_BOT.name,
    email: AGENTMESH_BOT.email,
    timestamp,
    timezone: '+0000',
  };
}
