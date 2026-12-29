/**
 * Selects the smallest test list that can falsify a patch before the full suite runs.
 * Direct importers only: a test that imports a neighbor of a modified file is not included.
 */

const SPECIFIER =
  /(?:import|export)\s+(?:[^'"\n]+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Wall-clock limit for the targeted run. The full suite keeps its own timeout. */
export const TARGETED_TEST_TIMEOUT_MS = 15_000;

const GENERIC_BASENAMES = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'index.mjs',
  'index.cjs',
]);

export interface ImpactFile {
  path: string;
  content: string;
  kind?: 'source' | 'test';
}

export interface FailingTestRef {
  name: string;
  file?: string;
}

export interface ImpactInput {
  /** Paths the canonical diff changes. */
  modified: readonly string[];
  /** Project files, including tests, used as the dependency graph. */
  files: readonly ImpactFile[];
  /** The suite that failed before any patch. Included even when it does not import the diff. */
  failingTests?: readonly FailingTestRef[];
}

export interface ImpactPlan {
  /**
   * True when no specific test file could be named.
   * Callers must run the full suite and must not treat an empty list as a pass.
   */
  fallback: boolean;
  /** Stable, de-duplicated spec paths. Empty when `fallback` is true. */
  tests: string[];
}

export class TestImpactMapper {
  map(input: ImpactInput): ImpactPlan {
    const files = input.files.map((file) => ({ ...file, path: normalize(file.path) }));
    const known = new Set(files.map((file) => file.path));
    const modified = input.modified.map(normalize).filter((path) => path.length > 0);
    if (files.length === 0) return { fallback: true, tests: [] };

    const tests = dedupe([
      ...failingFiles(input.failingTests ?? [], files, known),
      ...modified.filter((path) => isTestPath(path, files)),
      ...reverseDependents(files, known, new Set(modified)),
    ]);
    if (tests.length === 0) return { fallback: true, tests: [] };
    return { fallback: false, tests };
  }
}

/** Appends the spec paths to the project test command. Package-manager scripts receive them after `--`. */
export function targetedTestCommand(baseCommand: string, tests: readonly string[]): string {
  const args = tests.map(shellQuote).join(' ');
  const base = baseCommand.trim();
  if (/^(npm|pnpm|yarn)\s+(run\s+\S+|test\b.*)$/.test(base)) return `${base} -- ${args}`;
  return `${base} ${args}`;
}

function failingFiles(
  failing: readonly FailingTestRef[],
  files: readonly ImpactFile[],
  known: ReadonlySet<string>,
): string[] {
  const selected: string[] = [];
  for (const test of failing) {
    const file = test.file ? normalize(test.file) : undefined;
    if (file && known.has(file)) {
      selected.push(file);
      continue;
    }
    const named = files.filter((candidate) => {
      if (!isTestFile(candidate)) return false;
      if (file && (candidate.path === file || candidate.path.endsWith(`/${file}`))) return true;
      if (test.name && known.has(normalize(test.name)) && candidate.path === normalize(test.name)) {
        return true;
      }
      return test.name.length >= 4 && candidate.content.includes(test.name);
    });
    selected.push(...named.map((candidate) => candidate.path));
  }
  return selected;
}

function reverseDependents(
  files: readonly ImpactFile[],
  known: ReadonlySet<string>,
  modified: ReadonlySet<string>,
): string[] {
  return files
    .filter((file) => isTestFile(file) && dependsOn(file, known, modified))
    .map((file) => file.path)
    .sort((left, right) => left.localeCompare(right));
}

function dependsOn(
  file: ImpactFile,
  known: ReadonlySet<string>,
  modified: ReadonlySet<string>,
): boolean {
  for (const imported of importedModules(file, known)) {
    if (modified.has(imported)) return true;
  }
  for (const path of modified) {
    if (file.content.includes(path)) return true;
    const base = path.slice(path.lastIndexOf('/') + 1);
    if (!GENERIC_BASENAMES.has(base) && base.length >= 3 && file.content.includes(base))
      return true;
  }
  return false;
}

function importedModules(file: ImpactFile, known: ReadonlySet<string>): string[] {
  const deps = new Set<string>();
  for (const match of file.content.matchAll(SPECIFIER)) {
    const spec = match[1] ?? match[2];
    if (!spec?.startsWith('.')) continue;
    const resolved = resolveLocal(file.path, spec, known);
    if (resolved) deps.add(resolved);
  }
  return [...deps];
}

function resolveLocal(
  fromPath: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | undefined {
  const base = normalize(`${dirname(fromPath)}/${specifier}`);
  const stems = [base];
  const stripped = base.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
  if (stripped !== base) stems.push(stripped);
  for (const stem of stems) {
    for (const suffix of [
      '',
      '.ts',
      '.tsx',
      '.mts',
      '.cts',
      '.js',
      '.jsx',
      '.mjs',
      '.cjs',
      '/index.ts',
      '/index.tsx',
      '/index.js',
    ]) {
      const candidate = `${stem}${suffix}`;
      if (known.has(candidate)) return candidate;
    }
  }
  return undefined;
}

function isTestPath(path: string, files: readonly ImpactFile[]): boolean {
  const file = files.find((candidate) => candidate.path === path);
  return file ? isTestFile(file) : looksLikeTest(path);
}

function isTestFile(file: ImpactFile): boolean {
  return file.kind === 'test' || looksLikeTest(file.path);
}

function looksLikeTest(path: string): boolean {
  return (
    /(^|\/)(__tests__|tests?)(\/|$)/.test(path) || /\.(?:test|spec|check)\.[cm]?[jt]sx?$/.test(path)
  );
}

function dedupe(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    ordered.push(path);
  }
  return ordered;
}

function dirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./@+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
