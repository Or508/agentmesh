import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import Docker from 'dockerode';
import { env } from '../config/env.js';
import { ConfigurationError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { escalateStop } from './terminate.js';

export interface SandboxLifecycle {
  type: 'started' | 'completed' | 'timed_out';
  containerId: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
}

export type LogStream = 'stdout' | 'stderr';

export interface SandboxRunOptions {
  cmd: string[];
  image?: string;
  workingDir?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** How long to wait after SIGTERM before SIGKILL. */
  stopGraceMs?: number;
  /** Per-stream cap on captured output; lines past the cap are still streamed to `onLog`. */
  maxOutputBytes?: number;
  labels?: Record<string, string>;
  onLog?: (stream: LogStream, line: string, containerId: string) => void;
  onLifecycle?: (event: SandboxLifecycle) => void;
}

export interface SandboxRunResult {
  containerId: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr interleaved in arrival order. */
  output: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const STREAM_DRAIN_TIMEOUT_MS = 5_000;

export function createDockerClient(): Docker {
  return env.DOCKER_SOCKET_PATH ? new Docker({ socketPath: env.DOCKER_SOCKET_PATH }) : new Docker();
}

class OutputCapture {
  private readonly lines: Record<LogStream | 'all', string[]> = { stdout: [], stderr: [], all: [] };
  private readonly bytes: Record<LogStream | 'all', number> = { stdout: 0, stderr: 0, all: 0 };

  constructor(private readonly maxBytes: number) {}

  add(stream: LogStream, line: string) {
    for (const key of [stream, 'all'] as const) {
      const limit = key === 'all' ? this.maxBytes * 2 : this.maxBytes;
      if (this.bytes[key] + line.length > limit) continue;
      this.lines[key].push(line);
      this.bytes[key] += line.length + 1;
    }
  }

  text(key: LogStream | 'all'): string {
    return this.lines[key].join('\n');
  }
}

function lineSink(onLine: (line: string) => void): Writable {
  let buffer = '';
  const sink = new Writable({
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
  // A container killed on timeout can still deliver chunks after the sink has ended.
  sink.on('error', () => undefined);
  return sink;
}

function isImageMissing(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { statusCode?: number }).statusCode === 404 &&
    /no such image/i.test(String((err as { message?: string }).message))
  );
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
    const image = options.image ?? env.SANDBOX_IMAGE;
    const timeoutMs = options.timeoutMs ?? env.SANDBOX_TIMEOUT_MS;
    const capture = new OutputCapture(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    const startedAt = Date.now();

    let container: Docker.Container;
    try {
      container = await this.docker.createContainer({
        Image: image,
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
          // An init process reaps exited children so a timeout cannot leave zombies.
          Init: true,
        },
      });
    } catch (err) {
      if (isImageMissing(err)) {
        throw new ConfigurationError(
          `Sandbox image "${image}" not found. Build it with \`npm run sandbox:build\`.`,
        );
      }
      throw err;
    }

    const containerId = container.id;
    const sink = (stream: LogStream) =>
      lineSink((line) => {
        capture.add(stream, line);
        options.onLog?.(stream, line, containerId);
      });
    const stdout = sink('stdout');
    const stderr = sink('stderr');

    try {
      const attached = await container.attach({ stream: true, stdout: true, stderr: true });
      const drained = new Promise<void>((resolve) => {
        attached.once('end', resolve);
        attached.once('close', resolve);
        attached.once('error', () => resolve());
      });
      this.docker.modem.demuxStream(attached, stdout, stderr);

      await container.start();
      const command = options.cmd.join(' ');
      options.onLifecycle?.({
        type: 'started',
        containerId,
        command,
        exitCode: null,
        durationMs: 0,
      });

      const wait = container.wait() as Promise<{ StatusCode: number }>;
      const waited = await Promise.race([wait, delay(timeoutMs, null)]);
      const timedOut = waited === null;
      if (timedOut) {
        await escalateStop(container, options.stopGraceMs);
      }
      const finishedWait = timedOut ? await Promise.race([wait, delay(1_000, null)]) : waited;
      const exitCode = finishedWait?.StatusCode ?? -1;

      options.onLifecycle?.({
        type: timedOut ? 'timed_out' : 'completed',
        containerId,
        command,
        exitCode,
        durationMs: Date.now() - startedAt,
      });

      await Promise.race([drained, delay(STREAM_DRAIN_TIMEOUT_MS)]);
      stdout.end();
      stderr.end();
      await Promise.all([finished(stdout), finished(stderr)]).catch(() => undefined);

      return {
        containerId,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: capture.text('stdout'),
        stderr: capture.text('stderr'),
        output: capture.text('all'),
      };
    } finally {
      await container
        .remove({ force: true })
        .catch((err: unknown) => logger.warn({ err, containerId }, 'Failed to remove sandbox'));
    }
  }
}
