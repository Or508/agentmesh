import { InfraFailureError } from '../../lib/errors.js';

export type CloudFaultCode = 'cold_start' | 'rate_limited' | 'timeout' | 'network' | 'unavailable';

/** A provider failure before a guest process can report an exit code. */
export class CloudProviderError extends Error {
  override readonly name = 'CloudProviderError';

  constructor(
    message: string,
    readonly code: CloudFaultCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * Cold starts, rate limits, and dropped connections are infrastructure faults.
 * They are not test failures: the guest never produced an exit code.
 */
export function mapCloudProviderError(err: unknown): InfraFailureError {
  if (err instanceof InfraFailureError) return err;
  const code = faultCode(err);
  const status = statusOf(err);
  if (code === 'rate_limited' || status === 429) {
    return new InfraFailureError('Cloud sandbox rate limited');
  }
  if (code === 'cold_start' || status === 503) {
    return new InfraFailureError('Cloud sandbox cold start failed');
  }
  if (code === 'timeout' || status === 408 || status === 504) {
    return new InfraFailureError('Cloud sandbox timed out');
  }
  if (code === 'network') {
    return new InfraFailureError('Cloud sandbox connection dropped');
  }
  const message = err instanceof Error ? err.message : 'Cloud sandbox request failed';
  return new InfraFailureError(message);
}

function faultCode(err: unknown): CloudFaultCode | undefined {
  if (err instanceof CloudProviderError) return err.code;
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = (err as { code: unknown }).code;
  if (
    code === 'cold_start' ||
    code === 'rate_limited' ||
    code === 'timeout' ||
    code === 'network' ||
    code === 'unavailable'
  ) {
    return code;
  }
  return undefined;
}

function statusOf(err: unknown): number | undefined {
  if (err instanceof CloudProviderError) return err.status;
  if (!err || typeof err !== 'object' || !('status' in err)) return undefined;
  const status = (err as { status: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}
