import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { incidentPayloadSchema } from '../../domain/incident.js';
import {
  createOctokitMerger,
  mergeIncidentPullRequest,
  type MergeIncidentDeps,
} from '../../github/merge.js';
import { enqueueIncident } from '../../incidents/enqueue.js';
import type { Services } from '../../services.js';
import { HttpError } from '../errors.js';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Session inspection and operator eviction for one incident. */
export function incidentSessionRouter({ pool }: Pick<Services, 'pool'>): Router {
  const router = Router();

  router.get('/:id/session', (req, res) => {
    const id = req.params.id;
    if (!id || !pool) {
      res.json({ active: false });
      return;
    }
    res.json(pool.inspectSession(id) ?? { active: false });
  });

  router.post('/:id/session/evict', async (req, res) => {
    const id = req.params.id;
    if (!id || !pool) {
      res.status(404).json({ evicted: false, message: 'No active session' });
      return;
    }
    const evicted = await pool.evictSession(id);
    if (!evicted) {
      res.status(404).json({ evicted: false, message: 'No active session' });
      return;
    }
    res.json({ evicted: true, sessionId: evicted.sessionId });
  });

  return router;
}

export function incidentsRouter(
  { incidentStore, incidentQueue, eventBus }: Services,
  merge: Pick<MergeIncidentDeps, 'token' | 'configuredRepo' | 'mergePullRequest'> = {
    token: env.GITHUB_TOKEN,
    configuredRepo: env.GITHUB_REPOSITORY,
    mergePullRequest: env.GITHUB_TOKEN
      ? createOctokitMerger(env.GITHUB_TOKEN)
      : async () => {
          throw new HttpError(409, 'GITHUB_TOKEN is not configured');
        },
  },
): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const payload = incidentPayloadSchema.parse(req.body);
    const incident = await enqueueIncident({ incidentStore, incidentQueue, eventBus }, payload);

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

  router.post('/:id/merge-pr', async (req, res) => {
    const id = req.params.id;
    if (!id) throw new HttpError(404, 'Incident not found');
    const result = await mergeIncidentPullRequest(
      {
        incidentStore,
        eventBus,
        token: merge.token,
        configuredRepo: merge.configuredRepo,
        mergePullRequest: merge.mergePullRequest,
      },
      id,
    );
    res.json(result);
  });

  return router;
}
