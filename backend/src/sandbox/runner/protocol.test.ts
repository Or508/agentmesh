import https from 'node:https';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecutionOptions, ExecutionResult } from '../types.js';
import { SandboxRunnerClient } from './client.js';
import { readExecutionLine } from './protocol.js';
import { startSandboxRunner, type SandboxRunnerServer } from './server.js';
import { createSandboxTls, publishClientCredentials, type SandboxTlsMaterial } from './tls.js';

const result: ExecutionResult = {
  jobId: 'job-1',
  containerId: 'container-1',
  exitCode: 0,
  timedOut: false,
  aborted: false,
  oomKilled: false,
  durationMs: 4,
  stdout: 'ok',
  stderr: '',
  output: 'ok',
};

describe('execution frames', () => {
  it('reads a log chunk and the final result', async () => {
    expect(readExecutionLine('{"type":"log","stream":"stdout","data":"hi"}')).toEqual({
      kind: 'log',
      chunk: { stream: 'stdout', data: 'hi' },
    });
    const resultLine = readExecutionLine(
      JSON.stringify({
        type: 'result',
        result: {
          jobId: 'job-1',
          containerId: 'container-1',
          exitCode: 0,
          timedOut: false,
          aborted: false,
          oomKilled: false,
          durationMs: 4,
          stdout: 'ok',
          stderr: '',
          output: 'ok',
        },
      }),
    );
    expect(resultLine).toMatchObject({ kind: 'result', result: { stdout: 'ok' } });
  });
});

describe('sandbox runner protocol', () => {
  let material: SandboxTlsMaterial;
  let other: SandboxTlsMaterial;
  let runner: SandboxRunnerServer;
  let seen: ({ command: string[] } & ExecutionOptions) | undefined;

  beforeAll(async () => {
    material = await createSandboxTls();
    other = await createSandboxTls();
    runner = await startSandboxRunner({
      host: '127.0.0.1',
      port: 0,
      material,
      executor: {
        async ping() {
          return true;
        },
        async execute(command, options) {
          seen = { command, ...options };
          if (command[0] === 'block') {
            await new Promise<void>((resolve) => {
              if (options?.signal?.aborted) {
                resolve();
                return;
              }
              options?.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return { ...result, aborted: true };
          }
          return result;
        },
        async applyPatch() {
          return { applied: false, exitCode: 1, stdout: '', stderr: '' };
        },
        streamLogs() {
          return () => undefined;
        },
        async cleanup() {},
      },
    });
  }, 60_000);

  afterAll(async () => {
    await runner.close();
  });

  it('runs executeJob over mutual TLS and does not accept an image override', async () => {
    const client = clientFor(material);
    const got = await client.executeJob({
      command: 'npm test',
      files: [{ path: 'src/a.js', content: '1' }],
      image: 'alpine:latest',
    });
    expect(got).toEqual(result);
    expect(seen?.command).toEqual(['npm test']);
    expect(seen).not.toHaveProperty('image');
    expect(await client.ping()).toBe(true);
  });

  it('rejects a handshake that presents no client certificate', async () => {
    await expect(anonymousGet(material.caCertPem)).rejects.toThrow();
  });

  it('rejects a client certificate signed by a different CA', async () => {
    const client = new SandboxRunnerClient({
      url: `https://127.0.0.1:${runner.port}`,
      ca: material.caCertPem,
      cert: other.clientCertPem,
      key: other.clientKeyPem,
      servername: 'localhost',
    });
    await expect(client.ping()).resolves.toBe(false);
    await expect(client.executeJob({ command: 'npm test' })).rejects.toThrow();
  });

  it('rejects a request that tries to select the container image', async () => {
    const status = await postJson(material, { command: 'npm test', image: 'alpine:latest' });
    expect(status).toBe(400);
    expect(seen?.command).not.toBe('alpine:latest');
  });

  it('aborts the job when the caller cancels', async () => {
    const client = clientFor(material);
    const abort = new AbortController();
    const pending = client.executeJob({ command: 'block', signal: abort.signal });
    setTimeout(() => abort.abort(), 30);
    await expect(pending).rejects.toThrow(/aborted/i);
  });

  it('publishes the client certificate without the server private key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentmesh-client-'));
    await publishClientCredentials(directory, material);
    const names = await readdir(directory);
    expect(names).toEqual(expect.arrayContaining(['ca.crt', 'client.crt', 'client.key']));
    expect(names).not.toContain('server.key');
    expect(names).not.toContain('ca.key');
  });

  function clientFor(tls: SandboxTlsMaterial): SandboxRunnerClient {
    return new SandboxRunnerClient({
      url: `https://127.0.0.1:${runner.port}`,
      ca: tls.caCertPem,
      cert: tls.clientCertPem,
      key: tls.clientKeyPem,
      servername: 'localhost',
    });
  }

  function anonymousGet(ca: string): Promise<void> {
    return new Promise((_resolve, reject) => {
      const req = https.get(
        {
          host: '127.0.0.1',
          port: runner.port,
          path: '/health',
          ca,
          servername: 'localhost',
          rejectUnauthorized: true,
        },
        () => reject(new Error('anonymous handshake was accepted')),
      );
      req.on('error', (err) => reject(err));
    });
  }

  function postJson(tls: SandboxTlsMaterial, body: unknown): Promise<number> {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: '127.0.0.1',
          port: runner.port,
          path: '/v1/execute',
          method: 'POST',
          ca: tls.caCertPem,
          cert: tls.clientCertPem,
          key: tls.clientKeyPem,
          servername: 'localhost',
          rejectUnauthorized: true,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }
});
