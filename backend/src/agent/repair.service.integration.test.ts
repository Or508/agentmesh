import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { SandboxService } from '../sandbox/sandbox.service.js';
import { SANDBOX_ENGINE_IMAGE } from '../sandbox/types.js';
import { RepairService } from './repair.service.js';
import type { LlmRepairProvider, RepairContext } from './types.js';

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

function failureText(context: RepairContext): string {
  return `${context.failure.stdout}\n${context.failure.stderr}`;
}

describe.skipIf(!required && !engineReady)('Repair loop in the sandbox', () => {
  const executor = new SandboxService();

  beforeAll(() => {
    if (!engineReady) {
      throw new Error(
        `Sandbox engine image ${SANDBOX_ENGINE_IMAGE} is not available. Start Docker and run npm run sandbox:engine:build.`,
      );
    }
  });

  it('resolves a failing node:test module on the second sandbox verification', async () => {
    const proposals: string[] = [];
    const llm: LlmRepairProvider = {
      async proposePatch(context) {
        if (!/AssertionError|not equal/.test(failureText(context))) {
          throw new Error(`expected a sandbox assertion failure, got: ${failureText(context)}`);
        }
        proposals.push(context.failure.stderr || context.failure.stdout);
        if (proposals.length === 1) {
          return {
            reasoning: 'Adding then subtracting one still misses the expected total.',
            edits: [{ path: 'src/math.js', content: STILL_WRONG }],
          };
        }
        return {
          reasoning: 'The test specifies addition.',
          edits: [{ path: 'src/math.js', content: FIXED }],
        };
      },
    };
    const service = new RepairService({ executor, llm, maxIterations: 3, timeoutMs: 30_000 });

    const result = await service.repair({
      command: 'node --test test/math.test.js',
      goal: 'make add return the sum of its arguments',
      files: [
        { path: 'src/math.js', content: BROKEN },
        { path: 'test/math.test.js', content: TEST_FILE },
      ],
    });

    expect(result.baseline.exitCode).not.toBe(0);
    expect(`${result.baseline.stdout}\n${result.baseline.stderr}`).toMatch(
      /AssertionError|not equal/,
    );
    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(2);
    expect(result.history.map((entry) => entry.exitCode)).toEqual([1, 0]);
    expect(result.history[0]?.applied).toBe(true);
    expect(result.history[0]?.diff).toContain('src/math.js');
    expect(result.history[1]?.reasoning).toMatch(/addition/);
    expect(result.diffs).toHaveLength(2);
    expect(result.logs.exitCode).toBe(0);
    expect(result.logs.timedOut).toBe(false);
    expect(result.files.find((file) => file.path === 'src/math.js')?.content).toContain(
      'return a + b;',
    );
    expect(result.files.find((file) => file.path === 'test/math.test.js')?.content).toBe(TEST_FILE);
    expect(proposals).toHaveLength(2);
  }, 90_000);

  it('does not ask for a patch when the sandbox command already passes', async () => {
    const llm: LlmRepairProvider = {
      async proposePatch() {
        throw new Error('model should not be called');
      },
    };
    const service = new RepairService({ executor, llm, timeoutMs: 30_000 });

    const result = await service.repair({
      command: 'node --test test/math.test.js',
      files: [
        { path: 'src/math.js', content: FIXED },
        { path: 'test/math.test.js', content: TEST_FILE },
      ],
    });

    expect(result.status).toBe('RESOLVED');
    expect(result.iterations).toBe(0);
    expect(result.diffs).toEqual([]);
    expect(result.logs.exitCode).toBe(0);
  }, 60_000);
});
