import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type Docker from 'dockerode';
import { env } from '../config/env.js';
import { ConfigurationError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { createDockerClient } from './dockerClient.js';
import { escalateStop } from './terminate.js';
import { hardenWorkspace } from './workspaceAccess.js';
import { containerOomFailure, hostIsolationConfig } from './policy/isolation.js';
import { isLiveSessionWorkspace } from './pool/reaper.js';
import { materializeWorkspace, normalizeWorkspaceFiles } from './workspacePolicy.js';
import {
  SANDBOX_ENGINE_CPUS,
  SANDBOX_ENGINE_IMAGE,
  SANDBOX_ENGINE_MAX_CPUS,
  SANDBOX_ENGINE_MAX_MEMORY_MB,
  SANDBOX_ENGINE_MAX_TIMEOUT_MS,
  SANDBOX_ENGINE_MEMORY_MB,
  SANDBOX_ENGINE_MIN_CPUS,
  SANDBOX_ENGINE_MIN_MEMORY_MB,
  SANDBOX_ENGINE_MIN_TIMEOUT_MS,
  SANDBOX_ENGINE_TIMEOUT_MS,
  SANDBOX_ENGINE_USER,
  SANDBOX_ENGINE_WORKSPACE,
  SandboxJobError,
  type ExecutionFile,
  type ExecutionOptions,
  type ExecutionParams,
  type ExecutionResult,
  type LogChunk,
  type PatchResult,
  type SandboxExecutor,
} from './types.js';

export { assertSafeRelativePath } from './workspacePolicy.js';

const WORKSPACE_PREFIX = 'agentmesh-sandbox-';
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const ENGINE_STOP_GRACE_MS = 500;
/** A live job cannot outlive the hard timeout. Anything older is a crashed process's leftover. */
const STALE_AGE_MS = SANDBOX_ENGINE_MAX_TIMEOUT_MS + 15_000;
const STREAM_DRAIN_TIMEOUT_MS = 5_000;
const WAIT_AFTER_KILL_MS = 2_000;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LABEL_KEY = /^[a-zA-Z0-9.-]{1,63}$/;
const IMAGE_REF = /^[a-z0-9][a-z0-9._:/-]{0,200}$/i;

const BASE_ENV: Record<string, string> = {
  HOME: '/tmp',
  TMPDIR: '/tmp',
  TEMP: '/tmp',
  TMP: '/tmp',
  CI: 'true',
  NO_COLOR: '1',
  NPM_CONFIG_UPDATE_NOTIFIER: 'false',
  NPM_CONFIG_FUND: 'false',
  NPM_CONFIG_AUDIT: 'false',
  NPM_CONFIG_CACHE: '/tmp/npm-cache',
  PYTHONDONTWRITEBYTECODE: '1',
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
};

export interface SandboxServiceOptions {
  docker?: Docker;
  image?: string;
  timeoutMs?: number;
  memoryMb?: number;
  cpus?: number;
  maxOutputBytes?: number;
  /** How long to wait after SIGTERM before SIGKILL. Tests use a short grace. */
  stopGraceMs?: number;
}

interface ExecutionSpec {
  jobId: string;
  cmd: string[];
  image: string;
  files: ExecutionFile[];
  env: string[];
  timeoutMs: number;
  memoryBytes: number;
  nanoCpus: number;
  maxOutputBytes: number;
  labels: Record<string, string>;
  workingDir: string;
}

type LogStream = 'stdout' | 'stderr';

/**
 * Runs one untrusted command in a disposable container: no network, no capabilities,
 * a non-root user, a read-only root filesystem, and a hard timeout followed by SIGKILL.
 * The host workspace and the container (including anonymous volumes) are removed
 * before the returned promise settles.
 */
export class SandboxService implements SandboxExecutor {
  private readonly docker: Docker;
  private readonly logListeners = new Set<(chunk: LogChunk) => void>();
  private readonly image: string;
  private readonly timeoutMs: number;
  private readonly memoryMb: number;
  private readonly cpus: number;
  private readonly maxOutputBytes: number;
  private readonly stopGraceMs: number;

  constructor(options: SandboxServiceOptions = {}) {
    this.docker = options.docker ?? createDockerClient();
    this.image = assertImage(options.image ?? SANDBOX_ENGINE_IMAGE);
    this.timeoutMs = clampTimeout(options.timeoutMs, SANDBOX_ENGINE_TIMEOUT_MS);
    this.memoryMb = clampMemory(options.memoryMb, SANDBOX_ENGINE_MEMORY_MB);
    this.cpus = clampCpus(options.cpus, SANDBOX_ENGINE_CPUS);
    this.maxOutputBytes = clampOutputBytes(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
    this.stopGraceMs = clampGrace(options.stopGraceMs);
  }

  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    if (command.length === 1 && !options?.directArgv) {
      const shell = command[0];
      if (!shell) throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
      return this.executeJob({ ...options, command: shell });
    }
    if (command.length === 0) {
      throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
    }
    return this.executeJob({ ...options, command });
  }

  async applyPatch(diff: string, options?: ExecutionOptions): Promise<PatchResult> {
    const result = await this.execute(
      [
        'sh',
        '-c',
        'printf "%s" "$AGENTMESH_PATCH_B64" | base64 -d > /tmp/agentmesh.patch && git -c safe.directory=\'*\' apply --whitespace=nowarn /tmp/agentmesh.patch',
      ],
      {
        ...options,
        env: {
          ...options?.env,
          AGENTMESH_PATCH_B64: Buffer.from(diff, 'utf8').toString('base64'),
        },
      },
    );
    return {
      applied: result.exitCode === 0 && !result.timedOut && !result.aborted,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  streamLogs(onChunk: (chunk: LogChunk) => void): () => void {
    this.logListeners.add(onChunk);
    return () => {
      this.logListeners.delete(onChunk);
    };
  }

  async cleanup(): Promise<void> {
    await this.releaseProcess();
  }

  async executeJob(params: ExecutionParams): Promise<ExecutionResult> {
    const spec = this.compile(params);
    if (params.signal?.aborted) {
      throw new SandboxJobError('Execution was aborted before the container started');
    }

    await this.reapOrphans();
    await reapStaleWorkspaces();

    let workspace: string | undefined;
    let container: Docker.Container | undefined;
    let stdoutSink: Writable | undefined;
    let stderrSink: Writable | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const createdAt = Date.now();
    const timeoutController = new AbortController();
    const signal = linkSignals(timeoutController, params.signal);

    try {
      workspace = await createWorkspace(spec.jobId, spec.files);
      try {
        container = await this.docker.createContainer(containerConfig(spec, workspace));
      } catch (err) {
        if (isImageMissing(err)) {
          throw new ConfigurationError(
            `Sandbox engine image "${spec.image}" not found. Build it with \`npm run sandbox:engine:build\`.`,
          );
        }
        throw err;
      }

      const capture = new OutputCapture(spec.maxOutputBytes);
      if (signal.aborted) {
        return finishJob(spec, container.id, capture, {
          exitCode: -1,
          timedOut: isTimeoutReason(signal.reason),
          aborted: !isTimeoutReason(signal.reason),
          oomKilled: false,
          durationMs: Date.now() - createdAt,
        });
      }

      const publish = (stream: LogStream, line: string) => {
        capture.add(stream, line);
        if (line.length === 0 || !container) return;
        this.publishChunk({ stream, data: line, containerId: container.id }, params.onChunk);
      };
      stdoutSink = lineSink((line) => publish('stdout', line));
      stderrSink = lineSink((line) => publish('stderr', line));
      await container.start();
      // Logs after start still returns output that already happened. Attach is not on the allow list.
      const attached = await container.logs({ follow: true, stdout: true, stderr: true });
      if (!isLogStream(attached)) {
        throw new SandboxJobError('Sandbox log stream was not readable');
      }
      const drained = new Promise<void>((resolveDrain) => {
        attached.once('end', resolveDrain);
        attached.once('close', resolveDrain);
        attached.once('error', () => resolveDrain());
      });
      this.docker.modem.demuxStream(attached, stdoutSink, stderrSink);
      const executionStartedAt = Date.now();
      timer = setTimeout(() => {
        timeoutController.abort(
          new DOMException(`Execution exceeded ${spec.timeoutMs}ms`, 'TimeoutError'),
        );
      }, spec.timeoutMs);
      timer.unref();

      const wait = container.wait() as Promise<{ StatusCode: number }>;
      const outcome = await Promise.race([
        wait.then((result) => ({ type: 'exit' as const, statusCode: result.StatusCode })),
        whenAborted(signal).then(() => ({ type: 'abort' as const })),
      ]);

      let exitCode: number;
      let timedOut = false;
      let aborted = false;
      if (outcome.type === 'exit') {
        exitCode = outcome.statusCode;
      } else {
        timedOut = isTimeoutReason(signal.reason);
        aborted = !timedOut;
        await escalateStop(container, this.stopGraceMs);
        const finishedWait = await Promise.race([wait, delay(WAIT_AFTER_KILL_MS, null)]);
        exitCode = finishedWait?.StatusCode ?? 137;
      }

      const inspected = await container.inspect().catch(() => undefined);
      await Promise.race([drained, delay(STREAM_DRAIN_TIMEOUT_MS)]);
      endSink(stdoutSink);
      endSink(stderrSink);
      await Promise.all([finished(stdoutSink), finished(stderrSink)]).catch(() => undefined);

      return finishJob(spec, container.id, capture, {
        exitCode,
        timedOut,
        aborted,
        oomKilled: inspected?.State?.OOMKilled === true,
        durationMs: Date.now() - executionStartedAt,
      });
    } finally {
      if (timer) clearTimeout(timer);
      endSink(stdoutSink);
      endSink(stderrSink);
      if (container) {
        const current = container;
        await current.remove({ force: true, v: true }).catch((err: unknown) => {
          logger.warn({ err, containerId: current.id }, 'Failed to remove sandbox container');
        });
      }
      if (workspace) {
        const currentWorkspace = workspace;
        await rm(currentWorkspace, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }).catch((err: unknown) => {
          logger.warn({ err, workspace: currentWorkspace }, 'Failed to remove sandbox workspace');
        });
      }
    }
  }

  /** Deletes engine containers left behind by a crashed driver. Active jobs are younger than the cap. */
  async reapOrphans(maxAgeMs = STALE_AGE_MS): Promise<number> {
    try {
      const listed = await this.docker.listContainers({
        all: true,
        filters: { label: ['agentmesh.role=execution-engine'] },
      });
      const cutoffSec = Math.floor((Date.now() - maxAgeMs) / 1000);
      const stale = listed.filter((info) => info.Created < cutoffSec);
      await Promise.all(
        stale.map((info) =>
          this.docker
            .getContainer(info.Id)
            .remove({ force: true, v: true })
            .catch((err: unknown) => {
              logger.warn({ err, containerId: info.Id }, 'Failed to reap sandbox container');
            }),
        ),
      );
      return stale.length;
    } catch (err) {
      if (!isPolicyDenied(err)) {
        logger.warn({ err }, 'Failed to list sandbox containers for reap');
      }
      return 0;
    }
  }

  /** Age-based recovery for containers and workspaces left by a dead process. */
  async sweep(maxAgeMs = STALE_AGE_MS): Promise<void> {
    await this.reapOrphans(maxAgeMs);
    await reapWorkspaces(WORKSPACE_PREFIX, maxAgeMs);
  }

  /** Removes containers and workspaces created by this process, including fresh ones. */
  async releaseProcess(): Promise<void> {
    const pid = String(process.pid);
    try {
      const listed = await this.docker.listContainers({
        all: true,
        filters: { label: [`agentmesh.pid=${pid}`] },
      });
      await Promise.all(
        listed.map((info) =>
          this.docker
            .getContainer(info.Id)
            .remove({ force: true, v: true })
            .catch((err: unknown) => {
              logger.warn({ err, containerId: info.Id }, 'Failed to release sandbox container');
            }),
        ),
      );
    } catch (err) {
      if (!isPolicyDenied(err)) {
        logger.warn({ err }, 'Failed to list this process sandbox containers');
      }
    }
    await reapWorkspaces(processWorkspacePrefix(), 0);
  }

  private publishChunk(chunk: LogChunk, direct?: (chunk: LogChunk) => void): void {
    try {
      direct?.(chunk);
    } catch (err) {
      logger.warn({ err }, 'Sandbox log listener failed');
    }
    for (const listener of this.logListeners) {
      try {
        listener(chunk);
      } catch (err) {
        logger.warn({ err }, 'Sandbox log listener failed');
      }
    }
  }

  private compile(params: ExecutionParams): ExecutionSpec {
    const jobId = randomUUID();
    return {
      jobId,
      cmd: resolveCommand(params.command),
      image: assertImage(params.image ?? this.image),
      files: normalizeWorkspaceFiles(params.files),
      env: buildEnv(params.env),
      timeoutMs: clampTimeout(params.timeoutMs, this.timeoutMs),
      memoryBytes: clampMemory(params.memoryMb, this.memoryMb) * 1024 * 1024,
      nanoCpus: Math.round(clampCpus(params.cpus, this.cpus) * 1e9),
      maxOutputBytes: clampOutputBytes(params.maxOutputBytes, this.maxOutputBytes),
      labels: buildLabels(jobId, params.labels),
      workingDir: assertWorkingDir(params.workingDir),
    };
  }
}

let defaultService: SandboxService | undefined;

/** Runs a job with the process-wide engine (image, memory, and CPU from the environment). */
export function executeJob(params: ExecutionParams): Promise<ExecutionResult> {
  defaultService ??= new SandboxService({
    image: env.SANDBOX_ENGINE_IMAGE,
    timeoutMs: env.SANDBOX_ENGINE_TIMEOUT_MS,
    memoryMb: env.SANDBOX_MEMORY_MB,
    cpus: env.SANDBOX_CPUS,
  });
  return defaultService.executeJob(params);
}

function containerConfig(spec: ExecutionSpec, workspace: string): Docker.ContainerCreateOptions {
  const workspaceBind = `${toDockerBindSource(workspace)}:${SANDBOX_ENGINE_WORKSPACE}:rw`;
  return {
    name: `agentmesh-${spec.jobId}`,
    Image: spec.image,
    Cmd: spec.cmd,
    User: SANDBOX_ENGINE_USER,
    WorkingDir: spec.workingDir,
    Env: spec.env,
    Tty: false,
    OpenStdin: false,
    StdinOnce: false,
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    NetworkDisabled: true,
    Labels: spec.labels,
    HostConfig: {
      ...hostIsolationConfig({ memoryBytes: spec.memoryBytes, nanoCpus: spec.nanoCpus }),
      Binds: [workspaceBind],
    },
  };
}

function finishJob(
  spec: ExecutionSpec,
  containerId: string,
  capture: OutputCapture,
  outcome: {
    exitCode: number;
    timedOut: boolean;
    aborted: boolean;
    oomKilled: boolean;
    durationMs: number;
  },
): ExecutionResult {
  const result = jobResult(spec, containerId, capture, outcome);
  const oom = containerOomFailure(result);
  if (oom) throw oom;
  return result;
}

function jobResult(
  spec: ExecutionSpec,
  containerId: string,
  capture: OutputCapture,
  outcome: {
    exitCode: number;
    timedOut: boolean;
    aborted: boolean;
    oomKilled: boolean;
    durationMs: number;
  },
): ExecutionResult {
  return {
    jobId: spec.jobId,
    containerId,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    aborted: outcome.aborted,
    oomKilled: outcome.oomKilled,
    durationMs: outcome.durationMs,
    stdout: capture.text('stdout'),
    stderr: capture.text('stderr'),
    output: capture.text('all'),
  };
}

export function resolveCommand(command: ExecutionParams['command']): string[] {
  if (typeof command === 'string') {
    if (command.includes('\0') || command.trim().length === 0 || command.trim().length > 16_384) {
      throw new SandboxJobError('command must be a non-empty string of at most 16384 characters');
    }
    return ['sh', '-c', 'umask 007; exec sh -c "$1"', 'sandbox', command.trim()];
  }
  if (!Array.isArray(command) || command.length === 0 || command.length > 64) {
    throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
  }
  const argv: string[] = [];
  for (const arg of command) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > 4096 || arg.includes('\0')) {
      throw new SandboxJobError('command arguments must be non-empty strings');
    }
    argv.push(arg);
  }
  return argv;
}

export function assertWorkingDir(input: string | undefined): string {
  const dir = input ?? SANDBOX_ENGINE_WORKSPACE;
  if (dir.includes('\0')) throw new SandboxJobError('workingDir contains a null byte');
  const normalized = posix.normalize(dir);
  if (
    normalized !== SANDBOX_ENGINE_WORKSPACE &&
    !normalized.startsWith(`${SANDBOX_ENGINE_WORKSPACE}/`)
  ) {
    throw new SandboxJobError('workingDir must stay inside /workspace');
  }
  return normalized;
}

function assertImage(image: string): string {
  if (!IMAGE_REF.test(image))
    throw new SandboxJobError(`Invalid sandbox image reference: ${image}`);
  return image;
}

export function buildEnv(overrides: Readonly<Record<string, string>> | undefined): string[] {
  const merged: Record<string, string> = { ...BASE_ENV };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (!ENV_KEY.test(key) || key.length > 128) {
        throw new SandboxJobError(`Invalid environment variable name: ${key}`);
      }
      if (typeof value !== 'string' || value.includes('\0') || value.length > 16_384) {
        throw new SandboxJobError(`Invalid environment variable value: ${key}`);
      }
      merged[key] = value;
    }
  }
  return Object.entries(merged).map(([key, value]) => `${key}=${value}`);
}

function buildLabels(
  jobId: string,
  extra: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const labels: Record<string, string> = {};
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (!LABEL_KEY.test(key) || key.startsWith('agentmesh.')) {
        throw new SandboxJobError(`Invalid sandbox label: ${key}`);
      }
      if (typeof value !== 'string' || value.length > 128 || /[\r\n\0]/.test(value)) {
        throw new SandboxJobError(`Invalid sandbox label value: ${key}`);
      }
      labels[key] = value;
    }
  }
  labels['agentmesh.managed'] = 'true';
  labels['agentmesh.role'] = 'execution-engine';
  labels['agentmesh.job'] = jobId;
  labels['agentmesh.pid'] = String(process.pid);
  return labels;
}

export function clampTimeout(requested: number | undefined, fallback: number): number {
  return clampNumber(
    requested,
    fallback,
    SANDBOX_ENGINE_MIN_TIMEOUT_MS,
    SANDBOX_ENGINE_MAX_TIMEOUT_MS,
    'timeoutMs',
  );
}

function clampMemory(requested: number | undefined, fallback: number): number {
  return clampNumber(
    requested,
    fallback,
    SANDBOX_ENGINE_MIN_MEMORY_MB,
    SANDBOX_ENGINE_MAX_MEMORY_MB,
    'memoryMb',
  );
}

function clampCpus(requested: number | undefined, fallback: number): number {
  const value = requested ?? fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new SandboxJobError('cpus must be a finite number greater than 0');
  }
  const clamped = Math.min(SANDBOX_ENGINE_MAX_CPUS, Math.max(SANDBOX_ENGINE_MIN_CPUS, value));
  if (clamped !== value) {
    logger.warn({ requested: value, applied: clamped }, 'Clamped sandbox CPU quota');
  }
  return clamped;
}

function clampNumber(
  requested: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const value = requested ?? fallback;
  if (!Number.isFinite(value)) throw new SandboxJobError(`${name} must be a finite number`);
  const clamped = Math.min(max, Math.max(min, Math.floor(value)));
  if (clamped !== Math.floor(value)) {
    logger.warn({ requested: value, applied: clamped }, `Clamped sandbox ${name}`);
  }
  return clamped;
}

export function clampOutputBytes(requested: number | undefined, fallback: number): number {
  const value = requested ?? fallback;
  if (!Number.isInteger(value)) throw new SandboxJobError('maxOutputBytes must be an integer');
  return Math.min(MAX_OUTPUT_BYTES, Math.max(1024, value));
}

function clampGrace(requested: number | undefined): number {
  const value = requested ?? ENGINE_STOP_GRACE_MS;
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new SandboxJobError('stopGraceMs must be an integer between 0 and 10000');
  }
  return value;
}

async function createWorkspace(jobId: string, files: readonly ExecutionFile[]): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), `${processWorkspacePrefix()}${jobId}-`));
  try {
    await materializeWorkspace(workspace, files);
    await hardenWorkspace(workspace);
    return workspace;
  } catch (err) {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

function processWorkspacePrefix(): string {
  return `${WORKSPACE_PREFIX}${process.pid}-`;
}

/** `maxAgeMs` of 0 deletes every match. A positive age keeps directories newer than the cutoff. */
async function reapWorkspaces(prefix: string, maxAgeMs: number): Promise<void> {
  const root = tmpdir();
  const names = await readdir(root).catch(() => [] as string[]);
  const cutoff = Date.now() - maxAgeMs;
  await Promise.all(
    names.map(async (name) => {
      if (!name.startsWith(prefix) || isLiveSessionWorkspace(name)) return;
      const full = join(root, name);
      const stat = await lstat(full).catch(() => undefined);
      if (!stat?.isDirectory()) return;
      if (maxAgeMs > 0 && stat.mtimeMs > cutoff) return;
      await rm(full, { recursive: true, force: true }).catch((err: unknown) => {
        logger.warn({ err, workspace: full }, 'Failed to reap sandbox workspace');
      });
    }),
  );
}

async function reapStaleWorkspaces(maxAgeMs = STALE_AGE_MS): Promise<void> {
  await reapWorkspaces(WORKSPACE_PREFIX, maxAgeMs);
}

/** Docker Desktop accepts `/c/Users/...` bind sources. Linux paths are already POSIX. */
export function toDockerBindSource(hostPath: string): string {
  const absolute = resolve(hostPath);
  if (process.platform !== 'win32') return absolute;
  const slash = absolute.replace(/\\/g, '/');
  const match = /^([A-Za-z]):\/(.*)$/.exec(slash);
  if (!match?.[1] || match[2] === undefined) return slash;
  return `/${match[1].toLowerCase()}/${match[2]}`;
}

function isLogStream(value: unknown): value is NodeJS.ReadableStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    'once' in value &&
    typeof (value as { once?: unknown }).once === 'function'
  );
}

function isPolicyDenied(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    (err as { statusCode?: number }).statusCode === 403
  );
}

function linkSignals(timeout: AbortController, parent: AbortSignal | undefined): AbortSignal {
  if (!parent) return timeout.signal;
  if (parent.aborted) {
    timeout.abort(parent.reason);
    return timeout.signal;
  }
  parent.addEventListener('abort', () => timeout.abort(parent.reason), { once: true });
  return timeout.signal;
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolveAbort) => {
    if (signal.aborted) {
      resolveAbort();
      return;
    }
    signal.addEventListener('abort', () => resolveAbort(), { once: true });
  });
}

function isTimeoutReason(reason: unknown): boolean {
  return (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { name?: string }).name === 'TimeoutError'
  );
}

function isImageMissing(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { statusCode?: number }).statusCode === 404 &&
    /no such image/i.test(String((err as { message?: string }).message))
  );
}

function endSink(sink: Writable | undefined): void {
  if (!sink || sink.writableEnded || sink.destroyed) return;
  sink.end();
}

export class OutputCapture {
  private readonly lines: Record<LogStream | 'all', string[]> = { stdout: [], stderr: [], all: [] };
  private readonly bytes: Record<LogStream | 'all', number> = { stdout: 0, stderr: 0, all: 0 };

  constructor(private readonly maxBytes: number) {}

  add(stream: LogStream, line: string): void {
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

export function lineSink(onLine: (line: string) => void): Writable {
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
  sink.on('error', () => undefined);
  return sink;
}
