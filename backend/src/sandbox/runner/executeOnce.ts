import { readFileSync } from 'node:fs';
import { SandboxRunnerClient } from './client.js';

const url = process.env.SANDBOX_RUNNER_URL;
const caFile = process.env.SANDBOX_RUNNER_CA_FILE;
const certFile = process.env.SANDBOX_RUNNER_CERT_FILE;
const keyFile = process.env.SANDBOX_RUNNER_KEY_FILE;
if (!url || !caFile || !certFile || !keyFile) {
  process.stderr.write('SANDBOX_RUNNER_URL and client certificate paths are required\n');
  process.exit(2);
}

const client = new SandboxRunnerClient({
  url,
  ca: readFileSync(caFile),
  cert: readFileSync(certFile),
  key: readFileSync(keyFile),
  ...(process.env.SANDBOX_RUNNER_SERVERNAME
    ? { servername: process.env.SANDBOX_RUNNER_SERVERNAME }
    : {}),
});

const result = await client.executeJob({
  command: ['node', '-e', 'process.exit(0)'],
  files: [{ path: 'ok.txt', content: 'ok' }],
  timeoutMs: 30_000,
});

process.stdout.write(
  JSON.stringify({
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    aborted: result.aborted,
    jobId: result.jobId,
  }),
);
