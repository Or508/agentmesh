import { z } from 'zod';
import {
  llmResponseCache,
  proposalFingerprint,
  readCachedProposal,
  writeCachedProposal,
  type LLMResponseCache,
} from './cache/llmResponseCache.js';
import {
  ContextRenderer,
  DYNAMIC_ZONE_HEADING,
  REPOSITORY_ZONE_HEADING,
  type AssembledPrompt,
} from '../context/renderer.js';
import { logger } from '../lib/logger.js';
import { beforeModelCall } from '../ratelimit/modelGate.js';
import { completeStructured } from '../llm/structured.js';
import { createLlmClient } from '../llm/providers.js';
import type { LlmClient } from '../llm/types.js';
import { estimateTokens, recordLlmCacheHit } from '../telemetry/record.js';
import type { LlmRepairProvider, PatchProposal, RepairContext } from './types.js';

const contextRenderer = new ContextRenderer();

const editSchema = z
  .object({
    path: z.string().min(1).max(240),
    content: z.string().max(1_048_576).optional(),
    unifiedDiff: z.string().min(1).max(1_048_576).optional(),
  })
  .superRefine((edit, ctx) => {
    const hasContent = edit.content !== undefined;
    const hasDiff = edit.unifiedDiff !== undefined;
    if (hasContent === hasDiff) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Each edit must include content or unifiedDiff, and not both',
      });
    }
  });

const proposalSchema = z.object({
  reasoning: z.string().min(1).max(4_000),
  edits: z.array(editSchema).min(1).max(20),
});

export const REPAIR_SYSTEM_PROMPT = `You are a senior software engineer repairing a failing program inside an isolated sandbox.
The test command has already been executed. Tests and other read-only files are the specification.

Rules:
- Change only files listed as writable. Never modify, delete, or weaken a read-only file.
- Keep the change minimal and preserve unrelated behaviour.
- Prefer "content" with the COMPLETE new file text. Use "unifiedDiff" only when a hunk is clearer.
- Do not invent paths. Do not wrap the JSON in markdown.

Respond with ONLY a JSON object of this exact shape:
{
  "reasoning": "why this change fixes the failure",
  "edits": [{ "path": "relative/file.js", "content": "full new file content" }]
}`;

/**
 * Structured-output repair provider. Delegates transport to the shared `LlmClient`
 * (OpenAI, Anthropic, or Gemini) and validates the file-edit payload locally.
 * The client is created on the first proposal so the API can boot without a key.
 */
export class StructuredLlmRepairProvider implements LlmRepairProvider {
  private client: LlmClient | undefined;

  constructor(
    private readonly getClient: () => LlmClient = () => createLlmClient(),
    private readonly cache?: LLMResponseCache,
  ) {}

  async proposePatch(context: RepairContext): Promise<PatchProposal> {
    const assembled = assembleRepairPrompt(context);
    const client = this.clientInstance();
    const fingerprint = proposalFingerprint(client.model, assembled);
    const cache = this.activeCache();
    if (cache) {
      const hit = await readCachedProposal<PatchProposal>(cache, fingerprint);
      if (hit) {
        await beforeModelCall();
        await recordLlmCacheHit({
          model: client.model,
          cachedTokens: estimateTokens(
            assembled.system.length + assembled.user.length + JSON.stringify(hit).length,
          ),
        });
        return normalizeProposal(hit);
      }
    }
    const proposal = normalizeProposal(
      await completeStructured(client, proposalSchema, {
        system: assembled.system,
        user: assembled.user,
        cache: cacheHints(assembled),
      }),
    );
    if (cache) await writeCachedProposal(cache, fingerprint, proposal, proposalDiff(proposal));
    return proposal;
  }

  /** Drop a proposal whose signature already failed the syntax filter or the sandbox. */
  async invalidate(context: RepairContext): Promise<void> {
    const cache = this.activeCache();
    if (!cache) return;
    try {
      const fingerprint = proposalFingerprint(
        this.clientInstance().model,
        assembleRepairPrompt(context),
      );
      await cache.invalidate(fingerprint);
    } catch (err) {
      logger.warn({ err }, 'Failed to invalidate a cached repair proposal');
    }
  }

  private activeCache(): LLMResponseCache | undefined {
    return this.cache ?? llmResponseCache();
  }

  private clientInstance(): LlmClient {
    this.client ??= this.getClient();
    return this.client;
  }
}

function cacheHints(assembled: AssembledPrompt) {
  return {
    staticPromptHash: assembled.staticPromptHash,
    repoContextHash: assembled.repoContextHash,
    repository: assembled.repository,
    dynamic: assembled.dynamic,
  };
}

function normalizeProposal(proposal: PatchProposal): PatchProposal {
  return {
    reasoning: proposal.reasoning,
    edits: proposal.edits.map((edit) =>
      edit.content !== undefined
        ? { path: edit.path, content: edit.content }
        : { path: edit.path, unifiedDiff: edit.unifiedDiff ?? '' },
    ),
  };
}

function proposalDiff(proposal: PatchProposal): string {
  return proposal.edits
    .map((edit) => edit.unifiedDiff ?? `--- ${edit.path}\n${edit.content ?? ''}`)
    .join('\n');
}

export function assembleRepairPrompt(context: RepairContext): AssembledPrompt {
  const writable = context.files.filter((file) => file.writable).map((file) => file.path);
  const frozen = context.files.filter((file) => !file.writable).map((file) => file.path);
  const attempt = Math.max(context.history.length, context.feedbackHistory?.length ?? 0) + 1;
  const repository = [
    REPOSITORY_ZONE_HEADING,
    context.goal ? `Goal: ${context.goal}` : '',
    `Test command: ${context.command}`,
    `Writable files: ${writable.length ? writable.join(', ') : '(none)'}`,
    `Read-only files: ${frozen.length ? frozen.join(', ') : '(none)'}`,
    renderFiles(context),
  ]
    .filter(Boolean)
    .join('\n\n');
  const dynamic = [
    DYNAMIC_ZONE_HEADING,
    `Attempt: ${attempt}`,
    renderFailure(context),
    renderHistory(context),
  ]
    .filter(Boolean)
    .join('\n\n');
  return contextRenderer.assemble({
    staticPrefix: REPAIR_SYSTEM_PROMPT,
    repository,
    dynamic,
  });
}

export function renderRepairPrompt(context: RepairContext): string {
  return assembleRepairPrompt(context).user;
}

function renderFailure(context: RepairContext): string {
  const { failure } = context;
  const body = contextRenderer.renderLatestFailure({
    stdout: failure.stdout,
    stderr: failure.stderr,
    exitCode: failure.exitCode,
    timedOut: failure.timedOut,
  });
  return ['## Latest sandbox result', `durationMs: ${failure.durationMs}`, body].join('\n');
}

function renderHistory(context: RepairContext): string {
  const covered = new Set((context.feedbackHistory ?? []).map((entry) => entry.attempt));
  const fromLogs = context.history
    .filter((entry) => !covered.has(entry.iteration))
    .map((entry) => ({
      attempt: entry.iteration,
      files: entry.changedFiles,
      summary:
        entry.error ??
        (entry.applied
          ? `exit ${entry.exitCode}${entry.timedOut ? ', timed out' : ''}`
          : 'proposal rejected'),
    }));
  const fromCursor = (context.feedbackHistory ?? []).map((entry) => ({
    attempt: entry.attempt,
    files: entry.files,
    summary: entry.summary,
  }));
  const body = contextRenderer.renderPriorAttempts(
    [...fromLogs, ...fromCursor].sort((a, b) => a.attempt - b.attempt),
  );
  return body ? `## Previous attempts\n${body}` : '';
}

function renderFiles(context: RepairContext): string {
  const hints = { mentions: `${context.failure.stdout}\n${context.failure.stderr}` };
  const ranked = contextRenderer.rank(
    context.files.map((file) => ({
      path: file.path,
      content: file.content,
      writable: file.writable,
    })),
    hints,
  );
  const body = contextRenderer.renderSources(ranked, { ...hints, alreadyRanked: true });
  return body ? `## Workspace\n${body}` : '## Workspace';
}
