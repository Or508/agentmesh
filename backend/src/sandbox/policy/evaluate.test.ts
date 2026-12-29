import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { SANDBOX_ENGINE_USER } from '../types.js';
import {
  evaluateDockerRequest,
  normalizeDockerPath,
  sourceInsideWorkspace,
  validSandboxCreate,
} from './evaluate.js';

const root = tmpdir();
const workspace = normalizeDockerPath(join(root, 'agentmesh-sandbox-job'));
const policy = { workspaceRoot: root };

function create(host: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Buffer {
  const body = validSandboxCreate({ workspaceSource: workspace });
  const hostConfig = { ...(body.HostConfig as Record<string, unknown>) };
  for (const [key, value] of Object.entries(host)) {
    if (value === undefined) delete hostConfig[key];
    else hostConfig[key] = value;
  }
  return Buffer.from(JSON.stringify({ ...body, ...extra, HostConfig: hostConfig }));
}

describe('docker socket policy allowlist', () => {
  it('allows the engine create, start, wait, logs, and remove calls', () => {
    expect(evaluateDockerRequest('POST', '/containers/create?name=job', create(), policy).ok).toBe(
      true,
    );
    expect(
      evaluateDockerRequest('POST', '/v1.43/containers/abc/start', Buffer.alloc(0), policy).ok,
    ).toBe(true);
    expect(evaluateDockerRequest('POST', '/containers/abc/wait', Buffer.alloc(0), policy).ok).toBe(
      true,
    );
    expect(
      evaluateDockerRequest(
        'GET',
        '/containers/abc/logs?follow=1&stdout=1&stderr=1',
        Buffer.alloc(0),
        policy,
      ).ok,
    ).toBe(true);
    expect(
      evaluateDockerRequest('DELETE', '/containers/abc?force=1&v=1', Buffer.alloc(0), policy).ok,
    ).toBe(true);
    expect(evaluateDockerRequest('GET', '/_ping', Buffer.alloc(0), policy).ok).toBe(true);
  });

  it('rejects unknown container and host fields', () => {
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({}, { Hostname: 'x' }), policy),
    ).toEqual({ ok: false, reason: 'Container field is not allowed: Hostname' });
    for (const field of [
      'Runtime',
      'CgroupParent',
      'MaskedPaths',
      'ReadonlyPaths',
      'DeviceRequests',
    ]) {
      const decision = evaluateDockerRequest(
        'POST',
        '/containers/create',
        create({ [field]: field === 'MaskedPaths' || field === 'ReadonlyPaths' ? [] : 'value' }),
        policy,
      );
      expect(decision).toEqual({ ok: false, reason: `HostConfig field is not allowed: ${field}` });
    }
  });

  it('rejects a create that omits a required lockdown field', () => {
    expect(
      evaluateDockerRequest(
        'POST',
        '/containers/create',
        create({ ReadonlyRootfs: undefined }),
        policy,
      ).reason,
    ).toBe('HostConfig field is required: ReadonlyRootfs');
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ CapDrop: undefined }), policy)
        .reason,
    ).toBe('HostConfig field is required: CapDrop');
    expect(
      evaluateDockerRequest(
        'POST',
        '/containers/create',
        create({ NetworkMode: undefined }),
        policy,
      ).reason,
    ).toBe('HostConfig field is required: NetworkMode');
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ ReadonlyRootfs: false }), policy)
        .reason,
    ).toBe('Sandbox posture is immutable: ReadonlyRootfs');
  });

  it('rejects privileged mode before the engine sees it', () => {
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ Privileged: true }), policy),
    ).toEqual({ ok: false, reason: 'Privileged containers are not allowed' });
  });

  it('rejects a host mount of / and any bind outside the workspace', () => {
    expect(
      evaluateDockerRequest(
        'POST',
        '/containers/create',
        create({ Binds: ['/:/workspace:rw'] }),
        policy,
      ).reason,
    ).toBe('Host mounts must stay inside the sandbox workspace');
    expect(
      evaluateDockerRequest(
        'POST',
        '/containers/create',
        create({ Binds: [`${normalizeDockerPath(root)}:/workspace:rw`] }),
        policy,
      ).ok,
    ).toBe(false);
    expect(sourceInsideWorkspace(workspace, root)).toBe(true);
    expect(sourceInsideWorkspace(normalizeDockerPath(root), root)).toBe(false);
  });

  it('rejects host networking and extra capabilities', () => {
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ NetworkMode: 'host' }), policy)
        .reason,
    ).toBe('Host networking is not allowed');
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ NetworkMode: 'bridge' }), policy)
        .ok,
    ).toBe(false);
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ CapAdd: ['SYS_ADMIN'] }), policy)
        .reason,
    ).toBe('Extra Linux capabilities are not allowed');
    expect(
      evaluateDockerRequest('POST', '/containers/create', create({ CapDrop: ['NET_RAW'] }), policy)
        .reason,
    ).toBe('Extra Linux capabilities are not allowed');
  });

  it('rejects every engine API outside the job lifecycle', () => {
    for (const [method, url] of [
      ['GET', '/containers/json'],
      ['POST', '/containers/abc/attach'],
      ['POST', '/containers/abc/kill'],
      ['GET', '/containers/abc/json'],
      ['POST', '/containers/abc/exec'],
      ['GET', '/images/json'],
      ['POST', '/images/create?fromImage=alpine'],
    ] as const) {
      expect(evaluateDockerRequest(method, url, Buffer.alloc(0), policy).ok).toBe(false);
    }
  });

  it('allows a constrained exec into an existing container and a session role', () => {
    const exec = Buffer.from(
      JSON.stringify({
        Cmd: ['npm', 'test'],
        User: SANDBOX_ENGINE_USER,
        AttachStdout: true,
        AttachStderr: true,
        AttachStdin: false,
        Tty: false,
        WorkingDir: '/workspace',
      }),
    );
    expect(evaluateDockerRequest('POST', '/containers/abc/exec', exec, policy).ok).toBe(true);
    expect(evaluateDockerRequest('POST', '/containers/abc/exec', Buffer.from('{}'), policy).ok).toBe(
      false,
    );
    expect(evaluateDockerRequest('POST', '/exec/abc/start', Buffer.from('{}'), policy).ok).toBe(false);
    expect(
      evaluateDockerRequest(
        'POST',
        '/exec/abc/start',
        Buffer.from(JSON.stringify({ Detach: false, Tty: false })),
        policy,
      ).ok,
    ).toBe(true);
    const created = validSandboxCreate({ workspaceSource: workspace });
    created.Cmd = ['sleep', 'infinity'];
    created.Labels = { ...created.Labels, 'agentmesh.role': 'session' };
    expect(
      evaluateDockerRequest('POST', '/containers/create', Buffer.from(JSON.stringify(created)), policy)
        .ok,
    ).toBe(true);
  });
});
