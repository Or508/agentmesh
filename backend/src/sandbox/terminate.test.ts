import { describe, expect, it } from 'vitest';
import { escalateStop, type StoppableContainer } from './terminate.js';

function fakeContainer(stopOn: 'SIGTERM' | 'SIGKILL'): {
  container: StoppableContainer;
  signals: string[];
} {
  const signals: string[] = [];
  let running = true;
  return {
    signals,
    container: {
      async kill(options) {
        const signal = options?.signal ?? 'SIGKILL';
        signals.push(signal);
        if (signal === stopOn) running = false;
      },
      async inspect() {
        return { State: { Running: running } };
      },
    },
  };
}

describe('escalateStop', () => {
  it('stops after SIGTERM when the container exits', async () => {
    const { container, signals } = fakeContainer('SIGTERM');
    await expect(escalateStop(container, 200)).resolves.toBe('terminated');
    expect(signals).toEqual(['SIGTERM']);
  });

  it('escalates to SIGKILL when SIGTERM does not stop the container', async () => {
    const { container, signals } = fakeContainer('SIGKILL');
    await expect(escalateStop(container, 80)).resolves.toBe('killed');
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
  });
});
