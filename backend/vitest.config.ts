import { defineConfig } from 'vitest/config';

const includeEngine = process.env.SANDBOX_ENGINE_INTEGRATION === '1';

export default defineConfig({
  test: {
    env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
    // Real Docker runs stay out of `npm test` unless `sandbox:engine:verify` opts in.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/__tests__/e2e/**',
      ...(includeEngine ? [] : ['**/*.integration.test.ts']),
    ],
  },
});
