import { env } from '../config/env.js';
import { ConfigurationError } from '../lib/errors.js';
import { CloudSandboxAdapter } from './cloud/CloudSandboxAdapter.js';
import { createHttpCloudProvider } from './cloud/provider.js';
import { createMockSandbox } from './mockSandbox.js';
import { createSandboxRunnerClient } from './runner/client.js';
import type { SandboxExecutor, SandboxProbe } from './types.js';

export type SandboxBackend = 'docker' | 'cloud' | 'mock';

export interface SandboxConfig {
  backend: SandboxBackend;
  /** Production refuses the in-process mock. */
  allowMock?: boolean;
}

export interface SandboxFactories {
  docker?: () => SandboxExecutor & SandboxProbe;
  cloud?: () => SandboxExecutor & SandboxProbe;
  mock?: () => SandboxExecutor & SandboxProbe;
}

/** Selects the local Docker runner, the cloud adapter, or the in-process mock. */
export function createSandboxExecutor(
  config: SandboxConfig,
  factories: SandboxFactories = {},
): SandboxExecutor & SandboxProbe {
  switch (config.backend) {
    case 'mock':
      if (config.allowMock === false) {
        throw new ConfigurationError('SANDBOX_BACKEND=mock is not available in production');
      }
      return (factories.mock ?? createMockSandbox)();
    case 'cloud':
      return (factories.cloud ?? createCloudSandbox)();
    case 'docker':
      return (factories.docker ?? createSandboxRunnerClient)();
    default:
      return assertNever(config.backend);
  }
}

function createCloudSandbox(): SandboxExecutor & SandboxProbe {
  return new CloudSandboxAdapter({
    provider: createHttpCloudProvider({
      url: env.SANDBOX_CLOUD_URL ?? '',
      apiKey: env.SANDBOX_CLOUD_API_KEY ?? '',
      template: env.SANDBOX_CLOUD_TEMPLATE,
      timeoutMs: env.SANDBOX_CLOUD_TIMEOUT_MS,
    }),
    image: env.SANDBOX_CLOUD_TEMPLATE,
    timeoutMs: env.SANDBOX_CLOUD_TIMEOUT_MS,
    memoryMb: env.SANDBOX_MEMORY_MB,
    cpus: env.SANDBOX_CPUS,
  });
}

function assertNever(value: never): never {
  throw new ConfigurationError(`Unknown sandbox backend: ${String(value)}`);
}
