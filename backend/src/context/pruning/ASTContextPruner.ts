import ts from 'typescript';
import type { ContextSource, RankHints } from '../renderer.js';

/** Placeholder left where a method or function body was removed. */
export const OMITTED_IMPLEMENTATION = '/* [implementation omitted] */';

const OMITTED_BLOCK = `{ ${OMITTED_IMPLEMENTATION} }`;

const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
  '.js': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
};

export interface PruneOutcome<T extends ContextSource> {
  files: T[];
  /** Estimated tokens removed compared with the raw file text. */
  tokensSaved: number;
}

/**
 * Keeps files named by the failure verbatim and reduces every other
 * JavaScript or TypeScript file to signatures, types, and docstrings.
 */
export class ASTContextPruner {
  constructor(private readonly charsPerToken = 4) {}

  prune<T extends ContextSource>(files: readonly T[], hints: RankHints = {}): PruneOutcome<T> {
    const targeted = targetedPaths(files, hints);
    let tokensSaved = 0;
    const pruned = files.map((file) => {
      if (targeted.has(file.path)) return file;
      const content = skeletonize(file.path, file.content);
      tokensSaved += this.savedTokens(file.content, content);
      if (content === file.content) return file;
      return { ...file, content };
    });
    return { files: pruned, tokensSaved };
  }

  private savedTokens(raw: string, pruned: string): number {
    return Math.max(
      0,
      tokenCount(raw, this.charsPerToken) - tokenCount(pruned, this.charsPerToken),
    );
  }
}

function tokenCount(text: string, charsPerToken: number): number {
  if (text.length <= 0 || charsPerToken <= 0) return 0;
  return Math.ceil(text.length / charsPerToken);
}

/** Suspected paths plus any path or basename that appears in the failure text. */
function targetedPaths(files: readonly ContextSource[], hints: RankHints): Set<string> {
  const suspected = new Set(hints.suspected ?? []);
  const mentions = hints.mentions ?? '';
  const targeted = new Set<string>();
  for (const file of files) {
    const base = file.path.split('/').pop() ?? file.path;
    const named =
      suspected.has(file.path) ||
      (mentions.length > 0 &&
        (mentions.includes(file.path) || (base.length > 0 && mentions.includes(base))));
    if (named) targeted.add(file.path);
  }
  return targeted;
}

function skeletonize(path: string, content: string): string {
  const kind = SCRIPT_KINDS[extensionOf(path)];
  if (kind === undefined || content.length === 0) return content;
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, kind);
  const diagnostics =
    (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ??
    [];
  if (diagnostics.length > 0) return content;

  const spans = bodySpans(source);
  if (spans.length === 0) return content;
  let next = content;
  for (const span of spans.sort((left, right) => right.start - left.start)) {
    next = next.slice(0, span.start) + OMITTED_BLOCK + next.slice(span.end);
  }
  return next;
}

function bodySpans(source: ts.SourceFile): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const visit = (node: ts.Node): void => {
    if (enclosed(node)) return;
    if (ts.isClassStaticBlockDeclaration(node)) {
      spans.push({ start: node.body.getStart(source), end: node.body.end });
      return;
    }
    if (hasImplementation(node)) {
      spans.push({ start: node.body.getStart(source), end: node.body.end });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return spans;
}

function hasImplementation(node: ts.Node): node is ts.FunctionLikeDeclaration & { body: ts.Node } {
  if (!ts.isFunctionLike(node)) return false;
  const body = (node as ts.FunctionLikeDeclaration).body;
  return body !== undefined;
}

function enclosed(node: ts.Node): boolean {
  let parent = node.parent;
  while (parent) {
    if (ts.isClassStaticBlockDeclaration(parent)) return true;
    if (ts.isFunctionLike(parent) && (parent as ts.FunctionLikeDeclaration).body !== undefined) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function extensionOf(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot).toLowerCase();
}
