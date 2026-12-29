import { describe, expect, it } from 'vitest';
import { classifySources, detectTestCommand, missingDependency } from '../project.js';

const file = (path: string, content = '') => ({ path, content });

describe('classifySources', () => {
  it('separates source from tests and hides files that decide how tests run', () => {
    const kinds = Object.fromEntries(
      classifySources(
        [
          'index.js',
          'lib/a.py',
          'lib/a_test.py',
          'conftest.py',
          'src/a.test.ts',
          'tests/helper.js',
          'package.json',
          'vitest.config.ts',
          '.github/run.js',
          'README.md',
        ].map((path) => file(path)),
      ).map((source) => [source.path, source.kind]),
    );
    expect(kinds).toEqual({
      'index.js': 'source',
      'lib/a.py': 'source',
      'lib/a_test.py': 'test',
      'conftest.py': 'test',
      'src/a.test.ts': 'test',
      'tests/helper.js': 'test',
    });
  });
});

describe('detectTestCommand', () => {
  it('prefers a real npm script, then pytest', () => {
    const npm = file('package.json', '{"scripts":{"test":"node --test"}}');
    const placeholder = file('package.json', '{"scripts":{"test":"echo no test specified"}}');
    const python = file('tests/test_a.py');
    expect(detectTestCommand([npm, python])).toBe('npm test');
    expect(detectTestCommand([placeholder, python])).toBe('python3 -m pytest -q');
    expect(detectTestCommand([placeholder])).toBeUndefined();
  });
});

describe('missingDependency', () => {
  const files = [
    file('package.json', '{"dependencies":{"@acme/ui":"1","zod":"3"}}'),
    file('shop/cart.py'),
  ];

  it('names a tool or a declared package that is not installed', () => {
    expect(missingDependency('> vitest run\n\nsh: vitest: not found', files)).toBe('vitest');
    expect(missingDependency("Cannot find package 'zod' imported from /w/a.js", files)).toBe('zod');
    expect(missingDependency("Cannot find module '@acme/ui/button'", files)).toBe('@acme/ui');
    expect(missingDependency("ModuleNotFoundError: No module named 'requests'", files)).toBe(
      'requests',
    );
  });

  it('leaves the project own import mistakes to the agents', () => {
    expect(missingDependency("Cannot find module './cart.js'", files)).toBeUndefined();
    expect(missingDependency("Cannot find package 'zodd'", files)).toBeUndefined();
    expect(missingDependency("No module named 'shop.basket'", files)).toBeUndefined();
    expect(
      missingDependency("ModuleNotFoundError: No module named 'shop.basket'", files),
    ).toBeUndefined();
  });
});
