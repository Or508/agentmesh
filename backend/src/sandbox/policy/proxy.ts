import http from 'node:http';
import type { Duplex } from 'node:stream';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { SANDBOX_ENGINE_IMAGE, SANDBOX_ENGINE_MAX_TIMEOUT_MS } from '../types.js';
import { evaluateDockerRequest } from './evaluate.js';

const BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const STALE_MS = SANDBOX_ENGINE_MAX_TIMEOUT_MS + 15_000;
const REAP_INTERVAL_MS = 30_000;

export interface DockerPolicyProxy {
  socketPath: string;
  close(): Promise<void>;
}

/**
 * HTTP proxy on a local socket. The runner is the client. The real engine socket is the upstream.
 * Only the job lifecycle is forwarded, and container create is checked before it reaches the engine.
 */
export async function startDockerPolicyProxy(options: {
  listenPath: string;
  upstreamPath: string;
  workspaceRoot: string;
  image?: string;
  /** Remove session containers whose owning process is gone. Only valid when both share a PID namespace. */
  reapOrphanedSessions?: boolean;
}): Promise<DockerPolicyProxy> {
  const ledger = new Map<string, LedgerEntry>();
  if (options.reapOrphanedSessions) await reapOrphanedSessions(options.upstreamPath);
  const server = http.createServer((req, res) => {
    void handle(req, res, options, ledger).catch((err: unknown) => {
      if (res.headersSent || res.writableEnded) return;
      const message = err instanceof Error ? err.message : 'Docker policy proxy failed';
      sendJson(res, 500, message);
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.timeout = 0;

  if (process.platform !== 'win32') {
    await mkdir(dirname(options.listenPath), { recursive: true });
    await rm(options.listenPath, { force: true });
  }

  server.on('upgrade', (req, socket, head) => {
    void forwardUpgrade(req, socket, head, options).catch(() => {
      if (!socket.destroyed) socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.listenPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') {
    await chmod(options.listenPath, 0o660).catch(() => undefined);
  }

  const reaper = setInterval(() => {
    void reapStale(options.upstreamPath, ledger);
    if (options.reapOrphanedSessions) void reapOrphanedSessions(options.upstreamPath);
  }, REAP_INTERVAL_MS);
  reaper.unref();

  return {
    socketPath: options.listenPath,
    async close() {
      clearInterval(reaper);
      await reapAll(options.upstreamPath, ledger);
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
      if (process.platform !== 'win32') await rm(options.listenPath, { force: true });
    },
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: { upstreamPath: string; workspaceRoot: string; image?: string },
  ledger: Map<string, LedgerEntry>,
): Promise<void> {
  const method = req.method ?? 'GET';
  const url = req.url ?? '/';
  const body = await readBody(req);
  const decision = evaluateDockerRequest(method, url, body, {
    workspaceRoot: options.workspaceRoot,
    image: options.image ?? SANDBOX_ENGINE_IMAGE,
  });
  if (!decision.ok) {
    sendJson(res, 403, decision.reason);
    return;
  }

  const upstream = await forward(options.upstreamPath, method, url, req.headers, body);
  const chunks: Buffer[] = [];
  upstream.on('data', (chunk: Buffer) => {
    if (chunks.reduce((sum, part) => sum + part.length, 0) < 64 * 1024) chunks.push(chunk);
  });
  const headers = { ...upstream.headers };
  delete headers['transfer-encoding'];
  delete headers['content-length'];
  res.writeHead(upstream.statusCode ?? 502, headers);
  upstream.pipe(res);
  await new Promise<void>((resolve, reject) => {
    upstream.on('end', () => resolve());
    upstream.on('error', reject);
    res.on('error', reject);
  });

  if (method === 'POST' && routePath(url) === '/containers/create' && upstream.statusCode === 201) {
    remember(ledger, body, Buffer.concat(chunks));
  }
  const executed = method === 'POST' ? execContainerId(url) : undefined;
  if (executed) {
    const entry = ledger.get(executed);
    if (entry) entry.at = Date.now();
  }
  if (method === 'DELETE' && (upstream.statusCode === 204 || upstream.statusCode === 200)) {
    const id = containerId(url);
    if (id) ledger.delete(id);
  }
}

interface LedgerEntry {
  at: number;
  persistent: boolean;
}

function remember(ledger: Map<string, LedgerEntry>, requestBody: Buffer, responseBody: Buffer): void {
  try {
    const parsed = JSON.parse(responseBody.toString('utf8')) as { Id?: unknown };
    if (typeof parsed.Id !== 'string' || parsed.Id.length === 0) return;
    ledger.set(parsed.Id, { at: Date.now(), persistent: sessionContainer(requestBody) });
  } catch {
    // A create that does not return an id is not ours to reap.
  }
}

function sessionContainer(requestBody: Buffer): boolean {
  try {
    const parsed = JSON.parse(requestBody.toString('utf8')) as {
      Labels?: { 'agentmesh.role'?: unknown };
    };
    return parsed.Labels?.['agentmesh.role'] === 'session';
  } catch {
    return false;
  }
}

async function reapStale(upstreamPath: string, ledger: Map<string, LedgerEntry>): Promise<void> {
  const cutoff = Date.now() - STALE_MS;
  const stale = [...ledger.entries()]
    .filter(([, entry]) => !entry.persistent && entry.at < cutoff)
    .map(([id]) => id);
  await Promise.all(stale.map((id) => removeUpstream(upstreamPath, id, ledger)));
}

/** Session containers outlive a runner that was killed, and a new proxy has no record of them. */
export async function reapOrphanedSessions(upstreamPath: string): Promise<number> {
  try {
    const filters = encodeURIComponent(
      JSON.stringify({ label: ['agentmesh.managed=true', 'agentmesh.role=session'] }),
    );
    const response = await forward(
      upstreamPath,
      'GET',
      `/containers/json?all=1&filters=${filters}`,
      { host: 'localhost' },
      Buffer.alloc(0),
    );
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(Buffer.from(chunk as Buffer));
    if (response.statusCode !== 200) return 0;
    const listed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      Id?: string;
      Labels?: Record<string, string>;
    }[];
    const orphans = listed.filter((entry) => {
      const pid = Number(entry.Labels?.['agentmesh.pid']);
      return entry.Id && Number.isInteger(pid) && pid > 0 && !processAlive(pid);
    });
    const ledger = new Map<string, LedgerEntry>();
    await Promise.all(orphans.map((entry) => removeUpstream(upstreamPath, entry.Id!, ledger)));
    return orphans.length;
  } catch {
    return 0;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function reapAll(upstreamPath: string, ledger: Map<string, LedgerEntry>): Promise<void> {
  await Promise.all([...ledger.keys()].map((id) => removeUpstream(upstreamPath, id, ledger)));
}

async function removeUpstream(
  upstreamPath: string,
  id: string,
  ledger: Map<string, LedgerEntry>,
): Promise<void> {
  try {
    const response = await forward(
      upstreamPath,
      'DELETE',
      `/containers/${id}?force=1&v=1`,
      { host: 'localhost' },
      Buffer.alloc(0),
    );
    response.resume();
    await new Promise<void>((resolve) => response.on('end', () => resolve()));
    ledger.delete(id);
  } catch {
    ledger.delete(id);
  }
}

async function forwardUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: { upstreamPath: string; workspaceRoot: string; image?: string },
): Promise<void> {
  const method = req.method ?? 'GET';
  const url = req.url ?? '/';
  const length = Number(req.headers['content-length'] ?? 0);
  const framed = await readUpgradeBody(socket, head, Number.isInteger(length) && length > 0 ? length : 0);
  const body = framed.body;
  const rest = framed.rest;
  const decision = evaluateDockerRequest(method, url, body, {
    workspaceRoot: options.workspaceRoot,
    image: options.image ?? SANDBOX_ENGINE_IMAGE,
  });
  if (!decision.ok) {
    const payload = JSON.stringify({ message: decision.reason });
    socket.end(
      `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(payload)}\r\nconnection: close\r\n\r\n${payload}`,
    );
    return;
  }

  return new Promise((resolve, reject) => {
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['transfer-encoding'];
    headers.connection = 'Upgrade';
    headers.upgrade = 'tcp';
    headers.host = 'localhost';
    headers['content-length'] = String(body.length);
    const request = http.request(
      {
        socketPath: options.upstreamPath,
        path: url,
        method,
        headers,
      },
    );
    request.on('upgrade', (upstream, upstreamSocket, upstreamHead) => {
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (const [key, value] of Object.entries(upstream.headers)) {
        if (value === undefined) continue;
        lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (rest.length > 0) upstreamSocket.write(rest);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      const finish = () => resolve();
      upstreamSocket.on('close', finish);
      socket.on('close', finish);
      upstreamSocket.on('error', reject);
      socket.on('error', reject);
    });
    request.on('response', (upstream) => {
      socket.write(
        `HTTP/1.1 ${upstream.statusCode ?? 502} ${upstream.statusMessage ?? ''}\r\nconnection: close\r\n\r\n`,
      );
      upstream.pipe(socket);
      upstream.on('end', () => resolve());
    });
    request.on('error', reject);
    request.end(body);
  });
}

function readUpgradeBody(
  socket: Duplex,
  head: Buffer,
  length: number,
): Promise<{ body: Buffer; rest: Buffer }> {
  if (length === 0) return Promise.resolve({ body: Buffer.alloc(0), rest: head });
  if (head.length >= length) {
    return Promise.resolve({ body: head.subarray(0, length), rest: head.subarray(length) });
  }
  return new Promise((resolve, reject) => {
    const chunks = [head];
    let size = head.length;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size < length) return;
      socket.off('data', onData);
      const joined = Buffer.concat(chunks);
      resolve({ body: joined.subarray(0, length), rest: joined.subarray(length) });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

function forward(
  upstreamPath: string,
  method: string,
  url: string,
  headers: http.IncomingHttpHeaders,
  body: Buffer,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const forwarded = { ...headers };
    delete forwarded.host;
    delete forwarded.connection;
    delete forwarded['transfer-encoding'];
    forwarded['content-length'] = String(body.length);
    const request = http.request(
      {
        socketPath: upstreamPath,
        path: url,
        method,
        headers: forwarded,
      },
      resolve,
    );
    request.on('error', reject);
    request.end(body);
  });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        reject(new Error('Docker request body exceeds 2 MiB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, message: string): void {
  const payload = JSON.stringify({ message });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function routePath(rawUrl: string): string {
  return (rawUrl.split('?')[0] ?? '/').replace(/^\/v\d+(?:\.\d+)?/, '') || '/';
}

function containerId(rawUrl: string): string | undefined {
  const match = /^\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]*)/.exec(routePath(rawUrl));
  return match?.[1];
}

function execContainerId(rawUrl: string): string | undefined {
  const match = /^\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/exec$/.exec(routePath(rawUrl));
  return match?.[1];
}
