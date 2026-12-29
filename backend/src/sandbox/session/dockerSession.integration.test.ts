import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../config/env.js';
import { IncidentSandbox } from '../incidentSandbox.js';
import { defaultEngineSocket } from '../policy/endpoint.js';
import { startDockerPolicyProxy, type DockerPolicyProxy } from '../policy/proxy.js';
import { SANDBOX_ENGINE_IMAGE } from '../types.js';
import { DockerSessionEngine } from './dockerSession.js';
import type { LiveSession } from './types.js';

const required = process.env.SANDBOX_ENGINE_INTEGRATION === '1';

function probeEngine(): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', SANDBOX_ENGINE_IMAGE], {
      stdio: 'ignore',
      timeout: 20_000,
    });
    return true;
  } catch {
    return false;
  }
}

const engineReady = probeEngine();

describe.skipIf(!required && !engineReady)('docker session through the policy', () => {
  let proxy: DockerPolicyProxy;
  let session: LiveSession;

  beforeAll(async () => {
    if (!engineReady) throw new Error(`Sandbox engine image ${SANDBOX_ENGINE_IMAGE} is missing`);
    const listenPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\agentmesh-session-${randomUUID()}`
        : join(tmpdir(), `agentmesh-session-${randomUUID()}.sock`);
    proxy = await startDockerPolicyProxy({
      listenPath,
      upstreamPath: env.DOCKER_SOCKET_PATH ?? defaultEngineSocket(),
      workspaceRoot: tmpdir(),
    });
    const engine = new DockerSessionEngine({
      docker: new Docker({ socketPath: proxy.socketPath }),
      timeoutMs: 30_000,
    });
    session = await engine.start();
  }, 60_000);

  afterAll(async () => {
    await session?.cleanup();
    await proxy?.close();
  });

  it('runs shell strings with env and streams output', async () => {
    const lines: string[] = [];
    const stop = session.streamLogs((chunk) => lines.push(chunk.data));
    const result = await session.exec(['echo "value=$PROBE"'], { env: { PROBE: 'ok' } });
    stop();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('value=ok');
    expect(lines).toEqual(['value=ok']);
  }, 60_000);

  it('replaces the workspace on every command that brings files', async () => {
    await session.exec(['touch leftover && echo x > a.txt'], {
      files: [{ path: 'a.txt', content: 'one\n' }],
    });
    const result = await session.exec(['ls -A && cat a.txt'], {
      files: [{ path: 'a.txt', content: 'two\n' }],
    });
    expect(result.stdout).toBe('a.txt\ntwo');
  }, 60_000);

  it('stops a command at its timeout and stays usable', async () => {
    const result = await session.exec(['sleep 30 & sleep 30'], { timeoutMs: 1_000 });
    expect(result.timedOut).toBe(true);
    const next = await session.exec(['echo alive']);
    expect(next.stdout).toBe('alive');
  }, 60_000);

  it('reproduces and verifies an incident in the same container', async () => {
    const files = [
      { path: 'src/value.js', content: 'module.exports = 1;\n' },
      {
        path: 'check.js',
        content: "process.exit(require('./src/value.js') === 2 ? 0 : 1);\n",
      },
    ];
    const sandbox = new IncidentSandbox(
      session,
      {
        testCommand: 'node check.js',
        typecheckCommand: '',
        regressionCommand: '',
        sourceDirs: ['.'],
        testDirs: [],
      },
      { files, sources: [] },
    );
    const reproduced = await sandbox.runTests();
    expect(reproduced.passed).toBe(false);
    const diff = [
      'diff --git a/src/value.js b/src/value.js',
      '--- a/src/value.js',
      '+++ b/src/value.js',
      '@@ -1 +1 @@',
      '-module.exports = 1;',
      '+module.exports = 2;',
      '',
    ].join('\n');
    const verified = await sandbox.applyPatchAndRunTests(diff);
    expect(verified.applied).toBe(true);
    expect(verified.passed).toBe(true);
    expect(verified.containerId).toBe(session.containerId);
  }, 90_000);

  it('resets to an empty workspace', async () => {
    await session.reset();
    const result = await session.exec(['ls -A']);
    expect(result.stdout).toBe('.git');
  }, 60_000);
});
