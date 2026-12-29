import { describe, expect, it } from 'vitest';
import { SandboxPoolManager } from '../sandbox/pool/SandboxPoolManager.js';
import { MemorySessionEngine } from '../sandbox/session/memorySession.js';
import { portExecutor } from '../sandbox/port.js';
import { RepairError, type LlmRepairProvider, type WorkspaceFile } from './types.js';
import { RepairService } from './repair.service.js';

const SOURCE = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const TEST_FILE = 'const test = require("node:test");\n';

function files(): WorkspaceFile[] {
  return [
    { path: 'src/math.js', content: SOURCE },
    { path: 'test/math.test.js', content: TEST_FILE },
  ];
}

const idleModel: LlmRepairProvider = {
  async proposePatch() {
    throw new Error('the model is not called when the baseline passes');
  },
};

describe('repair session lease', () => {
  it('keeps one container for the repair and releases it afterwards', async () => {
    const engine = new MemorySessionEngine();
    const pool = new SandboxPoolManager({
      minIdle: 1,
      maxIdle: 1,
      enableReaper: false,
      create: () => engine.start(),
    });
    await pool.start();
    const service = new RepairService({
      executor: portExecutor(async () => {
        throw new Error('fallback executor');
      }),
      llm: idleModel,
      pool,
    });

    const result = await service.repair({
      command: 'node --test test/math.test.js',
      files: files(),
      goal: 'add returns a sum',
      cursorId: '11111111-1111-4111-8111-111111111111',
    });

    expect(result.status).toBe('RESOLVED');
    expect(engine.starts).toBe(1);
    expect(new Set(engine.containerIds).size).toBe(1);
    expect(engine.destroyed).toBe(0);
    expect(pool.activeCount()).toBe(0);
    expect(pool.idleCount()).toBe(1);
    await pool.close();
  });

  it('releases the session when the repair is aborted', async () => {
    const engine = new MemorySessionEngine();
    const pool = new SandboxPoolManager({
      minIdle: 1,
      maxIdle: 1,
      enableReaper: false,
      create: () => engine.start(),
    });
    await pool.start();
    const service = new RepairService({
      executor: portExecutor(async () => {
        throw new Error('fallback executor');
      }),
      llm: idleModel,
      pool,
    });
    const abort = new AbortController();
    abort.abort();

    await expect(
      service.repair({
        command: 'node --test test/math.test.js',
        files: files(),
        signal: abort.signal,
        cursorId: '22222222-2222-4222-8222-222222222222',
      }),
    ).rejects.toBeInstanceOf(RepairError);

    expect(engine.destroyed).toBe(0);
    expect(pool.activeCount()).toBe(0);
    expect(pool.idleCount()).toBe(1);
    await pool.close();
  });
});
