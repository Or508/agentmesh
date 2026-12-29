import { describe, expect, it } from 'vitest';
import { fileDiff } from '../../diff.js';
import { recordFuzzyAdjustments, resetTelemetry } from '../../../telemetry/record.js';
import { renderMetrics } from '../../../telemetry/metrics/instruments.js';
import { ResilientPatchApplicator } from '../ResilientPatchApplicator.js';

const applicator = new ResilientPatchApplicator();

const shortSource = `export function price(total: number): number {
  return total - 1;
}
`;
const shortFixed = `export function price(total: number): number {
  return total + 1;
}
`;

describe('ResilientPatchApplicator', () => {
  it('applies an exact unified diff without rewriting it', () => {
    const diff = fileDiff('src/price.ts', shortSource, shortFixed);
    const result = applicator.apply(diff, [{ path: 'src/price.ts', content: shortSource }]);

    expect(result.applied).toBe(true);
    expect(result.adjusted).toBe(false);
    expect(result.adjustments).toEqual([]);
    expect(result.files[0]?.content).toBe(shortFixed);
    expect(result.diff).toBe(diff);
  });

  it('applies a diff whose context drifted by trailing whitespace and CRLF', () => {
    const diff = fileDiff('src/price.ts', shortSource, shortFixed)
      .replace(
        'export function price(total: number): number {',
        'export function price(total: number): number {   ',
      )
      .replace(/\n/g, '\r\n');
    const result = applicator.apply(diff, [{ path: 'src/price.ts', content: shortSource }]);

    expect(result.applied).toBe(true);
    expect(result.adjustments).toContain('whitespace');
    expect(result.files[0]?.content).toBe(shortFixed);
    const again = applicator.apply(result.diff, [{ path: 'src/price.ts', content: shortSource }]);
    expect(again.applied).toBe(true);
    expect(again.adjusted).toBe(false);
    expect(again.files[0]?.content).toBe(shortFixed);
  });

  it('slides a hunk down by three lines when imports were inserted above it', () => {
    const shifted = `import { extra } from './extra.js';
import { more } from './more.js';
import { third } from './third.js';
${shortSource}`;
    const drifted = fileDiff('src/price.ts', shortSource, shortFixed);
    const result = applicator.apply(drifted, [{ path: 'src/price.ts', content: shifted }]);

    expect(result.applied).toBe(true);
    expect(result.adjustments).toContain('offset');
    expect(result.offsets).toContain(3);
    expect(result.files[0]?.content).toBe(`import { extra } from './extra.js';
import { more } from './more.js';
import { third } from './third.js';
${shortFixed}`);
    const again = applicator.apply(result.diff, [{ path: 'src/price.ts', content: shifted }]);
    expect(again.applied).toBe(true);
    expect(again.adjusted).toBe(false);

    resetTelemetry();
    recordFuzzyAdjustments({ tenantId: 'acme', types: result.adjustments });
    expect(renderMetrics()).toContain(
      'agentmesh_patch_fuzzy_adjustments_total{tenantId="acme",type="offset"} 1',
    );
    resetTelemetry();
  });

  it('rejects a hunk whose context matches two functions equally well', () => {
    const source = `export function price(total: number): number {
  return total - 1;
}
export function other(): number {
  return 0;
}
export function price(total: number): number {
  return total - 1;
}
`;
    const diff = `diff --git a/src/price.ts b/src/price.ts
--- a/src/price.ts
+++ b/src/price.ts
@@ -4,3 +4,3 @@
 export function price(total: number): number {
-  return total - 1;
+  return total + 1;
 }
`;
    const result = applicator.apply(diff, [{ path: 'src/price.ts', content: source }]);

    expect(result.applied).toBe(false);
    expect(result.reason).toContain('ambiguous');
  });

  it('rejects a hunk whose context does not match any nearby lines', () => {
    const diff = `diff --git a/src/price.ts b/src/price.ts
--- a/src/price.ts
+++ b/src/price.ts
@@ -1,3 +1,3 @@
 export function missing(total: number): number {
-  return total - 1;
+  return total + 1;
 }
`;
    const result = applicator.apply(diff, [{ path: 'src/price.ts', content: shortSource }]);

    expect(result.applied).toBe(false);
    expect(result.reason).toContain('below 0.9');
    expect(result.files).toEqual([]);
  });
});
