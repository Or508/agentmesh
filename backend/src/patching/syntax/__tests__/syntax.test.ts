import { describe, expect, it } from 'vitest';
import { createHealingCursor } from '../../../domain/healing/types.js';
import { transitionHealingLoop } from '../../../domain/healing/transition.js';
import { fileDiff } from '../../diff.js';
import { screenProposal } from '../apply.js';
import { createSyntaxValidator } from '../composite.js';
import { JsonSyntaxValidator, YamlSyntaxValidator } from '../structured.js';
import { TypeScriptSyntaxValidator } from '../typescript.js';

describe('TypeScriptSyntaxValidator', () => {
  const validator = new TypeScriptSyntaxValidator();

  it.each(['src/pricing.ts', 'src/pricing.js', 'src/view.tsx'])(
    'parses valid %s',
    async (filename) => {
      const result = await validator.validate(filename, 'export const total = 180;\n');
      expect(result).toEqual({ valid: true, errors: [] });
    },
  );

  it('reports an unexpected token with a line and column', async () => {
    const result = await validator.validate('src/pricing.ts', 'export const total = ;\n');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({
      file: 'src/pricing.ts',
      line: 1,
      message: expect.stringMatching(/expected|token|';'/i),
    });
    expect(result.errors[0]?.column).toBeGreaterThan(0);
  });

  it('reports an unclosed block', async () => {
    const result = await validator.validate('src/app.js', 'function add() {\n  return 1;\n');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({
      file: 'src/app.js',
      line: expect.any(Number),
      column: expect.any(Number),
    });
    expect(result.errors[0]?.message.length).toBeGreaterThan(0);
  });
});

describe('structured validators', () => {
  it('rejects invalid JSON at the failing position', async () => {
    const result = await new JsonSyntaxValidator().validate('package.json', '{\n');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({ file: 'package.json', line: 2 });
  });

  it('rejects a tab used as YAML indentation', async () => {
    const result = await new YamlSyntaxValidator().validate('config.yaml', 'key:\n\tvalue: 1\n');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({ file: 'config.yaml', line: 2, column: 1 });
  });
});

describe('CompositeSyntaxValidator', () => {
  const validator = createSyntaxValidator();

  it('passes unknown extensions through without a rejection', async () => {
    expect(validator.canValidate('README.md')).toBe(false);
    await expect(validator.validate('README.md', 'this is ( not code')).resolves.toEqual({
      valid: true,
      errors: [],
    });
  });

  it('rejects a unified diff whose post-image does not parse', async () => {
    const before = 'export const total = 180;\n';
    const diff = fileDiff('src/pricing.ts', before, 'export const total = ;\n');
    const result = await screenProposal({
      sources: [{ path: 'src/pricing.ts', content: before }],
      diff,
      validator,
    });
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.file).toBe('src/pricing.ts');
    expect(result.errors[0]?.line).toBe(1);
  });
});

describe('proposal_rejected', () => {
  it('increments model invocations and preserves the sandbox budget', () => {
    const cursor = createHealingCursor({
      maxPatchAttempts: 4,
      maxModelCalls: 4,
      maxInfraRetries: 2,
    });
    cursor.phase = 'proposing';
    cursor.budgets.infraFaults = 1;

    const next = transitionHealingLoop(cursor, {
      type: 'proposal_rejected',
      reason: 'Syntax rejected: src/pricing.ts:1:20: Unexpected token',
      files: ['src/pricing.ts'],
      errors: [{ file: 'src/pricing.ts', line: 1, column: 20, message: 'Unexpected token' }],
    });

    expect(next.accepted).toBe(true);
    expect(next.cursor.phase).toBe('proposing');
    expect(next.cursor.budgets.modelCalls).toBe(1);
    expect(next.cursor.budgets.infraFaults).toBe(1);
    expect(next.cursor.feedback?.typecheckErrors).toEqual([
      'src/pricing.ts:1:20: Unexpected token',
    ]);
    expect(next.cursor.feedbackHistory?.[0]?.summary).toContain('Syntax rejected');
  });
});
