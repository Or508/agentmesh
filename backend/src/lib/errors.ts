/** Misconfiguration that retrying cannot fix (missing API key, missing sandbox image, ...). */
export class ConfigurationError extends Error {
  override readonly name = 'ConfigurationError';
}

/**
 * Infrastructure budget spent or a runner fault BullMQ should retry with backoff.
 * Workers throw this type. The healing loop throws {@link HealingInfrastructureError}.
 */
export class InfraFailureError extends Error {
  override name: string = 'InfraFailureError';
}

/** Sandbox or runner failure after the infrastructure budget is spent. */
export class HealingInfrastructureError extends InfraFailureError {
  override name = 'HealingInfrastructureError';
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
