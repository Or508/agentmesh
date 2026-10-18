import 'dotenv/config';
import { z } from 'zod';

const booleanString = z
  .enum(['true', 'false'])
  .default('true')
  .transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  REDIS_URL: z.string().url().default('redis://localhost:6379'),

  RUN_WORKERS: booleanString,
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),

  DOCKER_SOCKET_PATH: z.string().min(1).optional(),
  SANDBOX_IMAGE: z.string().default('agentmesh-sandbox:latest'),
  SANDBOX_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  SANDBOX_MEMORY_MB: z.coerce.number().int().positive().default(512),
  SANDBOX_CPUS: z.coerce.number().positive().default(1),

  LLM_PROVIDER: z.string().default('openai'),
  LLM_MODEL: z.string().default('gpt-4o'),
  LLM_API_KEY: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
