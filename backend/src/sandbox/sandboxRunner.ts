import { Writable } from 'node:stream';
import Docker from 'dockerode';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

export type LogStream = 'stdout' | 'stderr';

export interface SandboxRunOptions {
  cmd: string[];
  image?: string;
  workingDir?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  labels?: Record<string, string>;
  onLog?: (stream: LogStream, line: string, containerId: string) => void;
}

export interface SandboxRunResult {
  containerId: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
}

export function createDockerClient(): Docker {
  return env.DOCKER_SOCKET_PATH ? new Docker({ socketPath: env.DOCKER_SOCKET_PATH }) : new Docker();
}

function lineSink(onLine: (line: string) => void): Writable {
  let buffer = '';
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) onLine(line);
      callback();
    },
    final(callback) {
      if (buffer) onLine(buffer);
      callback();
    },
  });
}

/**
 * Runs untrusted reproduction / verification commands in short-lived, locked-down
 * containers: no network, all capabilities dropped, memory/CPU/PID limits enforced.
 */
export class SandboxRunner {
  constructor(private readonly docker: Docker = createDockerClient()) {}

  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async run(options: SandboxRunOptions): Promise<SandboxRunResult> {
    const timeoutMs = options.timeoutMs ?? env.SANDBOX_TIMEOUT_MS;
    const startedAt = Date.now();

    const container = await this.docker.createContainer({
      Image: options.image ?? env.SANDBOX_IMAGE,
      Cmd: options.cmd,
      WorkingDir: options.workingDir,
      Env: Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`),
      Tty: false,
      AttachStdout: true,
      AttachStderr: true,
      NetworkDisabled: true,
      Labels: { 'agentmesh.managed': 'true', ...options.labels },
      HostConfig: {
        NetworkMode: 'none',
        Memory: env.SANDBOX_MEMORY_MB * 1024 * 1024,
        NanoCpus: Math.round(env.SANDBOX_CPUS * 1e9),
        PidsLimit: 256,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
      },
    });

    const containerId = container.id;
    const emit = (stream: LogStream) =>
      lineSink((line) => options.onLog?.(stream, line, containerId));
    const stdout = emit('stdout');
    const stderr = emit('stderr');

    try {
      const output = await container.attach({ stream: true, stdout: true, stderr: true });
      this.docker.modem.demuxStream(output, stdout, stderr);
      output.on('end', () => {
        stdout.end();
        stderr.end();
      });

      await container.start();

      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      const waitResult = (await Promise.race([container.wait(), timeout])) as {
        StatusCode: number;
      } | null;
      clearTimeout(timer);

      if (waitResult === null) {
        await container.kill().catch(() => undefined);
      }

      return {
        containerId,
        exitCode: waitResult?.StatusCode ?? -1,
        timedOut: waitResult === null,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await container
        .remove({ force: true })
        .catch((err: unknown) => logger.warn({ err, containerId }, 'Failed to remove sandbox'));
    }
  }
}
