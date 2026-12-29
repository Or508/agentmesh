import type { LlmRequest } from './types.js';

/** Gemini `generateContent` user turn, with screenshot bytes as `inlineData`. */
export function geminiContents(user: string, images: LlmRequest['images'] = []) {
  return [
    {
      role: 'user' as const,
      parts: [
        { text: user },
        ...(images ?? []).map((image) => ({
          inlineData: { mimeType: image.mimeType, data: image.data },
        })),
      ],
    },
  ];
}

/** Beta still accepted by the Messages API for explicit prompt-cache breakpoints. */
export const ANTHROPIC_PROMPT_CACHE_BETA = 'prompt-caching-2024-07-31';

export function openaiChatBody(request: LlmRequest, model: string, maxOutputTokens: number) {
  const userContent = request.images?.length
    ? [
        { type: 'text', text: request.user },
        ...request.images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
      ]
    : request.user;
  return {
    model,
    messages: [
      { role: 'system' as const, content: request.system },
      { role: 'user' as const, content: userContent },
    ],
    response_format: { type: 'json_object' as const },
    max_completion_tokens: maxOutputTokens,
    ...(request.cache ? { prompt_cache_key: request.cache.staticPromptHash } : {}),
  };
}

export function anthropicExtraHeaders(request: LlmRequest): Record<string, string> {
  if (!request.cache) return {};
  return { 'anthropic-beta': ANTHROPIC_PROMPT_CACHE_BETA };
}

export function anthropicMessageBody(request: LlmRequest, model: string, maxOutputTokens: number) {
  if (!request.cache) {
    const content = request.images?.length
      ? [
          ...request.images.map((image) => ({
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: image.mimeType, data: image.data },
          })),
          { type: 'text' as const, text: request.user },
        ]
      : request.user;
    return {
      model,
      system: request.system,
      max_tokens: maxOutputTokens,
      messages: [{ role: 'user' as const, content }],
    };
  }

  const images = (request.images ?? []).map((image) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: image.mimeType, data: image.data },
  }));
  return {
    model,
    max_tokens: maxOutputTokens,
    system: [
      {
        type: 'text' as const,
        text: request.system,
        cache_control: { type: 'ephemeral' as const },
      },
    ],
    messages: [
      {
        role: 'user' as const,
        content: [
          ...images,
          {
            type: 'text' as const,
            text: request.cache.repository,
            cache_control: { type: 'ephemeral' as const },
          },
          { type: 'text' as const, text: request.cache.dynamic },
        ],
      },
    ],
  };
}

/** System instruction stays the static prefix. Repository text precedes the failure text. */
export function geminiGenerateBody(request: LlmRequest, maxOutputTokens: number) {
  const images = (request.images ?? []).map((image) => ({
    inlineData: { mimeType: image.mimeType, data: image.data },
  }));
  const cachedParts = request.cache
    ? [
        ...(request.cache.repository ? [{ text: request.cache.repository }] : []),
        ...(request.cache.dynamic ? [{ text: request.cache.dynamic }] : []),
        ...images,
      ]
    : [];
  const contents =
    cachedParts.length > 0
      ? [{ role: 'user' as const, parts: cachedParts }]
      : geminiContents(request.user, request.images);
  return {
    systemInstruction: { parts: [{ text: request.system }] },
    contents,
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens,
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
}
