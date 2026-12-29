import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { createSandboxExecutor } from './factory.js';
import { createMockSandbox } from './mockSandbox.js';
import type { SandboxExecutor, SandboxProbe } from './types.js';

/** Docker runner, cloud adapter, or the local mock. Production cannot select the mock. */
export function createDevSandbox(): SandboxExecutor & SandboxProbe {
  const allowMock = env.NODE_ENV !== 'production';
  if (env.SANDBOX_BACKEND === 'cloud') return createSandboxExecutor({ backend: 'cloud' });
  if (env.SANDBOX_BACKEND === 'mock') {
    return createSandboxExecutor({ backend: 'mock', allowMock });
  }
  if (allowMock && (env.MOCK_SANDBOX || env.SANDBOX_INSECURE_LOCAL)) {
    logger.info('Mock sandbox enabled; the API will not contact the mTLS runner');
    return createMockSandbox();
  }
  return createSandboxExecutor({ backend: 'docker' });
}
