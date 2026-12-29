import { ConfigurationError } from '../../lib/errors.js';
import { cloudIsolation } from '../policy/isolation.js';
import type { ExecutionFile, LogChunk } from '../types.js';
import { CloudProviderError, type CloudFaultCode } from './errors.js';

export interface CloudRunRequest {
  command: string[];
  files?: readonly ExecutionFile[];
  env?: Readonly<Record<string, string>>;
  timeoutMs: number;
  memoryMb: number;
  cpus: number;
  image: string;
  signal?: AbortSignal;
  onChunk: (chunk: LogChunk) => void;
}

export interface CloudRunResult {
  id: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  oomKilled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

/** Ephemeral microVM or container session. Credentials stay on the provider. */
export interface CloudSandboxProvider {
  ping(): Promise<boolean>;
  run(request: CloudRunRequest): Promise<CloudRunResult>;
  destroy(): Promise<void>;
}

export interface HttpCloudProviderOptions {
  url: string;
  apiKey: string;
  template?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const SECRET_ENV = /^(AWS_|GITHUB_TOKEN|SANDBOX_CLOUD_|GEMINI_|OPENAI_|ANTHROPIC_|NPM_TOKEN)/;

/** Drops control-plane secrets before they can enter the guest. */
export function guestEnvironment(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (SECRET_ENV.test(key)) continue;
    next[key] = value;
  }
  return next;
}

export function createHttpCloudProvider(options: HttpCloudProviderOptions): CloudSandboxProvider {
  if (!options.url)
    throw new ConfigurationError('SANDBOX_CLOUD_URL is required for the cloud sandbox');
  if (!options.apiKey) {
    throw new ConfigurationError('SANDBOX_CLOUD_API_KEY is required for the cloud sandbox');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = options.url.replace(/\/$/, '');
  const template = options.template ?? 'agentmesh-sandbox';

  return {
    async ping() {
      const response = await fetchImpl(`${origin}/health`, {
        headers: { authorization: `Bearer ${options.apiKey}` },
      });
      if (!response.ok) return false;
      const body = (await response.json()) as { ok?: boolean };
      return body.ok === true;
    },

    async run(request) {
      const started = Date.now();
      let response: Response;
      try {
        response = await fetchImpl(`${origin}/v1/sandboxes`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            command: request.command,
            files: request.files ?? [],
            env: guestEnvironment(request.env),
            timeoutMs: request.timeoutMs,
            memoryMb: request.memoryMb,
            cpus: request.cpus,
            image: request.image || template,
            network: 'none',
            isolation: cloudIsolation({ memoryMb: request.memoryMb, cpus: request.cpus }),
          }),
          signal: request.signal,
        });
      } catch (err) {
        if (request.signal?.aborted)
          throw new CloudProviderError('Cloud sandbox aborted', 'timeout');
        throw new CloudProviderError(
          err instanceof Error ? err.message : 'Cloud sandbox connection dropped',
          'network',
        );
      }
      if (!response.ok) throw providerStatus(response.status, await response.text());
      if (!response.body)
        throw new CloudProviderError('Cloud sandbox returned an empty body', 'unavailable');
      return readRunStream(response.body, request.onChunk, started);
    },

    async destroy() {},
  };
}

function providerStatus(status: number, body: string): CloudProviderError {
  let message = `Cloud sandbox rejected the job (${status})`;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; code?: unknown };
    if (typeof parsed.error === 'string' && parsed.error) message = parsed.error;
    if (typeof parsed.code === 'string') {
      return new CloudProviderError(message, asCode(parsed.code, status), status);
    }
  } catch {
    // A non-JSON error body still maps by status.
  }
  return new CloudProviderError(message, asCode(undefined, status), status);
}

function asCode(code: string | undefined, status: number): CloudFaultCode {
  if (
    code === 'cold_start' ||
    code === 'rate_limited' ||
    code === 'timeout' ||
    code === 'network' ||
    code === 'unavailable'
  ) {
    return code;
  }
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'cold_start';
  if (status === 408 || status === 504) return 'timeout';
  return 'unavailable';
}

async function readRunStream(
  body: ReadableStream<Uint8Array>,
  onChunk: (chunk: LogChunk) => void,
  started: number,
): Promise<CloudRunResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: CloudRunResult | undefined;
  while (true) {
    const step = await reader.read();
    buffer += decoder.decode(step.value ?? new Uint8Array(), { stream: !step.done });
    if (step.done) buffer += '\n';
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) result = consumeFrame(line, onChunk, result);
      newline = buffer.indexOf('\n');
    }
    if (step.done) break;
  }
  if (!result) throw new CloudProviderError('Cloud sandbox returned no result', 'unavailable');
  if (!result.durationMs) result.durationMs = Date.now() - started;
  return result;
}

function consumeFrame(
  line: string,
  onChunk: (chunk: LogChunk) => void,
  current: CloudRunResult | undefined,
): CloudRunResult | undefined {
  const frame = JSON.parse(line) as {
    type?: string;
    stream?: 'stdout' | 'stderr';
    data?: string;
    sandboxId?: string;
    id?: string;
    exitCode?: number;
    timedOut?: boolean;
    aborted?: boolean;
    oomKilled?: boolean;
    durationMs?: number;
    stdout?: string;
    stderr?: string;
  };
  if (frame.type === 'log' && (frame.stream === 'stdout' || frame.stream === 'stderr')) {
    onChunk({
      stream: frame.stream,
      data: frame.data ?? '',
      ...(frame.sandboxId ? { containerId: frame.sandboxId } : {}),
    });
    return current;
  }
  if (frame.type === 'result') {
    return {
      id: frame.id ?? frame.sandboxId ?? 'cloud-sandbox',
      exitCode: frame.exitCode ?? 1,
      timedOut: frame.timedOut === true,
      aborted: frame.aborted === true,
      oomKilled: frame.oomKilled === true,
      durationMs: frame.durationMs ?? 0,
      stdout: frame.stdout ?? '',
      stderr: frame.stderr ?? '',
    };
  }
  return current;
}
