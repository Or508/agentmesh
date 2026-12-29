import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/errors.js';
import { resolveTenantId } from '../ratelimit/tenant.js';
import type { AuditLogService, AuditRecord } from './service.js';

const tenantSchema = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);

const optionalTimestamp = z
  .string()
  .optional()
  .transform((value) => (value ? value : undefined))
  .refine((value) => value === undefined || !Number.isNaN(Date.parse(value)), 'Invalid timestamp');

const querySchema = z.object({
  incidentId: z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined))
    .pipe(z.string().min(1).max(200).optional()),
  fromTimestamp: optionalTimestamp,
  toTimestamp: optionalTimestamp,
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** `GET /api/v1/audit/:tenantId` for the operator explorer. */
export function auditRouter(audit?: AuditLogService): Router {
  const router = Router();

  router.get('/v1/audit/:tenantId', async (req, res) => {
    if (!audit) throw new HttpError(503, 'Audit log is not configured');
    const tenantId = tenantSchema.parse(req.params.tenantId);
    const query = querySchema.parse(req.query);
    const events: AuditRecord[] = await audit.query(resolveTenantId({ tenantId }), {
      limit: query.limit,
      ...(query.incidentId ? { incidentId: query.incidentId } : {}),
      ...(query.fromTimestamp ? { from: query.fromTimestamp } : {}),
      ...(query.toTimestamp ? { to: query.toTimestamp } : {}),
    });
    res.json({
      tenantId: resolveTenantId({ tenantId }),
      events,
      count: events.length,
      entries: events,
    });
  });

  return router;
}
