import { extensionOf } from '../patching/syntax/types.js';

/** Language label for `agentmesh_ast_rejections_total`. */
export function languageOf(filename: string): string {
  switch (extensionOf(filename)) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.json':
      return 'json';
    case '.yml':
    case '.yaml':
      return 'yaml';
    default:
      return 'unknown';
  }
}
