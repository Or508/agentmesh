import { setTimeout as delay } from 'node:timers/promises';
import { env } from '../config/env.js';
import { ConfigurationError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import {
  anthropicExtraHeaders,
  anthropicMessageBody,
  geminiGenerateBody,
  openaiChatBody,
} from './cacheControl.js';
import { LlmError, type LlmClient, type LlmProvider, type LlmRequest } from './types.js';

const DEFAULT_MODELS: Record<LlmProvider, string> = {
  openai: 'gpt-4o',
  anthropic: 'claude-sonnet-4-5',
  gemini: 'gemini-2.5-pro',
};

const API_KEY_VARS: Record<LlmProvider, 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY'> =
  {
    openai: 'OPENAI_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY',
    gemini: 'GEMINI_API_KEY',
  };

const MAX_ATTEMPTS = 3;

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(env.LLM_TIMEOUT_MS),
      });
      if (!response.ok) {
        const fullText = await response.text();
        const text = fullText.slice(0, 500);
        if (response.status === 401 || response.status === 403) {
          throw new ConfigurationError(
            `LLM provider rejected the API key (${response.status}): ${text}`,
          );
        }
        // A zero quota (e.g. Gemini Pro on the free tier) never recovers by retrying.
        if (response.status === 429 && /limit: 0\b/.test(fullText)) {
          throw new ConfigurationError(
            `LLM model "${(body as { model?: string }).model ?? url}" has no quota on this API key/plan: ${text}`,
          );
        }
        throw new LlmError(`LLM request failed (${response.status}): ${text}`, response.status);
      }
      return await response.json();
    } catch (err) {
      if (err instanceof ConfigurationError) throw err;
      const llmError =
        err instanceof LlmError ? err : new LlmError(`LLM request error: ${String(err)}`);
      if (!llmError.retryable || attempt >= MAX_ATTEMPTS) throw llmError;
      const backoffMs = 1_000 * 2 ** attempt;
      logger.warn({ attempt, backoffMs, err: llmError.message }, 'Retrying LLM request');
      await delay(backoffMs);
    }
  }
}

class OpenAiClient implements LlmClient {
  readonly provider = 'openai';
  constructor(
    readonly model: string,
    private readonly apiKey: string,
  ) {}

  async completeJson(request: LlmRequest): Promise<string> {
    const data = (await postJson(
      `${env.OPENAI_BASE_URL.replace(/\/$/, '')}/chat/completions`,
      { authorization: `Bearer ${this.apiKey}` },
      openaiChatBody(request, this.model, request.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS),
    )) as { choices?: { message?: { content?: string | null } }[] };

    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new LlmError('OpenAI response contained no message content');
    return content;
  }
}

class AnthropicClient implements LlmClient {
  readonly provider = 'anthropic';
  constructor(
    readonly model: string,
    private readonly apiKey: string,
  ) {}

  async completeJson(request: LlmRequest): Promise<string> {
    const data = (await postJson(
      'https://api.anthropic.com/v1/messages',
      {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        ...anthropicExtraHeaders(request),
      },
      anthropicMessageBody(
        request,
        this.model,
        request.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS,
      ),
    )) as { content?: { type: string; text?: string }[] };

    const text = (data.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    if (!text) throw new LlmError('Anthropic response contained no text content');
    return text;
  }
}

export { geminiContents } from './cacheControl.js';

const GEMINI_MODEL_FALLBACKS: Record<string, string[]> = {
  'gemini-1.5-pro': ['gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  'gemini-2.5-pro': ['gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  'gemini-pro-latest': ['gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  'gemini-1.5-flash': ['gemini-2.5-flash', 'gemini-2.5-flash-lite'],
};

class GeminiClient implements LlmClient {
  readonly provider = 'gemini';
  constructor(
    readonly model: string,
    private readonly apiKey: string,
  ) {}

  async completeJson(request: LlmRequest): Promise<string> {
    const models = [this.model, ...(GEMINI_MODEL_FALLBACKS[this.model] ?? [])];
    let lastError: unknown;
    for (const model of models) {
      try {
        return await this.generate(model, request);
      } catch (err) {
        lastError = err;
        const missing = err instanceof LlmError && err.status === 404;
        if (!missing || model === models.at(-1)) throw err;
        logger.warn(
          { requested: this.model, fallback: models[models.indexOf(model) + 1] },
          'Gemini model unavailable, using fallback',
        );
      }
    }
    throw lastError;
  }

  private async generate(model: string, request: LlmRequest): Promise<string> {
    const data = (await postJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { 'x-goog-api-key': this.apiKey },
      geminiGenerateBody(request, request.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS),
    )) as {
      promptFeedback?: { blockReason?: string };
      candidates?: {
        finishReason?: string;
        content?: { parts?: { text?: string; thought?: boolean }[] };
      }[];
    };

    const blocked = data.promptFeedback?.blockReason;
    if (blocked) throw new LlmError(`Gemini blocked the prompt (${blocked})`);

    const candidate = data.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    if (!text) {
      throw new LlmError(
        `Gemini response contained no text content (finishReason=${candidate?.finishReason ?? 'none'})`,
      );
    }
    return text;
  }
}

export function createLlmClient(provider: LlmProvider = env.LLM_PROVIDER): LlmClient {
  const keyVar = API_KEY_VARS[provider];
  const apiKey = env[keyVar];
  if (!apiKey) {
    throw new ConfigurationError(`${keyVar} must be set when LLM_PROVIDER=${provider}`);
  }
  const model = env.LLM_MODEL ?? DEFAULT_MODELS[provider];

  switch (provider) {
    case 'openai':
      return new OpenAiClient(model, apiKey);
    case 'anthropic':
      return new AnthropicClient(model, apiKey);
    case 'gemini':
      return new GeminiClient(model, apiKey);
  }
}

/** Screenshot triage always uses Gemini vision, independent of LLM_PROVIDER. */
export function createVisionClient(): LlmClient {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new ConfigurationError('GEMINI_API_KEY must be set to analyze incident screenshots');
  }
  return new GeminiClient(env.VISION_MODEL, apiKey);
}
