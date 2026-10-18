import type { SourceFile } from '../sandbox/sandboxWorkspace.js';
import type { VisionInsight } from './vision.js';

export interface CodeMatch {
  path: string;
  score: number;
  hits: string[];
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'when',
  'then',
  'else',
  'true',
  'false',
  'null',
  'undefined',
  'function',
  'return',
  'const',
  'class',
  'export',
  'import',
  'screen',
  'page',
  'button',
  'error',
  'visual',
  'defect',
  'bug',
]);

function tokens(value: string): string[] {
  return value
    .split(/[^A-Za-z0-9_./$-]+/)
    .map((token) => token.replace(/^[./]+|[./]+$/g, ''))
    .filter((token) => {
      const lower = token.toLowerCase();
      if (STOP_WORDS.has(lower)) return false;
      return token.length >= 3 || (token.length >= 2 && /\d/.test(token));
    });
}

/** Terms the vision model asked us to look for, longest first so phrases win over fragments. */
export function visionTerms(insight: VisionInsight): string[] {
  const raw = [
    ...insight.texts,
    ...insight.keywords,
    ...insight.suspectedFiles,
    ...tokens(insight.defect),
    ...insight.texts.flatMap(tokens),
    ...insight.keywords.flatMap(tokens),
    ...insight.suspectedFiles.flatMap(tokens),
  ];
  const unique = new Map<string, string>();
  for (const term of raw) {
    const key = term.toLowerCase();
    if (!unique.has(key)) unique.set(key, term);
  }
  return [...unique.values()].sort((a, b) => b.length - a.length);
}

function pathMatches(path: string, term: string): boolean {
  const lower = path.toLowerCase();
  const needle = term.toLowerCase().replace(/\\/g, '/');
  if (lower.includes(needle)) return true;
  const base = needle
    .split('/')
    .pop()
    ?.replace(/\.(tsx|ts|jsx|js|vue|css)$/i, '');
  return Boolean(base && base.length >= 3 && lower.includes(base));
}

/**
 * Ranks sandbox files by how strongly they match the vision model's texts,
 * keywords, and suspected component names.
 */
export function matchSourceFiles(
  files: SourceFile[],
  insight: VisionInsight,
  limit = 8,
): CodeMatch[] {
  const terms = visionTerms(insight);
  const ranked = files
    .map((file) => {
      const content = file.content.toLowerCase();
      const hits: string[] = [];
      let score = 0;
      for (const term of terms) {
        const needle = term.toLowerCase();
        const inPath = pathMatches(file.path, term);
        const inContent = content.includes(needle);
        if (!inPath && !inContent) continue;
        hits.push(term);
        if (inPath) score += 5;
        if (inContent) score += file.kind === 'source' ? 3 : 1;
      }
      return { path: file.path, score, hits };
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  return ranked.slice(0, limit);
}
