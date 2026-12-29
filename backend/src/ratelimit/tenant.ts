const UNSAFE = /[^A-Za-z0-9._-]/g;

/** Partition key for quotas. An explicit tenant wins; otherwise the repository owner. */
export function resolveTenantId(input: {
  tenantId?: string | null;
  repoUrl?: string | null;
}): string {
  const explicit = input.tenantId?.trim();
  if (explicit) return clamp(explicit);
  const owner = input.repoUrl ? repoOwner(input.repoUrl) : undefined;
  return owner ? clamp(owner) : 'anonymous';
}

/** `acme` from `acme/checkout` or a GitHub URL. */
export function repoOwner(repository: string): string | undefined {
  const value = repository
    .trim()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!value) return undefined;
  const scp = value.match(/^git@[^:]+:([^/]+)\/[^/\s]+$/);
  if (scp?.[1]) return scp[1];
  if (value.includes('://')) {
    try {
      const part = new URL(value).pathname.split('/').filter(Boolean)[0];
      return part || undefined;
    } catch {
      return undefined;
    }
  }
  const short = value.match(/^([^/\s]+)\/[^/\s]+$/);
  return short?.[1];
}

function clamp(value: string): string {
  const cleaned = value.replace(UNSAFE, '').slice(0, 80);
  return cleaned || 'anonymous';
}
