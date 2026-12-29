import { describe, expect, it } from 'vitest';
import { IncidentSandbox } from './incidentSandbox.js';
import { portExecutor } from './port.js';
import type { ExecutionParams, ExecutionResult, LogChunk, SandboxExecutor } from './types.js';

function failed(nth: number): ExecutionResult {
  return {
    jobId: `job-${nth}`,
    containerId: `container-${nth}`,
    exitCode: 1,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 4,
    stdout: 'not ok',
    stderr: '',
    output: 'not ok',
  };
}

describe('IncidentSandbox', () => {
  it('loads the sample project and runs it through executeJob', async () => {
    const calls: ExecutionParams[] = [];
    const sandbox = new IncidentSandbox(
      portExecutor(async (command, options) => {
        calls.push({
          command: command.length === 1 && command[0] !== undefined ? command[0] : command,
          ...options,
        });
        return failed(calls.length);
      }),
    );

    const sources = await sandbox.readSources();
    expect(sources.map((file) => file.path).sort()).toEqual([
      'src/pricing.js',
      'src/server.js',
      'test/pricing.test.js',
    ]);
    expect(sources.find((file) => file.path === 'test/pricing.test.js')?.kind).toBe('test');

    const result = await sandbox.runTests();
    expect(result.passed).toBe(false);
    expect(result.containerId).toBe('container-1');
    expect(calls[0]?.command).toBe('npm test');
    const paths = calls[0]?.files?.map((file) => file.path).sort();
    expect(paths).toEqual([
      'package.json',
      'src/pricing.js',
      'src/server.js',
      'test/pricing.test.js',
    ]);
  });

  it('forwards stdout chunks while execute is still running', async () => {
    const lines: string[] = [];
    let during = false;
    const listeners = new Set<(chunk: LogChunk) => void>();
    const executor: SandboxExecutor = {
      streamLogs(onChunk) {
        listeners.add(onChunk);
        return () => listeners.delete(onChunk);
      },
      async execute() {
        during = true;
        for (const listener of listeners) {
          listener({ stream: 'stdout', data: 'live line', containerId: 'c1' });
        }
        during = false;
        return failed(1);
      },
      async applyPatch() {
        return { applied: false, exitCode: 1, stdout: '', stderr: '' };
      },
      async cleanup() {},
    };
    const sandbox = new IncidentSandbox(executor);
    await sandbox.runTests((stream, line) => {
      expect(during).toBe(true);
      expect(stream).toBe('stdout');
      lines.push(line);
    });
    expect(lines).toEqual(['live line']);
  });
});
