import { Router } from 'express';
import type { SandboxBackend } from '../sandbox/factory.js';
import {
  evaluateLiveness,
  evaluateReadiness,
  probeDisk,
  probeRedis,
  probeSandbox,
  sampleLiveness,
  type LivenessSample,
  type LivenessThresholds,
} from './probes.js';

export interface HealthRouteDeps {
  redis: { ping(): Promise<string> };
  executor: { ping(): Promise<boolean> };
  backend: SandboxBackend;
  thresholds?: LivenessThresholds;
  sample?: () => Promise<LivenessSample>;
  disk?: () => Promise<{ ok: boolean; detail?: string }>;
}

/** `GET /healthz` liveness and `GET /readyz` readiness for orchestrators. */
export function healthProbeRouter(deps: HealthRouteDeps): Router {
  const router = Router();

  router.get('/healthz', async (_req, res) => {
    const sample = await (deps.sample ?? sampleLiveness)();
    const report = evaluateLiveness(sample, deps.thresholds);
    res.status(report.statusCode).json(report.body);
  });

  router.get('/readyz', async (_req, res) => {
    const [redis, sandbox, disk] = await Promise.all([
      probeRedis(deps.redis),
      probeSandbox(deps.executor),
      (deps.disk ?? probeDisk)(),
    ]);
    const report = evaluateReadiness({
      redisOk: redis.ok,
      ...(redis.detail ? { redisDetail: redis.detail } : {}),
      sandboxOk: sandbox.ok,
      ...(sandbox.detail ? { sandboxDetail: sandbox.detail } : {}),
      diskOk: disk.ok,
      ...(disk.detail ? { diskDetail: disk.detail } : {}),
      backend: deps.backend,
    });
    res.status(report.statusCode).json(report.body);
  });

  return router;
}
