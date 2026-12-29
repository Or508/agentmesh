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
  /** Raw engine socket. Read only by the policy process. */
  DOCKER_ENGINE_SOCKET: optionalString,
  /** Proxy socket the runner uses instead of the raw engine socket. */
  DOCKER_POLICY_SOCKET: optionalString,
  /** Host directory the policy allows as a bind-mount parent. */
  SANDBOX_WORKSPACE_ROOT: optionalString,
  /** mTLS endpoint of the sandbox runner. The API never opens the Docker socket itself. */
  SANDBOX_RUNNER_URL: z
    .string()
    .optional()
    .transform((value) => (value ? value : 'https://127.0.0.1:8443'))
    .pipe(z.string().url()),
  SANDBOX_RUNNER_CA_FILE: optionalString,
  SANDBOX_RUNNER_CERT_FILE: optionalString,
  SANDBOX_RUNNER_KEY_FILE: optionalString,
  SANDBOX_RUNNER_SERVERNAME: optionalString,
  /** `host:port` the runner binds. Port 0 asks the OS for a free port. */
  SANDBOX_RUNNER_LISTEN: z.string().min(1).default('127.0.0.1:8443'),
  SANDBOX_TLS_DIR: optionalString,
  SANDBOX_CLIENT_DIR: optionalString,
  /**
   * Development only. Skip the mTLS runner and serve a local mock executor.
   * `SANDBOX_INSECURE_LOCAL` is the same switch. Ignored when NODE_ENV=production.
   */
  MOCK_SANDBOX: z
    .string()
    .optional()
    .transform((value) => value === 'true' || value === '1'),
  SANDBOX_INSECURE_LOCAL: z
    .string()
    .optional()
    .transform((value) => value === 'true' || value === '1'),
  /** `docker` is the local mTLS runner. `cloud` is the ephemeral provider. `mock` is development only. */
  SANDBOX_BACKEND: z.enum(['docker', 'cloud', 'mock']).default('docker'),
  SANDBOX_CLOUD_URL: optionalString,
  SANDBOX_CLOUD_API_KEY: optionalString,
  SANDBOX_CLOUD_TEMPLATE: z.string().min(1).default('agentmesh-sandbox'),
  SANDBOX_CLOUD_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).default(60_000),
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
  /** Toolchain image used by the isolated execution engine, not the baked sample service. */
  SANDBOX_ENGINE_IMAGE: z.string().default('agentmesh-sandbox-runner:latest'),
  /** Default wall-clock limit for `executeJob`. Per-job values are capped at 120s. */
  SANDBOX_ENGINE_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).default(15_000),
  /** Warm sandboxes kept ready for the next job. */
  SANDBOX_POOL_MIN_IDLE: z.coerce.number().int().min(0).max(64).default(2),
  /** Idle sandboxes above this are destroyed on release. Raised to the minimum when smaller. */
  SANDBOX_POOL_MAX_IDLE: z.coerce.number().int().min(0).max(64).default(2),
  /** How often the pool reclaims leases and workspaces past the execution TTL. */
  SANDBOX_POOL_REAPER_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  /** Leases and temp workspaces older than this are destroyed. Default matches the engine stale cap. */
  SANDBOX_POOL_EXECUTION_TTL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .default(135_000),
  /** How long `acquire` waits when no warm sandbox is idle. */
  SANDBOX_POOL_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).default(15_000),
  /** Patch attempts in the repair loop after the initial sandbox verification. */
  REPAIR_MAX_ITERATIONS: z.coerce.number().int().min(0).max(10).default(3),
  /** How many repair jobs one worker process runs at once. Admission allows more to queue. */
  REPAIR_CONCURRENCY: z.coerce.number().int().positive().max(8).default(2),

  /**
   * Comma-separated `id:secret:scope+scope`, or a JSON array of `{id,secret,scopes}`.
   * Bearer token is `<id>.<secret>`. Required when NODE_ENV=production.
   */
  API_KEYS: optionalString,
  /**
   * Comma-separated `id:secret`. Repeat an id to accept the previous secret during rotation.
   * Required when NODE_ENV=production.
   */
  WEBHOOK_SECRETS: optionalString,
  API_RATE_LIMIT: z.coerce.number().int().positive().default(120),
  API_RATE_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  /** Active incidents one tenant (or repository owner) may run at once. */
  TENANT_MAX_CONCURRENT_INCIDENTS: z.coerce.number().int().positive().max(1_000).default(8),
  /** Model calls one tenant may make in a rolling minute. */
  TENANT_MODEL_CALLS_PER_MINUTE: z.coerce.number().int().positive().max(10_000).default(60),
  /** How long SIGTERM waits for the current healing cursor to be saved. */
  SHUTDOWN_GRACE_MS: z.coerce.number().int().positive().max(120_000).default(15_000),
  /** Liveness fails when a single event-loop turn exceeds this. */
  HEALTH_MAX_EVENT_LOOP_LAG_MS: z.coerce.number().int().positive().default(1_000),
  /** Liveness fails when resident memory exceeds this many mebibytes. */
  HEALTH_MAX_RSS_MB: z.coerce.number().int().positive().default(2_048),
  /** Maximum entries kept on each tenant audit stream. */
  AUDIT_STREAM_MAXLEN: z.coerce.number().int().positive().max(1_000_000).default(10_000),
  /** Audit entries older than this are trimmed. Default is 7 days. */
  AUDIT_RETENTION_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(7 * 24 * 60 * 60 * 1000),

  LLM_PROVIDER: z.enum(['openai', 'anthropic', 'gemini']).default('openai'),
  LLM_MODEL: optionalString,
  /** Gemini model used to read incident screenshots. */
  VISION_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(8_192),
  /** How long an identical model proposal stays in Redis. Default is 24 hours. */
  LLM_CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .max(30 * 24 * 60 * 60)
    .default(86_400),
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
  /**
   * Comma-separated `owner/repo` entries. An entry wrapped in slashes is a regex.
   * Empty means no repository may receive a pull request.
   */
  GITHUB_REPO_ALLOWLIST: z
    .string()
    .optional()
    .transform((value) =>
      (value ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  /** Development only. Build the commit and pull request in memory. Production ignores this flag. */
  GITHUB_DRY_RUN: z
    .string()
    .optional()
    .transform((value) => value === 'true' || value === '1'),
  /** PEM private key. Absent means commits stay unsigned. */
  GITHUB_SIGNING_KEY: optionalString,
  /** Used only when GITHUB_SIGNING_KEY is set. */
  GITHUB_SIGNING_TYPE: z.enum(['gpg', 'ssh', 'unsigned']).default('unsigned'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const { MAX_PATCH_RETRIES, PATCH_MAX_RETRIES, SANDBOX_POOL_MIN_IDLE, SANDBOX_POOL_MAX_IDLE, ...rest } =
  parsed.data;

export const env = {
  ...rest,
  /** Retries after the first failed patch. Default 3 (up to 4 attempts). */
  MAX_PATCH_RETRIES: MAX_PATCH_RETRIES ?? PATCH_MAX_RETRIES ?? 3,
  SANDBOX_POOL_MIN_IDLE,
  /** Never smaller than the minimum, so a warm replacement always has a slot. */
  SANDBOX_POOL_MAX_IDLE: Math.max(SANDBOX_POOL_MAX_IDLE, SANDBOX_POOL_MIN_IDLE),
};

const sandboxRunnerProcess =
  process.env.SANDBOX_RUNNER === '1' || process.env.SANDBOX_RUNNER === 'true';

if (!sandboxRunnerProcess && env.NODE_ENV === 'production' && !env.API_KEYS) {
  console.error('API_KEYS must be set when NODE_ENV=production');
  process.exit(1);
}
if (!sandboxRunnerProcess && env.NODE_ENV === 'production' && !env.WEBHOOK_SECRETS) {
  console.error('WEBHOOK_SECRETS must be set when NODE_ENV=production');
  process.exit(1);
}
export type Env = typeof env;
