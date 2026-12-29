export const SCOPES = [
  'repair:read',
  'repair:write',
  'incidents:read',
  'incidents:write',
  'audit:read',
  'incidents:merge',
  'admin',
] as const;

export type Scope = (typeof SCOPES)[number];

const IMPLIED: Partial<Record<Scope, readonly Scope[]>> = {
  'repair:write': ['repair:read'],
  'incidents:write': ['incidents:read'],
};

export function isScope(value: string): value is Scope {
  return (SCOPES as readonly string[]).includes(value);
}

/** `admin` grants every scope. A write scope includes the matching read scope. */
export function hasScope(granted: readonly Scope[], required: Scope): boolean {
  if (granted.includes('admin') || granted.includes(required)) return true;
  return granted.some((scope) => IMPLIED[scope]?.includes(required));
}
