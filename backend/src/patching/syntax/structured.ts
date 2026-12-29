import {
  extensionOf,
  lineColumnAt,
  type SyntaxValidator,
  type SyntaxValidationResult,
} from './types.js';

export class JsonSyntaxValidator implements SyntaxValidator {
  canValidate(filename: string): boolean {
    return extensionOf(filename) === '.json';
  }

  async validate(filename: string, content: string): Promise<SyntaxValidationResult> {
    try {
      JSON.parse(content);
      return { valid: true, errors: [] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const match = /position\s+(\d+)/i.exec(message);
      const index = match ? Number(match[1]) : 0;
      const position = lineColumnAt(content, index);
      return {
        valid: false,
        errors: [{ file: filename, line: position.line, column: position.column, message }],
      };
    }
  }
}

/** Indentation, quotes, and a few tokens. Not a full YAML grammar. */
export class YamlSyntaxValidator implements SyntaxValidator {
  canValidate(filename: string): boolean {
    const extension = extensionOf(filename);
    return extension === '.yaml' || extension === '.yml';
  }

  async validate(filename: string, content: string): Promise<SyntaxValidationResult> {
    const errors: SyntaxValidationResult['errors'] = [];
    const lines = content.split(/\r?\n/);
    let quote: '"' | "'" | null = null;
    let quoteLine = 1;
    let quoteColumn = 1;

    lines.forEach((line, index) => {
      const lineNumber = index + 1;
      if (!quote && line.includes('\t')) {
        errors.push({
          file: filename,
          line: lineNumber,
          column: line.indexOf('\t') + 1,
          message: 'Tabs are not allowed as YAML indentation',
        });
      }
      for (let column = 0; column < line.length; column += 1) {
        const char = line[column];
        if (char === '\\' && quote === '"') {
          column += 1;
          continue;
        }
        if (quote) {
          if (char === quote) quote = null;
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
          quoteLine = lineNumber;
          quoteColumn = column + 1;
        }
      }
    });

    if (quote) {
      errors.push({
        file: filename,
        line: quoteLine,
        column: quoteColumn,
        message: 'Unclosed quote',
      });
    }

    return { valid: errors.length === 0, errors };
  }
}
