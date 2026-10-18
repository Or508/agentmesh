import type { LlmClient } from '../llm/types.js';
import { analyzeScreenshot } from './vision.js';
import type { Agent } from './types.js';

const ERROR_SIGNATURE = /\b([A-Z][A-Za-z]*(?:Error|Exception))\b(?:\s*\[([A-Z_]+)\])?/g;

function clip(values: string[], max = 20): string[] {
  return values.slice(0, max).map((value) => value.slice(0, 200));
}

/**
 * Extracts failing tests and error signatures from the incident payload.
 * When a screenshot is attached, asks the vision model what the UI shows.
 */
export function createTriageAgent(getVision?: () => LlmClient): Agent {
  return {
    role: 'triage',
    status: 'triaging',
    async run({ payload, state, emit }) {
      const failingTests = payload.failingTests.map((test) =>
        test.file ? `${test.file} › ${test.name}` : test.name,
      );
      const haystack = [payload.logs, ...payload.failingTests.map((test) => test.error ?? '')].join(
        '\n',
      );
      const errorSignatures = [
        ...new Set(
          [...haystack.matchAll(ERROR_SIGNATURE)].map(([, name, code]) =>
            code ? `${name} [${code}]` : name!,
          ),
        ),
      ];

      state.triage = { failingTests, errorSignatures };

      if (payload.screenshot) {
        if (!getVision) throw new Error('Screenshot triage requires a vision client');
        const vision = await analyzeScreenshot(getVision(), {
          title: payload.title,
          logs: payload.logs,
          screenshot: payload.screenshot,
        });
        state.triage.vision = vision;
        await emit({
          type: 'triage.vision_analyzed',
          defect: vision.defect,
          texts: clip(vision.texts),
          suspectedFiles: clip(vision.suspectedFiles),
          keywords: clip(vision.keywords),
        });
      }

      const parts = [
        `${failingTests.length} failing test(s) reported`,
        errorSignatures.length
          ? `signatures: ${errorSignatures.join(', ')}`
          : 'no error signatures in logs',
        state.triage.vision ? `visual defect: ${state.triage.vision.defect}` : '',
      ];
      return { summary: parts.filter(Boolean).join('; ') };
    },
  };
}
