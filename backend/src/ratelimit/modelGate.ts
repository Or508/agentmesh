import { AsyncLocalStorage } from 'node:async_hooks';

/** Tenant for the BullMQ job currently running on this async chain. */
export const tenantStorage = new AsyncLocalStorage<string>();

/** Incident or repair id beside {@link tenantStorage}. Metrics read it for sandbox audit rows. */
export const incidentStorage = new AsyncLocalStorage<string>();

let consumeModelCall: ((tenantId: string) => Promise<void>) | undefined;

/** Installed once at process start. Absent in unit tests, so model calls stay unlimited. */
export function installModelCallLimiter(
  consume: ((tenantId: string) => Promise<void>) | undefined,
): void {
  consumeModelCall = consume;
}

export async function beforeModelCall(): Promise<void> {
  const tenantId = tenantStorage.getStore();
  if (!tenantId || !consumeModelCall) return;
  await consumeModelCall(tenantId);
}
