import { describe, expect, it, vi } from 'vitest';
import { incidentPayloadSchema } from '../domain/incident.js';
import { geminiContents } from '../llm/providers.js';
import type { LlmClient, LlmRequest } from '../llm/types.js';
import { matchSourceFiles } from './codeMatch.js';
import { createPatcherAgent } from './patcherAgent.js';
import { rootCausePrompt } from './prompts.js';
import { createRootCauseAgent } from './rootCauseAgent.js';
import { createTriageAgent } from './triageAgent.js';
import type { AgentContext, PipelineState } from './types.js';
import type { VisionInsight } from './vision.js';
import type { SourceFile } from '../sandbox/sandboxWorkspace.js';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

const vision: VisionInsight = {
  defect: 'Checkout shows a negative balance',
  texts: ['Total: -30'],
  suspectedFiles: ['Checkout.tsx'],
  keywords: ['applyCoupon'],
};

const sources: SourceFile[] = [
  {
    path: 'src/pricing.js',
    kind: 'source',
    content: 'function applyCoupon(total) { return total - 30; }\n',
  },
  { path: 'src/unrelated.js', kind: 'source', content: 'module.exports = 1;\n' },
  { path: 'test/pricing.test.js', kind: 'test', content: 'assert.equal(applyCoupon(100), 70);\n' },
];

function client(reply: unknown, calls: LlmRequest[]): LlmClient {
  return {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    completeJson: vi.fn(async (request: LlmRequest) => {
      calls.push(request);
      return JSON.stringify(reply);
    }),
  };
}

function context(
  partial: Partial<AgentContext> & Pick<AgentContext, 'payload' | 'state'>,
): AgentContext {
  return {
    incidentId: 'inc',
    emit: async () => undefined,
    emitNonBlocking: () => undefined,
    ...partial,
  };
}

describe('visual incident triage', () => {
  it('sends the screenshot to Gemini as inlineData and emits what the model saw', async () => {
    const calls: LlmRequest[] = [];
    const events: { type: string; defect?: string; texts?: string[] }[] = [];
    const llm = client(
      {
        defect: vision.defect,
        texts: vision.texts,
        suspectedFiles: vision.suspectedFiles,
        keywords: vision.keywords,
      },
      calls,
    );
    const payload = incidentPayloadSchema.parse({
      title: 'negative total',
      logs: 'customer saw -30',
      screenshot: TINY_PNG,
    });
    const state: PipelineState = { attempt: 0, attempts: [] };

    const result = await createTriageAgent(() => llm).run(
      context({
        payload,
        state,
        emit: async (event) => {
          events.push(event);
        },
      }),
    );

    expect(result.summary).toContain('negative balance');
    expect(state.triage?.vision).toMatchObject({
      defect: vision.defect,
      keywords: ['applyCoupon'],
    });
    expect(calls[0]?.images).toEqual([
      { mimeType: 'image/png', data: TINY_PNG.slice(TINY_PNG.indexOf(',') + 1) },
    ]);
    expect(geminiContents(calls[0]!.user, calls[0]!.images)[0]?.parts[1]).toEqual({
      inlineData: { mimeType: 'image/png', data: calls[0]!.images![0]!.data },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'triage.vision_analyzed',
        defect: vision.defect,
        texts: ['Total: -30'],
        keywords: ['applyCoupon'],
      }),
    );
  });

  it('does not call the vision model when no screenshot is attached', async () => {
    const getVision = vi.fn();
    const state: PipelineState = { attempt: 0, attempts: [] };
    await createTriageAgent(getVision).run(
      context({
        payload: incidentPayloadSchema.parse({ title: 'text only' }),
        state,
      }),
    );
    expect(getVision).not.toHaveBeenCalled();
    expect(state.triage?.vision).toBeUndefined();
  });

  it('ranks sandbox files that contain the visible terms and feeds them to root-cause', async () => {
    const matches = matchSourceFiles(sources, vision);
    expect(matches[0]?.path).toBe('src/pricing.js');
    expect(matches[0]?.hits).toEqual(expect.arrayContaining(['applyCoupon']));

    const calls: LlmRequest[] = [];
    const state: PipelineState = {
      attempt: 0,
      attempts: [],
      triage: { failingTests: [], errorSignatures: [], vision },
      reproduction: {
        passed: false,
        containerId: 'c',
        exitCode: 1,
        timedOut: false,
        durationMs: 1,
        stdout: 'not ok',
        stderr: '',
        output: 'not ok',
      },
      sources,
    };
    await createRootCauseAgent(() =>
      client(
        {
          summary: 'coupon can go negative',
          rootCause: 'applyCoupon subtracts without a floor',
          suspectedFiles: ['src/pricing.js'],
          confidence: 'high',
        },
        calls,
      ),
    ).run(
      context({
        payload: incidentPayloadSchema.parse({ title: 'negative total' }),
        state,
      }),
    );

    const prompt = calls[0]?.user ?? '';
    expect(prompt).toContain('Checkout shows a negative balance');
    expect(prompt).toContain('Total: -30');
    expect(prompt.indexOf('src/pricing.js')).toBeLessThan(prompt.indexOf('src/unrelated.js'));
    expect(state.triage?.matchedFiles).toContain('src/pricing.js');
    expect(state.rootCause?.suspectedFiles).toContain('src/pricing.js');
    expect(prompt).toBe(
      rootCausePrompt(
        incidentPayloadSchema.parse({ title: 'negative total' }),
        'not ok',
        sources,
        state.triage!.matchedFiles!,
        vision,
      ),
    );
  });

  it('passes the visual defect into the patcher prompt', async () => {
    const calls: LlmRequest[] = [];
    await createPatcherAgent(
      () =>
        client(
          {
            explanation: 'floor the total at zero',
            files: [
              { path: 'src/pricing.js', content: 'function applyCoupon(total) { return 0; }\n' },
            ],
          },
          calls,
        ),
      ['src'],
    ).run(
      context({
        payload: incidentPayloadSchema.parse({ title: 'negative total' }),
        state: {
          attempt: 1,
          attempts: [],
          triage: {
            failingTests: [],
            errorSignatures: [],
            vision,
            matchedFiles: ['src/pricing.js'],
          },
          reproduction: {
            passed: false,
            containerId: 'c',
            exitCode: 1,
            timedOut: false,
            durationMs: 1,
            stdout: '',
            stderr: '',
            output: 'fail',
          },
          sources,
          rootCause: {
            summary: 's',
            rootCause: 'applyCoupon subtracts without a floor',
            suspectedFiles: ['src/pricing.js'],
            confidence: 'high',
          },
        },
      }),
    );

    expect(calls[0]?.user).toContain('Checkout shows a negative balance');
    expect(calls[0]?.user).toContain('src/pricing.js');
    expect(calls[0]?.images).toBeUndefined();
  });
});
