export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

const GITHUB_HTTPS = /github\.com[/:]([^/]+)\/([^/#?]+)/i;

/** Accepts `owner/repo`, https clone URLs, or SSH URLs. */
export function parseGitHubRepo(value?: string): GitHubRepoRef | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/\.git$/i, '');
  const slashed = /^[\w.-]+\/[\w.-]+$/.exec(trimmed);
  if (slashed) {
    const [owner, repo] = trimmed.split('/');
    return owner && repo ? { owner, repo } : undefined;
  }
  const match = GITHUB_HTTPS.exec(trimmed);
  if (!match?.[1] || !match[2]) return undefined;
  return { owner: match[1], repo: match[2].replace(/\.git$/i, '') };
}

export function resolveTargetRepo(
  configured?: string,
  incidentUrl?: string,
): GitHubRepoRef | undefined {
  return parseGitHubRepo(configured) ?? parseGitHubRepo(incidentUrl);
}
