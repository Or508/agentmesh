import { Router } from 'express';
import { z } from 'zod';
import type { TenantRateLimiter } from '../ratelimit/limiter.js';
import type { SandboxBackend } from '../sandbox/factory.js';
import { fleetSummary } from './summary.js';

const querySchema = z.object({
  tenantId: z.preprocess(
    (value) => (value === '' || value === undefined ? undefined : value),
    z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,80}$/)
      .optional(),
  ),
});

/** `GET /api/v1/telemetry/summary` for the operator fleet bar. */
export function telemetryRouter(deps: {
  backend: SandboxBackend;
  tenants?: Pick<TenantRateLimiter, 'activeIncidents' | 'limits'>;
}): Router {
  const router = Router();
  router.get('/v1/telemetry/summary', async (req, res) => {
    const query = querySchema.parse(req.query);
    res.json(
      await fleetSummary({
        backend: deps.backend,
        ...(deps.tenants ? { tenants: deps.tenants } : {}),
        ...(query.tenantId ? { tenantId: query.tenantId } : {}),
      }),
    );
  });
  return router;
}
