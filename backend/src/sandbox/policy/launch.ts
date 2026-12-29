import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../../config/env.js';
import { defaultEngineSocket, policySocketPath } from './endpoint.js';

export interface RunningPolicy {
  socketPath: string;
  close(): Promise<void>;
}

/**
 * Uses an external policy socket when Compose provides one.
 * Otherwise starts the policy process, which is the only process given the engine socket.
 */
export async function ensureDockerPolicy(): Promise<RunningPolicy> {
  if (env.DOCKER_POLICY_SOCKET) {
    return { socketPath: env.DOCKER_POLICY_SOCKET, async close() {} };
  }

  const readyDir = await mkdtemp(join(tmpdir(), 'agentmesh-policy-'));
  const readyFile = join(readyDir, 'ready');
  const socketPath = policySocketPath();
  const engineSocket = env.DOCKER_SOCKET_PATH ?? defaultEngineSocket();
  const child = spawn(process.execPath, policyArgs(), {
    windowsHide: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      SANDBOX_RUNNER: '1',
      DOCKER_ENGINE_SOCKET: engineSocket,
      DOCKER_POLICY_SOCKET: socketPath,
      DOCKER_POLICY_READY_FILE: readyFile,
      DOCKER_POLICY_LOCAL: '1',
      SANDBOX_WORKSPACE_ROOT: env.SANDBOX_WORKSPACE_ROOT ?? tmpdir(),
    },
  });

  try {
    await waitReady(child, readyFile);
  } catch (err) {
    child.kill('SIGTERM');
    await rm(readyDir, { recursive: true, force: true });
    throw err;
  }

  return {
    socketPath,
    async close() {
      await stopChild(child);
      await rm(readyDir, { recursive: true, force: true });
    },
  };
}

function policyArgs(): string[] {
  if (import.meta.url.endsWith('.ts')) {
    const source = fileURLToPath(new URL('./run.ts', import.meta.url));
    const require = createRequire(import.meta.url);
    const tsx = join(dirname(require.resolve('tsx/package.json')), 'dist', 'cli.mjs');
    return [tsx, source];
  }
  return [fileURLToPath(new URL('./run.js', import.meta.url))];
}

async function waitReady(child: ChildProcess, readyFile: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Docker policy process exited with ${child.exitCode}`);
    }
    try {
      const written = await readFile(readyFile, 'utf8');
      if (written.length > 0) return;
    } catch {
      // The process writes the file after the socket is listening.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Docker policy process did not become ready');
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
