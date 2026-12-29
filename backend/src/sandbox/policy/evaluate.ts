import { posix, win32 } from 'node:path';
import type Docker from 'dockerode';
import {
  SANDBOX_ENGINE_IMAGE,
  SANDBOX_ENGINE_MAX_CPUS,
  SANDBOX_ENGINE_MAX_MEMORY_MB,
  SANDBOX_ENGINE_MIN_CPUS,
  SANDBOX_ENGINE_MIN_MEMORY_MB,
  SANDBOX_ENGINE_USER,
} from '../types.js';
import {
  SANDBOX_PIDS_LIMIT,
  SANDBOX_SHM_BYTES,
  SANDBOX_TMPFS,
  hostIsolationConfig,
  sandboxSecurityOpt,
} from './isolation.js';

const API_VERSION = /^\/v\d+(?:\.\d+)?/;
const CONTAINER_ID = '[A-Za-z0-9][A-Za-z0-9_.-]*';
const JOB_NAME = /^agentmesh-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LABEL_KEY = /^[a-zA-Z0-9.-]{1,63}$/;
const WORKDIR = /^\/workspace(?:\/[A-Za-z0-9._-]+)*$/;

const ALLOWED: readonly { method: string; path: RegExp }[] = [
  { method: 'POST', path: /^\/containers\/create$/ },
  { method: 'POST', path: new RegExp(`^\\/containers\\/${CONTAINER_ID}\\/start$`) },
  { method: 'POST', path: new RegExp(`^\\/containers\\/${CONTAINER_ID}\\/wait$`) },
  { method: 'GET', path: new RegExp(`^\\/containers\\/${CONTAINER_ID}\\/logs$`) },
  { method: 'DELETE', path: new RegExp(`^\\/containers\\/${CONTAINER_ID}$`) },
  { method: 'POST', path: new RegExp(`^\\/containers\\/${CONTAINER_ID}\\/exec$`) },
  { method: 'POST', path: new RegExp(`^\\/exec\\/${CONTAINER_ID}\\/start$`) },
  { method: 'GET', path: new RegExp(`^\\/exec\\/${CONTAINER_ID}\\/json$`) },
  { method: 'GET', path: /^\/_ping$/ },
  { method: 'HEAD', path: /^\/_ping$/ },
];

const EXEC_FIELDS = [
  'Cmd',
  'User',
  'AttachStdout',
  'AttachStderr',
  'AttachStdin',
  'Tty',
  'WorkingDir',
  'Privileged',
  'Env',
] as const;

/** Top-level ContainerCreate fields the engine sends. Every other key is rejected. */
export const CONTAINER_FIELDS = [
  'name',
  'Image',
  'Cmd',
  'User',
  'WorkingDir',
  'Env',
  'Tty',
  'OpenStdin',
  'StdinOnce',
  'AttachStdin',
  'AttachStdout',
  'AttachStderr',
  'NetworkDisabled',
  'Labels',
  'HostConfig',
] as const;

/** HostConfig fields the engine sends. Runtime, mounts, devices, and namespaces are absent on purpose. */
export const HOST_FIELDS = [
  'NetworkMode',
  'ReadonlyRootfs',
  'Binds',
  'Tmpfs',
  'Memory',
  'MemorySwap',
  'MemorySwappiness',
  'NanoCpus',
  'PidsLimit',
  'Privileged',
  'CapDrop',
  'CapAdd',
  'SecurityOpt',
  'Init',
  'AutoRemove',
  'ShmSize',
  'OomKillDisable',
  'Ulimits',
  'LogConfig',
] as const;

const REQUIRED_ENV: Readonly<Record<string, string>> = {
  HOME: '/tmp',
  TMPDIR: '/tmp',
  TEMP: '/tmp',
  TMP: '/tmp',
  CI: 'true',
  NO_COLOR: '1',
  NPM_CONFIG_UPDATE_NOTIFIER: 'false',
  NPM_CONFIG_FUND: 'false',
  NPM_CONFIG_AUDIT: 'false',
  NPM_CONFIG_CACHE: '/tmp/npm-cache',
  PYTHONDONTWRITEBYTECODE: '1',
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
};

export interface DockerPolicy {
  /** Host directory whose descendants may be bind-mounted. The directory itself may not. */
  workspaceRoot: string;
  /** Only this toolchain image may be created. */
  image?: string;
}

export interface PolicyDecision {
  ok: boolean;
  reason: string;
}

export function evaluateDockerRequest(
  method: string,
  rawUrl: string,
  body: Buffer,
  policy: DockerPolicy,
): PolicyDecision {
  const route = normalizeRoute(method, rawUrl);
  const allowed = ALLOWED.some(
    (entry) => entry.method === route.method && entry.path.test(route.path),
  );
  if (!allowed) {
    return { ok: false, reason: 'Docker API method is not allowed' };
  }
  if (route.method === 'POST' && route.path === '/containers/create') {
    return evaluateCreate(body, policy);
  }
  if (route.method === 'POST' && /^\/containers\/[^/]+\/exec$/.test(route.path)) {
    return evaluateExec(body);
  }
  if (route.method === 'POST' && /^\/exec\/[^/]+\/start$/.test(route.path)) {
    return evaluateExecStart(body);
  }
  return { ok: true, reason: '' };
}

/** A create body the running engine is allowed to send. Tests start from this and mutate one field. */
export type SandboxCreateBody = Docker.ContainerCreateOptions & {
  HostConfig: Record<string, unknown>;
};

export function validSandboxCreate(options: {
  workspaceSource: string;
  name?: string;
  image?: string;
}): SandboxCreateBody {
  return {
    name: options.name ?? 'agentmesh-11111111-1111-4111-8111-111111111111',
    Image: options.image ?? SANDBOX_ENGINE_IMAGE,
    Cmd: ['node', '-e', 'process.exit(0)'],
    User: SANDBOX_ENGINE_USER,
    WorkingDir: '/workspace',
    Env: Object.entries(REQUIRED_ENV).map(([key, value]) => `${key}=${value}`),
    Tty: false,
    OpenStdin: false,
    StdinOnce: false,
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    NetworkDisabled: true,
    Labels: {
      'agentmesh.managed': 'true',
      'agentmesh.role': 'execution-engine',
      'agentmesh.job': '11111111-1111-4111-8111-111111111111',
      'agentmesh.pid': '1',
    },
    HostConfig: {
      ...hostIsolationConfig({
        memoryBytes: SANDBOX_ENGINE_MAX_MEMORY_MB * 1024 * 1024,
        nanoCpus: SANDBOX_ENGINE_MAX_CPUS * 1_000_000_000,
      }),
      Binds: [`${options.workspaceSource}:/workspace:rw`],
    },
  };
}

function evaluateCreate(body: Buffer, policy: DockerPolicy): PolicyDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    return deny('Container create body must be JSON');
  }
  if (!isRecord(parsed)) return deny('Container create body must be a JSON object');

  const unknownContainer = unexpected(parsed, CONTAINER_FIELDS);
  if (unknownContainer) return deny(`Container field is not allowed: ${unknownContainer}`);
  const missingContainer = missing(parsed, CONTAINER_FIELDS);
  if (missingContainer) return deny(`Container field is required: ${missingContainer}`);

  const image = policy.image ?? SANDBOX_ENGINE_IMAGE;
  const container = validateContainer(parsed, image);
  if (!container.ok) return container;

  const host = parsed.HostConfig;
  if (!isRecord(host)) return deny('HostConfig must be an object');
  const unknownHost = unexpected(host, HOST_FIELDS);
  if (unknownHost) return deny(`HostConfig field is not allowed: ${unknownHost}`);

  const posture = validateHost(host, policy);
  if (!posture.ok) return posture;
  const missingHost = missing(host, HOST_FIELDS);
  if (missingHost) return deny(`HostConfig field is required: ${missingHost}`);
  return { ok: true, reason: '' };
}

function evaluateExec(body: Buffer): PolicyDecision {
  const parsed = parseObject(body);
  if (!parsed) return deny('Docker API method is not allowed');
  const unknown = unexpected(parsed, EXEC_FIELDS);
  if (unknown) return deny(`Container field is not allowed: ${unknown}`);
  if (!isCommand(parsed.Cmd)) return deny('Sandbox posture is immutable: Cmd');
  if (parsed.User !== SANDBOX_ENGINE_USER) return deny('Sandbox posture is immutable: User');
  if (parsed.AttachStdout !== true || parsed.AttachStderr !== true || parsed.AttachStdin !== false) {
    return deny('Sandbox posture is immutable: Attach');
  }
  if (parsed.Tty !== false) return deny('Sandbox posture is immutable: Tty');
  if (parsed.Privileged !== undefined && parsed.Privileged !== false) {
    return deny('Privileged containers are not allowed');
  }
  if (typeof parsed.WorkingDir !== 'string' || !WORKDIR.test(parsed.WorkingDir)) {
    return deny('Sandbox posture is immutable: WorkingDir');
  }
  if (parsed.Env !== undefined) {
    const env = validateEnv(parsed.Env);
    if (!env.ok) return env;
  }
  return { ok: true, reason: '' };
}

function evaluateExecStart(body: Buffer): PolicyDecision {
  const parsed = parseObject(body);
  if (!parsed || Object.keys(parsed).length === 0) return deny('Docker API method is not allowed');
  const unknown = unexpected(parsed, ['Detach', 'Tty', 'hijack']);
  if (unknown) return deny(`Container field is not allowed: ${unknown}`);
  if (parsed.Detach !== undefined && parsed.Detach !== false) {
    return deny('Sandbox posture is immutable: Detach');
  }
  if (parsed.Tty !== undefined && parsed.Tty !== false) return deny('Sandbox posture is immutable: Tty');
  if (parsed.hijack !== undefined && parsed.hijack !== true) {
    return deny('Sandbox posture is immutable: hijack');
  }
  return { ok: true, reason: '' };
}

function parseObject(body: Buffer): Record<string, unknown> | undefined {
  if (body.length === 0) return undefined;
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function validateContainer(body: Record<string, unknown>, image: string): PolicyDecision {
  if (typeof body.name !== 'string' || !JOB_NAME.test(body.name)) {
    return deny('Sandbox posture is immutable: name');
  }
  if (body.Image !== image) return deny('Container image is not the sandbox toolchain');
  if (!isCommand(body.Cmd)) return deny('Sandbox posture is immutable: Cmd');
  if (body.User !== SANDBOX_ENGINE_USER) return deny('Sandbox posture is immutable: User');
  if (typeof body.WorkingDir !== 'string' || !WORKDIR.test(body.WorkingDir)) {
    return deny('Sandbox posture is immutable: WorkingDir');
  }
  const env = validateEnv(body.Env);
  if (!env.ok) return env;
  if (body.Tty !== false || body.OpenStdin !== false || body.StdinOnce !== false) {
    return deny('Sandbox posture is immutable: Tty');
  }
  if (body.AttachStdin !== false || body.AttachStdout !== true || body.AttachStderr !== true) {
    return deny('Sandbox posture is immutable: Attach');
  }
  if (body.NetworkDisabled !== true) return deny('Host networking is not allowed');
  return validateLabels(body.Labels);
}

function validateHost(host: Record<string, unknown>, policy: DockerPolicy): PolicyDecision {
  if (host.Privileged !== undefined && host.Privileged !== false) {
    return deny('Privileged containers are not allowed');
  }
  if (host.NetworkMode !== undefined && host.NetworkMode !== 'none') {
    return deny('Host networking is not allowed');
  }
  if (host.CapAdd !== undefined && !sameJson(host.CapAdd, [])) {
    return deny('Extra Linux capabilities are not allowed');
  }
  if (host.CapDrop !== undefined && !sameJson(host.CapDrop, ['ALL'])) {
    return deny('Extra Linux capabilities are not allowed');
  }
  if (host.ReadonlyRootfs !== undefined && host.ReadonlyRootfs !== true) {
    return deny('Sandbox posture is immutable: ReadonlyRootfs');
  }
  if (host.Binds !== undefined) {
    if (!Array.isArray(host.Binds) || host.Binds.length !== 1) {
      return deny('Host mounts must stay inside the sandbox workspace');
    }
    const bind = host.Binds[0];
    if (typeof bind === 'string' && bind.toLowerCase().includes('docker.sock')) {
      return deny('Docker socket must not be mounted into the sandbox');
    }
    if (typeof bind !== 'string' || !bindAllowed(bind, policy.workspaceRoot)) {
      return deny('Host mounts must stay inside the sandbox workspace');
    }
  }
  if (host.Tmpfs !== undefined && !sameJson(host.Tmpfs, SANDBOX_TMPFS)) {
    return deny('Sandbox posture is immutable: Tmpfs');
  }
  if (host.Memory !== undefined || host.MemorySwap !== undefined) {
    const memory = host.Memory;
    if (
      !isByteLimit(memory, SANDBOX_ENGINE_MIN_MEMORY_MB, SANDBOX_ENGINE_MAX_MEMORY_MB) ||
      host.MemorySwap !== memory
    ) {
      return deny('Sandbox posture is immutable: Memory');
    }
  }
  if (host.MemorySwappiness !== undefined && host.MemorySwappiness !== 0) {
    return deny('Sandbox posture is immutable: MemorySwappiness');
  }
  if (
    host.NanoCpus !== undefined &&
    !isCpuLimit(host.NanoCpus, SANDBOX_ENGINE_MIN_CPUS, SANDBOX_ENGINE_MAX_CPUS)
  ) {
    return deny('Sandbox posture is immutable: NanoCpus');
  }
  if (host.PidsLimit !== undefined && host.PidsLimit !== SANDBOX_PIDS_LIMIT) {
    return deny('Sandbox posture is immutable: PidsLimit');
  }
  if (host.SecurityOpt !== undefined && !sameJson(host.SecurityOpt, sandboxSecurityOpt())) {
    return deny('Container security profile is not allowed');
  }
  if (host.Init !== undefined && host.Init !== true)
    return deny('Sandbox posture is immutable: Init');
  if (host.AutoRemove !== undefined && host.AutoRemove !== false) {
    return deny('Sandbox posture is immutable: AutoRemove');
  }
  if (host.ShmSize !== undefined && host.ShmSize !== SANDBOX_SHM_BYTES) {
    return deny('Sandbox posture is immutable: ShmSize');
  }
  if (host.OomKillDisable !== undefined && host.OomKillDisable !== false) {
    return deny('Sandbox posture is immutable: OomKillDisable');
  }
  if (host.Ulimits !== undefined && !sameJson(host.Ulimits, validUlimits())) {
    return deny('Sandbox posture is immutable: Ulimits');
  }
  if (host.LogConfig !== undefined && !isLogConfig(host.LogConfig)) {
    return deny('Sandbox posture is immutable: LogConfig');
  }
  return { ok: true, reason: '' };
}

function validateEnv(value: unknown): PolicyDecision {
  if (!Array.isArray(value)) return deny('Sandbox posture is immutable: Env');
  const seen = new Map<string, string>();
  for (const entry of value) {
    if (typeof entry !== 'string') return deny('Sandbox posture is immutable: Env');
    const split = entry.indexOf('=');
    if (split <= 0) return deny('Sandbox posture is immutable: Env');
    const key = entry.slice(0, split);
    const envValue = entry.slice(split + 1);
    if (
      !ENV_KEY.test(key) ||
      key.length > 128 ||
      envValue.includes('\0') ||
      envValue.length > 16_384
    ) {
      return deny('Sandbox posture is immutable: Env');
    }
    if (seen.has(key)) return deny('Sandbox posture is immutable: Env');
    seen.set(key, envValue);
  }
  for (const [key, envValue] of Object.entries(REQUIRED_ENV)) {
    if (seen.get(key) !== envValue) return deny(`Sandbox posture is immutable: Env ${key}`);
  }
  return { ok: true, reason: '' };
}

function validateLabels(value: unknown): PolicyDecision {
  if (!isRecord(value)) return deny('Sandbox posture is immutable: Labels');
  const job = value['agentmesh.job'];
  const pid = value['agentmesh.pid'];
  const role = value['agentmesh.role'];
  if (
    value['agentmesh.managed'] !== 'true' ||
    (role !== 'execution-engine' && role !== 'session')
  ) {
    return deny('Sandbox posture is immutable: Labels');
  }
  if (
    typeof job !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job)
  ) {
    return deny('Sandbox posture is immutable: Labels');
  }
  if (typeof pid !== 'string' || !/^[0-9]{1,10}$/.test(pid)) {
    return deny('Sandbox posture is immutable: Labels');
  }
  for (const [key, label] of Object.entries(value)) {
    if (
      key.startsWith('agentmesh.') &&
      !['agentmesh.managed', 'agentmesh.role', 'agentmesh.job', 'agentmesh.pid'].includes(key)
    ) {
      return deny('Sandbox posture is immutable: Labels');
    }
    if (!key.startsWith('agentmesh.')) {
      if (
        !LABEL_KEY.test(key) ||
        typeof label !== 'string' ||
        label.length > 128 ||
        /[\r\n\0]/.test(label)
      ) {
        return deny('Sandbox posture is immutable: Labels');
      }
    }
  }
  return { ok: true, reason: '' };
}

function isCommand(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return false;
  return value.every(
    (arg) => typeof arg === 'string' && arg.length > 0 && arg.length <= 4096 && !arg.includes('\0'),
  );
}

function isByteLimit(value: unknown, minMb: number, maxMb: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minMb * 1024 * 1024 &&
    value <= maxMb * 1024 * 1024
  );
}

function isCpuLimit(value: unknown, minCpus: number, maxCpus: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minCpus * 1_000_000_000 &&
    value <= maxCpus * 1_000_000_000
  );
}

function isLogConfig(value: unknown): boolean {
  if (
    !isRecord(value) ||
    unexpected(value, ['Type', 'Config']) ||
    missing(value, ['Type', 'Config'])
  ) {
    return false;
  }
  if (value.Type !== 'json-file' || !isRecord(value.Config)) return false;
  return (
    !unexpected(value.Config, ['max-size', 'max-file']) &&
    !missing(value.Config, ['max-size', 'max-file']) &&
    value.Config['max-size'] === '1m' &&
    value.Config['max-file'] === '1'
  );
}

function validUlimits(): { Name: string; Soft: number; Hard: number }[] {
  return [
    { Name: 'core', Soft: 0, Hard: 0 },
    { Name: 'nofile', Soft: 1024, Hard: 1024 },
  ];
}

function bindAllowed(bind: string, workspaceRoot: string): boolean {
  if (!bind.endsWith(':/workspace:rw')) return false;
  const source = bind.slice(0, -':/workspace:rw'.length);
  return sourceInsideWorkspace(source, workspaceRoot);
}

export function sourceInsideWorkspace(source: string, workspaceRoot: string): boolean {
  const root = normalizeDockerPath(workspaceRoot);
  const candidate = normalizeDockerPath(source);
  if (!root || !candidate || candidate.includes('\0')) return false;
  return candidate.startsWith(`${root}/`);
}

/** Docker Desktop bind sources use `/c/users/...` even when the host path is `C:\users\...`. */
export function normalizeDockerPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed);
  const slash = windows ? win32.resolve(trimmed).replace(/\\/g, '/') : trimmed;
  const drive = /^([A-Za-z]):\/(.*)$/.exec(slash);
  const docker =
    drive?.[1] && drive[2] !== undefined ? `/${drive[1].toLowerCase()}/${drive[2]}` : slash;
  const normalized = posix.normalize(docker).replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function unexpected(
  record: Record<string, unknown>,
  allowed: readonly string[],
): string | undefined {
  return Object.keys(record).find((key) => !allowed.includes(key));
}

function missing(record: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return allowed.find((key) => !Object.prototype.hasOwnProperty.call(record, key));
}

function sameJson(actual: unknown, expected: unknown): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function deny(reason: string): PolicyDecision {
  return { ok: false, reason };
}

function normalizeRoute(method: string, rawUrl: string): { method: string; path: string } {
  const path = (rawUrl.split('?')[0] ?? '/').replace(API_VERSION, '') || '/';
  return { method: method.toUpperCase(), path };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
