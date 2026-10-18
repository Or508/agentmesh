import { Router } from 'express';
import { z } from 'zod';
import { incidentPayloadSchema } from '../../domain/incident.js';
import type { Services } from '../../services.js';
import { HttpError } from '../errors.js';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function incidentsRouter({ incidentStore, incidentQueue, eventBus }: Services): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const payload = incidentPayloadSchema.parse(req.body);
    const incident = await incidentStore.create(payload);

    await eventBus.publish({
      type: 'incident.created',
      incidentId: incident.id,
      title: incident.title,
    });
    await incidentQueue.add(
      'resolve-incident',
      { incidentId: incident.id, payload },
      {
        jobId: incident.id,
      },
    );

    res.status(202).location(`/api/incidents/${incident.id}`).json(incident);
  });

  router.get('/', async (req, res) => {
    const { limit } = listQuerySchema.parse(req.query);
    res.json(await incidentStore.list(limit));
  });

  router.get('/:id', async (req, res) => {
    const incident = await incidentStore.get(req.params.id);
    if (!incident) throw new HttpError(404, 'Incident not found');
    res.json(incident);
  });

  router.get('/:id/events', async (req, res) => {
    res.json(await eventBus.history(req.params.id));
  });

  return router;
}
