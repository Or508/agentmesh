import type { z } from 'zod';
import { logger } from '../lib/logger.js';
import { LlmError, type LlmClient, type LlmRequest } from './types.js';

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
  let lastError = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await llm.completeJson(
      attempt === 1
        ? request
        : {
            ...request,
            user: `${request.user}\n\nYour previous reply was invalid (${lastError}). Reply with ONLY the JSON object.`,
          },
    );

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
