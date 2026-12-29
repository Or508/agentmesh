import type { IncomingMessage, ServerResponse } from 'node:http';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { repairRouter } from '../api/routes/repair.routes.js';
import { automationRouter } from '../automation/routes.js';
import { controlPlaneGuard, resolveControlPlane, type AuthOverride } from '../auth/guard.js';
import { env } from '../config/env.js';
import { auditRouter } from '../audit/routes.js';
import { healthProbeRouter } from '../health/routes.js';
import { metricsRouter } from '../telemetry/routes.js';
import { telemetryRouter } from '../telemetry/summaryRoute.js';
import { logger } from '../lib/logger.js';
import type { Services } from '../services.js';
import { errorHandler, notFoundHandler } from './errors.js';
import { healthRouter } from './routes/health.js';
import { incidentSessionRouter, incidentsRouter } from './routes/incidents.js';
import { webhookRouter } from './routes/webhook.js';

export function createApp(services: Services, auth?: AuthOverride): Express {
  const plane = resolveControlPlane(services.redis, auth);
  const app = express();
  app.locals.controlPlane = plane;

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  if (!plane.enforceKeys && env.NODE_ENV === 'development') {
    logger.warn('API_KEYS is unset; control-plane authentication is disabled');
  }

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN.split(',').map((origin) => origin.trim()) }));
  // Repair workspaces are larger than incident payloads. This parser runs first and
  // marks the body consumed so the default 2mb parser skips /api/repair.
  app.use('/api/repair', express.json({ limit: '16mb' }));
  app.use('/api/automations', express.json({ limit: '16mb' }));
  app.use('/api/v1/incidents/webhook', express.json({ limit: '2mb', verify: captureRawBody }));
  app.use(express.json({ limit: '2mb' }));
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) =>
          (req.url?.startsWith('/health') ?? false) ||
          (req.url?.startsWith('/readyz') ?? false) ||
          (req.url?.startsWith('/metrics') ?? false),
      },
    }),
  );

  app.use('/health', healthRouter(services));
  app.use(metricsRouter());
  app.use(
    healthProbeRouter({
      redis: services.redis,
      executor: services.executor,
      backend: env.SANDBOX_BACKEND,
      thresholds: {
        maxEventLoopLagMs: env.HEALTH_MAX_EVENT_LOOP_LAG_MS,
        maxRssBytes: env.HEALTH_MAX_RSS_MB * 1024 * 1024,
      },
    }),
  );
  app.use('/api', controlPlaneGuard(plane));
  app.use('/api', auditRouter(services.audit));
  app.use('/api', telemetryRouter({ backend: env.SANDBOX_BACKEND, tenants: services.tenants }));
  app.use('/api/incidents', incidentsRouter(services));
  app.use('/api/v1/incidents', webhookRouter(services));
  app.use('/api/v1/incidents', incidentSessionRouter(services));
  app.use('/api/repair', repairRouter(services.repair, services.repairOrchestrator));
  app.use('/api/automations', automationRouter(services.automation));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

function captureRawBody(req: IncomingMessage, _res: ServerResponse, buf: Buffer): void {
  (req as IncomingMessage & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
}
