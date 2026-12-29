import { describe, expect, it, vi } from 'vitest';
import { createHealingCursor } from '../../../domain/healing/types.js';
import { transitionHealingLoop } from '../../../domain/healing/transition.js';
import { InfraFailureError } from '../../../lib/errors.js';
import { createSandboxExecutor } from '../../factory.js';
import { sandboxInfraFault } from '../../infraFault.js';
import type { CloudRunRequest, CloudSandboxProvider } from '../provider.js';
import { createHttpCloudProvider, guestEnvironment } from '../provider.js';
import { CloudSandboxAdapter } from '../CloudSandboxAdapter.js';
import { CloudProviderError, mapCloudProviderError } from '../errors.js';

function provider(run: CloudSandboxProvider['run']): CloudSandboxProvider {
  return { ping: async () => true, run, destroy: async () => undefined };
}

describe('CloudSandboxAdapter', () => {
  it('streams partial chunks as sandbox:log lines and replays the buffer', async () => {
    const events: { type: string; line: string; stream: string }[] = [];
    const adapter = new CloudSandboxAdapter({
      provider: provider(async (request) => {
        request.onChunk({ stream: 'stdout', data: 'hel', containerId: 'vm-1' });
        request.onChunk({ stream: 'stdout', data: 'lo\nworld', containerId: 'vm-1' });
        request.onChunk({ stream: 'stderr', data: 'warn\n', containerId: 'vm-1' });
        return {
          id: 'vm-1',
          exitCode: 0,
          timedOut: false,
          aborted: false,
          oomKilled: false,
          durationMs: 4,
          stdout: 'hello\nworld',
          stderr: 'warn\n',
        };
      }),
      publishLog: (event) => events.push(event),
    });

    const live: string[] = [];
    const stop = adapter.streamLogs((chunk) => live.push(chunk.data));
    const result = await adapter.execute(['npm', 'test']);
    stop();
    const replay: string[] = [];
    adapter.streamLogs((chunk) => replay.push(chunk.data));

    expect(result).toMatchObject({ containerId: 'vm-1', exitCode: 0, stdout: 'hello\nworld' });
    expect(live).toEqual(['hello', 'warn', 'world']);
    expect(replay).toEqual(['hello', 'warn', 'world']);
    expect(events).toEqual([
      { type: 'sandbox:log', stream: 'stdout', line: 'hello', sandboxId: 'vm-1' },
      { type: 'sandbox:log', stream: 'stderr', line: 'warn', sandboxId: 'vm-1' },
      { type: 'sandbox:log', stream: 'stdout', line: 'world', sandboxId: 'vm-1' },
    ]);
  });

  it('keeps the cloud API key out of the guest environment', async () => {
    let forwarded: Record<string, string> | undefined;
    const adapter = new CloudSandboxAdapter({
      provider: provider(async (request) => {
        forwarded = { ...request.env };
        return emptyResult();
      }),
    });
    await adapter.execute(['node', '-e', 'process.exit(0)'], {
      env: { CI: 'true', SANDBOX_CLOUD_API_KEY: 'secret', GITHUB_TOKEN: 'gh' },
    });
    expect(forwarded).toEqual({ CI: 'true' });
    expect(guestEnvironment({ NPM_TOKEN: 'n', PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });

  it.each([
    { error: new CloudProviderError('booting', 'cold_start', 503), message: 'cold start' },
    { error: new CloudProviderError('slow down', 'rate_limited', 429), message: 'rate limited' },
    { error: new CloudProviderError('dropped', 'network'), message: 'connection dropped' },
    { error: { status: 504, code: 'timeout' }, message: 'timed out' },
  ])('maps $message to an infrastructure fault', async ({ error, message }) => {
    const adapter = new CloudSandboxAdapter({
      provider: provider(async () => {
        throw error;
      }),
    });
    const thrown = await adapter.execute(['npm', 'test']).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(thrown).toBeInstanceOf(InfraFailureError);
    expect((thrown as Error).message).toContain(message);

    const signal = sandboxInfraFault(thrown);
    expect(signal?.type).toBe('infra_fault');
    const cursor = createHealingCursor({
      maxPatchAttempts: 4,
      maxModelCalls: 4,
      maxInfraRetries: 2,
    });
    cursor.phase = 'proposing';
    const next = transitionHealingLoop(cursor, signal!);
    expect(next.cursor.phase).toBe('proposing');
    expect(next.cursor.budgets.infraFaults).toBe(1);
    expect(next.cursor.budgets.patchAttempts).toBe(0);
    expect(next.cursor.budgets.modelCalls).toBe(0);
  });
});

describe('HTTP cloud provider', () => {
  it('forwards streamed log frames before the result', async () => {
    const lines = [
      JSON.stringify({ type: 'log', stream: 'stdout', data: 'tap\n', sandboxId: 'vm-9' }),
      JSON.stringify({
        type: 'result',
        id: 'vm-9',
        exitCode: 1,
        stdout: 'tap\n',
        stderr: '',
        durationMs: 8,
      }),
    ];
    let requestBody = '';
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      requestBody = String(init?.body ?? '');
      return new Response(`${lines.join('\n')}\n`, { status: 200 });
    });
    const cloud = createHttpCloudProvider({
      url: 'https://sandbox.example',
      apiKey: 'key',
      fetchImpl: fetchImpl as typeof fetch,
    });
    const chunks: string[] = [];
    const result = await cloud.run({
      command: ['npm', 'test'],
      timeoutMs: 1000,
      memoryMb: 128,
      cpus: 1,
      image: 'agentmesh-sandbox',
      onChunk: (chunk) => chunks.push(chunk.data),
    });
    expect(chunks).toEqual(['tap\n']);
    expect(result).toMatchObject({ id: 'vm-9', exitCode: 1 });
    const body = JSON.parse(requestBody) as {
      network: string;
      env: Record<string, string>;
      isolation: { user: string; readonlyRootfs: boolean; capDrop: string[]; network: string };
    };
    expect(body.network).toBe('none');
    expect(body.isolation).toMatchObject({
      user: '10001:10001',
      readonlyRootfs: true,
      capDrop: ['ALL'],
      network: 'none',
    });
    expect(body.env).toEqual({});
  });

  it('turns an HTTP 429 into a provider rate-limit error', async () => {
    const cloud = createHttpCloudProvider({
      url: 'https://sandbox.example',
      apiKey: 'key',
      fetchImpl: (async () =>
        new Response('{"error":"slow down"}', { status: 429 })) as typeof fetch,
    });
    await expect(cloud.run(blankRequest())).rejects.toMatchObject({
      name: 'CloudProviderError',
      code: 'rate_limited',
      status: 429,
    });
    expect(
      mapCloudProviderError(new CloudProviderError('slow down', 'rate_limited', 429)),
    ).toMatchObject({
      name: 'InfraFailureError',
      message: 'Cloud sandbox rate limited',
    });
  });
});

describe('createSandboxExecutor', () => {
  it.each(['docker', 'cloud', 'mock'] as const)('resolves the %s backend', (backend) => {
    const docker = vi.fn(() => ({ name: 'docker' }) as never);
    const cloud = vi.fn(() => ({ name: 'cloud' }) as never);
    const mock = vi.fn(() => ({ name: 'mock' }) as never);
    const executor = createSandboxExecutor({ backend, allowMock: true }, { docker, cloud, mock });
    expect(executor).toEqual({ name: backend });
    expect(docker).toHaveBeenCalledTimes(backend === 'docker' ? 1 : 0);
    expect(cloud).toHaveBeenCalledTimes(backend === 'cloud' ? 1 : 0);
    expect(mock).toHaveBeenCalledTimes(backend === 'mock' ? 1 : 0);
  });

  it('refuses the mock backend when production disallows it', () => {
    expect(() => createSandboxExecutor({ backend: 'mock', allowMock: false })).toThrow(
      /not available in production/,
    );
  });
});

function emptyResult() {
  return {
    id: 'vm-0',
    exitCode: 0,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 1,
    stdout: '',
    stderr: '',
  };
}

function blankRequest(): CloudRunRequest {
  return {
    command: ['npm', 'test'],
    timeoutMs: 1000,
    memoryMb: 128,
    cpus: 1,
    image: 'agentmesh-sandbox',
    onChunk: () => undefined,
  };
}
