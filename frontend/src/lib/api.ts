import type { RepairJob, RepairRequest } from '../repairTypes.ts';
import type { CreateIncidentInput, IncidentSession, IncidentSummary, MeshEvent } from '../types.ts';

const API_BASE = import.meta.env.VITE_API_URL ?? '';

function authHeaders(): Record<string, string> {
  const key = import.meta.env.VITE_API_KEY;
  return key ? { authorization: `Bearer ${key}` } : {};
}

function withAccessToken(url: string): string {
  const key = import.meta.env.VITE_API_KEY;
  if (!key) return url;
  const join = url.includes('?') ? '&' : '?';
  return `${url}${join}access_token=${encodeURIComponent(key)}`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...authHeaders(), ...init?.headers },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${body}`);
  }
  return (await response.json()) as T;
}

export const api = {
  listIncidents: () => request<IncidentSummary[]>('/api/incidents'),
  createIncident: (input: CreateIncidentInput) =>
    request<IncidentSummary>('/api/incidents', { method: 'POST', body: JSON.stringify(input) }),
  incidentEvents: (id: string) => request<MeshEvent[]>(`/api/incidents/${id}/events`),
  incidentSession: (id: string) =>
    request<IncidentSession>(`/api/v1/incidents/${encodeURIComponent(id)}/session`),
  evictIncidentSession: (id: string) =>
    request<{ evicted: true; sessionId: string }>(
      `/api/v1/incidents/${encodeURIComponent(id)}/session/evict`,
      { method: 'POST' },
    ),
  mergePullRequest: (id: string) =>
    request<{ merged: boolean; sha: string; message: string; number: number; url: string }>(
      `/api/incidents/${id}/merge-pr`,
      { method: 'POST' },
    ),
  createAutomation: (input: AutomationRequest) =>
    request<AutomationAccepted>('/api/automations', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getAutomation: (jobId: string) => request<AutomationJob>(`/api/automations/${jobId}`),
  createRepair: (input: RepairRequest) =>
    request<{ jobId: string; status: 'running' }>('/api/repair', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getRepair: (jobId: string) => request<RepairJob>(`/api/repair/${jobId}`),
  audit: (tenantId: string, query: AuditQuery = {}) => {
    const params = new URLSearchParams();
    if (query.incidentId) params.set('incidentId', query.incidentId);
    if (query.fromTimestamp) params.set('fromTimestamp', query.fromTimestamp);
    if (query.toTimestamp) params.set('toTimestamp', query.toTimestamp);
    if (query.limit) params.set('limit', String(query.limit));
    const suffix = params.toString() ? `?${params}` : '';
    return request<AuditPage>(`/api/v1/audit/${encodeURIComponent(tenantId)}${suffix}`);
  },
  fleetSummary: (tenantId?: string) => {
    const params = new URLSearchParams();
    if (tenantId) params.set('tenantId', tenantId);
    const suffix = params.toString() ? `?${params}` : '';
    return request<FleetSummary>(`/api/v1/telemetry/summary${suffix}`);
  },
};

export interface AuditQuery {
  incidentId?: string;
  fromTimestamp?: string;
  toTimestamp?: string;
  limit?: number;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  tenantId: string;
  incidentId: string;
  actor: 'agent' | 'worker' | 'user';
  action: string;
  metadataHash: string;
  metadata?: unknown;
}

export interface AuditPage {
  tenantId: string;
  events: AuditEntry[];
  count: number;
  /** Same rows as `events`, kept for the previous response field. */
  entries?: AuditEntry[];
}

export interface FleetSummary {
  backend: 'docker' | 'cloud' | 'mock';
  quota: {
    tenantId: string | null;
    maxConcurrentIncidents: number;
    maxModelCallsPerMinute: number;
    activeIncidents: number | null;
  };
  tokens: { prompt: number; completion: number; total: number };
  healing: {
    resolved: number;
    exhausted: number;
    failed: number;
    successRate: number | null;
  };
}

export interface AutomationRequest {
  task: string;
  files?: { path: string; content: string }[];
  timeoutMs?: number;
}

export interface AutomationAccepted {
  jobId: string;
  status: 'running';
  module: 'sandbox-command';
}

export interface AutomationStepResult {
  argv: string[];
  rationale: string;
  skipped: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  oomKilled: boolean;
}

export interface AutomationJob {
  jobId: string;
  module: 'sandbox-command';
  status: 'running' | 'completed' | 'failed' | 'rejected';
  task: string;
  createdAt: string;
  updatedAt: string;
  summary: string | null;
  steps: AutomationStepResult[];
  error?: string;
}

export function repairStreamUrl(jobId: string): string {
  return withAccessToken(`${API_BASE}/api/repair/${jobId}/stream`);
}

export function eventStreamUrl(streamId?: string, lastEventId?: string): string {
  const base = import.meta.env.VITE_WS_URL
    ? import.meta.env.VITE_WS_URL
    : `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`;
  const url = new URL(base, window.location.href);
  if (streamId) url.searchParams.set('streamId', streamId);
  if (lastEventId) url.searchParams.set('lastEventId', lastEventId);
  const key = import.meta.env.VITE_API_KEY;
  if (key) url.searchParams.set('access_token', key);
  return url.toString();
}
