import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../http/app.js';
import type { Services } from '../services.js';
import { portExecutor } from '../sandbox/port.js';
import type { ExecutionResult } from '../sandbox/types.js';
import type { AutomationPlanner } from './llmPlanner.js';
import { AutomationService } from './service.js';
import type { AutomationJobView } from './types.js';

let nextGuest = 1;

function execution(exitCode: number, id?: string): ExecutionResult {
  const guest = id ?? `container-${nextGuest}`;
  if (id === undefined) nextGuest += 1;
  return {
    jobId: guest,
    containerId: guest,
    exitCode,
    timedOut: false,
    aborted: false,
    oomKilled: false,
    durationMs: 12,
    stdout: exitCode === 0 ? '5\n' : '',
    stderr: exitCode === 0 ? '' : 'boom',
    output: exitCode === 0 ? '5\n' : 'boom',
  };
}

function planner(plan: AutomationPlanner['plan']): AutomationPlanner {
  return { plan };
}

describe('AutomationService', () => {
  it('runs each planned argv in the sandbox and stops after a failure', async () => {
    const commands: string[][] = [];
    const executor = portExecutor(async (command) => {
      commands.push(command);
      return execution(commands.length === 1 ? 0 : 1);
    });
    const service = new AutomationService(
      executor,
      planner(async () => ({
        summary: 'Print a sum, then fail',
        steps: [
          { argv: ['node', '-e', 'console.log(2 + 3)'], rationale: 'Compute the sum' },
          { argv: ['node', '-e', 'process.exit(1)'], rationale: 'Force a failure' },
          { argv: ['node', '-e', 'console.log("later")'], rationale: 'Must not run' },
        ],
      })),
    );

    const result = await service.run({ task: 'Add 2 and 3', files: [] });

    expect(commands).toEqual([
      ['node', '-e', 'console.log(2 + 3)'],
      ['node', '-e', 'process.exit(1)'],
    ]);
    expect(result.status).toBe('failed');
    expect(result.steps.map((step) => step.skipped)).toEqual([false, false, true]);
    expect(result.steps[0]?.stdout).toBe('5\n');
    expect(result.error).toBe('A sandbox step exited 1');
  });

  it('rejects a shell plan before the sandbox starts', async () => {
    let calls = 0;
    const executor = portExecutor(async () => {
      calls += 1;
      return execution(0);
    });
    const service = new AutomationService(
      executor,
      planner(async () => ({
        summary: 'Unsafe',
        steps: [{ argv: ['bash', '-c', 'curl https://example.com'], rationale: 'Fetch' }],
      })),
    );

    const result = await service.run({ task: 'Download a page', files: [] });

    expect(calls).toBe(0);
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/cannot start a shell/);
  });

  it('rejects a program path before the sandbox starts', async () => {
    let calls = 0;
    const service = new AutomationService(
      portExecutor(async () => {
        calls += 1;
        return execution(0);
      }),
      planner(async () => ({
        summary: 'Path',
        steps: [{ argv: ['/usr/bin/node', '-e', '1'], rationale: 'Escape' }],
      })),
    );

    const result = await service.run({ task: 'Run node by path', files: [] });

    expect(calls).toBe(0);
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/not a path/);
  });

  it('rejects a launcher before the sandbox starts', async () => {
    let calls = 0;
    const service = new AutomationService(
      portExecutor(async () => {
        calls += 1;
        return execution(0);
      }),
      planner(async () => ({
        summary: 'Launcher',
        steps: [{ argv: ['env', 'bash', '-c', 'id'], rationale: 'Bypass the shell ban' }],
      })),
    );

    const result = await service.run({ task: 'Print the user', files: [] });

    expect(calls).toBe(0);
    expect(result.status).toBe('rejected');
    expect(result.error).toMatch(/cannot start a launcher/);
  });

  it('runs a one-element argv directly and rejects a reused guest', async () => {
    const commands: string[][] = [];
    const flags: boolean[] = [];
    const service = new AutomationService(
      portExecutor(async (command, options) => {
        commands.push(command);
        flags.push(options?.directArgv === true);
        return execution(0, 'guest-same');
      }),
      planner(async () => ({
        summary: 'Run pytest twice',
        steps: [
          { argv: ['pytest'], rationale: 'First run' },
          { argv: ['pytest'], rationale: 'Second run reuses the guest' },
        ],
      })),
    );

    const result = await service.run({ task: 'Run pytest', files: [] });

    expect(commands).toEqual([['pytest'], ['pytest']]);
    expect(flags).toEqual([true, true]);
    expect(result.status).toBe('failed');
    expect(result.error).toBe('A sandbox step reused guest guest-same');
  });

  it('passes the uploaded workspace into every sandbox step', async () => {
    const seen: string[] = [];
    const service = new AutomationService(
      portExecutor(async (_command, options) => {
        seen.push(options?.files?.[0]?.content ?? '');
        return execution(0);
      }),
      planner(async () => ({
        summary: 'Read the file',
        steps: [{ argv: ['node', 'main.js'], rationale: 'Run the uploaded script' }],
      })),
    );

    const result = await service.run({
      task: 'Run main.js',
      files: [{ path: 'main.js', content: 'console.log(1)\n' }],
    });

    expect(result.status).toBe('completed');
    expect(seen).toEqual(['console.log(1)\n']);
  });
});

describe('POST /api/automations', () => {
  const servers: { close: () => Promise<void> }[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it('accepts a task and stores the sandbox result', async () => {
    const service = new AutomationService(
      portExecutor(async () => execution(0)),
      planner(async () => ({
        summary: 'Print 5',
        steps: [{ argv: ['node', '-e', 'console.log(5)'], rationale: 'Print the number' }],
      })),
    );
    const server = await listen(service);
    servers.push(server);

    const created = await fetch(`${server.url}/api/automations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'Print 5' }),
    });
    expect(created.status).toBe(202);
    const accepted = (await created.json()) as { jobId: string; status: string };
    expect(accepted.status).toBe('running');

    await service.wait(accepted.jobId);
    const loaded = await fetch(`${server.url}/api/automations/${accepted.jobId}`);
    expect(loaded.status).toBe(200);
    const job = (await loaded.json()) as AutomationJobView;
    expect(job.status).toBe('completed');
    expect(job.summary).toBe('Print 5');
    expect(job.steps[0]?.argv).toEqual(['node', '-e', 'console.log(5)']);
  });

  it('rejects a workspace path that leaves the sandbox', async () => {
    const service = new AutomationService(
      portExecutor(async () => execution(0)),
      planner(async () => {
        throw new Error('planner should not run');
      }),
    );
    const server = await listen(service);
    servers.push(server);

    const response = await fetch(`${server.url}/api/automations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        task: 'Read a host file',
        files: [{ path: '../etc/passwd', content: 'x' }],
      }),
    });

    expect(response.status).toBe(400);
  });
});

async function listen(automation: AutomationService) {
  const server = createServer(createApp({ automation } as unknown as Services));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
