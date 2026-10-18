import type { SourceFile } from '../sandbox/sandboxWorkspace.js';

const SPECIFIER =
  /(?:import|export)\s+(?:[^'"\n]+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;

function dirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function resolveSpecifier(
  fromPath: string,
  specifier: string,
  known: Set<string>,
): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = normalize(`${dirname(fromPath)}/${specifier}`);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.ts`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}/index.js`,
  ];
  return candidates.find((candidate) => known.has(candidate));
}

export function extractImports(
  fromPath: string,
  content: string,
  knownPaths: Iterable<string>,
): string[] {
  const known = new Set(knownPaths);
  const deps = new Set<string>();
  for (const match of content.matchAll(SPECIFIER)) {
    const spec = match[1] ?? match[2];
    if (!spec) continue;
    const resolved = resolveSpecifier(fromPath, spec, known);
    if (resolved) deps.add(resolved);
  }
  return [...deps];
}

export function moduleGraph(files: SourceFile[]): Map<string, string[]> {
  const known = files.map((file) => file.path);
  return new Map(files.map((file) => [file.path, extractImports(file.path, file.content, known)]));
}

/** Seeds plus files that import them or are imported by them (one hop either direction). */
export function relatedFiles(files: SourceFile[], seeds: string[]): string[] {
  const graph = moduleGraph(files);
  const reverse = new Map<string, string[]>();
  for (const [from, tos] of graph) {
    for (const to of tos) {
      const list = reverse.get(to) ?? [];
      list.push(from);
      reverse.set(to, list);
    }
  }

  const related = new Set<string>();
  for (const seed of seeds) {
    if (!graph.has(seed)) continue;
    related.add(seed);
    for (const dep of graph.get(seed) ?? []) related.add(dep);
    for (const importer of reverse.get(seed) ?? []) related.add(importer);
  }
  return [...related];
}

/**
 * Puts suspected files and their local dependencies first so multi-file bugs
 * stay inside the LLM context window even when the repo is larger than the budget.
 */
export function prioritizeFiles(files: SourceFile[], suspected: string[]): SourceFile[] {
  const related = new Set(relatedFiles(files, suspected));
  const rank = (file: SourceFile) => {
    if (suspected.includes(file.path)) return 0;
    if (related.has(file.path)) return 1;
    if (file.kind === 'source') return 2;
    return 3;
  };
  return [...files].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
}

export function renderModuleGraph(files: SourceFile[]): string {
  const graph = moduleGraph(files);
  const lines = [...graph.entries()]
    .filter(([, deps]) => deps.length > 0)
    .map(([from, deps]) => `${from} → ${deps.join(', ')}`);
  return lines.length ? lines.join('\n') : '(no local imports detected)';
}
