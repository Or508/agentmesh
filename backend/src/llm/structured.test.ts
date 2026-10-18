import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { completeStructured, extractJsonObject } from './structured.js';
import type { LlmClient } from './types.js';

const schema = z.object({ answer: z.number() });

function fakeLlm(...replies: string[]): LlmClient {
  const completeJson = vi.fn<LlmClient['completeJson']>();
  for (const reply of replies) completeJson.mockResolvedValueOnce(reply);
  return { provider: 'openai', model: 'test', completeJson };
}

describe('extractJsonObject', () => {
  it('strips code fences and surrounding prose', () => {
    expect(extractJsonObject('Sure!\n```json\n{"answer": 42}\n```')).toEqual({ answer: 42 });
  });
});

describe('completeStructured', () => {
  it('re-asks once when the first reply does not match the schema', async () => {
    const llm = fakeLlm('{"answer": "nope"}', '{"answer": 7}');

    await expect(completeStructured(llm, schema, { system: 's', user: 'u' })).resolves.toEqual({
      answer: 7,
    });
    expect(vi.mocked(llm.completeJson).mock.calls[1]?.[0].user).toMatch(
      /previous reply was invalid/,
    );
  });

  it('fails after two invalid replies', async () => {
    const llm = fakeLlm('not json', '{}');
    await expect(completeStructured(llm, schema, { system: 's', user: 'u' })).rejects.toThrow(
      /invalid structured output/,
    );
  });
});
