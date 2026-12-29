import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { ConfigurationError } from '../lib/errors.js';
import { SandboxService } from './sandbox.service.js';
import { SandboxJobError } from './types.js';

interface HostConfig {
  NetworkMode?: string;
  ReadonlyRootfs?: boolean;
  Memory?: number;
  MemorySwap?: number;
  NanoCpus?: number;
  CapDrop?: string[];
  CapAdd?: string[];
  Privileged?: boolean;
  SecurityOpt?: string[];
  Tmpfs?: Record<string, string>;
  Binds?: string[];
  PidsLimit?: number;
  Init?: boolean;
  User?: string;
}

interface Created {
  Image?: string;
  User?: string;
  Cmd?: string[];
  Env?: string[];
  WorkingDir?: string;
  NetworkDisabled?: boolean;
  Labels?: Record<string, string>;
  HostConfig?: HostConfig;
}

function hostPathFromBind(bind: string): string {
  const marker = ':/workspace:';
  const source = bind.slice(0, bind.lastIndexOf(marker));
  const drive = /^\/([a-z])\/(.*)$/.exec(source);
  if (process.platform === 'win32' && drive?.[1] && drive[2] !== undefined) {
    return `${drive[1].toUpperCase()}:\\${drive[2].replace(/\//g, '\\')}`;
  }
  return source;
}

function leftovers(before: Set<string>): string[] {
  return readdirSync(tmpdir()).filter(
    (name) => name.startsWith('agentmesh-sandbox-') && !before.has(name),
  );
}

function fakeDocker(behavior: 'exit' | 'hang' | 'missing-image', statusCode = 0, logs = '') {
  const signals: string[] = [];
  const created: Created[] = [];
  let removed: { force?: boolean; v?: boolean } | undefined;
  let removes = 0;
  let running = true;
  let resolveWait: (value: { StatusCode: number }) => void = () => undefined;
  const wait = new Promise<{ StatusCode: number }>((resolve) => {
    resolveWait = resolve;
  });
  let stream = new EventEmitter();
  let snapshot: string | undefined;

  const container = {
    id: 'abc123deadbeef',
    async logs() {
      stream = new EventEmitter();
      return stream;
    },
    async start() {
      if (behavior === 'exit') {
        setTimeout(() => {
          running = false;
          stream.emit('end');
          resolveWait({ StatusCode: statusCode });
        }, 0);
      } else {
        setTimeout(() => stream.emit('end'), 0);
      }
    },
    wait: () => wait,
    async kill(options?: { signal?: string }) {
      const signal = options?.signal ?? 'SIGKILL';
      signals.push(signal);
      if (signal === 'SIGKILL') {
        running = false;
        resolveWait({ StatusCode: 137 });
      }
    },
    async inspect() {
      return { State: { Running: running, OOMKilled: false } };
    },
    async remove(options?: { force?: boolean; v?: boolean }) {
      removes += 1;
      removed = options;
    },
  };

  const docker = {
    modem: {
      demuxStream(_attached: unknown, stdoutSink?: { write: (chunk: Buffer) => boolean }) {
        if (logs && stdoutSink) stdoutSink.write(Buffer.from(`${logs}\n`));
      },
    },
    async createContainer(options: Created) {
      if (behavior === 'missing-image') {
        throw Object.assign(new Error('no such image: missing'), { statusCode: 404 });
      }
      created.push(options);
      const bind = options.HostConfig?.Binds?.[0];
      if (bind) {
        try {
          snapshot = readFileSync(join(hostPathFromBind(bind), 'nested', 'hello.txt'), 'utf8');
        } catch {
          snapshot = undefined;
        }
      }
      return container;
    },
    async listContainers() {
      return [];
    },
  };

  return {
    docker: docker as unknown as Docker,
    signals,
    created,
    get removed() {
      return removed;
    },
    get removes() {
      return removes;
    },
    get snapshot() {
      return snapshot;
    },
  };
}

describe('SandboxService', () => {
  it('locks the container down and mounts only the isolated workspace', async () => {
    const before = new Set(readdirSync(tmpdir()));
    const fake = fakeDocker('exit');
    const service = new SandboxService({ docker: fake.docker, stopGraceMs: 0 });

    const result = await service.executeJob({
      command: 'npm test',
      memoryMb: 4096,
      cpus: 4,
      files: [{ path: 'nested/hello.txt', content: 'payload' }],
      labels: { phase: 'unit' },
    });

    const config = fake.created[0];
    expect(config?.User).toBe('10001:10001');
    expect(config?.Cmd).toEqual(['sh', '-c', 'umask 007; exec sh -c "$1"', 'sandbox', 'npm test']);
    expect(config?.NetworkDisabled).toBe(true);
    expect(config?.WorkingDir).toBe('/workspace');
    expect(config?.Env).toEqual(expect.arrayContaining(['HOME=/tmp', 'CI=true']));
    expect(config?.Labels).toMatchObject({
      phase: 'unit',
      'agentmesh.managed': 'true',
      'agentmesh.role': 'execution-engine',
      'agentmesh.job': result.jobId,
    });
    expect(config?.HostConfig).toMatchObject({
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      Memory: 512 * 1024 * 1024,
      MemorySwap: 512 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 128,
      Privileged: false,
      CapDrop: ['ALL'],
      CapAdd: [],
      Init: true,
    });
    expect(config?.HostConfig?.SecurityOpt).toContain('no-new-privileges:true');
    expect(config?.HostConfig?.Tmpfs?.['/tmp']).toContain('noexec');
    expect(config?.HostConfig?.Binds?.[0]).toContain(':/workspace:rw');
    expect(fake.snapshot).toBe('payload');
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(fake.removed).toEqual({ force: true, v: true });
    expect(leftovers(before)).toEqual([]);
  });

  it('passes an argv command through without a shell and honors a lower quota', async () => {
    const fake = fakeDocker('exit', 3);
    const service = new SandboxService({ docker: fake.docker });
    const result = await service.executeJob({
      command: ['node', '-e', 'process.exit(3)'],
      memoryMb: 128,
      cpus: 0.5,
      timeoutMs: 5_000,
    });

    expect(fake.created[0]?.Cmd).toEqual(['node', '-e', 'process.exit(3)']);
    expect(fake.created[0]?.HostConfig?.Memory).toBe(128 * 1024 * 1024);
    expect(fake.created[0]?.HostConfig?.NanoCpus).toBe(500_000_000);
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it('keeps a one-element argv as the program when directArgv is set', async () => {
    const fake = fakeDocker('exit');
    const service = new SandboxService({ docker: fake.docker });

    await service.execute(['pytest'], { directArgv: true });

    expect(fake.created[0]?.Cmd).toEqual(['pytest']);
  });

  it('kills a hung command with SIGKILL and still removes the container and workspace', async () => {
    const before = new Set(readdirSync(tmpdir()));
    const fake = fakeDocker('hang');
    const service = new SandboxService({ docker: fake.docker, stopGraceMs: 60 });
    const result = await service.executeJob({
      command: ['node', '-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 200,
    });

    expect(result.timedOut).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.exitCode).toBe(137);
    expect(result.durationMs).toBeGreaterThanOrEqual(150);
    expect(fake.signals[0]).toBe('SIGTERM');
    expect(fake.signals).toContain('SIGKILL');
    expect(fake.removed).toEqual({ force: true, v: true });
    expect(leftovers(before)).toEqual([]);
  });

  it('aborts from the caller signal without marking the job timed out', async () => {
    const fake = fakeDocker('hang');
    const service = new SandboxService({ docker: fake.docker, stopGraceMs: 40 });
    const controller = new AbortController();
    const pending = service.executeJob({
      command: 'node hang.js',
      signal: controller.signal,
      timeoutMs: 30_000,
    });
    setTimeout(() => controller.abort(), 150);
    const result = await pending;

    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(fake.signals).toContain('SIGKILL');
    expect(fake.removes).toBe(1);
  });

  it('rejects paths that escape the workspace before creating a container', async () => {
    const before = new Set(readdirSync(tmpdir()));
    const fake = fakeDocker('exit');
    const service = new SandboxService({ docker: fake.docker });
    const paths = [
      '../etc/passwd',
      '/etc/passwd',
      'foo/../../etc/passwd',
      'foo\\bar',
      '',
      'C:Windows/system.ini',
      'src/math.js:zone',
    ];

    for (const path of paths) {
      await expect(
        service.executeJob({
          command: 'node x.js',
          files: [{ path, content: 'x' }],
        }),
      ).rejects.toBeInstanceOf(SandboxJobError);
    }

    await expect(service.executeJob({ command: '   ' })).rejects.toBeInstanceOf(SandboxJobError);
    await expect(service.executeJob({ command: [''] })).rejects.toBeInstanceOf(SandboxJobError);
    await expect(
      service.executeJob({
        command: 'node x.js',
        files: [
          { path: 'a.js', content: '1' },
          { path: 'a.js', content: '2' },
        ],
      }),
    ).rejects.toBeInstanceOf(SandboxJobError);
    await expect(
      service.executeJob({ command: 'node x.js', workingDir: '/etc' }),
    ).rejects.toBeInstanceOf(SandboxJobError);

    expect(fake.created).toEqual([]);
    expect(leftovers(before)).toEqual([]);
  });

  it('removes the workspace when the engine image is missing', async () => {
    const before = new Set(readdirSync(tmpdir()));
    const fake = fakeDocker('missing-image');
    const service = new SandboxService({ docker: fake.docker });

    await expect(
      service.executeJob({
        command: 'node script.js',
        files: [{ path: 'script.js', content: 'process.exit(0)\n' }],
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    expect(leftovers(before)).toEqual([]);
  });

  it('emits stdout chunks before execute resolves and applies a patch through the same policy', async () => {
    const fake = fakeDocker('exit', 0, 'hello from container');
    const service = new SandboxService({ docker: fake.docker, stopGraceMs: 0 });
    const live: string[] = [];
    let streaming = false;
    const stop = service.streamLogs((chunk) => {
      streaming = true;
      live.push(chunk.data);
    });

    const pending = service.execute(['node -e "console.log(1)"']);
    expect(streaming).toBe(false);
    const result = await pending;
    stop();

    expect(live).toEqual(['hello from container']);
    expect(result.stdout).toContain('hello from container');
    expect(result.exitCode).toBe(0);

    const patched = fakeDocker('exit');
    const patcher = new SandboxService({ docker: patched.docker, stopGraceMs: 0 });
    const applied = await patcher.applyPatch('diff --git a/a.js b/a.js\n');
    expect(applied.applied).toBe(true);
    expect(patched.created[0]?.Cmd?.join(' ')).toContain('apply --whitespace=nowarn');
    expect(patched.created[0]?.Env?.some((entry) => entry.startsWith('AGENTMESH_PATCH_B64='))).toBe(
      true,
    );
    expect(patched.created[0]?.HostConfig?.Privileged).toBe(false);
  });
});
