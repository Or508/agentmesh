export interface RepoNotAllowlisted {
  type: 'pr:skipped';
  reason: 'repo_not_allowlisted';
}

/**
 * `owner/repo` matches exactly. An entry wrapped in slashes is a regular expression
 * tested against `owner/repo` (`/^acme\\/.+$/`). An empty list allows nothing.
 */
export function isRepoAllowlisted(repo: string, allowlist: readonly string[]): boolean {
  const target = repo.trim().toLowerCase();
  return allowlist.some((entry) => {
    const pattern = entry.trim();
    if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
      const expression = new RegExp(pattern.slice(1, -1), 'i');
      return expression.test(repo.trim());
    }
    return pattern.toLowerCase() === target;
  });
}

export function repoNotAllowlisted(
  repo: string,
  allowlist: readonly string[],
): RepoNotAllowlisted | undefined {
  if (isRepoAllowlisted(repo, allowlist)) return undefined;
  return { type: 'pr:skipped', reason: 'repo_not_allowlisted' };
}
