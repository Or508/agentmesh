import type { SandboxPhase } from '../domain/events.js';
import { env } from '../config/env.js';
import type {
  LogStream,
  SandboxLifecycle,
  SandboxRunner,
  SandboxRunResult,
} from './sandboxRunner.js';

export interface SourceFile {
  /** Path relative to the sandbox working directory, POSIX separators. */
  path: string;
  content: string;
  kind: 'source' | 'test';
}

export type LogHandler = (stream: LogStream, line: string, containerId: string) => void;

export interface TestRunResult extends SandboxRunResult {
  passed: boolean;
}

export interface PatchedTestRunResult extends TestRunResult {
  applied: boolean;
  /** Present when a distinct regression command ran after the target tests passed. */
  regression?: TestRunResult;
}

/** Exit code used by the verify script when `git apply` rejects the patch. */
export const PATCH_APPLY_FAILED_EXIT_CODE = 97;

const MAX_FILE_BYTES = 100_000;

// Runs inside the sandbox image (CommonJS via `node -e`); prints matching files as JSON.
const READ_FILES_SCRIPT = `
const fs = require('fs'), path = require('path');
const roots = JSON.parse(process.env.AGENTMESH_ROOTS);
const out = [];
const walk = (dir, kind) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(p, kind); continue; }
    if (!/\\.(c|m)?(j|t)sx?$|\\.json$/.test(entry.name)) continue;
    if (fs.statSync(p).size > ${MAX_FILE_BYTES}) continue;
    out.push({ path: p, kind, content: fs.readFileSync(p, 'utf8') });
  }
};
for (const [root, kind] of roots) if (fs.existsSync(root)) walk(root, kind);
process.stdout.write(JSON.stringify(out));
`;

const VERIFY_SCRIPT = [
  'set -e',
  'printf "%s" "$AGENTMESH_PATCH_B64" | base64 -d > /tmp/agentmesh.patch',
  `git apply --verbose --whitespace=nowarn /tmp/agentmesh.patch || exit ${PATCH_APPLY_FAILED_EXIT_CODE}`,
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

/** High-level operations on the sandboxed service under repair. Every call uses a fresh container. */
export class SandboxWorkspace {
  constructor(
    private readonly runner: SandboxRunner,
    private readonly config = {
      workingDir: env.SANDBOX_WORKDIR,
      testCommand: env.SANDBOX_TEST_COMMAND,
      typecheckCommand: env.SANDBOX_TYPECHECK_COMMAND,
      regressionCommand: env.SANDBOX_REGRESSION_COMMAND,
      sourceDirs: env.SANDBOX_SOURCE_DIRS,
      testDirs: env.SANDBOX_TEST_DIRS,
    },
  ) {}

  get sourceDirs(): readonly string[] {
    return this.config.sourceDirs;
  }

  async runTests(
    onLog?: LogHandler,
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
  ): Promise<TestRunResult> {
    const result = await this.runner.run({
      cmd: ['sh', '-c', `exec ${this.config.testCommand}`],
      workingDir: this.config.workingDir,
      env: { CI: 'true', NO_COLOR: '1', NPM_CONFIG_UPDATE_NOTIFIER: 'false' },
      labels: { 'agentmesh.phase': 'reproduce' },
      ...(onLog && { onLog }),
      ...(onLifecycle && { onLifecycle: (event) => onLifecycle('reproduce', event) }),
    });
    return { ...result, passed: result.exitCode === 0 && !result.timedOut };
  }

  async readSources(
    onLifecycle?: (phase: SandboxPhase, event: SandboxLifecycle) => void,
  ): Promise<SourceFile[]> {
    const roots = [
      ...this.config.sourceDirs.map((dir) => [dir, 'source'] as const),
      ...this.config.testDirs.map((dir) => [dir, 'test'] as const),
    ];
    const result = await this.runner.run({
      cmd: ['node', '-e', READ_FILES_SCRIPT],
      workingDir: this.config.workingDir,
      env: { AGENTMESH_ROOTS: JSON.stringify(roots) },
      maxOutputBytes: 4 * 1024 * 1024,
      labels: { 'agentmesh.phase': 'inspect' },
      ...(onLifecycle && { onLifecycle: (event) => onLifecycle('inspect', event) }),
    });
    if (result.exitCode !== 0) {
      throw new Error(`Failed to read sandbox sources (exit ${result.exitCode}): ${result.stderr}`);
    }
    return JSON.parse(result.stdout) as SourceFile[];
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

  /** A distinct command means a wider suite; otherwise the target run is the suite. */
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
  ) {
    return this.runner.run({
      cmd: ['sh', '-c', VERIFY_SCRIPT],
      workingDir: this.config.workingDir,
      env: {
        AGENTMESH_PATCH_B64: Buffer.from(diff, 'utf8').toString('base64'),
        AGENTMESH_TEST_COMMAND: command,
        AGENTMESH_TYPECHECK_COMMAND: phase === 'verify' ? this.config.typecheckCommand : '',
        CI: 'true',
        NO_COLOR: '1',
        NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      },
      labels: { 'agentmesh.phase': phase },
      ...(onLog && { onLog }),
      ...(onLifecycle && { onLifecycle: (event) => onLifecycle(phase, event) }),
    });
  }
}
