import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { onShutdown } from '../../lib/shutdown.js';
import { defaultEngineSocket, policySocketPath } from './endpoint.js';
import { startDockerPolicyProxy } from './proxy.js';

const listenPath = policySocketPath();
const upstreamPath = process.env.DOCKER_ENGINE_SOCKET || defaultEngineSocket();
const workspaceRoot = env.SANDBOX_WORKSPACE_ROOT || process.env.SANDBOX_WORKSPACE_ROOT || tmpdir();
const proxy = await startDockerPolicyProxy({
  listenPath,
  upstreamPath,
  workspaceRoot,
  image: env.SANDBOX_ENGINE_IMAGE,
  reapOrphanedSessions: process.env.DOCKER_POLICY_LOCAL === '1',
});

if (process.env.DOCKER_POLICY_READY_FILE) {
  await writeFile(process.env.DOCKER_POLICY_READY_FILE, listenPath);
}

logger.info(
  { listenPath, workspaceRoot },
  'Docker socket policy is enforcing the sandbox container contract',
);

onShutdown(async () => {
  await proxy.close();
});
