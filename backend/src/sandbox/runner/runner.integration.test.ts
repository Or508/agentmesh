import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SANDBOX_ENGINE_IMAGE } from '../types.js';

const required = process.env.SANDBOX_ENGINE_INTEGRATION === '1';
const require = createRequire(import.meta.url);
const tsxCli = join(dirname(require.resolve('tsx/package.json')), 'dist', 'cli.mjs');
const backendRoot = fileURLToPath(new URL('../../../', import.meta.url));
const runnerEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const clientEntry = fileURLToPath(new URL('./executeOnce.ts', import.meta.url));

function probeEngine(): boolean {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'ignore',
      timeout: 20_000,
    });
    execFileSync('docker', ['image', 'inspect', SANDBOX_ENGINE_IMAGE], {
      stdio: 'ignore',
      timeout: 20_000,
    });
    return true;
  } catch {
    return false;
  }
}

const engineReady = probeEngine();

describe.skipIf(!required && !engineReady)('sandbox runner daemon', () => {
  let tlsDir = '';
  let clientDir = '';
  let runner: ChildProcess | undefined;
  let runnerLog = '';

  beforeAll(async () => {
    if (!engineReady) {
      throw new Error(
        `Sandbox engine image ${SANDBOX_ENGINE_IMAGE} is not available. Start Docker and run npm run sandbox:engine:build.`,
      );
    }
    tlsDir = await mkdtemp(join(tmpdir(), 'agentmesh-tls-'));
    clientDir = await mkdtemp(join(tmpdir(), 'agentmesh-client-'));
    runner = spawn(process.execPath, [tsxCli, runnerEntry], {
      cwd: backendRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        SANDBOX_RUNNER: '1',
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        SANDBOX_TLS_DIR: tlsDir,
        SANDBOX_CLIENT_DIR: clientDir,
        SANDBOX_RUNNER_LISTEN: '127.0.0.1:0',
      },
    });
    runner.stdout?.on('data', (chunk: Buffer) => {
      runnerLog += chunk.toString('utf8');
    });
    runner.stderr?.on('data', (chunk: Buffer) => {
      runnerLog += chunk.toString('utf8');
    });
  }, 30_000);

  afterAll(async () => {
    const child = runner;
    if (child && child.exitCode === null) {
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
    if (tlsDir) await rm(tlsDir, { recursive: true, force: true });
    if (clientDir) await rm(clientDir, { recursive: true, force: true });
  });

  it('executes a job while the caller has no usable Docker daemon', async () => {
    const url = await waitForEndpoint(clientDir);
    const client = spawn(process.execPath, [tsxCli, clientEntry], {
      cwd: backendRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        SANDBOX_RUNNER_URL: url,
        SANDBOX_RUNNER_CA_FILE: join(clientDir, 'ca.crt'),
        SANDBOX_RUNNER_CERT_FILE: join(clientDir, 'client.crt'),
        SANDBOX_RUNNER_KEY_FILE: join(clientDir, 'client.key'),
        DOCKER_HOST: 'tcp://127.0.0.1:1',
        DOCKER_SOCKET_PATH: '\\\\.\\pipe\\agentmesh-no-docker',
      },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    client.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    client.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    const code = await new Promise<number>((resolve, reject) => {
      client.once('error', reject);
      client.once('exit', (status) => resolve(status ?? 1));
    });
    if (code !== 0) {
      throw new Error(
        `client exited ${code}\n${Buffer.concat(stderr).toString('utf8')}\nrunner:\n${runnerLog}`,
      );
    }
    const body = JSON.parse(Buffer.concat(stdout).toString('utf8')) as {
      exitCode: number;
      timedOut: boolean;
      aborted: boolean;
    };
    expect(body).toMatchObject({ exitCode: 0, timedOut: false, aborted: false });
  }, 90_000);
});

async function waitForEndpoint(directory: string): Promise<string> {
  const deadline = Date.now() + 40_000;
  let lastError = 'endpoint was not written';
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await readFile(join(directory, 'endpoint.json'), 'utf8')) as {
        url?: string;
      };
      if (parsed.url) return parsed.url;
    } catch (err) {
      lastError = err instanceof Error ? err.message : lastError;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(lastError);
}
