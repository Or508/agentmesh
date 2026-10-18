import { Router } from 'express';
import type { Services } from '../../services.js';

export function healthRouter({ redis, sandbox }: Services): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });

  router.get('/ready', async (_req, res) => {
    const [redisOk, dockerOk] = await Promise.all([
      redis
        .ping()
        .then((reply) => reply === 'PONG')
        .catch(() => false),
      sandbox.ping(),
    ]);

    res.status(redisOk ? 200 : 503).json({
      status: redisOk ? (dockerOk ? 'ready' : 'degraded') : 'unavailable',
      checks: { redis: redisOk, docker: dockerOk },
    });
  });

  return router;
}
