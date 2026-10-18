import { setTimeout as delay } from 'node:timers/promises';

export const STOP_GRACE_MS = 2_000;
const POLL_MS = 50;

export interface StoppableContainer {
  kill(options?: { signal?: string }): Promise<unknown>;
  inspect(): Promise<{ State?: { Running?: boolean } }>;
}

async function running(container: StoppableContainer): Promise<boolean> {
  const info = await container.inspect().catch(() => undefined);
  return info?.State?.Running === true;
}

/**
 * Asks the container's init to exit, then SIGKILL if it is still running.
 * `Init: true` on the container reaps child processes so a timeout cannot leave zombies.
 */
export async function escalateStop(
  container: StoppableContainer,
  graceMs = STOP_GRACE_MS,
): Promise<'terminated' | 'killed'> {
  await container.kill({ signal: 'SIGTERM' }).catch(() => undefined);

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!(await running(container))) return 'terminated';
    await delay(POLL_MS);
  }

  if (await running(container)) {
    await container.kill({ signal: 'SIGKILL' }).catch(() => undefined);
    return 'killed';
  }
  return 'terminated';
}
