import { onShutdown } from './lib/shutdown.js';
import { startIncidentWorker } from './queue/incidentWorker.js';
import { createServices } from './services.js';

const services = createServices();
const worker = startIncidentWorker(services);

onShutdown(async () => {
  await worker.close();
  await services.close();
});
