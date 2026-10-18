import { z } from 'zod';
import { completeStructured } from '../llm/structured.js';
import type { LlmClient } from '../llm/types.js';
import { ROOT_CAUSE_SYSTEM_PROMPT, rootCausePrompt } from './prompts.js';
import type { Agent } from './types.js';

const rootCauseSchema = z.object({
  summary: z.string().min(1),
  rootCause: z.string().min(1),
  suspectedFiles: z.array(z.string()).default([]),
  confidence: z.enum(['low', 'medium', 'high']).catch('medium'),
});

export function createRootCauseAgent(getLlm: () => LlmClient): Agent {
  return {
    role: 'root-cause',
    status: 'analyzing',
    async run({ payload, state, emit }) {
      if (!state.reproduction || !state.sources) {
        throw new Error('Root-cause analysis requires a reproduced failure and sandbox sources');
      }

      const report = await completeStructured(getLlm(), rootCauseSchema, {
        system: ROOT_CAUSE_SYSTEM_PROMPT,
        user: rootCausePrompt(
          payload,
          state.reproduction.output,
          state.sources,
          payload.failingTests
            .map((test) => test.file)
            .filter((file): file is string => Boolean(file)),
        ),
        maxOutputTokens: 2_048,
      });
      state.rootCause = report;

      await emit({
        type: 'analysis.completed',
        rootCause: report.rootCause,
        suspectedFiles: report.suspectedFiles,
        confidence: report.confidence,
      });
      return { summary: `${report.summary} (confidence: ${report.confidence})` };
    },
  };
}
