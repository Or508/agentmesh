import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultRepairTraceDir } from '../repair.trace.js';
import { RepairService } from '../../agent/repair.service.js';
import type { LlmRepairProvider } from '../../agent/types.js';
import { portExecutor } from '../../sandbox/port.js';
import type { ExecutionResult } from '../../sandbox/types.js';
import type { Services } from '../../services.js';
import { createApp } from '../../http/app.js';
import type { AgentMeshEvent } from '../../events/envelope.js';
import type { RepairStreamEvent } from '../events/repair.events.js';

const BROKEN = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';
const FIXED = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const TEST_FILE = [
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../src/math.js');",
  "test('adds', () => { assert.equal(add(2, 3), 5); });",
  '',
].join('\n');

function isFixed(content: string): boolean {
  return /return a \+ b;/.test(content) && !/return a \+ b -/.test(content);
}

function execution(ok: boolean, nth: number): ExecutionResult {
  return {
    jobId: `sandbox-${nth}`,
    containerId: `container-${nth}`,
    exitCode: ok ? 0 : 1,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 15 + nth,
    stdout: ok ? 'pass' : 'not ok',
    stderr: ok ? '' : 'AssertionError: -1 !== 5',
    output: ok ? 'pass' : 'AssertionError: -1 !== 5',
  };
}

function repairService(gate?: Promise<void>): { service: RepairService; state: { calls: number } } {
  const state = { calls: 0 };
  const llm: LlmRepairProvider = {
    async proposePatch() {
      return {
        reasoning: 'The test specifies addition.',
        edits: [{ path: 'src/math.js', content: FIXED }],
      };
    },
  };
  const executor = portExecutor(async (_command, options) => {
    state.calls += 1;
    if (state.calls === 1 && gate) await gate;
    const math = options?.files?.find((file) => file.path === 'src/math.js')?.content ?? '';
    return execution(isFixed(math), state.calls);
  });
  return { service: new RepairService({ executor, llm, maxIterations: 3 }), state };
}

async function listen(repair: RepairService) {
  const server = createServer(createApp({ repair } as unknown as Services));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

function parseSse(buffer: string): { events: RepairStreamEvent[]; rest: string } {
  const blocks = buffer.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: RepairStreamEvent[] = [];
  for (const block of blocks) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    events.push(flattenRepair(JSON.parse(dataLine.slice('data: '.length))));
  }
  return { events, rest };
}

function flattenRepair(raw: unknown): RepairStreamEvent {
  if (raw && typeof raw === 'object' && 'payload' in raw && 'streamId' in raw) {
    const envelope = raw as {
      type: string;
      streamId: string;
      timestamp: string;
      payload: RepairStreamEvent;
    };
    return {
      ...envelope.payload,
      type: envelope.type,
      jobId: envelope.streamId,
      timestamp: envelope.timestamp,
    } as RepairStreamEvent;
  }
  return raw as RepairStreamEvent;
}

async function readRaw(
  url: string,
  lastEventId?: string,
): Promise<{ envelopes: AgentMeshEvent<RepairStreamEvent>[] }> {
  const response = await fetch(url, {
    headers: lastEventId ? { 'last-event-id': lastEventId } : {},
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  const envelopes: AgentMeshEvent<RepairStreamEvent>[] = [];
  for (const block of text.split('\n\n')) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    envelopes.push(
      JSON.parse(dataLine.slice('data: '.length)) as AgentMeshEvent<RepairStreamEvent>,
    );
  }
  return { envelopes };
}

async function readUntilCompleted(
  url: string,
  onProgress: (events: RepairStreamEvent[]) => void,
): Promise<RepairStreamEvent[]> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  if (!response.body) throw new Error('Missing response body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: RepairStreamEvent[] = [];
  while (events.at(-1)?.type !== 'job:completed') {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: !done });
    const parsed = parseSse(buffer);
    buffer = parsed.rest;
    events.push(...parsed.events);
    if (parsed.events.length > 0) onProgress(events);
    if (done) break;
  }
  return events;
}

const files = [
  { path: 'src/math.js', content: BROKEN },
  { path: 'test/math.test.js', content: TEST_FILE },
];

describe('repair API', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  it('rejects an invalid workspace before starting a job', async () => {
    const { service, state } = repairService();
    const server = await listen(service);
    closers.push(server.close);

    for (const path of [
      '../etc/passwd',
      'C:Windows/system.ini',
      'src/../../etc/passwd',
      'foo\\bar',
    ]) {
      const response = await fetch(`${server.url}/api/repair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: 'node --test test/math.test.js',
          files: [{ path, content: 'x' }],
        }),
      });

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe('ValidationError');
    }
    expect(state.calls).toBe(0);
  });

  it('streams a failing suite being repaired and serves the finished job', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service } = repairService(gate);
    const server = await listen(service);
    closers.push(server.close);

    const created = await fetch(`${server.url}/api/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: 'node --test test/math.test.js',
        goal: 'make add return a sum',
        maxIterations: 3,
        files,
      }),
    });
    expect(created.status).toBe(202);
    const accepted = (await created.json()) as { jobId: string; status: string };
    expect(accepted.status).toBe('running');
    expect(created.headers.get('location')).toBe(`/api/repair/${accepted.jobId}`);

    let released = false;
    const events = await readUntilCompleted(
      `${server.url}/api/repair/${accepted.jobId}/stream`,
      (soFar) => {
        if (!released && soFar.some((event) => event.type === 'sandbox:executing')) {
          released = true;
          release();
        }
      },
    );

    expect(events.map((event) => event.type)).toEqual([
      'job:started',
      'sandbox:executing',
      'sandbox:result',
      'agent:thinking',
      'agent:thinking',
      'agent:diff_generated',
      'sandbox:executing',
      'sandbox:result',
      'job:completed',
    ]);
    expect(events[0]).toMatchObject({
      type: 'job:started',
      command: 'node --test test/math.test.js',
      fileCount: 2,
      goal: 'make add return a sum',
    });
    const results = events.filter((event) => event.type === 'sandbox:result');
    expect(results.map((event) => (event.type === 'sandbox:result' ? event.exitCode : -1))).toEqual(
      [1, 0],
    );
    expect(results[0]).toMatchObject({ stderr: expect.stringContaining('AssertionError') });
    const thinking = events.filter((event) => event.type === 'agent:thinking');
    expect(thinking.map((event) => (event.type === 'agent:thinking' ? event.phase : ''))).toEqual([
      'analyzing',
      'proposed',
    ]);
    const diff = events.find((event) => event.type === 'agent:diff_generated');
    expect(diff).toMatchObject({
      type: 'agent:diff_generated',
      files: [expect.objectContaining({ path: 'src/math.js', content: FIXED })],
    });
    expect(diff && diff.type === 'agent:diff_generated' ? diff.diff : '').toContain('src/math.js');
    expect(events.at(-1)).toMatchObject({
      type: 'job:completed',
      status: 'RESOLVED',
      iterations: 1,
    });

    const fetched = await fetch(`${server.url}/api/repair/${accepted.jobId}`);
    expect(fetched.status).toBe(200);
    const job = (await fetched.json()) as {
      status: string;
      iterations: number;
      diffs: string[];
      logs: { exitCode: number; stderr: string };
      files: { path: string; content: string }[];
      events: RepairStreamEvent[];
    };
    expect(job.status).toBe('RESOLVED');
    expect(job.iterations).toBe(1);
    expect(job.diffs).toHaveLength(1);
    expect(job.logs.exitCode).toBe(0);
    expect(job.files.find((file) => file.path === 'src/math.js')?.content).toBe(FIXED);
    expect(job.files.find((file) => file.path === 'test/math.test.js')?.content).toBe(TEST_FILE);
    expect(job.events.map((event) => event.type)).toEqual(events.map((event) => event.type));

    const trace = JSON.parse(
      await readFile(join(defaultRepairTraceDir(), `${accepted.jobId}.json`), 'utf8'),
    ) as {
      job: { status: string; result: { logs: { exitCode: number } } };
      events: { type: string }[];
    };
    expect(trace.job.status).toBe('RESOLVED');
    expect(trace.job.result.logs.exitCode).toBe(0);
    expect(trace.events.at(-1)?.type).toBe('job:completed');
  });

  it('completes with zero iterations when the sandbox command already passes', async () => {
    const { service } = repairService();
    const server = await listen(service);
    closers.push(server.close);

    const created = await fetch(`${server.url}/api/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: ['node', '--test', 'test/math.test.js'],
        files: [
          { path: 'src/math.js', content: FIXED },
          { path: 'test/math.test.js', content: TEST_FILE },
        ],
      }),
    });
    const { jobId } = (await created.json()) as { jobId: string };
    const events = await readUntilCompleted(
      `${server.url}/api/repair/${jobId}/stream`,
      () => undefined,
    );

    expect(events.map((event) => event.type)).toEqual([
      'job:started',
      'sandbox:executing',
      'sandbox:result',
      'job:completed',
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'job:completed',
      status: 'RESOLVED',
      iterations: 0,
    });
  });

  it('replays the stream after Last-Event-ID and keeps the envelope', async () => {
    const { service } = repairService();
    const server = await listen(service);
    closers.push(server.close);

    const created = await fetch(`${server.url}/api/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: ['node', '--test', 'test/math.test.js'],
        files: [
          { path: 'src/math.js', content: FIXED },
          { path: 'test/math.test.js', content: TEST_FILE },
        ],
      }),
    });
    const { jobId } = (await created.json()) as { jobId: string };
    const first = await readRaw(`${server.url}/api/repair/${jobId}/stream`);
    expect(first.envelopes.map((event) => event.type)).toEqual([
      'job:started',
      'sandbox:executing',
      'sandbox:result',
      'job:completed',
    ]);
    expect(first.envelopes[0]?.streamId).toBe(jobId);
    expect(first.envelopes[1]?.attempt).toBe(0);
    const cursor = first.envelopes[0]?.id;
    expect(cursor).toBeTruthy();

    const tail = await readRaw(`${server.url}/api/repair/${jobId}/stream`, cursor);
    expect(tail.envelopes.map((event) => event.type)).toEqual([
      'sandbox:executing',
      'sandbox:result',
      'job:completed',
    ]);
    expect(tail.envelopes.some((event) => event.id === cursor)).toBe(false);
  });

  it('returns 404 for an unknown job', async () => {
    const { service } = repairService();
    const server = await listen(service);
    closers.push(server.close);
    const response = await fetch(`${server.url}/api/repair/00000000-0000-4000-8000-000000000000`);
    expect(response.status).toBe(404);
  });
});
