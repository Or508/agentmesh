/** Misconfiguration that retrying cannot fix (missing API key, missing sandbox image, ...). */
export class ConfigurationError extends Error {
  override readonly name = 'ConfigurationError';
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
