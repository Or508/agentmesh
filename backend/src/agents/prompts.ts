import {
  ContextRenderer,
  DYNAMIC_ZONE_HEADING,
  REPOSITORY_ZONE_HEADING,
  type AssembledPrompt,
  type AttemptView,
} from '../context/renderer.js';
import type { HealingFeedback, HealingFeedbackEntry } from '../domain/healing/types.js';
import type { IncidentPayload } from '../domain/incident.js';
import { renderModuleGraph } from '../patching/imports.js';
import type { SourceFile } from '../sandbox/incidentSandbox.js';
import type { PatchAttempt, RootCauseReport } from './types.js';
import { formatVerificationFeedback } from './verificationFeedback.js';
import type { VisionInsight } from './vision.js';

const contextRenderer = new ContextRenderer();

export const ROOT_CAUSE_SYSTEM_PROMPT = `You are a senior software engineer performing root-cause analysis of a failing test suite.
You are given the incident report, an optional visual defect from a screenshot, the real test output captured in an isolated sandbox, the project files, and a local module graph.
When a visual defect is included, treat its visible text and suspected components as evidence for which source file owns the bug.
Reason across files when needed: a bug in one module may be caused by a callee, caller, or shared helper.
Identify the precise defect in the SOURCE code (tests are the specification and are assumed correct).

Respond with ONLY a JSON object of this exact shape:
{
  "summary": "one sentence describing the defect",
  "rootCause": "concise technical explanation citing the file, function and faulty logic",
  "suspectedFiles": ["relative/path.js"],
  "confidence": "low" | "medium" | "high"
}`;

export const PATCHER_SYSTEM_PROMPT = `You are a senior software engineer writing a minimal, production-quality bug fix.
Rules:
- Fix the root cause in SOURCE files only. Never modify, delete, or weaken tests.
- You MAY change multiple source files when the fix spans imports / shared helpers.
- Keep the change minimal: preserve existing style, exports, and unrelated behaviour.
- Return the COMPLETE new content of every file you change (not a diff, no placeholders or ellipses).
- Only use file paths that appear in the provided project files.
- When a visual defect is included, the change must address that visible failure as well as the failing tests.

Respond with ONLY a JSON object of this exact shape:
{
  "explanation": "what you changed and why it fixes the failing tests",
  "files": [{ "path": "relative/path.js", "content": "full new file content" }]
}`;

function renderIncident(payload: IncidentPayload): string {
  const tests = payload.failingTests.map(
    (test) => `- ${test.name}${test.error ? `: ${test.error}` : ''}`,
  );
  const logs = payload.logs
    ? contextRenderer.limit(payload.logs, contextRenderer.budget.maxIncidentLogTokens)
    : '';
  return [
    `Title: ${payload.title}`,
    tests.length ? `Reported failing tests:\n${tests.join('\n')}` : '',
    logs ? `Incident logs:\n${logs}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function renderVision(vision?: VisionInsight): string {
  if (!vision) return '';
  return [
    '## Visual defect (from the attached screenshot)',
    vision.defect,
    vision.texts.length ? `Visible text: ${vision.texts.join(' | ')}` : '',
    vision.keywords.length ? `Keywords: ${vision.keywords.join(', ')}` : '',
    vision.suspectedFiles.length
      ? `Components or files suggested by the UI: ${vision.suspectedFiles.join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function rootCausePrompt(
  payload: IncidentPayload,
  testOutput: string,
  files: SourceFile[],
  suspected: string[] = [],
  vision?: VisionInsight,
) {
  const hints = { suspected, mentions: testOutput };
  const ordered = contextRenderer.rank(files, hints);
  return [
    `## Incident\n${renderIncident(payload)}`,
    renderVision(vision),
    `## Sandbox test output\n\`\`\`\n${contextRenderer.limit(testOutput, contextRenderer.budget.maxLatestFailureTokens)}\n\`\`\``,
    `## Local module graph\n${renderModuleGraph(ordered)}`,
    `## Project files (suspected files and their importers/callees first)\n${contextRenderer.renderSources(ordered, { ...hints, alreadyRanked: true })}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function assemblePatcherPrompt(
  payload: IncidentPayload,
  testOutput: string,
  files: SourceFile[],
  rootCause: RootCauseReport,
  previousAttempts: PatchAttempt[],
  vision?: VisionInsight,
  feedbackHistory?: readonly HealingFeedbackEntry[],
  latestFeedback?: HealingFeedback,
): AssembledPrompt {
  const mentions = [testOutput, latestFeedback?.stdout, latestFeedback?.stderr]
    .filter(Boolean)
    .join('\n');
  const hints = { suspected: rootCause.suspectedFiles, mentions };
  const ordered = contextRenderer.rank(files, hints);
  const history = contextRenderer.renderAttemptHistory(
    attemptViews(previousAttempts, feedbackHistory, latestFeedback),
  );
  const sources = contextRenderer.renderSources(ordered, { ...hints, alreadyRanked: true });
  const repository = [
    REPOSITORY_ZONE_HEADING,
    `## Incident\n${renderIncident(payload)}`,
    renderVision(vision),
    `## Root cause analysis\n${rootCause.rootCause}\nSuspected files: ${rootCause.suspectedFiles.join(', ') || 'n/a'}`,
    `## Local module graph\n${renderModuleGraph(ordered)}`,
    `## Project files (current, unpatched; neighbourhood of suspected files first)\n${sources}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const attempt = previousAttempts.length + 1;
  const dynamic = [
    DYNAMIC_ZONE_HEADING,
    `Attempt: ${attempt}`,
    `## Sandbox test output (before fix)\n\`\`\`\n${contextRenderer.limit(testOutput, contextRenderer.budget.maxLatestFailureTokens)}\n\`\`\``,
    history ? `## Previous attempts (do not repeat them; address why they failed)\n${history}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return contextRenderer.assemble({
    staticPrefix: PATCHER_SYSTEM_PROMPT,
    repository,
    dynamic,
  });
}

export function patcherPrompt(
  payload: IncidentPayload,
  testOutput: string,
  files: SourceFile[],
  rootCause: RootCauseReport,
  previousAttempts: PatchAttempt[],
  vision?: VisionInsight,
  feedbackHistory?: readonly HealingFeedbackEntry[],
  latestFeedback?: HealingFeedback,
) {
  return assemblePatcherPrompt(
    payload,
    testOutput,
    files,
    rootCause,
    previousAttempts,
    vision,
    feedbackHistory,
    latestFeedback,
  ).user;
}

function attemptViews(
  previousAttempts: readonly PatchAttempt[],
  feedbackHistory?: readonly HealingFeedbackEntry[],
  latestFeedback?: HealingFeedback,
): AttemptView[] {
  if (feedbackHistory && feedbackHistory.length > 0) {
    return feedbackHistory.map((entry, index) => ({
      attempt: entry.attempt,
      files: entry.files,
      summary: entry.summary,
      ...(index === feedbackHistory.length - 1
        ? {
            detail: latestFeedback
              ? contextRenderer.renderLatestFailure({
                  stdout: latestFeedback.stdout,
                  stderr: latestFeedback.stderr,
                  summary: latestFeedback.summary,
                  assertions: latestFeedback.assertions,
                  typecheckErrors: latestFeedback.typecheckErrors,
                })
              : entry.summary,
          }
        : {}),
    }));
  }

  return previousAttempts.map((attempt, index) => ({
    attempt: attempt.attempt,
    files: attempt.files,
    summary:
      attempt.verification?.feedback?.summary ??
      attempt.verification?.reason ??
      attempt.rejection ??
      'verification failed',
    ...(index === previousAttempts.length - 1 ? { detail: latestAttemptDetail(attempt) } : {}),
  }));
}

function latestAttemptDetail(attempt: PatchAttempt): string {
  if (attempt.verification?.feedback) {
    return formatVerificationFeedback(attempt.verification.feedback);
  }
  if (attempt.rejection) return attempt.rejection;
  if (attempt.verification?.reason) return attempt.verification.reason;
  return attempt.verification?.output ?? '';
}
