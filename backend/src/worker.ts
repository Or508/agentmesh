import { env } from './config/env.js';
import { cursorDrain, sandboxTracker } from './lifecycle/registry.js';
import { gracefulShutdown } from './lifecycle/shutdown.js';
import { onShutdown } from './lib/shutdown.js';
import { startIncidentDlqConsumer } from './queue/dlq/dlqWorker.js';
import { startIncidentWorker } from './queue/incidentWorker.js';
import { startRepairWorker } from './queue/repairWorker.js';
import { createServices } from './services.js';

const services = await createServices();
const incidentWorker = startIncidentWorker(services);
const repairWorker = startRepairWorker(services);
const incidentDlqWorker = startIncidentDlqConsumer();

onShutdown(async () => {
  await gracefulShutdown({
    workers: [incidentWorker, repairWorker, incidentDlqWorker],
    sandboxes: sandboxTracker.snapshot(),
    persistCursors: () => cursorDrain.persistAll(),
    graceMs: env.SHUTDOWN_GRACE_MS,
  });
  await services.close();
});
