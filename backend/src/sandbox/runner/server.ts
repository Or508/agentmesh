import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { logger } from '../../lib/logger.js';
import {
  SandboxJobError,
  type ExecutionOptions,
  type ExecutionResult,
  type SandboxExecutor,
  type SandboxProbe,
} from '../types.js';
import { parseExecuteJob, parseSessionStart, RUNNER_BODY_LIMIT_BYTES } from './protocol.js';
import type { LiveSession, SessionEngine } from '../session/types.js';
import type { SandboxTlsMaterial } from './tls.js';

export interface SandboxRunnerServer {
  port: number;
  close(): Promise<void>;
}

export type RunnerEngine = SandboxExecutor & SandboxProbe;

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function startSandboxRunner(options: {
  executor: RunnerEngine;
  sessions?: SessionEngine;
  material: SandboxTlsMaterial;
  host: string;
  port: number;
}): Promise<SandboxRunnerServer> {
  const live = new Map<string, LiveSession>();
  const server = createServer(
    {
      ca: options.material.caCertPem,
      cert: options.material.serverCertPem,
      key: options.material.serverKeyPem,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
    (req, res) => {
      void handle(req, res, options.executor, options.sessions, live);
    },
  );
  server.requestTimeout = 180_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Sandbox runner did not bind a TCP port');
  }

  return {
    port: address.port,
    close: async () => {
      await Promise.all([...live.values()].map((session) => session.cleanup().catch(() => undefined)));
      live.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  executor: RunnerEngine,
  sessions: SessionEngine | undefined,
  live: Map<string, LiveSession>,
): Promise<void> {
  const socket = req.socket as TLSSocket;
  if (!socket.authorized) {
    sendJson(res, 401, { error: 'Client certificate required' });
    return;
  }

  const path = req.url?.split('?')[0] ?? '';
  try {
    if (req.method === 'GET' && path === '/health') {
      const ok = await executor.ping();
      sendJson(res, ok ? 200 : 503, { ok });
      return;
    }
    if (path === '/v1/execute') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      await execute(req, res, (command, options) => executor.execute(command, options));
      return;
    }
    if (path.startsWith('/v1/session')) {
      await sessionRoute(req, res, path, sessions, live);
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (res.writableEnded) return;
    const status = err instanceof SandboxJobError ? 400 : 500;
    if (status === 500) logger.error({ err }, 'Sandbox runner request failed');
    const message =
      err instanceof SandboxJobError
        ? err.message
        : err instanceof Error
          ? err.message
          : 'Execution failed';
    sendJson(res, status, { error: status === 400 ? message : 'Execution failed' });
  }
}

async function sessionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  sessions: SessionEngine | undefined,
  live: Map<string, LiveSession>,
): Promise<void> {
  if (!sessions) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  if (req.method === 'POST' && path === '/v1/session/start') {
    let request;
    try {
      request = parseSessionStart(JSON.parse(await readBody(req)));
    } catch (err) {
      throw new SandboxJobError(err instanceof Error ? err.message : 'Invalid session request');
    }
    const session = await sessions.start(request);
    live.set(session.sessionId, session);
    sendJson(res, 201, { sessionId: session.sessionId, containerId: session.containerId });
    return;
  }
  const execMatch = /^\/v1\/session\/([^/]+)\/exec$/.exec(path);
  const resetMatch = /^\/v1\/session\/([^/]+)\/reset$/.exec(path);
  const idMatch = /^\/v1\/session\/([^/]+)$/.exec(path);
  const rawId = execMatch?.[1] ?? resetMatch?.[1] ?? idMatch?.[1];
  const sessionId = rawId ? decodeURIComponent(rawId) : undefined;
  if (!sessionId || !SESSION_ID.test(sessionId)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const session = live.get(sessionId);
  if (!session) {
    sendJson(res, 404, { error: 'Session not found' });
    return;
  }
  if (execMatch) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    await execute(req, res, (command, options) => session.exec(command, options));
    return;
  }
  if (resetMatch) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    await readBody(req);
    await session.reset();
    sendJson(res, 200, { ok: true, sessionId, containerId: session.containerId });
    return;
  }
  if (req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  live.delete(sessionId);
  await session.destroy();
  sendJson(res, 200, { ok: true });
}

async function execute(
  req: IncomingMessage,
  res: ServerResponse,
  run: (command: string[], options: ExecutionOptions) => Promise<ExecutionResult>,
): Promise<void> {
  const abort = new AbortController();
  let finished = false;
  // `req` emits `close` when the body has been read, while the socket is still open.
  // Abort only when the connection drops before a response is committed.
  res.on('close', () => {
    if (!finished) abort.abort();
  });

  let params;
  try {
    params = parseExecuteJob(JSON.parse(await readBody(req)));
  } catch (err) {
    throw new SandboxJobError(err instanceof Error ? err.message : 'Invalid execution request');
  }

  const { command: rawCommand, ...options } = params;
  const command = typeof rawCommand === 'string' ? [rawCommand] : [...rawCommand];
  let opened = false;
  const open = () => {
    if (opened || res.writableEnded) return;
    opened = true;
    res.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
    });
  };
  const writeFrame = (frame: unknown) => {
    if (res.writableEnded) return;
    open();
    res.write(`${JSON.stringify(frame)}\n`);
  };

  try {
    const result = await run(command, {
      ...(options as ExecutionOptions),
      ...(typeof rawCommand === 'string' ? {} : { directArgv: true }),
      signal: abort.signal,
      onChunk(chunk) {
        if (finished || abort.signal.aborted) return;
        writeFrame({
          type: 'log',
          stream: chunk.stream,
          data: chunk.data,
          ...(chunk.containerId ? { containerId: chunk.containerId } : {}),
        });
      },
    });
    if (finished || abort.signal.aborted || res.writableEnded) return;
    finished = true;
    writeFrame({ type: 'result', result });
    res.end();
  } catch (err) {
    if (!opened) throw err;
    finished = true;
    const message = err instanceof Error ? err.message : 'Execution failed';
    if (!res.writableEnded) {
      res.write(`${JSON.stringify({ type: 'error', error: message })}\n`);
      res.end();
    }
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > RUNNER_BODY_LIMIT_BYTES) {
      throw new SandboxJobError('Execution request exceeds 20 MiB');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}
