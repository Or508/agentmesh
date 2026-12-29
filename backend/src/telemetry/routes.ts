import { Router } from 'express';
import { renderMetrics } from './metrics/instruments.js';

/** Prometheus text exposition. Unauthenticated, like the health probes. */
export function metricsRouter(): Router {
  const router = Router();
  router.get('/metrics', (_req, res) => {
    res.set('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(renderMetrics());
  });
  return router;
}
