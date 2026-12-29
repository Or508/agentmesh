import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { InfraFailureError } from '../../lib/errors.js';
import { SANDBOX_ENGINE_USER } from '../types.js';

/** Hard memory ceiling. Callers may request less; they cannot request more. */
export const SANDBOX_MEMORY_BYTES = 512 * 1024 * 1024;

/** One core, in Docker NanoCPUs. */
export const SANDBOX_NANO_CPUS = 1_000_000_000;

/** Fork-bomb ceiling. */
export const SANDBOX_PIDS_LIMIT = 128;

export const SANDBOX_SHM_BYTES = 64 * 1024 * 1024;

/**
 * The only writable mount besides the job workspace.
 * `noexec` and `nosuid` keep a writable /tmp from becoming a way back to root.
 */
export const SANDBOX_TMPFS = {
  '/tmp': 'rw,noexec,nosuid,size=64m',
} as const;

export const SANDBOX_NO_NEW_PRIVILEGES = 'no-new-privileges:true';

/** Syscalls the profile must never allow. `clone` stays allowed; `clone3` does not. */
export const BLOCKED_SYSCALLS = [
  'ptrace',
  'bpf',
  'clone3',
  'kexec_load',
  'kexec_file_load',
  'init_module',
  'finit_module',
  'delete_module',
  'process_vm_readv',
  'process_vm_writev',
  'userfaultfd',
  'mount',
  'umount2',
  'unshare',
  'pivot_root',
  'setns',
  'reboot',
] as const;

export const CONTAINER_OOM_KILLED = 'CONTAINER_OOM_KILLED';

interface SeccompSyscallGroup {
  names: string[];
  action: string;
}

interface SeccompProfile {
  defaultAction: string;
  defaultErrnoRet?: number;
  syscalls: SeccompSyscallGroup[];
}

const profilePath = fileURLToPath(new URL('./seccomp.json', import.meta.url));

export const SANDBOX_SECCOMP_PROFILE = JSON.parse(
  readFileSync(profilePath, 'utf8'),
) as SeccompProfile;

export function seccompAllows(name: string): boolean {
  return SANDBOX_SECCOMP_PROFILE.syscalls.some(
    (group) => group.action === 'SCMP_ACT_ALLOW' && group.names.includes(name),
  );
}

/**
 * Docker `SecurityOpt` values. The Engine API takes the profile itself.
 * Only the `docker` CLI accepts a file path, because it reads the file before the request.
 */
export function sandboxSecurityOpt(): string[] {
  return [SANDBOX_NO_NEW_PRIVILEGES, `seccomp=${JSON.stringify(SANDBOX_SECCOMP_PROFILE)}`];
}

export interface IsolationLimits {
  memoryBytes: number;
  nanoCpus: number;
}

/** HostConfig fields shared by container create and the Docker socket policy. */
export function hostIsolationConfig(limits: IsolationLimits): {
  NetworkMode: 'none';
  ReadonlyRootfs: true;
  Tmpfs: { '/tmp': string };
  Memory: number;
  MemorySwap: number;
  MemorySwappiness: 0;
  NanoCpus: number;
  PidsLimit: number;
  Privileged: false;
  CapDrop: ['ALL'];
  CapAdd: [];
  SecurityOpt: string[];
  Init: true;
  AutoRemove: false;
  ShmSize: number;
  OomKillDisable: false;
  Ulimits: { Name: string; Soft: number; Hard: number }[];
  LogConfig: { Type: 'json-file'; Config: { 'max-size': '1m'; 'max-file': '1' } };
} {
  return {
    NetworkMode: 'none',
    ReadonlyRootfs: true,
    Tmpfs: { ...SANDBOX_TMPFS },
    Memory: limits.memoryBytes,
    MemorySwap: limits.memoryBytes,
    MemorySwappiness: 0,
    NanoCpus: limits.nanoCpus,
    PidsLimit: SANDBOX_PIDS_LIMIT,
    Privileged: false,
    CapDrop: ['ALL'],
    CapAdd: [],
    SecurityOpt: sandboxSecurityOpt(),
    Init: true,
    AutoRemove: false,
    ShmSize: SANDBOX_SHM_BYTES,
    OomKillDisable: false,
    Ulimits: [
      { Name: 'core', Soft: 0, Hard: 0 },
      { Name: 'nofile', Soft: 1024, Hard: 1024 },
    ],
    LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
  };
}

/** Same posture, sent to the cloud runner so it cannot widen the guest. */
export function cloudIsolation(input: { memoryMb: number; cpus: number }) {
  return {
    user: SANDBOX_ENGINE_USER,
    readonlyRootfs: true,
    capDrop: ['ALL'] as const,
    securityOpt: sandboxSecurityOpt(),
    network: 'none' as const,
    pidsLimit: SANDBOX_PIDS_LIMIT,
    memory: input.memoryMb * 1024 * 1024,
    nanoCpus: Math.round(input.cpus * 1_000_000_000),
    tmpfs: { ...SANDBOX_TMPFS },
    seccomp: SANDBOX_SECCOMP_PROFILE,
  };
}

export interface ContainerOutcome {
  exitCode: number;
  oomKilled: boolean;
  timedOut: boolean;
  aborted: boolean;
}

/**
 * An OOM kill is an infrastructure fault. A timeout also exits 137, and that
 * stays a timeout so the healing loop does not spend an infrastructure retry on it.
 */
export function containerOomFailure(outcome: ContainerOutcome): InfraFailureError | undefined {
  if (outcome.aborted && !outcome.oomKilled) return undefined;
  if (outcome.timedOut && !outcome.oomKilled) return undefined;
  if (outcome.exitCode !== 137 && !outcome.oomKilled) return undefined;
  return new InfraFailureError(
    `${CONTAINER_OOM_KILLED}: the sandbox was killed after exceeding its 512MB memory limit`,
  );
}
