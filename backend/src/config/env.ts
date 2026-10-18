import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';

// Always load backend/.env regardless of the process working directory.
loadEnv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../.env') });

const booleanString = z
  .enum(['true', 'false'])
  .default('true')
  .transform((value) => value === 'true');

const commaList = z.string().transform((value) =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
);

// Compose passes unset variables through as empty strings.
const optionalString = z
  .string()
  .optional()
  .transform((value) => (value ? value : undefined));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  REDIS_URL: z.string().url().default('redis://localhost:6379'),

  RUN_WORKERS: booleanString,
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),

  DOCKER_SOCKET_PATH: z.string().min(1).optional(),
  SANDBOX_IMAGE: z.string().default('agentmesh-sandbox:latest'),
  SANDBOX_WORKDIR: z.string().default('/workspace'),
  SANDBOX_TEST_COMMAND: z.string().default('npm test'),
  SANDBOX_TYPECHECK_COMMAND: z.string().default(''),
  /** Wider suite run after the target tests pass. Empty means the target command is the suite. */
  SANDBOX_REGRESSION_COMMAND: z.string().default(''),
  SANDBOX_SOURCE_DIRS: commaList.default('src'),
  SANDBOX_TEST_DIRS: commaList.default('test'),
  SANDBOX_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  SANDBOX_MEMORY_MB: z.coerce.number().int().positive().default(512),
  SANDBOX_CPUS: z.coerce.number().positive().default(1),

  LLM_PROVIDER: z.enum(['openai', 'anthropic', 'gemini']).default('openai'),
  LLM_MODEL: optionalString,
  /** Gemini model used to read incident screenshots. */
  VISION_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(8_192),
  OPENAI_API_KEY: optionalString,
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  ANTHROPIC_API_KEY: optionalString,
  GEMINI_API_KEY: optionalString,

  /** Preferred name. Retries after the first failed verification. */
  MAX_PATCH_RETRIES: z.coerce.number().int().min(0).max(10).optional(),
  /** Legacy alias used when MAX_PATCH_RETRIES is unset. */
  PATCH_MAX_RETRIES: z.coerce.number().int().min(0).max(10).optional(),

  GITHUB_TOKEN: optionalString,
  GITHUB_REPOSITORY: optionalString,
  GITHUB_BASE_BRANCH: z.string().min(1).default('main'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const { MAX_PATCH_RETRIES, PATCH_MAX_RETRIES, ...rest } = parsed.data;

export const env = {
  ...rest,
  /** Retries after the first failed patch. Default 3 (up to 4 attempts). */
  MAX_PATCH_RETRIES: MAX_PATCH_RETRIES ?? PATCH_MAX_RETRIES ?? 3,
};
export type Env = typeof env;
