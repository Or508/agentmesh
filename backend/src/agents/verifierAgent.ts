import { env } from '../config/env.js';
import {
  TARGETED_TEST_TIMEOUT_MS,
  targetedTestCommand,
} from '../context/impact/TestImpactMapper.js';
import type { SandboxPhase } from '../domain/events.js';
import type { PatchedTestRunResult } from '../sandbox/incidentSandbox.js';
import type { IncidentSandbox } from '../sandbox/incidentSandbox.js';
import { recordTargetedTestRun, tenantFromPayload } from '../telemetry/record.js';
import { sandboxEvent, type SandboxLifecycle } from './sandboxEvents.js';
import type { Agent, AgentContext, VerificationReport } from './types.js';
import { extractVerificationFeedback } from './verificationFeedback.js';

/**
 * Applies the latest patch and verifies it.
 * Tier 1 runs the impact-selected specs. A failure returns immediately.
 * Tier 2, the full suite plus any distinct regression command, runs only after tier 1 passes.
 * When impact mapping cannot name a spec, tier 1 is skipped and the full suite is the only run.
 */
export function createVerifierAgent(workspace: IncidentSandbox): Agent {
  return {
    role: 'verifier',
    status: 'verifying',
    async run(context) {
      const { state, emit, emitNonBlocking, payload } = context;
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
        const plan = state.verificationPlan ?? {
          fallback: true,
          tests: [],
        };
        const targeted = plan.fallback ? [] : plan.tests;
        const callbacks = sandboxCallbacks(emitNonBlocking, attempt.attempt);
        let result: PatchedTestRunResult;
        let targetedMs = 0;
        if (targeted.length > 0) {
          const tier1 = await workspace.applyPatchAndRunCommand(
            attempt.diff,
            targetedTestCommand(workspace.testCommand, targeted),
            callbacks.onLog,
            callbacks.onLifecycle,
            { timeoutMs: TARGETED_TEST_TIMEOUT_MS },
          );
          recordTargetedTestRun({
            tenantId: tenantFromPayload(payload),
            passed: tier1.passed,
            savedSeconds: tier1.passed ? 0 : savedSeconds(tier1.durationMs),
          });
          if (!tier1.passed) {
            result = tier1;
          } else {
            await emit({
              type: 'test:targeted_passed',
              attempt: attempt.attempt,
              files: [...targeted],
              durationMs: tier1.durationMs,
            });
            targetedMs = tier1.durationMs;
            result = await workspace.applyPatchAndRunTests(
              attempt.diff,
              callbacks.onLog,
              callbacks.onLifecycle,
            );
          }
        } else {
          result = await workspace.applyPatchAndRunTests(
            attempt.diff,
            callbacks.onLog,
            callbacks.onLifecycle,
          );
        }
        report = reportFrom(result);
        if (targetedMs > 0) report.durationMs += targetedMs;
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

function savedSeconds(durationMs: number): number {
  return Math.max(0, env.SANDBOX_TIMEOUT_MS - durationMs) / 1000;
}

function sandboxCallbacks(emitNonBlocking: AgentContext['emitNonBlocking'], attempt: number) {
  return {
    onLog: (stream: 'stdout' | 'stderr', line: string, containerId: string) =>
      emitNonBlocking({
        type: 'sandbox.log' as const,
        phase: 'verify' as const,
        attempt,
        containerId,
        stream,
        line,
      }),
    onLifecycle: (phase: SandboxPhase, event: SandboxLifecycle) =>
      emitNonBlocking(sandboxEvent(phase, event, attempt)),
  };
}

function reportFrom(result: PatchedTestRunResult): VerificationReport {
  const feedback = extractVerificationFeedback({
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
  });
  return {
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
