import { Router } from 'express';
import { enqueueIncident } from '../../incidents/enqueue.js';
import type { Services } from '../../services.js';
import { normalizeWebhook, WebhookPayloadError } from '../webhooks/normalize.js';
import { HttpError } from '../errors.js';

export function webhookRouter(
  services: Pick<Services, 'incidentStore' | 'incidentQueue' | 'eventBus'>,
): Router {
  const router = Router();

  router.post('/webhook', async (req, res) => {
    let payload;
    try {
      payload = normalizeWebhook(req.body);
    } catch (err) {
      if (err instanceof WebhookPayloadError) throw new HttpError(400, err.message);
      throw err;
    }

    const incident = await enqueueIncident(services, payload);
    res.status(202).location(`/api/incidents/${incident.id}`).json({
      incidentId: incident.id,
      status: incident.status,
    });
  });

  return router;
}
