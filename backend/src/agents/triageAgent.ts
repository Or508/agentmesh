import type { Agent } from './types.js';

const ERROR_SIGNATURE = /\b([A-Z][A-Za-z]*(?:Error|Exception))\b(?:\s*\[([A-Z_]+)\])?/g;

/** Extracts failing tests and error signatures from the incident payload; no LLM needed. */
export function createTriageAgent(): Agent {
  return {
    role: 'triage',
    status: 'triaging',
    async run({ payload, state }) {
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

      const parts = [
        `${failingTests.length} failing test(s) reported`,
        errorSignatures.length
          ? `signatures: ${errorSignatures.join(', ')}`
          : 'no error signatures in logs',
      ];
      return { summary: parts.join('; ') };
    },
  };
}
