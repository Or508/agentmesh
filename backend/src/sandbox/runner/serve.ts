import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Docker from 'dockerode';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { onShutdown } from '../../lib/shutdown.js';
import { ensureDockerPolicy } from '../policy/launch.js';
import { SandboxResourceReaper, reapOrphanedWorkspaces } from '../pool/reaper.js';
import { SandboxService } from '../sandbox.service.js';
import { DockerSessionEngine } from '../session/dockerSession.js';
import { defaultSandboxClientDir, defaultSandboxTlsDir } from './paths.js';
import { startSandboxRunner } from './server.js';
import { loadOrCreateSandboxTls, publishClientCredentials } from './tls.js';

export function parseListen(value: string): { host: string; port: number } {
  const index = value.lastIndexOf(':');
  const host = value.slice(0, index);
  const port = Number(value.slice(index + 1));
  if (!host || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('SANDBOX_RUNNER_LISTEN must be host:port');
  }
  return { host, port };
}

const listen = parseListen(env.SANDBOX_RUNNER_LISTEN);
const tlsDir = env.SANDBOX_TLS_DIR ?? defaultSandboxTlsDir();
const clientDir = env.SANDBOX_CLIENT_DIR ?? defaultSandboxClientDir();
const material = await loadOrCreateSandboxTls(tlsDir);
await publishClientCredentials(clientDir, material);

const policy = await ensureDockerPolicy();
const executor = new SandboxService({
  docker: new Docker({ socketPath: policy.socketPath }),
  image: env.SANDBOX_ENGINE_IMAGE,
  timeoutMs: env.SANDBOX_ENGINE_TIMEOUT_MS,
  memoryMb: env.SANDBOX_MEMORY_MB,
  cpus: env.SANDBOX_CPUS,
});
await executor.sweep();

const sessions = new DockerSessionEngine({
  docker: new Docker({ socketPath: policy.socketPath }),
  image: env.SANDBOX_ENGINE_IMAGE,
  timeoutMs: env.SANDBOX_ENGINE_TIMEOUT_MS,
  memoryMb: env.SANDBOX_MEMORY_MB,
  cpus: env.SANDBOX_CPUS,
});

const reaper = new SandboxResourceReaper(env.SANDBOX_POOL_REAPER_INTERVAL_MS, async () => {
  await executor.sweep(env.SANDBOX_POOL_EXECUTION_TTL_MS);
  await sessions.reapIdle(60 * 60 * 1000);
  await reapOrphanedWorkspaces(env.SANDBOX_POOL_EXECUTION_TTL_MS);
});
reaper.start();

const runner = await startSandboxRunner({
  executor,
  sessions,
  material,
  host: listen.host,
  port: listen.port,
});

const advertisedHost =
  listen.host === '0.0.0.0' || listen.host === '::' ? '127.0.0.1' : listen.host;
await writeFile(
  join(clientDir, 'endpoint.json'),
  JSON.stringify({ url: `https://${advertisedHost}:${runner.port}` }),
  { mode: 0o644 },
);

logger.info(
  { port: runner.port, host: listen.host },
  'Sandbox runner listening through the Docker socket policy',
);

onShutdown(async () => {
  reaper.stop();
  await runner.close();
  await executor.releaseProcess();
  await policy.close();
});
