import { createServer } from 'node:http';
import { env } from './config/env.js';
import { createApp } from './http/app.js';
import { logger } from './lib/logger.js';
import { onShutdown } from './lib/shutdown.js';
import { startIncidentWorker } from './queue/incidentWorker.js';
import { createServices } from './services.js';
import { attachEventStream } from './ws/eventStreamServer.js';

const services = createServices();
const server = createServer(createApp(services));
const eventStream = await attachEventStream(server, services.eventBus);
const worker = env.RUN_WORKERS ? startIncidentWorker(services) : null;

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
  await worker?.close();
  await services.close();
});
