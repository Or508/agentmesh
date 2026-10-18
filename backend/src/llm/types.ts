export type LlmProvider = 'openai' | 'anthropic' | 'gemini';

export interface LlmImage {
  mimeType: string;
  /** Base64 payload without a data-URL prefix. */
  data: string;
}

export interface LlmRequest {
  system: string;
  user: string;
  images?: LlmImage[];
  maxOutputTokens?: number;
}

export interface LlmClient {
  readonly provider: LlmProvider;
  readonly model: string;
  /** Returns the raw text of a completion that was instructed to be a single JSON object. */
  completeJson(request: LlmRequest): Promise<string>;
}

export class LlmError extends Error {
  override readonly name = 'LlmError';

  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return this.status === undefined || this.status === 429 || this.status >= 500;
  }
}
