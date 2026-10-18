import { useCallback, useEffect, useMemo, useState } from 'react';
import { AgentPipeline } from './components/AgentPipeline.tsx';
import { EventFeed } from './components/EventFeed.tsx';
import { Header } from './components/Header.tsx';
import { IncidentForm } from './components/IncidentForm.tsx';
import { IncidentList } from './components/IncidentList.tsx';
import { Panel } from './components/Panel.tsx';
import { PatchPanel } from './components/PatchPanel.tsx';
import { useEventStream } from './hooks/useEventStream.ts';
import { api } from './lib/api.ts';
import { deriveResolution } from './lib/resolution.ts';
import type { IncidentSummary, MeshEvent } from './types.ts';

export function App() {
  const { events: liveEvents, connection } = useEventStream();
  const [incidents, setIncidents] = useState<IncidentSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [history, setHistory] = useState<MeshEvent[]>([]);

  const refreshIncidents = useCallback(() => {
    api.listIncidents().then(setIncidents).catch(console.error);
  }, []);

  useEffect(refreshIncidents, [refreshIncidents]);

  const lastEvent = liveEvents.at(-1);
  useEffect(() => {
    if (lastEvent?.type === 'incident.created' || lastEvent?.type === 'incident.status') {
      refreshIncidents();
    }
  }, [lastEvent, refreshIncidents]);

  useEffect(() => {
    if (!selectedId) return;
    api.incidentEvents(selectedId).then(setHistory).catch(console.error);
  }, [selectedId]);

  const selectedEvents = useMemo(() => {
    if (!selectedId) return [];
    const seen = new Set(history.map((event) => event.id));
    const live = liveEvents.filter((e) => e.incidentId === selectedId && !seen.has(e.id));
    return [...history, ...live];
  }, [history, liveEvents, selectedId]);

  const resolution = useMemo(() => deriveResolution(selectedEvents), [selectedEvents]);
  const selected = incidents.find((incident) => incident.id === selectedId);

  return (
    <div className="flex h-screen flex-col">
      <Header connection={connection} />
      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col gap-4">
          <Panel title="New incident">
            <IncidentForm
              onCreated={(incident) => {
                setSelectedId(incident.id);
                refreshIncidents();
              }}
            />
          </Panel>
          <Panel title="Incidents" className="flex-1">
            <IncidentList incidents={incidents} selectedId={selectedId} onSelect={setSelectedId} />
          </Panel>
        </div>

        <div className="flex min-h-0 flex-col gap-4">
          <Panel title={selected ? `Agent pipeline · ${selected.title}` : 'Agent pipeline'}>
            {selected ? (
              <AgentPipeline events={selectedEvents} maxPatchRetries={resolution.maxPatchRetries} />
            ) : (
              <p className="text-sm text-slate-500">Select an incident to inspect its agents.</p>
            )}
          </Panel>
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <Panel title="Event stream · sandbox logs" className="min-h-64">
              <EventFeed events={selectedId ? selectedEvents : liveEvents} />
            </Panel>
            <Panel title="Generated patch · verification" className="min-h-64">
              {selected ? (
                <PatchPanel view={resolution} />
              ) : (
                <p className="text-sm text-slate-500">Select an incident to see its patch.</p>
              )}
            </Panel>
          </div>
        </div>
      </main>
    </div>
  );
}
