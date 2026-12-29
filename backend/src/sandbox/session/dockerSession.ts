import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type Docker from 'dockerode';
import { createDockerClient } from '../dockerClient.js';
import { containerOomFailure, hostIsolationConfig } from '../policy/isolation.js';
import { sessionWorkspacePrefix } from '../pool/reaper.js';
import { TMP_PURGE_COMMAND } from '../pool/sanitize.js';
import {
  SandboxJobError,
  SANDBOX_ENGINE_IMAGE,
  SANDBOX_ENGINE_MAX_CPUS,
  SANDBOX_ENGINE_MAX_MEMORY_MB,
  SANDBOX_ENGINE_TIMEOUT_MS,
  SANDBOX_ENGINE_USER,
  SANDBOX_ENGINE_WORKSPACE,
  type ExecutionFile,
  type ExecutionOptions,
  type ExecutionResult,
  type LogChunk,
} from '../types.js';
import {
  assertWorkingDir,
  buildEnv,
  clampOutputBytes,
  clampTimeout,
  lineSink,
  OutputCapture,
  resolveCommand,
  toDockerBindSource,
} from '../sandbox.service.js';
import { hardenWorkspace } from '../workspaceAccess.js';
import { materializeWorkspace, normalizeWorkspaceFiles } from '../workspacePolicy.js';
import {
  applyPatchInSession,
  blankResult,
  type LiveSession,
  type SessionEngine,
  type SessionStartRequest,
} from './types.js';

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const MAINTENANCE_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 3_000;

/** Finds the `sleep infinity` that keeps the container alive. */
const FIND_KEEPER = [
  'for d in /proc/[0-9]*; do',
  '  read -r stat < "$d/stat" 2>/dev/null || continue',
  '  set -- ${stat##*) }',
  '  [ "$2" = 1 ] || continue',
  '  read -r comm < "$d/comm" 2>/dev/null || continue',
  '  if [ "$comm" = sleep ]; then echo "${d#/proc/}"; exit 0; fi',
  'done',
  'exit 1',
].join('\n');

/** Kills every process except init, the keeper, and this shell. Builtins only. */
const KILL_LEFTOVERS = [
  'keeper=$1',
  'round=0',
  'while [ $round -lt 3 ]; do',
  '  for d in /proc/[0-9]*; do',
  '    pid=${d#/proc/}',
  '    case $pid in 1|$$|"$keeper") continue;; esac',
  '    kill -9 "$pid" 2>/dev/null',
  '  done',
  '  round=$((round + 1))',
  'done',
  'exit 0',
].join('\n');

const WIPE_WORKSPACE = [
  'cd /workspace',
  'chmod -R u+rwx /workspace 2>/dev/null',
  'find /workspace -mindepth 1 -maxdepth 1 -exec rm -rf {} +',
  TMP_PURGE_COMMAND,
].join('\n');

const BASELINE = [
  'umask 007',
  'g() { git -c safe.directory=\'*\' "$@"; }',
  'g init -q && g config user.email sandbox@agentmesh.local && g config user.name agentmesh && g add -A && g commit -q -m baseline --allow-empty',
].join('\n');

interface DockerSessionOptions {
  docker?: Docker;
  image?: string;
  timeoutMs?: number;
  memoryMb?: number;
  cpus?: number;
}

/**
 * Long-lived toolchain container. Commands enter through `docker exec`.
 * The API never constructs this class; the runner does, on the policy socket.
 */
export class DockerSessionEngine implements SessionEngine {
  private readonly docker: Docker;
  private readonly image: string;
  private readonly timeoutMs: number;
  private readonly memoryBytes: number;
  private readonly nanoCpus: number;
  private readonly live = new Map<string, DockerLiveSession>();

  constructor(options: DockerSessionOptions = {}) {
    this.docker = options.docker ?? createDockerClient();
    this.image = options.image ?? SANDBOX_ENGINE_IMAGE;
    this.timeoutMs = clampTimeout(options.timeoutMs, SANDBOX_ENGINE_TIMEOUT_MS);
    const memory = Math.min(
      options.memoryMb ?? SANDBOX_ENGINE_MAX_MEMORY_MB,
      SANDBOX_ENGINE_MAX_MEMORY_MB,
    );
    this.memoryBytes = memory * 1024 * 1024;
    this.nanoCpus = Math.round(
      Math.min(options.cpus ?? SANDBOX_ENGINE_MAX_CPUS, SANDBOX_ENGINE_MAX_CPUS) * 1e9,
    );
  }

  async start(request: SessionStartRequest = {}): Promise<LiveSession> {
    const sessionId = randomUUID();
    const workspace = await mkdtemp(join(tmpdir(), sessionWorkspacePrefix()));
    let session: DockerLiveSession | undefined;
    let container: Docker.Container | undefined;
    try {
      await materializeWorkspace(workspace, request.files ?? []);
      await hardenWorkspace(workspace);
      container = await this.docker.createContainer({
        name: `agentmesh-${sessionId}`,
        Image: this.image,
        Cmd: ['sleep', 'infinity'],
        User: SANDBOX_ENGINE_USER,
        WorkingDir: SANDBOX_ENGINE_WORKSPACE,
        Env: buildEnv(request.env),
        Tty: false,
        OpenStdin: false,
        StdinOnce: false,
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        NetworkDisabled: true,
        Labels: {
          'agentmesh.managed': 'true',
          'agentmesh.role': 'session',
          'agentmesh.job': sessionId,
          'agentmesh.pid': String(process.pid),
        },
        HostConfig: {
          ...hostIsolationConfig({ memoryBytes: this.memoryBytes, nanoCpus: this.nanoCpus }),
          Binds: [`${toDockerBindSource(workspace)}:${SANDBOX_ENGINE_WORKSPACE}:rw`],
        },
      });
      await container.start();
      session = new DockerLiveSession(this, sessionId, container, workspace, this.timeoutMs);
      this.live.set(sessionId, session);
      await session.initialize();
      return session;
    } catch (err) {
      if (session) await session.cleanup().catch(() => undefined);
      else {
        await container?.remove({ force: true, v: true }).catch(() => undefined);
        await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
      }
      throw err;
    }
  }

  async reapIdle(maxAgeMs: number): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    for (const session of [...this.live.values()]) {
      if (session.lastActivityAt >= cutoff) continue;
      await session.cleanup();
    }
  }

  forget(sessionId: string): void {
    this.live.delete(sessionId);
  }
}

interface RunSpec {
  argv: string[];
  env: string[];
  workingDir: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  onChunk?: (chunk: LogChunk) => void;
}

class DockerLiveSession implements LiveSession {
  lastActivityAt = Date.now();
  readonly containerId: string;
  private keeper = '';
  private destroyed = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly logListeners = new Set<(chunk: LogChunk) => void>();

  constructor(
    private readonly engine: DockerSessionEngine,
    readonly sessionId: string,
    private readonly container: Docker.Container,
    private readonly workspace: string,
    private readonly timeoutMs: number,
  ) {
    this.containerId = container.id;
  }

  async initialize(): Promise<void> {
    const found = await this.maintain(['sh', '-c', FIND_KEEPER]);
    this.keeper = found.stdout.trim();
    if (found.exitCode !== 0 || !/^\d+$/.test(this.keeper)) {
      throw new SandboxJobError('Session container did not start');
    }
    await this.baseline();
  }

  sync(files: readonly ExecutionFile[]): Promise<void> {
    return this.serial(() => this.replaceFiles(files));
  }

  async exec(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    if (command.length === 0 || command.length > 64) {
      throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
    }
    const shell = command.length === 1 && !options?.directArgv ? command[0]! : undefined;
    const argv = shell !== undefined ? resolveCommand(shell) : withUmask(resolveCommand(command));
    const spec: RunSpec = {
      argv,
      env: buildEnv(options?.env),
      workingDir: assertWorkingDir(options?.workingDir),
      timeoutMs: clampTimeout(options?.timeoutMs, this.timeoutMs),
      maxOutputBytes: clampOutputBytes(options?.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES),
      ...(options?.signal ? { signal: options.signal } : {}),
      onChunk: (chunk) => {
        options?.onChunk?.(chunk);
        for (const listener of this.logListeners) listener(chunk);
      },
    };
    return this.serial(async () => {
      if (this.destroyed) throw new SandboxJobError('Sandbox session was destroyed');
      if (spec.signal?.aborted) {
        throw new SandboxJobError('Execution was aborted before the command started');
      }
      if (options?.files) await this.replaceFiles(options.files);
      this.lastActivityAt = Date.now();
      const result = await this.run(spec);
      this.lastActivityAt = Date.now();
      const oom = containerOomFailure(result);
      if (oom) throw oom;
      return result;
    });
  }

  execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    return this.exec(command, options);
  }

  reset(): Promise<void> {
    return this.serial(async () => {
      await this.wipe();
      await this.baseline();
    });
  }

  applyPatch(diff: string, options?: ExecutionOptions) {
    return applyPatchInSession(this, diff, options);
  }

  streamLogs(onChunk: (chunk: LogChunk) => void): () => void {
    this.logListeners.add(onChunk);
    return () => {
      this.logListeners.delete(onChunk);
    };
  }

  async cleanup(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.engine.forget(this.sessionId);
    await this.container.remove({ force: true, v: true }).catch(() => undefined);
    await rm(this.workspace, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    }).catch(() => undefined);
  }

  destroy(): Promise<void> {
    return this.cleanup();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Each command that brings files starts from exactly those files, as a one-shot job does. */
  private async replaceFiles(files: readonly ExecutionFile[]): Promise<void> {
    const normalized = normalizeWorkspaceFiles(files);
    await this.wipe();
    await materializeWorkspace(this.workspace, normalized);
    await hardenWorkspace(this.workspace);
    this.lastActivityAt = Date.now();
  }

  /** Clears the workspace from inside the container, so the host never follows what a job left. */
  private async wipe(): Promise<void> {
    await this.killLeftovers();
    const wiped = await this.maintain(['sh', '-c', WIPE_WORKSPACE]);
    if (wiped.exitCode !== 0 || wiped.timedOut) {
      throw new SandboxJobError('Session workspace could not be cleared');
    }
    if ((await readdir(this.workspace)).length > 0) {
      throw new SandboxJobError('Session workspace could not be cleared');
    }
  }

  private async baseline(): Promise<void> {
    const seeded = await this.maintain(['sh', '-c', BASELINE]);
    if (seeded.exitCode !== 0 || seeded.timedOut) {
      throw new SandboxJobError('Session workspace could not be initialized');
    }
  }

  private async killLeftovers(): Promise<void> {
    const killed = await this.maintain(['sh', '-c', KILL_LEFTOVERS, 'kill', this.keeper]);
    if (killed.exitCode !== 0 || killed.timedOut) {
      await this.cleanup();
      throw new SandboxJobError('Session processes could not be stopped');
    }
  }

  private maintain(argv: string[]): Promise<ExecutionResult> {
    return this.run(
      {
        argv,
        env: buildEnv(undefined),
        workingDir: SANDBOX_ENGINE_WORKSPACE,
        timeoutMs: MAINTENANCE_TIMEOUT_MS,
        maxOutputBytes: 16 * 1024,
      },
      true,
    );
  }

  private async run(spec: RunSpec, maintenance = false): Promise<ExecutionResult> {
    const started = Date.now();
    const exec = await this.container.exec({
      Cmd: spec.argv,
      Env: spec.env,
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: false,
      Tty: false,
      User: SANDBOX_ENGINE_USER,
      WorkingDir: spec.workingDir,
      Privileged: false,
    });
    const capture = new OutputCapture(spec.maxOutputBytes);
    const publish = (stream: LogChunk['stream'], line: string) => {
      capture.add(stream, line);
      if (line.length > 0) spec.onChunk?.({ stream, data: line, containerId: this.containerId });
    };
    const out = lineSink((line) => publish('stdout', line));
    const err = lineSink((line) => publish('stderr', line));
    const stream = await exec.start({ hijack: true });
    if (!isReadable(stream)) throw new SandboxJobError('Sandbox exec stream was not readable');
    const drained = new Promise<void>((resolve) => {
      stream.once('end', () => resolve());
      stream.once('close', () => resolve());
      stream.once('error', () => resolve());
    });
    this.container.modem.demuxStream(stream, out, err);

    let stop: 'timeout' | 'abort' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<'timeout' | 'abort'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), spec.timeoutMs);
      timer.unref();
      onAbort = () => resolve('abort');
      spec.signal?.addEventListener('abort', onAbort, { once: true });
      if (spec.signal?.aborted) onAbort();
    });

    try {
      stop = await Promise.race([drained.then(() => undefined), interrupted]);
      if (stop) {
        if (maintenance) {
          await this.cleanup();
        } else {
          await this.killLeftovers();
        }
        const settled = await Promise.race([drained.then(() => true), delay(KILL_GRACE_MS, false)]);
        if (!settled) await this.cleanup();
      }
    } finally {
      clearTimeout(timer);
      if (onAbort) spec.signal?.removeEventListener('abort', onAbort);
      out.end();
      err.end();
      await Promise.all([finished(out), finished(err)]).catch(() => undefined);
    }

    const info = this.destroyed ? undefined : await exec.inspect();
    const exitCode = stop ? 137 : (info?.ExitCode ?? 1);
    return blankResult(this.sessionId, this.containerId, {
      exitCode,
      timedOut: stop === 'timeout',
      aborted: stop === 'abort',
      durationMs: Date.now() - started,
      stdout: capture.text('stdout'),
      stderr: capture.text('stderr'),
      output: capture.text('all'),
      oomKilled: !stop && exitCode === 137,
    });
  }
}

/** `docker exec` skips the image entrypoint, which is what sets the umask. */
function withUmask(argv: string[]): string[] {
  if (argv.length > 60) return argv;
  return ['sh', '-c', 'umask 007; exec "$@"', 'sandbox', ...argv];
}

function isReadable(value: unknown): value is NodeJS.ReadableStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    'once' in value &&
    typeof (value as { once?: unknown }).once === 'function'
  );
}
