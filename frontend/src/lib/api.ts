import type { CreateIncidentInput, IncidentSummary, MeshEvent } from '../types.ts';

const API_BASE = import.meta.env.VITE_API_URL ?? '';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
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
};

export function eventStreamUrl(): string {
  if (import.meta.env.VITE_WS_URL) return import.meta.env.VITE_WS_URL;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}
