import { afterEach, describe, expect, it } from 'vitest';
import { ContextRenderer, DEFAULT_CONTEXT_BUDGET } from '../../renderer.js';
import { createSyntaxValidator } from '../../../patching/syntax/composite.js';
import { resetMetrics, renderMetrics } from '../../../telemetry/metrics/instruments.js';
import { ASTContextPruner, OMITTED_IMPLEMENTATION } from '../ASTContextPruner.js';

const TARGET = `import { format } from './money.js';

export function price(total: number): number {
  return format(total).length > 0 ? total : 0;
}
`;

const NEIGHBOUR = `import { price } from './pricing.js';

/**
 * Formats a receipt total.
 */
export function format(total: number): string {
  const prefix = '$';
  return prefix + total.toFixed(2);
}

export interface Receipt {
  total: number;
  describe(): string;
}

export type Money = number;

export enum Unit {
  Each,
  Pound,
}

export class Checkout {
  constructor(private readonly rate: number) {
    void this.rate;
  }

  /** Charges the card. */
  charge(amount: number): boolean {
    return amount > 0;
  }

  formatTotal = (total: number): string => {
    return String(total);
  };
}
`;

afterEach(() => {
  resetMetrics();
});

describe('ASTContextPruner', () => {
  const pruner = new ASTContextPruner();

  it('leaves a file named by the failure completely intact', () => {
    const files = [
      { path: 'src/pricing.ts', content: TARGET, kind: 'source' as const },
      { path: 'src/money.ts', content: NEIGHBOUR, kind: 'source' as const },
    ];

    const outcome = pruner.prune(files, {
      mentions: 'TypeError: format is not a function\n    at price (src/pricing.ts:4:10)',
    });

    expect(outcome.files[0]?.content).toBe(TARGET);
    expect(outcome.files[0]?.content).toContain('return format(total).length > 0 ? total : 0');
    expect(files[0]?.content).toBe(TARGET);
  });

  it('strips neighbourhood bodies and keeps signatures, types, and docstrings', () => {
    const outcome = pruner.prune(
      [
        { path: 'src/pricing.ts', content: TARGET, kind: 'source' },
        { path: 'src/money.ts', content: NEIGHBOUR, kind: 'source' },
      ],
      { suspected: ['src/pricing.ts'] },
    );
    const skeleton = outcome.files[1]?.content ?? '';

    expect(outcome.files[0]?.content).toBe(TARGET);
    expect(skeleton).toContain('export function format(total: number): string');
    expect(skeleton).toContain('export interface Receipt');
    expect(skeleton).toContain('describe(): string');
    expect(skeleton).toContain('export type Money = number');
    expect(skeleton).toContain('export enum Unit');
    expect(skeleton).toContain('constructor(private readonly rate: number)');
    expect(skeleton).toContain('charge(amount: number): boolean');
    expect(skeleton).toContain('formatTotal = (total: number): string =>');
    expect(skeleton).toContain('Formats a receipt total.');
    expect(skeleton).toContain('Charges the card.');
    expect(skeleton).toContain(OMITTED_IMPLEMENTATION);
    expect(skeleton).not.toContain('const prefix');
    expect(skeleton).not.toContain('toFixed');
    expect(skeleton).not.toContain('amount > 0');
    expect(skeleton).not.toContain('String(total)');
    expect(skeleton).not.toContain('void this.rate');
    expect(outcome.tokensSaved).toBeGreaterThan(0);
  });

  it('parses the skeleton with CompositeSyntaxValidator', async () => {
    const outcome = pruner.prune(
      [
        { path: 'src/money.ts', content: NEIGHBOUR, kind: 'source' },
        {
          path: 'src/add.js',
          content: '/** Adds. */\nexport function add(a, b) {\n  return a + b;\n}\n',
          kind: 'source',
        },
      ],
      { suspected: ['src/pricing.ts'] },
    );
    const validator = createSyntaxValidator();

    for (const file of outcome.files) {
      const result = await validator.validate(file.path, file.content);
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  it('keeps every body while the project fits, and prunes neighbours once it does not', () => {
    const files = [
      { path: 'src/pricing.ts', content: TARGET, kind: 'source' as const },
      { path: 'src/money.ts', content: NEIGHBOUR, kind: 'source' as const },
    ];
    const saved = pruner.prune(files, { suspected: ['src/pricing.ts'] }).tokensSaved;
    const hints = { suspected: ['src/pricing.ts'] };
    const whole = new ContextRenderer().renderSources(files, hints);
    expect(whole).not.toContain(OMITTED_IMPLEMENTATION);
    expect(whole).toContain('amount > 0');

    const maxTokens = Math.floor((whole.length - 1) / 4);
    const rendered = new ContextRenderer({ ...DEFAULT_CONTEXT_BUDGET, maxTokens }).renderSources(
      files,
      hints,
    );

    expect(rendered).toContain('return format(total).length > 0 ? total : 0');
    expect(rendered).toContain(OMITTED_IMPLEMENTATION);
    expect(rendered).not.toContain('amount > 0');
    expect(renderMetrics()).toContain(`agentmesh_context_pruned_tokens_saved_total ${saved}`);
  });
});
