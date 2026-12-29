import {
  SANDBOX_ENGINE_MAX_CPUS,
  SANDBOX_ENGINE_MAX_MEMORY_MB,
  SANDBOX_ENGINE_MAX_TIMEOUT_MS,
  SandboxJobError,
  type ExecutionOptions,
  type ExecutionResult,
  type LogChunk,
  type PatchResult,
  type SandboxExecutor,
  type SandboxProbe,
} from '../types.js';
import { containerOomFailure } from '../policy/isolation.js';
import { mapCloudProviderError } from './errors.js';
import { guestEnvironment, type CloudSandboxProvider } from './provider.js';

export interface SandboxLogEvent {
  type: 'sandbox:log';
  stream: 'stdout' | 'stderr';
  line: string;
  sandboxId: string;
}

export interface CloudSandboxAdapterOptions {
  provider: CloudSandboxProvider;
  image?: string;
  timeoutMs?: number;
  memoryMb?: number;
  cpus?: number;
  /** Live wire events. Same shape the incident stream publishes as `sandbox:log`. */
  publishLog?: (event: SandboxLogEvent) => void;
}

const LOG_BUFFER_LIMIT = 200;

/**
 * Ephemeral cloud sandbox. Provisioning, credentials, and the network boundary
 * stay inside the provider. Callers only see {@link SandboxExecutor}.
 */
export class CloudSandboxAdapter implements SandboxExecutor, SandboxProbe {
  private readonly listeners = new Set<(chunk: LogChunk) => void>();
  private readonly recent: LogChunk[] = [];
  private readonly pending = { stdout: '', stderr: '' };
  private activeId: string | undefined;

  constructor(private readonly options: CloudSandboxAdapterOptions) {}

  async ping(): Promise<boolean> {
    try {
      return await this.options.provider.ping();
    } catch {
      return false;
    }
  }

  streamLogs(onChunk: (chunk: LogChunk) => void): () => void {
    for (const chunk of this.recent) onChunk(chunk);
    this.listeners.add(onChunk);
    return () => {
      this.listeners.delete(onChunk);
    };
  }

  async execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    if (command.length === 0 || command.length > 64 || command.some((part) => part.length === 0)) {
      throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
    }
    const started = Date.now();
    try {
      const result = await this.options.provider.run({
        command,
        ...(options?.files ? { files: options.files } : {}),
        env: guestEnvironment(options?.env),
        timeoutMs: cap(
          options?.timeoutMs,
          this.options.timeoutMs,
          15_000,
          SANDBOX_ENGINE_MAX_TIMEOUT_MS,
        ),
        memoryMb: cap(options?.memoryMb, this.options.memoryMb, 512, SANDBOX_ENGINE_MAX_MEMORY_MB),
        cpus: cap(options?.cpus, this.options.cpus, 1, SANDBOX_ENGINE_MAX_CPUS),
        image: options?.image ?? this.options.image ?? 'agentmesh-sandbox',
        ...(options?.signal ? { signal: options.signal } : {}),
        onChunk: (chunk) => this.ingest(chunk, options?.onChunk),
      });
      this.activeId = result.id;
      this.flush(result.id, options?.onChunk);
      const execution = {
        jobId: result.id,
        containerId: result.id,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
        oomKilled: result.oomKilled,
        durationMs: result.durationMs || Date.now() - started,
        stdout: result.stdout,
        stderr: result.stderr,
        output: [result.stdout, result.stderr].filter(Boolean).join('\n'),
      };
      const oom = containerOomFailure(execution);
      if (oom) throw oom;
      return execution;
    } catch (err) {
      if (err instanceof SandboxJobError) throw err;
      throw mapCloudProviderError(err);
    }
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

  async cleanup(): Promise<void> {
    this.listeners.clear();
    this.recent.length = 0;
    this.pending.stdout = '';
    this.pending.stderr = '';
    await this.options.provider.destroy();
  }

  private ingest(chunk: LogChunk, direct?: (chunk: LogChunk) => void): void {
    const sandboxId = chunk.containerId ?? this.activeId ?? 'cloud-sandbox';
    this.pending[chunk.stream] += chunk.data;
    let newline = this.pending[chunk.stream].indexOf('\n');
    while (newline >= 0) {
      const line = this.pending[chunk.stream].slice(0, newline);
      this.pending[chunk.stream] = this.pending[chunk.stream].slice(newline + 1);
      this.emit({ stream: chunk.stream, data: line, containerId: sandboxId }, direct);
      newline = this.pending[chunk.stream].indexOf('\n');
    }
  }

  private flush(sandboxId: string, direct?: (chunk: LogChunk) => void): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (!this.pending[stream]) continue;
      this.emit({ stream, data: this.pending[stream], containerId: sandboxId }, direct);
      this.pending[stream] = '';
    }
  }

  private emit(chunk: LogChunk, direct?: (chunk: LogChunk) => void): void {
    this.recent.push(chunk);
    if (this.recent.length > LOG_BUFFER_LIMIT) this.recent.shift();
    direct?.(chunk);
    for (const listener of this.listeners) listener(chunk);
    this.options.publishLog?.({
      type: 'sandbox:log',
      stream: chunk.stream,
      line: chunk.data,
      sandboxId: chunk.containerId ?? 'cloud-sandbox',
    });
  }
}

function cap(
  requested: number | undefined,
  configured: number | undefined,
  fallback: number,
  max: number,
): number {
  const value = requested ?? configured ?? fallback;
  return Math.min(max, Math.max(0, value));
}
