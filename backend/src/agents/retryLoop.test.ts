import { describe, expect, it, vi } from 'vitest';
import type { MeshEventInput } from '../domain/events.js';
import { incidentPayloadSchema } from '../domain/incident.js';
import { patcherPrompt } from './prompts.js';
import { Orchestrator } from './orchestrator.js';
import type { AgentSet, PipelineState } from './types.js';
import { extractVerificationFeedback } from './verificationFeedback.js';

const failureOutput = `
not ok 1 - applies percentage coupons
  expected: 180
  actual: 190
`;

function runLoop(results: boolean[]) {
  const queue = [...results];
  const seenByPatcher: PipelineState[] = [];
  const agents: AgentSet = {
    triage: { role: 'triage', status: 'triaging', run: async () => ({ summary: 'triaged' }) },
    reproducer: {
      role: 'reproducer',
      status: 'reproducing',
      run: async ({ state }) => {
        state.reproduction = {
          passed: false,
          containerId: 'c',
          exitCode: 1,
          timedOut: false,
          durationMs: 1,
          stdout: failureOutput,
          stderr: '',
          output: failureOutput,
        };
        state.sources = [];
        return { summary: 'reproduced' };
      },
    },
    rootCause: {
      role: 'root-cause',
      status: 'analyzing',
      run: async ({ state }) => {
        state.rootCause = {
          summary: 's',
          rootCause: 'coupon math',
          suspectedFiles: ['src/pricing.js'],
          confidence: 'high',
        };
        return { summary: 'analysed' };
      },
    },
    patcher: {
      role: 'patcher',
      status: 'patching',
      run: vi.fn(async ({ state }) => {
        seenByPatcher.push(structuredClone(state));
        state.attempts.push({
          attempt: state.attempt,
          explanation: 'try again',
          diff: `diff ${state.attempt}`,
          files: ['src/pricing.js'],
          contents: [{ path: 'src/pricing.js', content: 'fixed' }],
        });
        return { summary: 'patched' };
      }),
    },
    verifier: {
      role: 'verifier',
      status: 'verifying',
      run: async ({ state }) => {
        const passed = queue.shift() ?? false;
        const attempt = state.attempts.at(-1)!;
        const feedback = extractVerificationFeedback({
          stdout: failureOutput,
          stderr: 'ERR_ASSERTION',
          exitCode: passed ? 0 : 1,
        });
        attempt.verification = {
          passed,
          applied: true,
          exitCode: passed ? 0 : 1,
          timedOut: false,
          durationMs: 8,
          output: failureOutput,
          stdout: failureOutput,
          stderr: 'ERR_ASSERTION',
          ...(!passed && { feedback, reason: feedback.summary }),
        };
        return { summary: passed ? 'passed' : feedback.summary };
      },
    },
    prAgent: {
      role: 'pr-agent',
      status: 'publishing',
      run: vi.fn(async () => ({ summary: 'pr' })),
    },
  };

  const events: MeshEventInput[] = [];
  const orchestrator = new Orchestrator({
    eventBus: {
      publish: vi.fn(async (event: MeshEventInput) => (events.push(event), event as never)),
    },
    incidentStore: {
      get: vi.fn(async () => ({
        id: 'inc',
        title: 'coupon',
        source: 'manual' as const,
        status: 'queued' as const,
        createdAt: '2026-10-18T00:00:00.000Z',
        updatedAt: '2026-10-18T00:00:00.000Z',
        payload: incidentPayloadSchema.parse({ title: 'coupon' }),
      })),
      updateStatus: vi.fn(async () => null),
      setResolution: vi.fn(async () => null),
    },
    agents,
    maxPatchRetries: 3,
  });
  const job = {
    id: 'job',
    data: { incidentId: 'inc' },
    updateProgress: vi.fn(async () => undefined),
  };
  return { orchestrator, job, agents, events, seenByPatcher };
}

describe('patch retry loop', () => {
  it('recovers after feeding the sandbox assertion back to the patcher', async () => {
    const { orchestrator, job, agents, seenByPatcher, events } = runLoop([false, true]);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'resolved', attempts: 2 });

    const previous = seenByPatcher[1]?.attempts[0]?.verification?.feedback;
    expect(previous?.assertions[0]).toMatchObject({ expected: '180', actual: '190' });
    expect(
      previous &&
        patcherPrompt(
          incidentPayloadSchema.parse({ title: 'coupon' }),
          '',
          [],
          { summary: 's', rootCause: 'coupon math', suspectedFiles: [], confidence: 'high' },
          seenByPatcher[1]!.attempts,
        ),
    ).toContain('actual: 190');
    expect(agents.prAgent.run).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === 'pipeline.started')).toMatchObject([
      { maxPatchRetries: 3 },
    ]);
  });

  it('stops at the retry limit and does not open a pull request', async () => {
    const { orchestrator, job, agents } = runLoop([false, false, false, false]);

    await expect(orchestrator.run(job)).resolves.toMatchObject({ status: 'failed', attempts: 4 });
    expect(agents.patcher.run).toHaveBeenCalledTimes(4);
    expect(agents.prAgent.run).not.toHaveBeenCalled();
  });
});
