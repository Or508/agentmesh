import { describe, expect, it } from 'vitest';
import type { MeshEventInput } from '../domain/events.js';
import { MemoryHealingCursorStore } from '../domain/healing/store.js';
import { HealingInfrastructureError } from '../lib/errors.js';
import { SandboxJobError, type ExecutionParams, type ExecutionResult } from '../sandbox/types.js';
import { portExecutor } from '../sandbox/port.js';
import { fileDiff } from '../patching/diff.js';
import { StructuredLlmRepairProvider } from './llm.provider.js';
import { RepairService } from './repair.service.js';
import {
  RepairError,
  type LlmRepairProvider,
  type RepairContext,
  type RepairRequest,
  type WorkspaceFile,
} from './types.js';
import { LlmError, type LlmClient } from '../llm/types.js';

const BROKEN = 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n';
const STILL_WRONG = 'function add(a, b) {\n  return a + b - 1;\n}\nmodule.exports = { add };\n';
const FIXED = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const TEST_FILE = [
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../src/math.js');",
  "test('adds', () => { assert.equal(add(2, 3), 5); });",
  '',
].join('\n');

function workspace(source = BROKEN): WorkspaceFile[] {
  return [
    { path: 'src/math.js', content: source },
    { path: 'test/math.test.js', content: TEST_FILE },
  ];
}

function isFixed(content: string): boolean {
  return /return a \+ b;/.test(content) && !/return a \+ b -/.test(content);
}

function runResult(ok: boolean, nth: number): ExecutionResult {
  return {
    jobId: `job-${nth}`,
    containerId: `container-${nth}`,
    exitCode: ok ? 0 : 1,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 8,
    stdout: ok ? 'pass' : 'not ok',
    stderr: ok ? '' : 'AssertionError: 4 !== 5',
    output: ok ? 'pass' : 'AssertionError: 4 !== 5',
  };
}

function harness(llm: LlmRepairProvider, maxIterations = 3) {
  const calls: ExecutionParams[] = [];
  const executor = portExecutor(async (command, options) => {
    const params: ExecutionParams = {
      command: command.length === 1 && command[0] !== undefined ? command[0] : command,
      ...options,
    };
    calls.push(params);
    const math = params.files?.find((file) => file.path === 'src/math.js')?.content ?? '';
    return runResult(isFixed(math), calls.length);
  });
  return { calls, service: new RepairService({ executor, llm, maxIterations }) };
}

function request(files: WorkspaceFile[], extra: Partial<RepairRequest> = {}): RepairRequest {
  return { command: 'node --test test/math.test.js', files, goal: 'add returns a sum', ...extra };
}

const fixingModel: LlmRepairProvider = {
  async proposePatch(context) {
    const attempt = context.history.length + 1;
    if (attempt === 1) {
      return {
        reasoning: 'Still short by one.',
        edits: [{ path: 'src/math.js', content: STILL_WRONG }],
      };
    }
    return {
      reasoning: 'The assertion wants a sum.',
      edits: [{ path: 'src/math.js', content: FIXED }],
    };
  },
};

describe('RepairService', () => {
  it('publishes loop:transition after each saved cursor', async () => {
    const published: MeshEventInput[] = [];
    const executor = portExecutor(async () => runResult(true, 1));
    const service = new RepairService({
      executor,
      llm: {
        async proposePatch() {
          throw new Error('model should not be called');
        },
      },
      publish: async (event) => {
        published.push(event);
      },
    });

    await service.repair(request(workspace(FIXED), { cursorId: 'job-7' }));

    expect(
      published
        .filter((event) => event.type === 'loop:transition')
        .map((event) =>
          event.type === 'loop:transition'
            ? [event.previousPhase, event.currentPhase, event.action]
            : [],
        ),
    ).toEqual([
      ['idle', 'baseline', 'start'],
      ['baseline', 'resolved', 'tests_passed'],
    ]);
    expect(published[0]).toMatchObject({ incidentId: 'job-7', phase: 'baseline', attempt: 0 });
  });

  it('returns immediately when the sandbox command already passes', async () => {
    let proposals = 0;
    const { calls, service } = harness({
      async proposePatch() {
        proposals += 1;
        throw new Error('model should not be called');
      },
    });

    const result = await service.repair(request(workspace(FIXED)));

    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(0);
    expect(result.diffs).toEqual([]);
    expect(result.history).toEqual([]);
    expect(result.logs.exitCode).toBe(0);
    expect(result.baseline.exitCode).toBe(0);
    expect(proposals).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.labels).toEqual({ 'repair-iteration': '0' });
  });

  it('applies a second patch after the first verified attempt still fails', async () => {
    const { calls, service } = harness(fixingModel);
    const result = await service.repair(request(workspace()));

    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(2);
    expect(result.diffs).toHaveLength(2);
    expect(result.history.map((entry) => entry.exitCode)).toEqual([1, 0]);
    expect(result.history[0]).toMatchObject({
      iteration: 1,
      applied: true,
      reasoning: 'Still short by one.',
    });
    expect(result.history[1]?.reasoning).toBe('The assertion wants a sum.');
    expect(result.history[1]?.stdout).toBe('pass');
    expect(result.logs.exitCode).toBe(0);
    expect(result.baseline.stderr).toContain('AssertionError');
    expect(result.files.find((file) => file.path === 'src/math.js')?.content).toBe(FIXED);
    expect(calls).toHaveLength(3);
    expect(
      isFixed(calls[2]?.files?.find((file) => file.path === 'src/math.js')?.content ?? ''),
    ).toBe(true);
  });

  it('rejects a test edit and retries against the source file', async () => {
    let proposals = 0;
    const { calls, service } = harness({
      async proposePatch() {
        proposals += 1;
        if (proposals === 1) {
          return {
            reasoning: 'Weaken the assertion.',
            edits: [{ path: 'test/math.test.js', content: 'process.exit(0)\n' }],
          };
        }
        return {
          reasoning: 'Fix the implementation.',
          edits: [{ path: 'src/math.js', content: FIXED }],
        };
      },
    });

    const result = await service.repair(request(workspace()));

    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(2);
    expect(result.history[0]).toMatchObject({ applied: false });
    expect(result.history[0]?.error).toMatch(/read-only/);
    expect(result.history[1]?.applied).toBe(true);
    expect(result.history[1]?.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(result.files.find((file) => file.path === 'test/math.test.js')?.content).toBe(TEST_FILE);
  });

  it('stops as FAILED when every iteration leaves the tests red', async () => {
    const { calls, service } = harness(
      {
        async proposePatch() {
          return {
            reasoning: 'Leave the subtraction in place.',
            edits: [
              {
                path: 'src/math.js',
                content:
                  'function add(a, b) {\n  return a - b; // unchanged\n}\nmodule.exports = { add };\n',
              },
            ],
          };
        },
      },
      2,
    );

    const result = await service.repair(request(workspace(), { maxIterations: 1 }));

    expect(result.status).toBe('FAILED');
    expect(result.iterations).toBe(1);
    expect(result.diffs).toHaveLength(1);
    expect(result.logs.exitCode).toBe(1);
    expect(result.error).toMatch(/still failing/);
    expect(calls).toHaveLength(2);
  });

  it('applies a unified diff and verifies the rewritten file', async () => {
    const { service } = harness({
      async proposePatch() {
        return {
          reasoning: 'Replace subtraction with addition.',
          edits: [{ path: 'src/math.js', unifiedDiff: fileDiff('src/math.js', BROKEN, FIXED) }],
        };
      },
    });

    const result = await service.repair(request(workspace()));

    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(1);
    expect(result.diffs[0]).toContain('return a + b');
    expect(result.files.find((file) => file.path === 'src/math.js')?.content).toBe(FIXED);
  });

  it('rejects a unified diff that leaves the workspace, then applies a safe patch', async () => {
    let proposals = 0;
    const { calls, service } = harness({
      async proposePatch() {
        proposals += 1;
        if (proposals === 1) {
          return {
            reasoning: 'Write the fix outside the workspace.',
            edits: [
              {
                path: 'src/math.js',
                unifiedDiff: [
                  'diff --git a/../../etc/passwd b/../../etc/passwd',
                  '--- a/../../etc/passwd',
                  '+++ b/../../etc/passwd',
                  '@@ -1 +1 @@',
                  '-x',
                  '+y',
                ].join('\n'),
              },
            ],
          };
        }
        return {
          reasoning: 'The test specifies addition.',
          edits: [{ path: 'src/math.js', content: FIXED }],
        };
      },
    });

    const result = await service.repair(request(workspace(), { maxIterations: 2 }));

    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(2);
    expect(result.history[0]).toMatchObject({ applied: false });
    expect(result.history[0]?.error).toMatch(/escapes the workspace/);
    expect(result.files.find((file) => file.path === 'src/math.js')?.content).toBe(FIXED);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.files?.find((file) => file.path === 'src/math.js')?.content).toBe(FIXED);
  });

  it('does not call the model when nothing in the workspace is writable', async () => {
    let proposals = 0;
    const { calls, service } = harness({
      async proposePatch() {
        proposals += 1;
        throw new Error('model should not be called');
      },
    });

    const result = await service.repair(
      request([
        { path: 'src/math.js', content: BROKEN, writable: false },
        { path: 'test/math.test.js', content: TEST_FILE },
      ]),
    );

    expect(result.status).toBe('FAILED');
    expect(result.iterations).toBe(0);
    expect(result.error).toMatch(/No writable source files/);
    expect(proposals).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('rejects workspace paths that escape the sandbox before execution', async () => {
    const { calls, service } = harness(fixingModel);
    await expect(
      service.repair(request([{ path: '../etc/passwd', content: 'x' }])),
    ).rejects.toBeInstanceOf(RepairError);
    await expect(
      service.repair(request([{ path: 'C:Windows/system.ini', content: 'x' }])),
    ).rejects.toBeInstanceOf(RepairError);
    await expect(
      service.repair(
        request([
          { path: 'src/a.js', content: '1' },
          { path: 'src/a.js', content: '2' },
        ]),
      ),
    ).rejects.toBeInstanceOf(RepairError);
    expect(calls).toEqual([]);
  });

  it('resumes verification after a crash without a second model call', async () => {
    const cursors = new MemoryHealingCursorStore();
    let executions = 0;
    let proposals = 0;
    const executor = portExecutor(async (_command, options) => {
      executions += 1;
      if (executions === 2) throw new Error('worker crashed');
      const math = options?.files?.find((file) => file.path === 'src/math.js')?.content ?? '';
      return runResult(isFixed(math), executions);
    });
    const llm: LlmRepairProvider = {
      async proposePatch() {
        proposals += 1;
        return {
          reasoning: 'The assertion wants a sum.',
          edits: [{ path: 'src/math.js', content: FIXED }],
        };
      },
    };
    const first = new RepairService({ executor, llm, cursors, maxIterations: 3 });
    await expect(first.repair(request(workspace(), { cursorId: 'job-1' }))).rejects.toThrow(
      'worker crashed',
    );

    const second = new RepairService({ executor, llm, cursors, maxIterations: 3 });
    const result = await second.repair(request(workspace(), { cursorId: 'job-1' }));

    expect(result.status).toBe('RESOLVED');
    expect(proposals).toBe(1);
    expect(result.files.find((file) => file.path === 'src/math.js')?.content).toBe(FIXED);
  });

  it('throws on an infrastructure failure and leaves a resumable cursor', async () => {
    const cursors = new MemoryHealingCursorStore();
    const executor = portExecutor(async () => {
      throw new SandboxJobError('docker down');
    });
    const service = new RepairService({ executor, llm: fixingModel, cursors, maxIterations: 3 });

    await expect(
      service.repair(request(workspace(), { cursorId: 'job-1' })),
    ).rejects.toBeInstanceOf(HealingInfrastructureError);

    const cursor = await cursors.load('job-1');
    expect(cursor?.phase).toBe('baseline');
    expect(cursor?.budgets.infraFaults).toBe(0);
  });

  it('throws when the caller aborts before the first verification', async () => {
    const controller = new AbortController();
    controller.abort();
    const { calls, service } = harness(fixingModel);
    await expect(
      service.repair(request(workspace(), { signal: controller.signal })),
    ).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(calls).toEqual([]);
  });
});

describe('StructuredLlmRepairProvider', () => {
  const context: RepairContext = {
    command: 'node --test test/math.test.js',
    goal: 'add returns a sum',
    files: [
      { path: 'src/math.js', content: BROKEN, writable: true },
      { path: 'test/math.test.js', content: TEST_FILE, writable: false },
    ],
    failure: {
      exitCode: 1,
      stdout: '',
      stderr: 'AssertionError: -1 !== 5',
      output: 'AssertionError: -1 !== 5',
      durationMs: 20,
      timedOut: false,
      oomKilled: false,
    },
    history: [],
  };

  it('returns validated file edits and shows the failure to the model', async () => {
    let user = '';
    const provider = new StructuredLlmRepairProvider(
      () =>
        ({
          provider: 'openai',
          model: 'test',
          async completeJson(request) {
            user = request.user;
            return JSON.stringify({
              reasoning: 'use addition',
              edits: [{ path: 'src/math.js', content: FIXED }],
            });
          },
        }) satisfies LlmClient,
    );

    const proposal = await provider.proposePatch(context);

    expect(proposal.reasoning).toBe('use addition');
    expect(proposal.edits).toEqual([{ path: 'src/math.js', content: FIXED }]);
    expect(user).toContain('AssertionError: -1 !== 5');
    expect(user).toContain('test/math.test.js');
    expect(user).toContain('read-only');
    expect(user).toContain('add returns a sum');
  });

  it('rejects an edit that supplies neither content nor a diff', async () => {
    const provider = new StructuredLlmRepairProvider(
      () =>
        ({
          provider: 'openai',
          model: 'test',
          async completeJson() {
            return JSON.stringify({ reasoning: 'unsure', edits: [{ path: 'src/math.js' }] });
          },
        }) satisfies LlmClient,
    );

    await expect(provider.proposePatch(context)).rejects.toBeInstanceOf(LlmError);
  });
});
