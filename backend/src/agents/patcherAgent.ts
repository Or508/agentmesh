import { z } from 'zod';
import {
  llmResponseCache,
  proposalFingerprint,
  readCachedProposal,
  writeCachedProposal,
} from '../agent/cache/llmResponseCache.js';
import { beforeModelCall } from '../ratelimit/modelGate.js';
import { completeStructured } from '../llm/structured.js';
import type { LlmClient } from '../llm/types.js';
import { buildPatch, PatchValidationError } from '../patching/diff.js';
import { estimateTokens, recordLlmCacheHit } from '../telemetry/record.js';
import { assemblePatcherPrompt } from './prompts.js';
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

      const assembled = assemblePatcherPrompt(
        payload,
        state.reproduction.output,
        state.sources,
        state.rootCause,
        state.attempts,
        state.triage?.vision,
        state.feedbackHistory,
        state.latestFeedback,
      );
      const llm = getLlm();
      const cache = llmResponseCache();
      const fingerprint = proposalFingerprint(llm.model, assembled);
      const cacheKey = cache?.storageKey(fingerprint);
      let proposal = cache
        ? await readCachedProposal<z.infer<typeof patchSchema>>(cache, fingerprint)
        : undefined;
      if (proposal) {
        await beforeModelCall();
        await recordLlmCacheHit({
          model: llm.model,
          cachedTokens: estimateTokens(
            assembled.system.length + assembled.user.length + JSON.stringify(proposal).length,
          ),
        });
      } else {
        proposal = await completeStructured(llm, patchSchema, {
          system: assembled.system,
          user: assembled.user,
          cache: {
            staticPromptHash: assembled.staticPromptHash,
            repoContextHash: assembled.repoContextHash,
            repository: assembled.repository,
            dynamic: assembled.dynamic,
          },
        });
        if (cache) {
          await writeCachedProposal(
            cache,
            fingerprint,
            proposal,
            proposal.files.map((file) => `--- ${file.path}\n${file.content}`).join('\n'),
          );
        }
      }

      const attempt: PatchAttempt = {
        attempt: state.attempt,
        explanation: proposal.explanation,
        diff: '',
        files: proposal.files.map((file) => file.path),
        ...(cacheKey ? { cacheKey } : {}),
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
