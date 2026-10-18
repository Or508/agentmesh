import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { SandboxRunner } from './sandboxRunner.js';

describe('SandboxRunner timeout', () => {
  it('kills a hung container with SIGTERM then SIGKILL and removes it', async () => {
    const signals: string[] = [];
    let removed = false;
    let running = true;
    let resolveWait: (value: { StatusCode: number }) => void = () => undefined;
    const wait = new Promise<{ StatusCode: number }>((resolve) => {
      resolveWait = resolve;
    });

    let stream = new EventEmitter();
    const container = {
      id: 'abc123deadbeef',
      async attach() {
        stream = new EventEmitter();
        return stream;
      },
      async start() {
        setTimeout(() => stream.emit('end'), 0);
      },
      wait: () => wait,
      async kill(options?: { signal?: string }) {
        const signal = options?.signal ?? 'SIGKILL';
        signals.push(signal);
        if (signal === 'SIGKILL') {
          running = false;
          resolveWait({ StatusCode: 137 });
        }
      },
      async inspect() {
        return { State: { Running: running } };
      },
      async remove() {
        removed = true;
      },
    };

    const docker = {
      modem: { demuxStream() {} },
      async createContainer() {
        return container;
      },
    } as unknown as Docker;

    const lifecycle: string[] = [];
    const result = await new SandboxRunner(docker).run({
      cmd: ['sh', '-c', 'sleep 30'],
      timeoutMs: 40,
      stopGraceMs: 60,
      onLifecycle: (event) => lifecycle.push(event.type),
    });

    expect(result.timedOut).toBe(true);
    expect(lifecycle).toEqual(['started', 'timed_out']);
    expect(result.exitCode).toBe(137);
    expect(result.durationMs).toBeGreaterThanOrEqual(40);
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(removed).toBe(true);
    expect(running).toBe(false);
  });
});
