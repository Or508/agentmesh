import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxPhase } from '../domain/events.js';
import { env } from '../config/env.js';
import type { SandboxLifecycle } from '../agents/sandboxEvents.js';
import { sandboxCommand } from './session/lease.js';
import type { ExecutionFile, ExecutionResult, SandboxExecutor } from './types.js';

export interface SourceFile {
  /** Path relative to the project root, POSIX separators. */
  path: string;
  content: string;
  kind: 'source' | 'test';
}

export interface TestRunResult {
  containerId: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  output: string;
  passed: boolean;
}

export interface PatchedTestRunResult extends TestRunResult {
  applied: boolean;
  /** Present when a distinct regression command ran after the target tests passed. */
  regression?: TestRunResult;
}

export type LogHandler = (stream: 'stdout' | 'stderr', line: string, containerId: string) => void;

/** Exit code used when `git apply` rejects the patch. */
export const PATCH_APPLY_FAILED_EXIT_CODE = 97;

const MAX_FILE_BYTES = 100_000;
const SOURCE_FILE = /\.(c|m)?(j|t)sx?$|\.json$/;

const VERIFY_SCRIPT = [
  'set -e',
  'printf "%s" "$AGENTMESH_PATCH_B64" | base64 -d > /tmp/agentmesh.patch',
  `git -c safe.directory='*' apply --verbose --whitespace=nowarn /tmp/agentmesh.patch || exit ${PATCH_APPLY_FAILED_EXIT_CODE}`,
  'set +e',
  'status=0',
  'if [ -n "$AGENTMESH_TYPECHECK_COMMAND" ]; then',
  '  echo "AGENTMESH_CHECK typecheck"',
  '  sh -c "$AGENTMESH_TYPECHECK_COMMAND"',
  '  tc=$?',
  '  if [ "$tc" -ne 0 ]; then status=$tc; fi',
  'fi',
  'echo "AGENTMESH_CHECK test"',
  'sh -c "$AGENTMESH_TEST_COMMAND"',
  'te=$?',
  'if [ "$te" -ne 0 ]; then status=$te; fi',
  'exit "$status"',
].join('\n');

export interface IncidentSandboxConfig {
  testCommand: string;
  typecheckCommand: string;
  regressionCommand: string;
  sourceDirs: readonly string[];
  testDirs: readonly string[];
}

/** Project files already in memory, such as a fetched repository. */
export interface ProjectSnapshot {
  /** Everything mounted for a run. */
  files: readonly ExecutionFile[];
  /** The code given to the model. */
  sources: readonly SourceFile[];
}

/** Repo `sandbox/` from `src/` and from `dist/`. The runtime image copies the same tree to `/app/sandbox`. */
export function defaultProjectDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../sandbox');
}

function defaultConfig(): IncidentSandboxConfig {
  return {
    testCommand: env.SANDBOX_TEST_COMMAND,
    typecheckCommand: env.SANDBOX_TYPECHECK_COMMAND,
    regressionCommand: env.SANDBOX_REGRESSION_COMMAND,
    sourceDirs: env.SANDBOX_SOURCE_DIRS,
    testDirs: env.SANDBOX_TEST_DIRS,
  };
}

/**
 * Incident reproduction and verification. The project file set comes from disk or a
 * snapshot, and every command runs through `SandboxExecutor`.
 */
export class IncidentSandbox {
  constructor(
    private readonly executor: SandboxExecutor,
    private readonly config: IncidentSandboxConfig = defaultConfig(),
    private readonly project: string | ProjectSnapshot = defaultProjectDir(),
  ) {}

  get sourceDirs(): readonly string[] {
    return this.config.sourceDirs;
  }

  get testCommand(): string {
    return this.config.testCommand;
  }

  async runTests(
    onLog?: LogHandler,
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
  ): Promise<TestRunResult> {
    return this.execute(
      'reproduce',
      await this.executionFiles(),
      this.config.testCommand,
      {},
      onLog,
      onLifecycle,
    );
  }

  async readSources(): Promise<SourceFile[]> {
    if (typeof this.project !== 'string') return [...this.project.sources];
    return loadProjectSources(this.project, this.config.sourceDirs, this.config.testDirs);
  }

  async applyPatchAndRunTests(
    diff: string,
    onLog?: LogHandler,
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
  ): Promise<PatchedTestRunResult> {
    const target = await this.runPatched(
      'verify',
      diff,
      this.config.testCommand,
      onLog,
      onLifecycle,
    );
    const applied = target.exitCode !== PATCH_APPLY_FAILED_EXIT_CODE;
    const targetPassed = applied && target.exitCode === 0 && !target.timedOut;
    const regressionCommand = this.regressionCommand();

    if (!targetPassed || !regressionCommand) {
      return { ...target, applied, passed: targetPassed };
    }

    const regressionRun = await this.runPatched(
      'regression',
      diff,
      regressionCommand,
      onLog,
      onLifecycle,
    );
    const regressionPassed = regressionRun.exitCode === 0 && !regressionRun.timedOut;
    const regression: TestRunResult = { ...regressionRun, passed: regressionPassed };
    return {
      ...target,
      applied,
      passed: regressionPassed,
      regression,
      exitCode: regressionPassed ? target.exitCode : regression.exitCode,
      timedOut: regression.timedOut,
      durationMs: target.durationMs + regression.durationMs,
      stdout: `${target.stdout}\n--- regression ---\n${regression.stdout}`,
      stderr: `${target.stderr}\n--- regression ---\n${regression.stderr}`,
      output: `${target.output}\n--- regression ---\n${regression.output}`,
    };
  }

  /**
   * Applies the patch and runs one command. Used for the targeted tier, which
   * does not continue into the regression command and skips the typecheck gate.
   */
  async applyPatchAndRunCommand(
    diff: string,
    command: string,
    onLog?: LogHandler,
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
    options?: { timeoutMs?: number },
  ): Promise<PatchedTestRunResult> {
    const target = await this.runPatched('verify', diff, command, onLog, onLifecycle, {
      timeoutMs: options?.timeoutMs,
      typecheck: false,
    });
    const applied = target.exitCode !== PATCH_APPLY_FAILED_EXIT_CODE;
    const passed = applied && target.exitCode === 0 && !target.timedOut;
    return { ...target, applied, passed };
  }

  private regressionCommand(): string | undefined {
    const command = this.config.regressionCommand.trim();
    if (!command || command === this.config.testCommand) return undefined;
    return command;
  }

  private runPatched(
    phase: Extract<SandboxPhase, 'verify' | 'regression'>,
    diff: string,
    command: string,
    onLog?: LogHandler,
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
    options?: { timeoutMs?: number; typecheck?: boolean },
  ): Promise<TestRunResult> {
    const typecheck =
      options?.typecheck === false ? '' : phase === 'verify' ? this.config.typecheckCommand : '';
    return this.executionFiles().then((files) =>
      this.execute(
        phase,
        files,
        ['sh', '-c', VERIFY_SCRIPT],
        {
          AGENTMESH_PATCH_B64: Buffer.from(diff, 'utf8').toString('base64'),
          AGENTMESH_TEST_COMMAND: command,
          AGENTMESH_TYPECHECK_COMMAND: typecheck,
        },
        onLog,
        onLifecycle,
        options?.timeoutMs,
      ),
    );
  }

  private async executionFiles(): Promise<ExecutionFile[]> {
    if (typeof this.project !== 'string') return [...this.project.files];
    const sources = await this.readSources();
    const manifest = await readFile(join(this.project, 'package.json'), 'utf8');
    return [
      ...sources.map((file) => ({ path: file.path, content: file.content })),
      { path: 'package.json', content: manifest },
    ];
  }

  private async execute(
    phase: SandboxPhase,
    files: readonly ExecutionFile[],
    command: string | readonly string[],
    extraEnv: Record<string, string>,
    onLog?: LogHandler,
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
    timeoutMs?: number,
  ): Promise<TestRunResult> {
    const commandText = typeof command === 'string' ? command : command.join(' ');
    const argv = typeof command === 'string' ? [command] : [...command];
    let started = false;
    let streamed = false;
    const containerFromChunk = (containerId: string | undefined) => containerId ?? 'sandbox';
    const stop = this.executor.streamLogs((chunk) => {
      streamed = true;
      const containerId = containerFromChunk(chunk.containerId);
      if (!started) {
        started = true;
        onLifecycle?.(phase, {
          type: 'started',
          containerId,
          command: commandText,
          exitCode: null,
          durationMs: 0,
        });
      }
      onLog?.(chunk.stream, chunk.data, containerId);
    });
    let result: ExecutionResult;
    try {
      result = await sandboxCommand(this.executor)(argv, {
        files,
        env: { CI: 'true', NO_COLOR: '1', NPM_CONFIG_UPDATE_NOTIFIER: 'false', ...extraEnv },
        timeoutMs: timeoutMs ?? env.SANDBOX_TIMEOUT_MS,
        labels: { phase },
      });
    } finally {
      stop();
    }
    if (!started) {
      onLifecycle?.(phase, {
        type: 'started',
        containerId: result.containerId,
        command: commandText,
        exitCode: null,
        durationMs: 0,
      });
    }
    if (!streamed) {
      emitLines(result.stdout, 'stdout', result.containerId, onLog);
      emitLines(result.stderr, 'stderr', result.containerId, onLog);
    }
    onLifecycle?.(phase, {
      type: result.timedOut ? 'timed_out' : 'completed',
      containerId: result.containerId,
      command: commandText,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
    });
    return toTestRun(result);
  }
}

export async function loadProjectSources(
  root: string,
  sourceDirs: readonly string[],
  testDirs: readonly string[],
): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const dir of sourceDirs) {
    files.push(...(await walkDir(root, dir, 'source')));
  }
  for (const dir of testDirs) {
    files.push(...(await walkDir(root, dir, 'test')));
  }
  return files;
}

async function walkDir(root: string, dir: string, kind: SourceFile['kind']): Promise<SourceFile[]> {
  const start = resolve(root, dir);
  const relToRoot = relative(resolve(root), start);
  if (relToRoot.startsWith('..') || relToRoot === '') {
    throw new Error(`Project directory escapes the sandbox project: ${dir}`);
  }
  const found: SourceFile[] = [];
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return found;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      const lst = await lstat(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!lst.isFile() || !SOURCE_FILE.test(entry.name) || lst.size > MAX_FILE_BYTES) continue;
      const path = relative(root, full).split('\\').join('/');
      found.push({ path, kind, content: await readFile(full, 'utf8') });
    }
  }
  return found;
}

function toTestRun(result: ExecutionResult): TestRunResult {
  return {
    containerId: result.containerId,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.output,
    passed: result.exitCode === 0 && !result.timedOut,
  };
}

function emitLines(
  text: string,
  stream: 'stdout' | 'stderr',
  containerId: string,
  onLog?: LogHandler,
): void {
  if (!onLog || text.length === 0) return;
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 0) onLog(stream, line, containerId);
  }
}
