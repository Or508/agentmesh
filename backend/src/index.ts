import { createServer } from 'node:http';
import { env } from './config/env.js';
import { createApp } from './http/app.js';
import { logger } from './lib/logger.js';
import { cursorDrain, sandboxTracker } from './lifecycle/registry.js';
import { gracefulShutdown } from './lifecycle/shutdown.js';
import { onShutdown } from './lib/shutdown.js';
import { startIncidentDlqConsumer } from './queue/dlq/dlqWorker.js';
import { startIncidentWorker } from './queue/incidentWorker.js';
import { startRepairWorker } from './queue/repairWorker.js';
import { createServices } from './services.js';
import { attachEventStream } from './ws/eventStreamServer.js';

const services = await createServices();
const app = createApp(services);
const server = createServer(app);
const eventStream = await attachEventStream(server, services.eventBus, app.locals.controlPlane);
const incidentWorker = env.RUN_WORKERS ? startIncidentWorker(services) : null;
const repairWorker = env.RUN_WORKERS ? startRepairWorker(services) : null;
const incidentDlqWorker = env.RUN_WORKERS ? startIncidentDlqConsumer() : null;

server.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, workers: env.RUN_WORKERS, env: env.NODE_ENV },
    `AgentMesh API listening on http://localhost:${env.PORT}`,
  );
});

onShutdown(async () => {
  await eventStream.close();
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  await gracefulShutdown({
    workers: [incidentWorker, repairWorker, incidentDlqWorker].filter(
      (worker): worker is NonNullable<typeof worker> => worker !== null,
    ),
    sandboxes: sandboxTracker.snapshot(),
    persistCursors: () => cursorDrain.persistAll(),
    graceMs: env.SHUTDOWN_GRACE_MS,
  });
  await services.close();
});
