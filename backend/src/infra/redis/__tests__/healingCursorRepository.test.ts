import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { createHealingCursor, type HealingCursor } from '../../../domain/healing/types.js';
import {
  HEALING_CURSOR_TTL_SECONDS,
  HealingCursorError,
  HealingCursorRepository,
  healingCursorKey,
} from '../healingCursorRepository.js';

interface MemoryRedis {
  redis: Redis;
  hashes: Map<string, Map<string, string>>;
  ttls: Map<string, number>;
  transactions: string[][];
  discardNext: boolean;
}

function memoryRedis(): MemoryRedis {
  const hashes = new Map<string, Map<string, string>>();
  const ttls = new Map<string, number>();
  const transactions: string[][] = [];
  const state: MemoryRedis = {
    hashes,
    ttls,
    transactions,
    discardNext: false,
    redis: {} as Redis,
  };

  const redis = {
    multi() {
      const ops: Array<() => void> = [];
      const commands: string[] = [];
      const chain = {
        del(key: string) {
          commands.push('del');
          ops.push(() => {
            hashes.delete(key);
            ttls.delete(key);
          });
          return chain;
        },
        hset(key: string, fields: Record<string, string>) {
          commands.push('hset');
          ops.push(() => {
            const current = hashes.get(key) ?? new Map<string, string>();
            for (const [field, value] of Object.entries(fields)) current.set(field, value);
            hashes.set(key, current);
          });
          return chain;
        },
        expire(key: string, seconds: number) {
          commands.push('expire');
          ops.push(() => {
            ttls.set(key, seconds);
          });
          return chain;
        },
        async exec() {
          transactions.push(commands);
          if (state.discardNext) {
            state.discardNext = false;
            return null;
          }
          for (const op of ops) op();
          return ops.map(() => [null, 1]);
        },
      };
      return chain;
    },
    async hgetall(key: string) {
      const hash = hashes.get(key);
      return hash ? Object.fromEntries(hash) : {};
    },
    async del(key: string) {
      const removed = hashes.delete(key);
      ttls.delete(key);
      return removed ? 1 : 0;
    },
  };

  state.redis = redis as unknown as Redis;
  return state;
}

const fullCursor: HealingCursor = {
  phase: 'proposing',
  budgets: {
    patchAttempts: 1,
    modelCalls: 2,
    infraFaults: 1,
    maxPatchAttempts: 3,
    maxModelCalls: 5,
    maxInfraRetries: 2,
  },
  feedback: {
    summary: '1 failing assertion(s)',
    stdout: 'not ok 1 - totals',
    stderr: 'ERR_ASSERTION',
    assertions: [{ name: 'totals', expected: '1', actual: '2', message: 'ERR_ASSERTION' }],
    typecheckErrors: ['src/pricing.ts(1,1): error TS2322: nope'],
  },
  feedbackHistory: [
    {
      attempt: 1,
      summary: '1 failing assertion(s)',
      files: ['src/pricing.js'],
      assertions: [{ name: 'totals', expected: '1', actual: '2' }],
      typecheckErrors: ['src/pricing.ts(1,1): error TS2322: nope'],
    },
  ],
  rejection: '',
  reason: '1 failing assertion(s)',
  baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
};

describe('HealingCursorRepository', () => {
  it('round-trips a cursor through hash fields and restores numbers', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    const id = 'inc-1';

    await repo.save(id, fullCursor);

    expect(memory.transactions).toEqual([['del', 'hset', 'expire']]);
    expect(memory.ttls.get(healingCursorKey(id))).toBe(HEALING_CURSOR_TTL_SECONDS);
    expect(HEALING_CURSOR_TTL_SECONDS).toBe(60 * 60 * 24 * 7);
    const stored = memory.hashes.get(healingCursorKey(id));
    expect(stored?.get('phase')).toBe('proposing');
    expect(stored?.get('patchAttempts')).toBe('1');
    expect(stored?.get('modelCalls')).toBe('2');
    expect(stored?.get('infraFaults')).toBe('1');
    expect(JSON.parse(stored?.get('feedback') ?? '')).toMatchObject({
      assertions: [{ name: 'totals', expected: '1' }],
    });

    await expect(repo.load(id)).resolves.toEqual(fullCursor);
  });

  it('omits optional fields when the cursor has none', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    const cursor = createHealingCursor({
      maxPatchAttempts: 3,
      maxModelCalls: 3,
      maxInfraRetries: 2,
    });

    await repo.save('job-1', cursor);

    const stored = memory.hashes.get(healingCursorKey('job-1'));
    expect(stored?.has('feedback')).toBe(false);
    expect(stored?.has('feedbackHistory')).toBe(false);
    expect(stored?.has('rejection')).toBe(false);
    expect(stored?.has('reason')).toBe(false);
    expect(stored?.has('baseCommitSha')).toBe(false);
    await expect(repo.load('job-1')).resolves.toEqual(cursor);
  });

  it('replaces the hash so a cleared rejection and feedback do not linger', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    await repo.save('inc-1', fullCursor);
    const next = createHealingCursor({
      maxPatchAttempts: 3,
      maxModelCalls: 3,
      maxInfraRetries: 2,
    });
    next.phase = 'verifying';
    next.budgets.patchAttempts = 2;
    next.budgets.modelCalls = 2;

    await repo.save('inc-1', next);

    const stored = memory.hashes.get(healingCursorKey('inc-1'));
    expect(stored?.has('feedback')).toBe(false);
    expect(stored?.has('feedbackHistory')).toBe(false);
    expect(stored?.has('rejection')).toBe(false);
    await expect(repo.load('inc-1')).resolves.toEqual(next);
  });

  it('keeps cursors for different ids apart', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    const other = createHealingCursor({
      maxPatchAttempts: 1,
      maxModelCalls: 1,
      maxInfraRetries: 0,
    });

    await repo.save('inc-1', fullCursor);
    await repo.save('inc-2', other);

    await expect(repo.load('inc-1')).resolves.toEqual(fullCursor);
    await expect(repo.load('inc-2')).resolves.toEqual(other);
  });

  it('returns null when the hash is missing and after clear', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);

    await expect(repo.load('missing')).resolves.toBeNull();
    await repo.save('inc-1', fullCursor);
    await repo.clear('inc-1');

    expect(memory.hashes.has(healingCursorKey('inc-1'))).toBe(false);
    expect(memory.ttls.has(healingCursorKey('inc-1'))).toBe(false);
    await expect(repo.load('inc-1')).resolves.toBeNull();
    await expect(repo.clear('missing')).resolves.toBeUndefined();
  });

  it('leaves the previous hash in place when the transaction is discarded', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    await repo.save('inc-1', fullCursor);
    memory.discardNext = true;

    await expect(
      repo.save(
        'inc-1',
        createHealingCursor({
          maxPatchAttempts: 0,
          maxModelCalls: 0,
          maxInfraRetries: 0,
        }),
      ),
    ).rejects.toBeInstanceOf(HealingCursorError);

    await expect(repo.load('inc-1')).resolves.toEqual(fullCursor);
  });

  it('stores and clears the crash-recovery attachment with the cursor', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    const cursor = createHealingCursor({
      maxPatchAttempts: 2,
      maxModelCalls: 2,
      maxInfraRetries: 2,
    });

    await repo.save('inc-1', cursor, '{"attempt":1}');
    await expect(repo.loadAttachment('inc-1')).resolves.toBe('{"attempt":1}');
    await expect(repo.load('inc-1')).resolves.toEqual(cursor);

    await repo.save('inc-1', { ...cursor, phase: 'verifying' });
    await expect(repo.loadAttachment('inc-1')).resolves.toBeNull();
    await expect(repo.load('inc-1')).resolves.toMatchObject({ phase: 'verifying' });
  });

  it('rejects an unreadable hash and an empty id', async () => {
    const memory = memoryRedis();
    const repo = new HealingCursorRepository(memory.redis);
    memory.hashes.set(
      healingCursorKey('bad'),
      new Map([
        ['phase', 'patching'],
        ['patchAttempts', '1'],
        ['modelCalls', '1'],
        ['infraFaults', '0'],
        ['maxPatchAttempts', '3'],
        ['maxModelCalls', '3'],
        ['maxInfraRetries', '2'],
      ]),
    );
    memory.hashes.set(
      healingCursorKey('nan'),
      new Map([
        ['phase', 'baseline'],
        ['patchAttempts', 'nope'],
      ]),
    );

    await expect(repo.load('bad')).rejects.toThrow(HealingCursorError);
    await expect(repo.load('nan')).rejects.toThrow(/unreadable/);
    await expect(repo.save('   ', fullCursor)).rejects.toThrow(HealingCursorError);
    await expect(repo.load('')).rejects.toThrow(/empty/);
  });
});
