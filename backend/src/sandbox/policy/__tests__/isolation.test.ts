import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { transitionHealingLoop } from '../../../domain/healing/transition.js';
import { createHealingCursor } from '../../../domain/healing/types.js';
import { InfraFailureError } from '../../../lib/errors.js';
import { SandboxService } from '../../sandbox.service.js';
import { sandboxInfraFault } from '../../infraFault.js';
import {
  BLOCKED_SYSCALLS,
  CONTAINER_OOM_KILLED,
  SANDBOX_MEMORY_BYTES,
  SANDBOX_NANO_CPUS,
  SANDBOX_NO_NEW_PRIVILEGES,
  SANDBOX_PIDS_LIMIT,
  SANDBOX_SECCOMP_PROFILE,
  SANDBOX_TMPFS,
  containerOomFailure,
  seccompAllows,
} from '../isolation.js';
import { evaluateDockerRequest, normalizeDockerPath, validSandboxCreate } from '../evaluate.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('container isolation profile', () => {
  it('inspects a created container as non-root, read-only, and capability-free', async () => {
    const created: Docker.ContainerCreateOptions[] = [];
    const docker = fakeDocker(created, { statusCode: 0, oomKilled: false });
    const service = new SandboxService({ docker, stopGraceMs: 0 });

    const result = await service.executeJob({ command: ['node', '-e', 'process.exit(0)'] });

    const config = created[0];
    expect(result.exitCode).toBe(0);
    expect(config?.User).toBe('10001:10001');
    expect(config?.NetworkDisabled).toBe(true);
    expect(config?.HostConfig).toMatchObject({
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      CapAdd: [],
      Privileged: false,
      PidsLimit: SANDBOX_PIDS_LIMIT,
      Memory: SANDBOX_MEMORY_BYTES,
      NanoCpus: SANDBOX_NANO_CPUS,
      Tmpfs: SANDBOX_TMPFS,
    });
    expect(config?.HostConfig?.SecurityOpt?.[0]).toBe(SANDBOX_NO_NEW_PRIVILEGES);
    // The Engine API rejects a file path here.
    const seccomp = config?.HostConfig?.SecurityOpt?.[1] ?? '';
    expect(JSON.parse(seccomp.replace(/^seccomp=/, ''))).toEqual(SANDBOX_SECCOMP_PROFILE);
    const binds = config?.HostConfig?.Binds ?? [];
    expect(binds).toHaveLength(1);
    expect(binds.join(' ').toLowerCase()).not.toContain('docker.sock');
    expect(binds[0]).toContain(':/workspace:rw');
  });

  it('refuses a Docker socket mount and a networked container', () => {
    const root = tmpdir();
    const workspace = normalizeDockerPath(join(root, 'agentmesh-sandbox-job'));
    const policy = { workspaceRoot: root };
    const socket = evaluateDockerRequest(
      'POST',
      '/containers/create',
      Buffer.from(
        JSON.stringify(
          validSandboxCreate({
            workspaceSource: '/var/run/docker.sock',
          }),
        ),
      ),
      policy,
    );
    expect(socket.ok).toBe(false);
    expect(socket.reason).toBe('Docker socket must not be mounted into the sandbox');

    const create = (host: Record<string, unknown>) => {
      const body = validSandboxCreate({ workspaceSource: workspace });
      return Buffer.from(
        JSON.stringify({
          ...body,
          HostConfig: { ...(body.HostConfig as Record<string, unknown>), ...host },
        }),
      );
    };
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ NetworkMode: 'bridge' }), policy)
        .reason,
    ).toBe('Host networking is not allowed');
  });

  it('blocks ptrace, bpf, and clone3 in the seccomp profile', () => {
    for (const name of BLOCKED_SYSCALLS) {
      expect(seccompAllows(name), name).toBe(false);
    }
    expect(seccompAllows('read')).toBe(true);
    expect(seccompAllows('clone')).toBe(true);
  });
});

describe('container OOM', () => {
  it('maps exit code 137 to an infrastructure fault the healing loop can absorb', () => {
    const error = containerOomFailure({
      exitCode: 137,
      oomKilled: true,
      timedOut: false,
      aborted: false,
    });
    expect(error).toBeInstanceOf(InfraFailureError);
    expect(error?.message.startsWith(CONTAINER_OOM_KILLED)).toBe(true);
    expect(error?.message).toContain('512MB');

    const signal = sandboxInfraFault(error);
    expect(signal?.type).toBe('infra_fault');

    const cursor = {
      ...createHealingCursor({ maxPatchAttempts: 3, maxModelCalls: 3, maxInfraRetries: 2 }),
      phase: 'verifying' as const,
    };
    const result = transitionHealingLoop(cursor, signal!);
    expect(result.accepted).toBe(true);
    expect(result.terminal).toBe(false);
    expect(result.cursor.phase).toBe('verifying');
    expect(result.cursor.budgets.infraFaults).toBe(1);
    expect(result.cursor.budgets.patchAttempts).toBe(0);
  });

  it('leaves a timeout exit 137 and a normal test failure on the result path', () => {
    expect(
      containerOomFailure({ exitCode: 137, oomKilled: false, timedOut: true, aborted: false }),
    ).toBeUndefined();
    expect(
      containerOomFailure({ exitCode: 1, oomKilled: false, timedOut: false, aborted: false }),
    ).toBeUndefined();
  });

  it('throws CONTAINER_OOM_KILLED from the Docker executor when the kernel kills the guest', async () => {
    const created: Docker.ContainerCreateOptions[] = [];
    const docker = fakeDocker(created, { statusCode: 137, oomKilled: true });
    const service = new SandboxService({ docker, stopGraceMs: 0 });

    await expect(
      service.executeJob({ command: ['node', '-e', 'process.exit(137)'] }),
    ).rejects.toMatchObject({
      name: 'InfraFailureError',
      message: expect.stringContaining(CONTAINER_OOM_KILLED),
    });
  });
});

function fakeDocker(
  created: Docker.ContainerCreateOptions[],
  outcome: { statusCode: number; oomKilled: boolean },
): Docker {
  let resolveWait: (value: { StatusCode: number }) => void = () => undefined;
  const wait = new Promise<{ StatusCode: number }>((resolve) => {
    resolveWait = resolve;
  });
  const container = {
    id: 'abc123deadbeef',
    async logs() {
      const stream = new EventEmitter();
      setTimeout(() => stream.emit('end'), 0);
      return stream;
    },
    async start() {
      setTimeout(() => resolveWait({ StatusCode: outcome.statusCode }), 0);
    },
    wait: () => wait,
    async inspect() {
      return { State: { Running: false, OOMKilled: outcome.oomKilled } };
    },
    async remove() {},
  };
  return {
    modem: { demuxStream() {} },
    async createContainer(options: Docker.ContainerCreateOptions) {
      created.push(options);
      return container;
    },
    async listContainers() {
      return [];
    },
  } as unknown as Docker;
}
