import type { Incident, IncidentPayload } from '../domain/incident.js';
import type { EventBus } from '../events/eventBus.js';
import type { IncidentStore } from './incidentStore.js';
import type { IncidentQueue } from '../queue/incidentQueue.js';

export async function enqueueIncident(
  deps: {
    incidentStore: Pick<IncidentStore, 'create'>;
    eventBus: Pick<EventBus, 'publish'>;
    incidentQueue: Pick<IncidentQueue, 'add'>;
  },
  payload: IncidentPayload,
): Promise<Incident> {
  const incident = await deps.incidentStore.create(payload);
  await deps.eventBus.publish({
    type: 'incident.created',
    incidentId: incident.id,
    title: incident.title,
  });
  await deps.incidentQueue.add(
    'resolve-incident',
    { incidentId: incident.id, payload },
    {
      jobId: incident.id,
    },
  );
  return incident;
}
