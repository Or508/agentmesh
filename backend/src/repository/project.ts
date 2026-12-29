import type { SourceFile } from '../sandbox/incidentSandbox.js';
import type { ExecutionFile } from '../sandbox/types.js';

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py)$/;
const TEST_FILE =
  /(^|\/)(__tests__|__mocks__|tests?|spec|e2e|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/;
/** Files that decide how the tests run. The patcher never sees them as editable source. */
const TOOLING_FILE =
  /(^|\/)\.[^/]+|\.config\.[cm]?[jt]s$|(^|\/)(setup|noxfile|jest\.setup|vitest\.setup)\.(?:py|[cm]?[jt]s)$|\.d\.ts$/;
const MAX_SOURCE_BYTES = 100_000;

/** Code the model may read. Tests are marked read-only; manifests and tool configuration are left out. */
export function classifySources(files: readonly ExecutionFile[]): SourceFile[] {
  return files
    .filter(
      (file) =>
        CODE_FILE.test(file.path) &&
        !TOOLING_FILE.test(file.path) &&
        Buffer.byteLength(file.content) <= MAX_SOURCE_BYTES,
    )
    .map((file) => ({
      path: file.path,
      content: file.content,
      kind: TEST_FILE.test(file.path) ? 'test' : 'source',
    }));
}

/** `npm test` when the root manifest defines it, pytest when there are Python tests. */
export function detectTestCommand(files: readonly ExecutionFile[]): string | undefined {
  const manifest = files.find((file) => file.path === 'package.json');
  if (manifest && testScript(manifest.content)) return 'npm test';
  const python = files.some((file) => file.path.endsWith('.py') && TEST_FILE.test(file.path));
  return python ? 'python3 -m pytest -q' : undefined;
}

function testScript(manifest: string): boolean {
  try {
    const parsed = JSON.parse(manifest) as { scripts?: Record<string, unknown> } | null;
    const script = parsed?.scripts?.test;
    return typeof script === 'string' && !script.includes('no test specified');
  } catch {
    return false;
  }
}

/**
 * Names a package or tool the test run needed and the sandbox does not have.
 * The sandbox has no network, so this is a setup problem and not the reported bug.
 */
export function missingDependency(
  output: string,
  files: readonly ExecutionFile[],
): string | undefined {
  const tool = /(?:^|\n)(?:sh|\/bin\/sh): (?:\d+: |line \d+: )?([\w.-]+): not found/.exec(output);
  if (tool?.[1]) return tool[1];

  const declared = declaredPackages(files);
  for (const match of output.matchAll(/Cannot find (?:module|package) '([^'./][^']*)'/g)) {
    const parts = match[1]!.split('/');
    const name = match[1]!.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
    if (declared.has(name)) return name;
  }

  const python = /ModuleNotFoundError: No module named '([\w]+)/.exec(output)?.[1];
  if (!python) return undefined;
  const local = files.some((file) =>
    file.path.split('/').some((part) => part === python || part === `${python}.py`),
  );
  return local ? undefined : python;
}

function declaredPackages(files: readonly ExecutionFile[]): Set<string> {
  const names = new Set<string>();
  for (const file of files) {
    if (!/(^|\/)package\.json$/.test(file.path)) continue;
    try {
      const parsed = JSON.parse(file.content) as Record<string, unknown> | null;
      for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const group = parsed?.[key];
        if (group && typeof group === 'object') Object.keys(group).forEach((n) => names.add(n));
      }
    } catch {
      // An invalid manifest is the project's own failure and shows up in the test output.
    }
  }
  return names;
}
