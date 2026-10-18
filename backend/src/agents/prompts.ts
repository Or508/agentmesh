import type { IncidentPayload } from '../domain/incident.js';
import { normalizeNewlines, tail } from '../lib/text.js';
import { prioritizeFiles, renderModuleGraph } from '../patching/imports.js';
import type { SourceFile } from '../sandbox/sandboxWorkspace.js';
import type { PatchAttempt, RootCauseReport } from './types.js';
import { formatVerificationFeedback } from './verificationFeedback.js';
import type { VisionInsight } from './vision.js';

const MAX_TEST_OUTPUT_CHARS = 12_000;
const MAX_INCIDENT_LOG_CHARS = 6_000;
const MAX_ATTEMPT_OUTPUT_CHARS = 4_000;
const MAX_SOURCE_CHARS = 100_000;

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

function renderFiles(files: SourceFile[]): string {
  let budget = MAX_SOURCE_CHARS;
  const blocks: string[] = [];
  for (const file of files) {
    const content = normalizeNewlines(file.content);
    if (content.length > budget) {
      blocks.push(`### ${file.path} (${file.kind}) — omitted, context budget exhausted`);
      continue;
    }
    budget -= content.length;
    blocks.push(`### ${file.path} (${file.kind})\n\`\`\`\n${content}\n\`\`\``);
  }
  return blocks.join('\n\n');
}

function renderIncident(payload: IncidentPayload): string {
  const tests = payload.failingTests.map(
    (test) => `- ${test.name}${test.error ? `: ${test.error}` : ''}`,
  );
  return [
    `Title: ${payload.title}`,
    tests.length ? `Reported failing tests:\n${tests.join('\n')}` : '',
    payload.logs ? `Incident logs:\n${tail(payload.logs, MAX_INCIDENT_LOG_CHARS)}` : '',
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
  const ordered = prioritizeFiles(files, suspected);
  return [
    `## Incident\n${renderIncident(payload)}`,
    renderVision(vision),
    `## Sandbox test output\n\`\`\`\n${tail(testOutput, MAX_TEST_OUTPUT_CHARS)}\n\`\`\``,
    `## Local module graph\n${renderModuleGraph(ordered)}`,
    `## Project files (suspected files and their importers/callees first)\n${renderFiles(ordered)}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function patcherPrompt(
  payload: IncidentPayload,
  testOutput: string,
  files: SourceFile[],
  rootCause: RootCauseReport,
  previousAttempts: PatchAttempt[],
  vision?: VisionInsight,
) {
  const history = previousAttempts.map((attempt) => {
    const feedback =
      attempt.rejection ??
      (attempt.verification?.feedback
        ? formatVerificationFeedback(attempt.verification.feedback)
        : (attempt.verification?.reason ??
          tail(attempt.verification?.output ?? '', MAX_ATTEMPT_OUTPUT_CHARS)));
    return [
      `### Attempt ${attempt.attempt} — FAILED`,
      attempt.diff ? `Diff:\n\`\`\`diff\n${attempt.diff}\n\`\`\`` : '',
      `Result:\n\`\`\`\n${feedback}\n\`\`\``,
    ]
      .filter(Boolean)
      .join('\n');
  });

  return [
    `## Incident\n${renderIncident(payload)}`,
    renderVision(vision),
    `## Root cause analysis\n${rootCause.rootCause}\nSuspected files: ${rootCause.suspectedFiles.join(', ') || 'n/a'}`,
    `## Sandbox test output (before fix)\n\`\`\`\n${tail(testOutput, MAX_TEST_OUTPUT_CHARS)}\n\`\`\``,
    history.length
      ? `## Previous attempts (do not repeat them; address why they failed)\n${history.join('\n\n')}`
      : '',
    `## Local module graph\n${renderModuleGraph(files)}`,
    `## Project files (current, unpatched; neighbourhood of suspected files first)\n${renderFiles(prioritizeFiles(files, rootCause.suspectedFiles))}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}
