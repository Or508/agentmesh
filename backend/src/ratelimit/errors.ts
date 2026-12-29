export type RateLimitKind = 'concurrency' | 'model_calls';

/**
 * Tenant quota spent. Workers move the BullMQ job to delayed and keep running.
 * This is not an infrastructure fault and does not spend a patch attempt.
 */
export class RateLimitExceededError extends Error {
  override readonly name = 'RateLimitExceededError';

  constructor(
    message: string,
    readonly tenantId: string,
    readonly kind: RateLimitKind,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}
