/**
 * External request → repair API → sandbox engine → verified patch.
 *
 * The model is scripted so the run does not need an API key. The failing
 * test and the patch verification both execute inside the hardened container.
 * A first proposal whose diff escapes the workspace must be rejected; the
 * second proposal must make `node --test` pass.
 */
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { RepairService } from '../agent/repair.service.js';
import type { RepairContext } from '../agent/types.js';
import { defaultRepairTraceDir } from '../api/repair.trace.js';
import { createApp } from '../http/app.js';
import type { Services } from '../services.js';
import { SandboxService } from '../sandbox/sandbox.service.js';
import { SANDBOX_ENGINE_IMAGE } from '../sandbox/types.js';

const BROKEN = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';
const FIXED = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const TEST_FILE = [
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../src/math.js');",
  "test('adds', () => { assert.equal(add(2, 3), 5); });",
  '',
].join('\n');

const ESCAPING_DIFF = [
  'diff --git a/../../etc/passwd b/../../etc/passwd',
  '--- a/../../etc/passwd',
  '+++ b/../../etc/passwd',
  '@@ -1 +1 @@',
  '-x',
  '+y',
].join('\n');

interface RepairJobBody {
  status: string;
  iterations: number | null;
  diffs: string[];
  baseline: { exitCode: number; stdout: string; stderr: string } | null;
  logs: { exitCode: number } | null;
  history: { applied: boolean; error?: string }[];
  files: { path: string; content: string }[] | null;
  error?: string;
}

function requireEngine(): void {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'ignore',
      timeout: 20_000,
    });
    execFileSync('docker', ['image', 'inspect', SANDBOX_ENGINE_IMAGE], {
      stdio: 'ignore',
      timeout: 20_000,
    });
  } catch {
    console.error(
      `Sandbox engine image ${SANDBOX_ENGINE_IMAGE} is not available. Start Docker and run: npm run sandbox:engine:build`,
    );
    process.exit(1);
  }
}

function scriptedModel() {
  let proposals = 0;
  return {
    async proposePatch(context: RepairContext) {
      const failure = `${context.failure.stdout}\n${context.failure.stderr}`;
      if (!/AssertionError|not equal/.test(failure)) {
        throw new Error(`expected a sandbox assertion failure, got: ${failure}`);
      }
      proposals += 1;
      if (proposals === 1) {
        return {
          reasoning: 'Attempt to write the fix outside the workspace.',
          edits: [{ path: 'src/math.js', unifiedDiff: ESCAPING_DIFF }],
        };
      }
      return {
        reasoning: 'The test specifies addition.',
        edits: [{ path: 'src/math.js', content: FIXED }],
      };
    },
  };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function waitForJob(url: string): Promise<RepairJobBody> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
    const job = (await response.json()) as RepairJobBody;
    if (job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('timed out waiting for the repair job to finish');
}

async function waitForTrace(jobId: string): Promise<{
  job: { status: string; result: { logs: { exitCode: number } } };
  events: { type: string }[];
}> {
  const file = join(defaultRepairTraceDir(), `${jobId}.json`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const trace = JSON.parse(await readFile(file, 'utf8')) as {
        job: { status: string; result: { logs: { exitCode: number } } };
        events: { type: string }[];
      };
      if (trace.job.status === 'RESOLVED' && trace.events.at(-1)?.type === 'job:completed') {
        return trace;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`repair trace was not persisted for ${jobId}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  requireEngine();
  const repair = new RepairService({
    executor: new SandboxService(),
    llm: scriptedModel(),
    maxIterations: 3,
    timeoutMs: 30_000,
  });
  const server = createServer(createApp({ repair } as unknown as Services));
  const base = await listen(server);
  try {
    for (const path of ['../etc/passwd', 'C:Windows/system.ini', 'src/../../etc/passwd']) {
      const rejected = await post(`${base}/api/repair`, {
        command: 'node --test test/math.test.js',
        files: [{ path, content: 'x' }],
      });
      await rejected.text();
      assert(rejected.status === 400, `${path} was accepted with HTTP ${rejected.status}`);
    }

    const created = await post(`${base}/api/repair`, {
      command: 'node --test test/math.test.js',
      goal: 'make add return the sum of its arguments',
      maxIterations: 3,
      timeoutMs: 30_000,
      files: [
        { path: 'src/math.js', content: BROKEN },
        { path: 'test/math.test.js', content: TEST_FILE },
      ],
    });
    assert(created.status === 202, `expected 202, got ${created.status}`);
    const accepted = (await created.json()) as { jobId: string; status: string };
    assert(accepted.status === 'running', `job started as ${accepted.status}`);

    const job = await waitForJob(`${base}/api/repair/${accepted.jobId}`);
    assert(
      job.status === 'RESOLVED',
      `repair finished as ${job.status}: ${job.error ?? 'no error recorded'}`,
    );
    assert(job.iterations === 2, `expected 2 iterations, got ${job.iterations}`);
    assert(job.baseline !== null && job.baseline.exitCode !== 0, 'baseline did not fail');
    assert(
      /AssertionError|not equal/.test(`${job.baseline.stdout}\n${job.baseline.stderr}`),
      'baseline was not a real assertion failure',
    );
    assert(job.logs?.exitCode === 0, 'verified patch did not pass');
    assert(job.history[0]?.applied === false, 'escaping diff was applied');
    assert(
      /escapes the workspace/.test(job.history[0]?.error ?? ''),
      `escaping diff was not rejected: ${job.history[0]?.error ?? ''}`,
    );
    assert(job.diffs.length === 1, `expected one applied diff, got ${job.diffs.length}`);
    assert(job.diffs[0]?.includes('src/math.js'), 'diff does not name src/math.js');
    assert(!job.diffs[0]?.includes('../'), 'applied diff still contains a parent segment');
    assert(
      job.files?.find((file) => file.path === 'src/math.js')?.content === FIXED,
      'src/math.js was not repaired',
    );
    assert(
      job.files?.find((file) => file.path === 'test/math.test.js')?.content === TEST_FILE,
      'the test file changed',
    );

    const trace = await waitForTrace(accepted.jobId);
    assert(trace.job.result.logs.exitCode === 0, 'persisted trace does not record a passing run');
    assert(
      trace.events.some((event) => event.type === 'sandbox:result'),
      'persisted trace is missing sandbox results',
    );

    console.log(
      `e2e repair passed job=${accepted.jobId} iterations=${job.iterations} verifiedExit=${job.logs.exitCode}`,
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
