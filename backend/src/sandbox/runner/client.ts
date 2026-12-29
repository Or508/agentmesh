import { readFileSync } from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { env } from '../../config/env.js';
import {
  SandboxJobError,
  type ExecutionOptions,
  type ExecutionParams,
  type ExecutionResult,
  type LogChunk,
  type PatchResult,
  type SandboxExecutor,
} from '../types.js';
import { defaultSandboxClientDir } from './paths.js';
import {
  executeJobBody,
  parseSessionOpened,
  readExecutionLine,
  RUNNER_BODY_LIMIT_BYTES,
} from './protocol.js';
import type { SessionStartRequest } from '../session/types.js';

export interface SandboxRunnerClientOptions {
  url: string;
  ca: string | Buffer;
  cert: string | Buffer;
  key: string | Buffer;
  servername?: string;
}

/**
 * API-side executor. It has no Docker client. Privileged calls are `execute` and the
 * session routes. `ping` asks the runner whether the engine is reachable.
 * `cleanup` closes this TLS agent. Session handles must call `destroySession` instead.
 */
export class SandboxRunnerClient implements SandboxExecutor {
  private readonly origin: URL;
  private readonly agent: https.Agent;
  private readonly servername: string | undefined;
  private readonly logListeners = new Set<(chunk: LogChunk) => void>();

  constructor(options: SandboxRunnerClientOptions) {
    const origin = new URL(options.url);
    if (origin.protocol !== 'https:') {
      throw new Error('SANDBOX_RUNNER_URL must use https');
    }
    this.origin = origin;
    this.servername = tlsServerName(options.servername, origin.hostname);
    this.agent = new https.Agent({
      keepAlive: true,
      maxSockets: 8,
      ca: options.ca,
      cert: options.cert,
      key: options.key,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(this.servername ? { servername: this.servername } : {}),
    });
  }

  async ping(): Promise<boolean> {
    try {
      const response = await this.request('GET', '/health', undefined, 3_000);
      if (response.status !== 200) return false;
      const body = JSON.parse(response.body) as { ok?: boolean };
      return body.ok === true;
    } catch {
      return false;
    }
  }

  async startSession(
    request: SessionStartRequest = {},
  ): Promise<{ sessionId: string; containerId: string }> {
    const response = await this.request(
      'POST',
      '/v1/session/start',
      JSON.stringify(request),
      60_000,
    );
    if (response.status !== 201) throw new SandboxJobError(errorMessage(response, 'Session start failed'));
    try {
      return parseSessionOpened(JSON.parse(response.body));
    } catch {
      throw new SandboxJobError('Sandbox runner returned an invalid session');
    }
  }

  execSession(sessionId: string, command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    return this.postCommand(`/v1/session/${encodeURIComponent(sessionId)}/exec`, command, options);
  }

  async resetSession(sessionId: string): Promise<void> {
    const response = await this.request(
      'POST',
      `/v1/session/${encodeURIComponent(sessionId)}/reset`,
      '{}',
      60_000,
    );
    if (response.status !== 200) throw new SandboxJobError(errorMessage(response, 'Session reset failed'));
  }

  async destroySession(sessionId: string): Promise<void> {
    const response = await this.request(
      'DELETE',
      `/v1/session/${encodeURIComponent(sessionId)}`,
      undefined,
      30_000,
    );
    if (response.status === 404) return;
    if (response.status !== 200 && response.status !== 204) {
      throw new SandboxJobError(errorMessage(response, 'Session destroy failed'));
    }
  }

  async execute(command: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
    return this.postCommand('/v1/execute', command, options);
  }

  private async postCommand(
    path: string,
    command: string[],
    options?: ExecutionOptions,
  ): Promise<ExecutionResult> {
    if (command.length === 0) {
      throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
    }
    const shell = !options?.directArgv && command.length === 1 ? command[0] : undefined;
    if (command.length === 1 && !options?.directArgv && !shell) {
      throw new SandboxJobError('command argv must contain between 1 and 64 arguments');
    }
    const params: ExecutionParams = { ...options, command: shell ?? command };
    const timeoutMs = Math.min(180_000, (params.timeoutMs ?? 120_000) + 20_000);
    const pending = { buffer: '', result: undefined as ExecutionResult | undefined, error: '' };
    const response = await this.request(
      'POST',
      path,
      JSON.stringify(executeJobBody(params)),
      timeoutMs,
      params.signal,
      (text) => this.consumeFrames(pending, text, options?.onChunk),
    );
    this.consumeFrames(pending, '', options?.onChunk, true);
    if (pending.error) throw new SandboxJobError(pending.error);
    if (response.status === 200 && pending.result) return pending.result;
    if (response.status === 200) {
      throw new SandboxJobError('Sandbox runner returned an invalid execution result');
    }
    let message = `Sandbox runner rejected the job (${response.status})`;
    try {
      const body = JSON.parse(response.body) as { error?: unknown };
      if (typeof body.error === 'string' && body.error.length > 0) message = body.error;
    } catch {
      // The runner speaks JSON. A non-JSON body stays a status error.
    }
    throw new SandboxJobError(message);
  }

  /** Shell string or argv. Prefer {@link execute}. Kept so existing callers keep working. */
  async executeJob(params: ExecutionParams): Promise<ExecutionResult> {
    const command = typeof params.command === 'string' ? [params.command] : [...params.command];
    const { command: _command, ...options } = params;
    return this.execute(command, options);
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
    this.agent.destroy();
  }

  private consumeFrames(
    pending: { buffer: string; result?: ExecutionResult; error: string },
    text: string,
    onChunk: ((chunk: LogChunk) => void) | undefined,
    flush = false,
  ): void {
    pending.buffer += text;
    if (flush && pending.buffer.trim()) pending.buffer += '\n';
    while (true) {
      const newline = pending.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = pending.buffer.slice(0, newline);
      pending.buffer = pending.buffer.slice(newline + 1);
      let frame;
      try {
        frame = readExecutionLine(line);
      } catch {
        pending.error = 'Sandbox runner returned an invalid execution result';
        return;
      }
      if (frame.kind === 'log') this.publishChunk(frame.chunk, onChunk);
      else if (frame.kind === 'result') pending.result = frame.result;
      else if (frame.kind === 'error') pending.error = frame.message;
    }
  }

  private publishChunk(chunk: LogChunk, direct?: (chunk: LogChunk) => void): void {
    direct?.(chunk);
    for (const listener of this.logListeners) listener(chunk);
  }

  private request(
    method: string,
    path: string,
    body: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
    onText?: (text: string) => void,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SandboxJobError('Execution was aborted before the runner was contacted'));
        return;
      }
      const req = https.request(
        {
          protocol: this.origin.protocol,
          hostname: this.origin.hostname,
          port: this.origin.port,
          path,
          method,
          agent: this.agent,
          ...(this.servername ? { servername: this.servername } : {}),
          ca: this.agent.options.ca,
          cert: this.agent.options.cert,
          key: this.agent.options.key,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          headers: body
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > RUNNER_BODY_LIMIT_BYTES) {
              req.destroy(new SandboxJobError('Sandbox runner response exceeds 20 MiB'));
              return;
            }
            if ((res.statusCode ?? 0) === 200) onText?.(chunk.toString('utf8'));
            chunks.push(chunk);
          });
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
          });
        },
      );

      const fail = (err: unknown) => {
        if (signal?.aborted) {
          reject(new SandboxJobError('Execution was aborted'));
          return;
        }
        reject(err instanceof Error ? err : new Error('Sandbox runner request failed'));
      };
      req.on('error', fail);
      req.setTimeout(timeoutMs, () => {
        req.destroy(new SandboxJobError('Sandbox runner timed out'));
      });
      if (signal) {
        const onAbort = () => req.destroy();
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
      }
      if (body) req.write(body);
      req.end();
    });
  }
}

export function createSandboxRunnerClient(): SandboxRunnerClient {
  const directory = env.SANDBOX_CLIENT_DIR ?? defaultSandboxClientDir();
  const caPath = env.SANDBOX_RUNNER_CA_FILE ?? join(directory, 'ca.crt');
  const certPath = env.SANDBOX_RUNNER_CERT_FILE ?? join(directory, 'client.crt');
  const keyPath = env.SANDBOX_RUNNER_KEY_FILE ?? join(directory, 'client.key');
  return new SandboxRunnerClient({
    url: env.SANDBOX_RUNNER_URL,
    ca: readRequired(caPath),
    cert: readRequired(certPath),
    key: readRequired(keyPath),
    ...(env.SANDBOX_RUNNER_SERVERNAME ? { servername: env.SANDBOX_RUNNER_SERVERNAME } : {}),
  });
}

/** IP literals are not valid SNI names and make Node emit DEP0123. The certificate IP SAN still matches. */
function tlsServerName(explicit: string | undefined, hostname: string): string | undefined {
  if (explicit) return explicit;
  if (isIP(hostname)) return undefined;
  return hostname;
}

function errorMessage(response: { status: number; body: string }, fallback: string): string {
  try {
    const body = JSON.parse(response.body) as { error?: unknown };
    if (typeof body.error === 'string' && body.error.length > 0) return body.error;
  } catch {
    // The runner speaks JSON. A non-JSON body stays a status error.
  }
  return `${fallback} (${response.status})`;
}

function readRequired(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Sandbox runner credential ${path} is missing. Run npm run dev:certs, start the runner with npm run dev:runner, or set MOCK_SANDBOX=true for a local mock.`,
      );
    }
    throw err;
  }
}
