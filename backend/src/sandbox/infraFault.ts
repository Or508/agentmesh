import { HealingInfrastructureError, InfraFailureError } from '../lib/errors.js';
import { SandboxJobError } from './types.js';

/**
 * Runner and cloud-provider faults become `infra_fault`.
 * A spent infrastructure budget stays a {@link HealingInfrastructureError} and is rethrown.
 */
export function sandboxInfraFault(
  err: unknown,
): { type: 'infra_fault'; message: string } | undefined {
  if (err instanceof HealingInfrastructureError) return undefined;
  if (err instanceof InfraFailureError || err instanceof SandboxJobError) {
    return { type: 'infra_fault', message: err.message };
  }
  return undefined;
}
