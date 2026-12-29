import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../config/env.js';
import { SandboxService } from '../sandbox.service.js';
import { SANDBOX_ENGINE_IMAGE } from '../types.js';
import { normalizeDockerPath, validSandboxCreate } from './evaluate.js';
import { defaultEngineSocket } from './endpoint.js';
import { startDockerPolicyProxy, type DockerPolicyProxy } from './proxy.js';

const required = process.env.SANDBOX_ENGINE_INTEGRATION === '1';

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

function listenPath(): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agentmesh-policy-live-${process.pid}-${randomUUID()}`;
  }
  return join(tmpdir(), `agentmesh-policy-live-${process.pid}-${randomUUID()}.sock`);
}

describe.skipIf(!required && !engineReady)('docker socket policy against the engine', () => {
  let proxy: DockerPolicyProxy;
  let upstream: string;
  const names: string[] = [];

  beforeAll(async () => {
    if (!engineReady) {
      throw new Error(
        `Sandbox engine image ${SANDBOX_ENGINE_IMAGE} is not available. Start Docker and run npm run sandbox:engine:build.`,
      );
    }
    upstream = env.DOCKER_SOCKET_PATH ?? defaultEngineSocket();
    proxy = await startDockerPolicyProxy({
      listenPath: listenPath(),
      upstreamPath: upstream,
      workspaceRoot: tmpdir(),
    });
  }, 30_000);

  afterAll(async () => {
    await proxy?.close();
    const raw = new Docker({ socketPath: upstream });
    await Promise.all(
      names.map((name) =>
        raw
          .getContainer(name)
          .remove({ force: true })
          .catch(() => undefined),
      ),
    );
  });

  it('runs executeJob through the policy and rejects privileged and root mounts', async () => {
    const client = new Docker({ socketPath: proxy.socketPath });
    const service = new SandboxService({
      docker: client,
      image: SANDBOX_ENGINE_IMAGE,
      timeoutMs: 30_000,
    });
    const result = await service.executeJob({
      command: ['node', '-e', 'process.stdout.write("policy-ok")'],
      files: [{ path: 'ok.txt', content: 'ok' }],
      timeoutMs: 30_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('policy-ok');
    expect(result.timedOut).toBe(false);

    const source = normalizeDockerPath(join(tmpdir(), `agentmesh-sandbox-${randomUUID()}`));
    const privileged = `agentmesh-${randomUUID()}`;
    const rooted = `agentmesh-${randomUUID()}`;
    const runtime = `agentmesh-${randomUUID()}`;
    const unlocked = `agentmesh-${randomUUID()}`;
    names.push(privileged, rooted, runtime, unlocked);
    const bodyFor = (name: string) =>
      validSandboxCreate({ workspaceSource: source, name }) as Docker.ContainerCreateOptions & {
        HostConfig: Record<string, unknown>;
      };
    const privilegedBody = bodyFor(privileged);
    privilegedBody.HostConfig.Privileged = true;
    const rootedBody = bodyFor(rooted);
    rootedBody.HostConfig.Binds = ['/:/workspace:rw'];
    const runtimeBody = bodyFor(runtime);
    runtimeBody.HostConfig.Runtime = 'runsc';
    const unlockedBody = bodyFor(unlocked);
    delete unlockedBody.HostConfig.ReadonlyRootfs;
    await expect(client.createContainer(privilegedBody)).rejects.toThrow(
      /Privileged containers are not allowed/,
    );
    await expect(client.createContainer(rootedBody)).rejects.toThrow(
      /Host mounts must stay inside the sandbox workspace/,
    );
    await expect(client.createContainer(runtimeBody)).rejects.toThrow(
      /HostConfig field is not allowed: Runtime/,
    );
    await expect(client.createContainer(unlockedBody)).rejects.toThrow(
      /HostConfig field is required: ReadonlyRootfs/,
    );
    await expect(client.listContainers()).rejects.toThrow(/not allowed/);

    const raw = new Docker({ socketPath: upstream });
    const left = await raw.listContainers({
      all: true,
      filters: { name: [privileged, rooted, runtime, unlocked] },
    });
    expect(left).toEqual([]);
  }, 90_000);
});
