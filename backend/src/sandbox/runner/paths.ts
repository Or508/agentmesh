import { homedir } from 'node:os';
import { join } from 'node:path';

/** Private key material for the runner. Never mounted into the API or worker. */
export function defaultSandboxTlsDir(): string {
  return join(homedir(), '.agentmesh', 'sandbox-tls');
}

/** CA and client certificate the API reads. The server private key is not stored here. */
export function defaultSandboxClientDir(): string {
  return join(homedir(), '.agentmesh', 'sandbox-client');
}
