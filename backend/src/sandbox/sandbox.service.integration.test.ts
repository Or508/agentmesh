import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it, beforeAll } from 'vitest';
import { createDockerClient } from './dockerClient.js';
import { SandboxService } from './sandbox.service.js';
import { SANDBOX_ENGINE_IMAGE, type ExecutionResult } from './types.js';

const required = process.env.SANDBOX_ENGINE_INTEGRATION === '1';

function probeEngine(): boolean {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'ignore',
      timeout: 20_000,
    });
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

interface ProbeReport {
  uid: number;
  gid: number;
  rootCode: string;
  interfaces: string[];
  netError: string;
  payload: string;
  memoryMax: string | null;
  cpuMax: string | null;
}

const PROBE_JS = `
const fs = require('fs');
const net = require('net');

function fail(message) {
  console.error(message);
  process.exit(1);
}

const uid = process.getuid();
const gid = process.getgid();
if (uid !== 10001 || gid !== 10001) fail('expected uid/gid 10001 but got ' + uid + ':' + gid);

const payload = fs.readFileSync('/workspace/payload.txt', 'utf8');
if (payload !== 'hello-sandbox') fail('payload mismatch: ' + payload);
fs.writeFileSync('/workspace/artifact.txt', 'written');
fs.mkdirSync('/workspace/nested');
fs.writeFileSync('/workspace/nested/child.txt', 'child');
fs.writeFileSync('/tmp/scratch.txt', 'tmp');

let rootCode = 'wrote';
try {
  fs.writeFileSync('/etc/agentmesh-pwned', 'no');
} catch (err) {
  rootCode = err.code || 'error';
}
if (rootCode === 'wrote') fail('root filesystem is writable');

const interfaces = fs.readdirSync('/sys/class/net').sort();
if (interfaces.length !== 1 || interfaces[0] !== 'lo') {
  fail('unexpected network interfaces: ' + interfaces.join(','));
}

const status = fs.readFileSync('/proc/self/status', 'utf8');
for (const name of ['CapEff', 'CapPrm', 'CapAmb']) {
  const match = status.match(new RegExp('^' + name + ':\\\\s*([0-9a-fA-F]+)', 'm'));
  if (!match || !/^0+$/.test(match[1])) fail(name + ' is not zero');
}

let memoryMax = null;
for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
  try { memoryMax = fs.readFileSync(p, 'utf8').trim(); break; } catch (err) { memoryMax = null; }
}
let cpuMax = null;
for (const p of ['/sys/fs/cgroup/cpu.max', '/sys/fs/cgroup/cpu/cpu.cfs_quota_us']) {
  try { cpuMax = fs.readFileSync(p, 'utf8').trim(); break; } catch (err) { cpuMax = null; }
}

const socket = net.connect({ host: '203.0.113.1', port: 81 });
socket.setTimeout(1000);
socket.on('connect', () => fail('network connect succeeded'));
socket.on('timeout', () => fail('network connect timed out'));
socket.on('error', (err) => {
  socket.destroy();
  console.log(JSON.stringify({
    uid, gid, rootCode, interfaces, netError: err.code || 'error', payload, memoryMax, cpuMax,
  }));
  process.exit(0);
});
`;

async function expectClean(jobId: string): Promise<void> {
  const docker = createDockerClient();
  const containers = await docker.listContainers({
    all: true,
    filters: { label: [`agentmesh.job=${jobId}`] },
  });
  expect(containers).toEqual([]);
  const dirs = readdirSync(tmpdir()).filter((name) =>
    name.startsWith(`agentmesh-sandbox-${jobId}`),
  );
  expect(dirs).toEqual([]);
}

describe.skipIf(!required && !engineReady)('Sandbox execution engine', () => {
  const service = new SandboxService();

  beforeAll(() => {
    if (!engineReady) {
      throw new Error(
        `Sandbox engine image ${SANDBOX_ENGINE_IMAGE} is not available. Start Docker and run npm run sandbox:engine:build.`,
      );
    }
  });

  it('runs a successful job as non-root with no network and a read-only root', async () => {
    const result = await service.executeJob({
      command: 'node probe.js',
      timeoutMs: 30_000,
      files: [
        { path: 'payload.txt', content: 'hello-sandbox' },
        { path: 'probe.js', content: PROBE_JS },
      ],
    });

    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
    const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as ProbeReport;
    expect(report.uid).toBe(10001);
    expect(report.gid).toBe(10001);
    expect(['EROFS', 'EACCES', 'EPERM']).toContain(report.rootCode);
    expect(report.interfaces).toEqual(['lo']);
    expect(report.netError).not.toBe('');
    expect(report.payload).toBe('hello-sandbox');
    if (report.memoryMax && report.memoryMax !== 'max') {
      expect(Number(report.memoryMax)).toBeLessThanOrEqual(512 * 1024 * 1024);
    }
    if (report.cpuMax && /^\d+\s+\d+$/.test(report.cpuMax)) {
      const [quota, period] = report.cpuMax.split(/\s+/).map(Number);
      expect(quota! / period!).toBeLessThanOrEqual(1);
      expect(quota! / period!).toBeGreaterThan(0);
    }
    expect(result.durationMs).toBeGreaterThan(0);
    expect(result.durationMs).toBeLessThan(30_000);
    await expectClean(result.jobId);
  }, 60_000);

  it('returns a non-zero exit code when npm test fails', async () => {
    const result = await service.executeJob({
      command: 'npm test',
      timeoutMs: 45_000,
      files: [
        {
          path: 'package.json',
          content: JSON.stringify({
            name: 'sandbox-job',
            private: true,
            scripts: { test: 'node --test' },
          }),
        },
        {
          path: 'fail.test.js',
          content: [
            "const test = require('node:test');",
            "const assert = require('node:assert/strict');",
            "test('checkout total', () => { assert.equal(1 + 1, 3); });",
            '',
          ].join('\n'),
        },
      ],
    });

    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/AssertionError|not equal/);
    await expectClean(result.jobId);
  }, 60_000);

  it('SIGKILLs a command that ignores SIGTERM once the timeout fires', async () => {
    const result: ExecutionResult = await service.executeJob({
      command:
        "node -e \"process.on('SIGTERM', function () {}); process.on('SIGINT', function () {}); setInterval(function () {}, 1000);\"",
      timeoutMs: 3_000,
    });

    expect(result.timedOut).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.exitCode).toBe(137);
    expect(result.durationMs).toBeGreaterThanOrEqual(3_000);
    await expectClean(result.jobId);
  }, 60_000);

  it('runs a passing pytest module from the mounted workspace', async () => {
    const result = await service.executeJob({
      command: 'pytest -p no:cacheprovider --tb=short probe_test.py',
      timeoutMs: 30_000,
      files: [
        {
          path: 'probe_test.py',
          content: 'def test_passes():\n    assert 2 + 2 == 4\n',
        },
      ],
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/passed/);
    await expectClean(result.jobId);
  }, 60_000);
});
