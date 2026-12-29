import { describe, expect, it } from 'vitest';
import { createMockSandbox } from './mockSandbox.js';

describe('createMockSandbox', () => {
  it('answers health checks and streams a log line without certificates', async () => {
    const sandbox = createMockSandbox();
    const lines: string[] = [];
    const stop = sandbox.streamLogs((chunk) => lines.push(chunk.data));

    await expect(sandbox.ping()).resolves.toBe(true);
    const result = await sandbox.execute(['npm', 'test']);

    expect(result.exitCode).toBe(0);
    expect(result.containerId).toBe('mock-sandbox');
    expect(lines).toEqual(['mock sandbox: npm test']);
    stop();
    await sandbox.cleanup();
  });
});
