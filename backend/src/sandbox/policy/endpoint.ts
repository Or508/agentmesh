import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Socket the policy process opens. Never mounted into the API. */
export function defaultEngineSocket(): string {
  const host = process.env.DOCKER_HOST;
  if (host?.startsWith('unix://')) return host.slice('unix://'.length) || '/var/run/docker.sock';
  if (host?.startsWith('npipe://'))
    return host.slice('npipe://'.length) || '//./pipe/docker_engine';
  if (process.env.DOCKER_ENGINE_SOCKET) return process.env.DOCKER_ENGINE_SOCKET;
  return process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock';
}

export function policySocketPath(): string {
  if (process.env.DOCKER_POLICY_SOCKET) return process.env.DOCKER_POLICY_SOCKET;
  if (process.platform === 'win32') return `\\\\.\\pipe\\agentmesh-docker-policy-${process.pid}`;
  return join(tmpdir(), `agentmesh-docker-policy-${process.pid}.sock`);
}
