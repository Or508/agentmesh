import { z } from 'zod';
import { parseScreenshot } from '../domain/screenshot.js';
import { completeStructured } from '../llm/structured.js';
import type { LlmClient } from '../llm/types.js';
import { tail } from '../lib/text.js';

export const visionInsightSchema = z.object({
  defect: z.string().trim().min(1),
  texts: z.array(z.string()).default([]),
  suspectedFiles: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
});

export type VisionInsight = z.infer<typeof visionInsightSchema>;

export const VISION_SYSTEM_PROMPT = `You are a multimodal incident triage assistant looking at a screenshot of a software bug.
Describe only what is visible. Read labels, numbers, and error popups exactly. Do not invent stack traces or file contents.

Respond with ONLY a JSON object of this exact shape:
{
  "defect": "one sentence describing the visual failure",
  "texts": ["exact UI strings, labels, and error messages"],
  "suspectedFiles": ["component, page, or file names suggested by the visible UI"],
  "keywords": ["short source-code terms such as function, field, or calculation names"]
}`;

export function visionUserPrompt(title: string, logs: string): string {
  return [
    `Incident title: ${title}`,
    logs ? `Incident logs:\n${tail(logs, 4_000)}` : 'No logs were attached.',
    'The screenshot is attached. Extract the visual defect, the readable UI text, and the components or files most likely to own the bug.',
  ].join('\n\n');
}

/** Asks Gemini (or another vision-capable client) to read an incident screenshot. */
export async function analyzeScreenshot(
  llm: LlmClient,
  input: { title: string; logs: string; screenshot: string },
): Promise<VisionInsight> {
  const image = parseScreenshot(input.screenshot);
  return completeStructured(llm, visionInsightSchema, {
    system: VISION_SYSTEM_PROMPT,
    user: visionUserPrompt(input.title, input.logs),
    images: [{ mimeType: image.mimeType, data: image.data }],
    maxOutputTokens: 1_024,
  });
}
