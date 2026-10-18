import { z } from 'zod';
import { completeStructured } from '../llm/structured.js';
import type { LlmClient } from '../llm/types.js';
import { matchSourceFiles } from './codeMatch.js';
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

      const vision = state.triage?.vision;
      const matches = vision ? matchSourceFiles(state.sources, vision) : [];
      if (state.triage && matches.length) {
        state.triage.matchedFiles = matches.map((match) => match.path);
      }
      const suspected = [
        ...new Set([
          ...matches.map((match) => match.path),
          ...payload.failingTests
            .map((test) => test.file)
            .filter((file): file is string => Boolean(file)),
        ]),
      ];

      const report = await completeStructured(getLlm(), rootCauseSchema, {
        system: ROOT_CAUSE_SYSTEM_PROMPT,
        user: rootCausePrompt(payload, state.reproduction.output, state.sources, suspected, vision),
        maxOutputTokens: 2_048,
      });
      state.rootCause = {
        ...report,
        suspectedFiles: [...new Set([...suspected, ...report.suspectedFiles])],
      };

      await emit({
        type: 'analysis.completed',
        rootCause: state.rootCause.rootCause,
        suspectedFiles: state.rootCause.suspectedFiles,
        confidence: state.rootCause.confidence,
      });
      return { summary: `${report.summary} (confidence: ${report.confidence})` };
    },
  };
}
