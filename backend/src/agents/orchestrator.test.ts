import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { MeshEventInput } from '../domain/events.js';
import { MemoryHealingCursorStore, type HealingCursorStore } from '../domain/healing/store.js';
import type { HealingPhase } from '../domain/healing/types.js';
import { incidentPayloadSchema } from '../domain/incident.js';
import { ConfigurationError, HealingInfrastructureError } from '../lib/errors.js';
import type { TestRunResult } from '../sandbox/incidentSandbox.js';
import { SandboxJobError } from '../sandbox/types.js';
import { Orchestrator } from './orchestrator.js';
import type { Agent, AgentSet } from './types.js';

const testRun = (passed: boolean): TestRunResult => ({
  passed,
  containerId: 'c1',
  exitCode: passed ? 0 : 1,
  timedOut: false,
  durationMs: 10,
  stdout: '',
  stderr: '',
  output: passed ? 'ok' : 'AssertionError',
});

function agent(role: Agent['role'], run: Agent['run']): Agent {
  return { role, status: 'triaging', run: vi.fn(run) };
}

function setup(
  options: { reproduces?: boolean; verificationResults: boolean[] },
  cursors: HealingCursorStore = new MemoryHealingCursorStore(),
) {
  const results = [...options.verificationResults];
  const agents: AgentSet = {
    triage: agent('triage', async () => ({ summary: 'triaged' })),
    reproducer: agent('reproducer', async ({ state }) => {
      state.reproduction = testRun(!(options.reproduces ?? true));
      state.sources = [];
      return { summary: 'reproduced' };
    }),
    rootCause: agent('root-cause', async ({ state }) => {
      state.rootCause = {
        summary: 's',
        rootCause: 'off-by-one',
        suspectedFiles: [],
        confidence: 'high',
      };
      return { summary: 'analysed' };
    }),
    patcher: agent('patcher', async ({ state }) => {
      state.attempts.push({
        attempt: state.attempt,
        explanation: 'fix',
        diff: `diff ${state.attempt}`,
        files: ['src/a.js'],
      });
      return { summary: 'patched' };
    }),
    prAgent: agent('pr-agent', async () => ({ summary: 'skipped' })),
    verifier: agent('verifier', async ({ state }) => {
      const passed = results.shift() ?? false;
      state.attempts.at(-1)!.verification = {
        passed,
        applied: true,
        exitCode: passed ? 0 : 1,
        timedOut: false,
        durationMs: 5,
        output: '',
      };
      return { summary: passed ? 'passed' : 'failed' };
    }),
  };

  const events: MeshEventInput[] = [];
  const payload = incidentPayloadSchema.parse({ title: 'bug' });
  const incidentStore = {
    get: vi.fn(async () => ({
      id: 'inc-1',
      title: payload.title,
      source: payload.source,
      status: 'queued' as const,
      createdAt: '2026-10-18T00:00:00.000Z',
      updatedAt: '2026-10-18T00:00:00.000Z',
      payload,
    })),
    updateStatus: vi.fn(async () => null),
    setResolution: vi.fn(async () => null),
  };
  const orchestrator = new Orchestrator({
    eventBus: {
      publish: vi.fn(async (event: MeshEventInput) => (events.push(event), event as never)),
    },
    incidentStore,
    agents,
    maxPatchRetries: 2,
    cursors,
  });
  const job = {
    id: 'job-1',
    data: { incidentId: 'inc-1' },
    updateProgress: vi.fn(async () => undefined),
  };
  return { agents, events, incidentStore, orchestrator, job, cursors };
}

describe('Orchestrator', () => {
  it('resolves on the first verified patch', async () => {
    const phases: HealingPhase[] = [];
    const inner = new MemoryHealingCursorStore();
    const cursors: HealingCursorStore = {
      async save(id, cursor, attachment) {
        phases.push(cursor.phase);
        await inner.save(id, cursor, attachment);
      },
      load: (id) => inner.load(id),
      loadAttachment: (id) => inner.loadAttachment(id),
      clear: (id) => inner.clear(id),
    };
    const { orchestrator, job, agents, incidentStore, events } = setup(
      { verificationResults: [true] },
      cursors,
    );

    await expect(orchestrator.run(job)).resolves.toEqual({
      incidentId: 'inc-1',
      status: 'resolved',
      attempts: 1,
      phase: 'resolved',
    });
    expect(phases).toEqual(
      expect.arrayContaining(['baseline', 'proposing', 'verifying', 'resolved']),
    );
    expect(agents.patcher.run).toHaveBeenCalledTimes(1);
    expect(agents.prAgent.run).toHaveBeenCalledTimes(1);
    expect(
      events
        .filter((event) => event.type === 'loop:transition')
        .map((event) => (event.type === 'loop:transition' ? event.currentPhase : '')),
    ).toEqual(['baseline', 'proposing', 'verifying', 'resolved']);
    expect(incidentStore.setResolution).toHaveBeenCalledWith(
      'inc-1',
      expect.objectContaining({ verified: true, diff: 'diff 1', rootCause: 'off-by-one' }),
    );
  });

  it('loops back to the patcher until verification passes', async () => {
    const { orchestrator, job, agents, events } = setup({
      verificationResults: [false, false, true],
    });

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved', attempts: 3 });
    expect(agents.patcher.run).toHaveBeenCalledTimes(3);
    expect(
      events
        .filter((e) => e.type === 'agent.started' && e.agent === 'patcher')
        .map((e) => 'attempt' in e && e.attempt),
    ).toEqual([1, 2, 3]);
  });

  it('fails after exhausting retries', async () => {
    const { orchestrator, job, agents, events } = setup({
      verificationResults: [false, false, false],
    });

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'failed', attempts: 3 });
    expect(agents.patcher.run).toHaveBeenCalledTimes(3);
    expect(events.at(-1)).toMatchObject({ type: 'incident.status', status: 'failed' });
  });

  it('stops early when the failure cannot be reproduced', async () => {
    const { orchestrator, job, agents } = setup({ reproduces: false, verificationResults: [] });

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'unreproducible' });
    expect(agents.rootCause.run).not.toHaveBeenCalled();
    expect(agents.prAgent.run).not.toHaveBeenCalled();
  });

  it('still resolves when the PR agent throws', async () => {
    const { orchestrator, job, agents } = setup({ verificationResults: [true] });
    vi.mocked(agents.prAgent.run).mockRejectedValueOnce(new Error('GitHub 401'));

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved' });
  });

  it('resumes verification without repeating the completed model calls', async () => {
    const cursors = new MemoryHealingCursorStore();
    const first = setup({ verificationResults: [true] }, cursors);
    vi.mocked(first.agents.verifier.run).mockRejectedValueOnce(new Error('worker crashed'));

    await expect(first.orchestrator.run(first.job)).rejects.toThrow('worker crashed');

    const second = setup({ verificationResults: [true] }, cursors);
    await expect(second.orchestrator.run(second.job)).resolves.toMatchObject({
      status: 'resolved',
      attempts: 1,
    });
    expect(second.agents.triage.run).not.toHaveBeenCalled();
    expect(second.agents.rootCause.run).not.toHaveBeenCalled();
    expect(second.agents.patcher.run).not.toHaveBeenCalled();
    expect(second.agents.verifier.run).toHaveBeenCalledTimes(1);
  });

  it('marks configuration errors as unrecoverable so BullMQ does not retry', async () => {
    const { orchestrator, job, agents } = setup({ verificationResults: [] });
    vi.mocked(agents.rootCause.run).mockRejectedValueOnce(
      new ConfigurationError('OPENAI_API_KEY must be set'),
    );

    await expect(orchestrator.run(job)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws on an infrastructure failure and leaves a resumable cursor', async () => {
    const cursors = new MemoryHealingCursorStore();
    const { orchestrator, job, agents } = setup({ verificationResults: [] }, cursors);
    vi.mocked(agents.reproducer.run).mockRejectedValue(new SandboxJobError('docker down'));

    await expect(orchestrator.run(job)).rejects.toBeInstanceOf(HealingInfrastructureError);

    const cursor = await cursors.load('inc-1');
    expect(cursor?.phase).toBe('baseline');
    expect(cursor?.budgets.infraFaults).toBe(0);
  });
});
