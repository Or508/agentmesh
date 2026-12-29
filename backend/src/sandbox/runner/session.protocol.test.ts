import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemorySessionEngine } from '../session/memorySession.js';
import { SandboxRunnerClient } from './client.js';
import { startSandboxRunner, type SandboxRunnerServer } from './server.js';
import { createSandboxTls, type SandboxTlsMaterial } from './tls.js';

describe('sandbox session protocol', () => {
  let material: SandboxTlsMaterial;
  let runner: SandboxRunnerServer;
  let client: SandboxRunnerClient;
  const engine = new MemorySessionEngine();

  beforeAll(async () => {
    material = await createSandboxTls();
    runner = await startSandboxRunner({
      host: '127.0.0.1',
      port: 0,
      material,
      sessions: engine,
      executor: {
        async ping() {
          return true;
        },
        async execute() {
          throw new Error('one-shot execute is not the session path');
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
    client = new SandboxRunnerClient({
      url: `https://127.0.0.1:${runner.port}`,
      ca: material.caCertPem,
      cert: material.clientCertPem,
      key: material.clientKeyPem,
      servername: 'localhost',
    });
  }, 60_000);

  afterAll(async () => {
    await client.cleanup();
    await runner.close();
  });

  it('keeps a one-element argv direct on the runner side', async () => {
    const seen: (boolean | undefined)[] = [];
    const start = engine.start.bind(engine);
    engine.start = async (request) => {
      const session = await start(request);
      const exec = session.exec.bind(session);
      session.exec = (command, options) => {
        seen.push(options?.directArgv);
        return exec(command, options);
      };
      return session;
    };
    try {
      const opened = await client.startSession();
      await client.execSession(opened.sessionId, ['pytest'], { directArgv: true });
      await client.execSession(opened.sessionId, ['npm test']);
      await client.destroySession(opened.sessionId);
    } finally {
      engine.start = start;
      engine.starts = 0;
      engine.destroyed = 0;
    }
    expect(seen).toEqual([true, undefined]);
  });

  it('executes twice in one container, resets it, then destroys it', async () => {
    const logs: string[] = [];
    const opened = await client.startSession({
      files: [{ path: 'src/a.js', content: '1' }],
    });
    const first = await client.execSession(opened.sessionId, ['npm', 'test'], {
      onChunk: (chunk) => logs.push(chunk.data),
    });
    const second = await client.execSession(opened.sessionId, ['node', '--test']);

    expect(first.containerId).toBe(opened.containerId);
    expect(second.containerId).toBe(opened.containerId);
    expect(logs.join('')).toContain('npm test');
    expect(engine.starts).toBe(1);

    await client.resetSession(opened.sessionId);
    expect(engine.resets).toBe(1);
    expect(engine.destroyed).toBe(0);
    expect(engine.resetCommands).toEqual(
      expect.arrayContaining(['git reset --hard && git clean -fd']),
    );

    const third = await client.execSession(opened.sessionId, ['true']);
    expect(third.containerId).toBe(opened.containerId);

    await client.destroySession(opened.sessionId);
    expect(engine.destroyed).toBe(1);
    await expect(client.execSession(opened.sessionId, ['true'])).rejects.toThrow(/not found/i);
  });
});
