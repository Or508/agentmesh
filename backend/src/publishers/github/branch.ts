const FIX_BRANCH = /^agentmesh\/fix-[A-Za-z0-9._-]+$/;

/** Branch for one incident. The id is kept so a replay addresses the same ref. */
export function fixBranchName(incidentId: string): string {
  const safe = incidentId.trim().replace(/[^A-Za-z0-9._-]/g, '');
  if (!safe) throw new Error('Incident id is required to name the fix branch');
  return `agentmesh/fix-${safe}`;
}

export function isFixBranch(branch: string): boolean {
  return FIX_BRANCH.test(branch);
}
