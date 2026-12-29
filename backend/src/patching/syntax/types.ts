export interface SyntaxErrorLocation {
  file: string;
  line?: number;
  column?: number;
  message: string;
}

export interface SyntaxValidationResult {
  valid: boolean;
  errors: SyntaxErrorLocation[];
}

export interface SyntaxValidator {
  canValidate(filename: string): boolean;
  validate(filename: string, content: string): Promise<SyntaxValidationResult>;
}

export function extensionOf(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot).toLowerCase();
}

export function lineColumnAt(content: string, index: number): { line: number; column: number } {
  const clipped = content.slice(0, Math.max(0, index));
  const lines = clipped.split(/\r?\n/);
  const last = lines[lines.length - 1] ?? '';
  return { line: lines.length, column: last.length + 1 };
}
