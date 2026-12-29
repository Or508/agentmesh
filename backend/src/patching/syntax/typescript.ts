import ts from 'typescript';
import { extensionOf, type SyntaxValidator, type SyntaxValidationResult } from './types.js';

const KINDS: Record<string, ts.ScriptKind> = {
  '.js': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
};

/** Parses JavaScript and TypeScript with the compiler API. No program or typecheck is built. */
export class TypeScriptSyntaxValidator implements SyntaxValidator {
  canValidate(filename: string): boolean {
    return extensionOf(filename) in KINDS;
  }

  async validate(filename: string, content: string): Promise<SyntaxValidationResult> {
    const kind = KINDS[extensionOf(filename)];
    if (kind === undefined) return { valid: true, errors: [] };
    const source = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, false, kind);
    // The compiler records parse errors here. The public SourceFile type omits the field.
    const diagnostics =
      (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] })
        .parseDiagnostics ?? [];
    const errors = diagnostics.map((diagnostic) => {
      const start = diagnostic.start ?? 0;
      const position = source.getLineAndCharacterOfPosition(start);
      return {
        file: filename,
        line: position.line + 1,
        column: position.character + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      };
    });
    return { valid: errors.length === 0, errors };
  }
}
