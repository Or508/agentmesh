import { JsonSyntaxValidator, YamlSyntaxValidator } from './structured.js';
import { TypeScriptSyntaxValidator } from './typescript.js';
import type { SyntaxValidator, SyntaxValidationResult } from './types.js';

/**
 * Routes each path to the parser for its extension.
 * An extension with no parser is left untouched and is not a rejection.
 */
export class CompositeSyntaxValidator implements SyntaxValidator {
  constructor(private readonly validators: readonly SyntaxValidator[]) {}

  canValidate(filename: string): boolean {
    return this.validators.some((validator) => validator.canValidate(filename));
  }

  async validate(filename: string, content: string): Promise<SyntaxValidationResult> {
    const validator = this.validators.find((candidate) => candidate.canValidate(filename));
    if (!validator) return { valid: true, errors: [] };
    return validator.validate(filename, content);
  }
}

export function createSyntaxValidator(): CompositeSyntaxValidator {
  return new CompositeSyntaxValidator([
    new TypeScriptSyntaxValidator(),
    new JsonSyntaxValidator(),
    new YamlSyntaxValidator(),
  ]);
}
