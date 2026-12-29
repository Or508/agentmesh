import http from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeDockerPath, validSandboxCreate } from './evaluate.js';
import { reapOrphanedSessions, startDockerPolicyProxy, type DockerPolicyProxy } from './proxy.js';

interface Hit {
  method: string;
  url: string;
  body: string;
}

function pipePath(name: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\agentmesh-${name}-${process.pid}-${Math.random().toString(16).slice(2)}`;
  }
  return join(
    tmpdir(),
    `agentmesh-${name}-${process.pid}-${Math.random().toString(16).slice(2)}.sock`,
  );
}

async function listen(server: http.Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function request(
  socketPath: string,
  method: string,
  path: string,
  body = '',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method,
        path,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('docker policy proxy', () => {
  let upstream: http.Server | undefined;
  let proxy: DockerPolicyProxy | undefined;
  const hits: Hit[] = [];

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    if (upstream) {
      await new Promise<void>((resolve, reject) =>
        upstream?.close((err) => (err ? reject(err) : resolve())),
      );
      upstream = undefined;
    }
    hits.length = 0;
  });

  it('forwards a normal create and drops privileged, root-mount, and other engine calls', async () => {
    const upstreamPath = pipePath('upstream');
    const listenPath = pipePath('policy');
    const root = tmpdir();
    const source = normalizeDockerPath(join(root, 'agentmesh-sandbox-job'));
    upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        hits.push({
          method: req.method ?? '',
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (req.method === 'POST' && req.url?.startsWith('/containers/create')) {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ Id: 'abc123' }));
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });
    await listen(upstream, upstreamPath);
    proxy = await startDockerPolicyProxy({
      listenPath,
      upstreamPath,
      workspaceRoot: root,
    });

    const allowed = JSON.stringify(validSandboxCreate({ workspaceSource: source }));
    const created = await request(listenPath, 'POST', '/containers/create?name=job', allowed);
    expect(created.status).toBe(201);
    expect(hits).toHaveLength(1);

    const base = validSandboxCreate({ workspaceSource: source });
    const host = base.HostConfig as Record<string, unknown>;
    const privileged = await request(
      listenPath,
      'POST',
      '/containers/create',
      JSON.stringify({ ...base, HostConfig: { ...host, Privileged: true } }),
    );
    const rooted = await request(
      listenPath,
      'POST',
      '/containers/create',
      JSON.stringify({ ...base, HostConfig: { ...host, Binds: ['/:/workspace:rw'] } }),
    );
    const runtime = await request(
      listenPath,
      'POST',
      '/containers/create',
      JSON.stringify({ ...base, HostConfig: { ...host, Runtime: 'runsc' } }),
    );
    const unlocked = { ...host };
    delete unlocked.ReadonlyRootfs;
    const omitted = await request(
      listenPath,
      'POST',
      '/containers/create',
      JSON.stringify({ ...base, HostConfig: unlocked }),
    );
    const exec = await request(listenPath, 'POST', '/containers/abc/exec', '{}');
    expect(privileged.status).toBe(403);
    expect(privileged.body).toContain('Privileged containers are not allowed');
    expect(rooted.status).toBe(403);
    expect(rooted.body).toContain('Host mounts must stay inside the sandbox workspace');
    expect(runtime.status).toBe(403);
    expect(runtime.body).toContain('HostConfig field is not allowed: Runtime');
    expect(omitted.status).toBe(403);
    expect(omitted.body).toContain('HostConfig field is required: ReadonlyRootfs');
    expect(exec.status).toBe(403);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.body).toContain(source);
  });

  it('streams an allowed exec start and refuses an empty upgrade', async () => {
    const upstreamPath = pipePath('upstream-upgrade');
    const listenPath = pipePath('policy-upgrade');
    upstream = http.createServer();
    upstream.on('upgrade', (req, socket) => {
      hits.push({ method: req.method ?? '', url: req.url ?? '', body: '' });
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
      socket.end('streamed');
    });
    await listen(upstream, upstreamPath);
    proxy = await startDockerPolicyProxy({
      listenPath,
      upstreamPath,
      workspaceRoot: tmpdir(),
    });

    const denied = await upgrade(listenPath, '/exec/abc/start', '{}');
    expect(denied.status).toBe(403);
    expect(hits).toHaveLength(0);

    const allowed = await upgrade(
      listenPath,
      '/exec/abc/start',
      JSON.stringify({ Detach: false, Tty: false }),
    );
    expect(allowed.status).toBe(101);
    expect(allowed.body).toContain('streamed');
    expect(hits).toHaveLength(1);
  });
});

function upgrade(
  socketPath: string,
  path: string,
  body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      method: 'POST',
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'tcp',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    });
    req.on('upgrade', (res, socket, head) => {
      const chunks: Buffer[] = [Buffer.from(head)];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => {
        resolve({ status: res.statusCode ?? 101, body: Buffer.concat(chunks).toString('utf8') });
      });
      socket.on('error', reject);
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('orphaned session containers', () => {
  it('removes only sessions whose owning process is gone', async () => {
    const path = pipePath('orphans');
    const removed: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        removed.push(req.url ?? '');
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify([
          { Id: 'alive', Labels: { 'agentmesh.pid': String(process.pid) } },
          { Id: 'dead', Labels: { 'agentmesh.pid': '2147483646' } },
        ]),
      );
    });
    await listen(server, path);
    try {
      expect(await reapOrphanedSessions(path)).toBe(1);
      expect(removed).toEqual(['/containers/dead?force=1&v=1']);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
