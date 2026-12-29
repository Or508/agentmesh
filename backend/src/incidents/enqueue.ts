import type { Incident, IncidentPayload } from '../domain/incident.js';
import type { EventBus } from '../events/eventBus.js';
import type { TenantRateLimiter } from '../ratelimit/limiter.js';
import { resolveTenantId } from '../ratelimit/tenant.js';
import type { IncidentStore } from './incidentStore.js';
import { incidentJobData, type IncidentQueue } from '../queue/incidentQueue.js';

export async function enqueueIncident(
  deps: {
    incidentStore: Pick<IncidentStore, 'create'>;
    eventBus: Pick<EventBus, 'publish'>;
    incidentQueue: Pick<IncidentQueue, 'add'>;
    tenants?: Pick<TenantRateLimiter, 'ingestionDelay'>;
  },
  payload: IncidentPayload,
): Promise<Incident> {
  const incident = await deps.incidentStore.create(payload);
  await deps.eventBus.publish({
    type: 'incident.created',
    incidentId: incident.id,
    title: incident.title,
  });
  const metadataTenant = payload.metadata?.tenantId;
  const delay = deps.tenants
    ? await deps.tenants.ingestionDelay(
        resolveTenantId({
          tenantId: typeof metadataTenant === 'string' ? metadataTenant : undefined,
          repoUrl: payload.repository?.url,
        }),
      )
    : 0;
  await deps.incidentQueue.add('resolve-incident', incidentJobData(incident), {
    jobId: incident.id,
    ...(delay > 0 ? { delay } : {}),
  });
  return incident;
}
