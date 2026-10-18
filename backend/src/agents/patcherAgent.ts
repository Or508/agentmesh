import { z } from 'zod';
import { completeStructured } from '../llm/structured.js';
import type { LlmClient } from '../llm/types.js';
import { buildPatch, PatchValidationError } from '../patching/diff.js';
import { PATCHER_SYSTEM_PROMPT, patcherPrompt } from './prompts.js';
import type { Agent, PatchAttempt } from './types.js';

const patchSchema = z.object({
  explanation: z.string().min(1),
  files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1),
});

export function createPatcherAgent(getLlm: () => LlmClient, allowedDirs: readonly string[]): Agent {
  return {
    role: 'patcher',
    status: 'patching',
    async run({ payload, state, emit }) {
      if (!state.reproduction || !state.sources || !state.rootCause) {
        throw new Error('Patching requires reproduction output, sources and a root-cause report');
      }

      const proposal = await completeStructured(getLlm(), patchSchema, {
        system: PATCHER_SYSTEM_PROMPT,
        user: patcherPrompt(
          payload,
          state.reproduction.output,
          state.sources,
          state.rootCause,
          state.attempts,
          state.triage?.vision,
        ),
      });

      const attempt: PatchAttempt = {
        attempt: state.attempt,
        explanation: proposal.explanation,
        diff: '',
        files: proposal.files.map((file) => file.path),
      };

      try {
        Object.assign(attempt, buildPatch(proposal.files, state.sources, allowedDirs));
      } catch (err) {
        if (!(err instanceof PatchValidationError)) throw err;
        attempt.rejection = `Patch rejected: ${err.message}`;
      }
      state.attempts.push(attempt);

      await emit({
        type: 'patch.proposed',
        attempt: attempt.attempt,
        explanation: attempt.explanation,
        diff: attempt.diff,
        files: attempt.files,
        ...(attempt.rejection && { rejection: attempt.rejection }),
      });

      return {
        summary:
          attempt.rejection ??
          `Proposed changes to ${attempt.files.join(', ')}: ${attempt.explanation}`,
      };
    },
  };
}
