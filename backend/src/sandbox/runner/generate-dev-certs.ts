import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { env } from '../../config/env.js';
import { defaultSandboxClientDir, defaultSandboxTlsDir } from './paths.js';
import { loadOrCreateSandboxTls, publishClientCredentials } from './tls.js';

const tlsDir = env.SANDBOX_TLS_DIR ?? defaultSandboxTlsDir();
const clientDir = env.SANDBOX_CLIENT_DIR ?? defaultSandboxClientDir();
const material = await loadOrCreateSandboxTls(tlsDir);
await publishClientCredentials(clientDir, material);

const separator = env.SANDBOX_RUNNER_LISTEN.lastIndexOf(':');
const host = env.SANDBOX_RUNNER_LISTEN.slice(0, separator);
const port = env.SANDBOX_RUNNER_LISTEN.slice(separator + 1);
const advertised = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
await writeFile(
  join(clientDir, 'endpoint.json'),
  JSON.stringify({ url: `https://${advertised}:${port}` }),
  { mode: 0o644 },
);

console.log(`Sandbox dev certificates ready`);
console.log(`  ca and server key: ${tlsDir}`);
console.log(`  api client:        ${clientDir}`);
