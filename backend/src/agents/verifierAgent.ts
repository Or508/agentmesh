import type { SandboxWorkspace } from '../sandbox/sandboxWorkspace.js';
import { sandboxEvent } from './sandboxEvents.js';
import type { Agent, VerificationReport } from './types.js';
import { extractVerificationFeedback } from './verificationFeedback.js';

/** Applies the latest patch inside a fresh sandbox and re-runs the full test suite. */
export function createVerifierAgent(workspace: SandboxWorkspace): Agent {
  return {
    role: 'verifier',
    status: 'verifying',
    async run({ state, emit, emitNonBlocking }) {
      const attempt = state.attempts.at(-1);
      if (!attempt) throw new Error('Verification requires a patch attempt');

      let report: VerificationReport;
      if (attempt.rejection) {
        report = {
          passed: false,
          applied: false,
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          output: '',
          reason: attempt.rejection,
        };
      } else {
        const result = await workspace.applyPatchAndRunTests(
          attempt.diff,
          (stream, line, containerId) =>
            emitNonBlocking({
              type: 'sandbox.log',
              phase: 'verify',
              attempt: attempt.attempt,
              containerId,
              stream,
              line,
            }),
          (phase, event) => emitNonBlocking(sandboxEvent(phase, event, attempt.attempt)),
        );
        const feedback = extractVerificationFeedback({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
        });
        report = {
          passed: result.passed,
          applied: result.applied,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          output: result.output,
          stdout: result.stdout,
          stderr: result.stderr,
          ...(!result.passed && { feedback }),
          ...(!result.applied && { reason: `git apply failed:\n${result.output}` }),
          ...(result.timedOut && { reason: 'Test suite timed out' }),
          ...(result.applied &&
            !result.passed &&
            !result.timedOut && {
              reason:
                result.regression && !result.regression.passed
                  ? `Target tests passed; regression suite failed. ${feedback.summary}`
                  : feedback.summary,
            }),
        };
      }
      attempt.verification = report;

      await emit({
        type: 'patch.verification',
        attempt: attempt.attempt,
        passed: report.passed,
        applied: report.applied,
        exitCode: report.exitCode,
        timedOut: report.timedOut,
        durationMs: report.durationMs,
        ...(report.reason && { reason: report.reason.slice(0, 2_000) }),
      });

      if (report.passed)
        return {
          summary: `Target and regression checks passed with the patch applied (${report.durationMs} ms)`,
        };
      if (!report.applied) return { summary: report.reason ?? 'Patch could not be applied' };
      return { summary: `Tests still failing with the patch applied (exit ${report.exitCode})` };
    },
  };
}
