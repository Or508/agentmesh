import { describe, expect, it } from 'vitest';
import type { SourceFile } from '../sandbox/sandboxWorkspace.js';
import { extractImports, prioritizeFiles, relatedFiles } from './imports.js';

const files: SourceFile[] = [
  {
    path: 'src/server.js',
    kind: 'source',
    content: "import { calculateTotal } from './pricing.js';\n",
  },
  { path: 'src/pricing.js', kind: 'source', content: "import { round } from './money.js';\n" },
  { path: 'src/money.js', kind: 'source', content: 'export const round = (n) => n;\n' },
  { path: 'src/unused.js', kind: 'source', content: 'export const noop = () => {};\n' },
  {
    path: 'test/pricing.test.js',
    kind: 'test',
    content: "import { calculateTotal } from '../src/pricing.js';\n",
  },
];

describe('extractImports', () => {
  it('resolves relative ESM and CJS specifiers to known files', () => {
    expect(
      extractImports(
        'src/server.js',
        "const { x } = require('./pricing');\nexport { y } from './money.js';",
        files.map((file) => file.path),
      ),
    ).toEqual(['src/pricing.js', 'src/money.js']);
  });
});

describe('relatedFiles / prioritizeFiles', () => {
  it('includes importers and callees of the suspected file', () => {
    expect(relatedFiles(files, ['src/pricing.js']).sort()).toEqual([
      'src/money.js',
      'src/pricing.js',
      'src/server.js',
      'test/pricing.test.js',
    ]);
  });

  it('orders suspected files and their neighbourhood ahead of unrelated sources', () => {
    const ordered = prioritizeFiles(files, ['src/pricing.js']).map((file) => file.path);
    expect(ordered.slice(0, 4)).toEqual([
      'src/pricing.js',
      'src/money.js',
      'src/server.js',
      'test/pricing.test.js',
    ]);
    expect(ordered.at(-1)).toBe('src/unused.js');
  });
});
