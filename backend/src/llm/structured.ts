import type { z } from 'zod';
import { logger } from '../lib/logger.js';
import { beforeModelCall } from '../ratelimit/modelGate.js';
import { estimateTokens, recordLlmTokens } from '../telemetry/record.js';
import { LlmError, type LlmClient, type LlmRequest } from './types.js';

function withRetryNote(request: LlmRequest, lastError: string): LlmRequest {
  const note = `\n\nYour previous reply was invalid (${lastError}). Reply with ONLY the JSON object.`;
  return {
    ...request,
    user: `${request.user}${note}`,
    ...(request.cache
      ? { cache: { ...request.cache, dynamic: `${request.cache.dynamic}${note}` } }
      : {}),
  };
}

/** Extracts the outermost JSON object, tolerating code fences or prose around it. */
export function extractJsonObject(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('No JSON object found in model output');
  return JSON.parse(raw.slice(start, end + 1));
}

/** Requests JSON from the model and validates it, re-asking once if the output is malformed. */
export async function completeStructured<T extends z.ZodTypeAny>(
  llm: LlmClient,
  schema: T,
  request: LlmRequest,
): Promise<z.infer<T>> {
  await beforeModelCall();
  let lastError = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = attempt === 1 ? request : withRetryNote(request, lastError);
    const raw = await llm.completeJson(prompt);
    recordLlmTokens({
      model: llm.model,
      promptTokens: estimateTokens(prompt.system.length + prompt.user.length),
      completionTokens: estimateTokens(raw.length),
    });

    try {
      const parsed = schema.safeParse(extractJsonObject(raw));
      if (parsed.success) return parsed.data;
      lastError = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    logger.warn({ provider: llm.provider, attempt, lastError }, 'Invalid structured LLM output');
  }

  throw new LlmError(`Model returned invalid structured output: ${lastError}`);
}
