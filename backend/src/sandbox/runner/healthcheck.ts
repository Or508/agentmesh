import { readFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';

const directory = process.env.SANDBOX_CLIENT_DIR ?? '/run/agentmesh/client';
const port = Number(process.env.SANDBOX_RUNNER_HEALTH_PORT ?? 8443);
const servername = process.env.SANDBOX_RUNNER_SERVERNAME ?? 'sandbox-runner';

const req = https.get(
  {
    host: '127.0.0.1',
    port,
    path: '/health',
    ca: readFileSync(join(directory, 'ca.crt')),
    cert: readFileSync(join(directory, 'client.crt')),
    key: readFileSync(join(directory, 'client.key')),
    servername,
    rejectUnauthorized: true,
  },
  (res) => {
    res.resume();
    process.exit(res.statusCode === 200 ? 0 : 1);
  },
);
req.on('error', () => process.exit(1));
