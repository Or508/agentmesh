import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { AuditLogService, MemoryAuditStore } from '../../../audit/service.js';
import {
  assembleRepairPrompt,
  REPAIR_SYSTEM_PROMPT,
  StructuredLlmRepairProvider,
} from '../../llm.provider.js';
import type { RepairContext } from '../../types.js';
import { assemblePatcherPrompt, PATCHER_SYSTEM_PROMPT } from '../../../agents/prompts.js';
import {
  DYNAMIC_ZONE_HEADING,
  REPOSITORY_ZONE_HEADING,
  ContextRenderer,
} from '../../../context/renderer.js';
import { incidentPayloadSchema } from '../../../domain/incident.js';
import {
  ANTHROPIC_PROMPT_CACHE_BETA,
  anthropicExtraHeaders,
  anthropicMessageBody,
  geminiGenerateBody,
  openaiChatBody,
} from '../../../llm/cacheControl.js';
import type { LlmClient, LlmRequest } from '../../../llm/types.js';
import { bindAuditLog, resetTelemetry } from '../../../telemetry/record.js';
import { renderMetrics } from '../../../telemetry/metrics/instruments.js';
import { LLMResponseCache } from '../llmResponseCache.js';

const FIXED = 'export function add(a, b) { return a + b; }\n';

const context: RepairContext = {
  command: 'node --test test/math.test.js',
  goal: 'add returns a sum',
  files: [
    {
      path: 'src/math.js',
      content: 'export function add(a, b) { return a - b; }\n',
      writable: true,
    },
    { path: 'test/math.test.js', content: 'test("add", () => {});\n', writable: false },
  ],
  failure: {
    exitCode: 1,
    stdout: '',
    stderr: 'AssertionError: -1 !== 5',
    output: 'AssertionError: -1 !== 5',
    durationMs: 20,
    timedOut: false,
    oomKilled: false,
  },
  history: [],
};

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
  maxRetriesPerRequest: 1,
  connectTimeout: 1_000,
  lazyConnect: true,
});
const prefix = `agentmesh:llm-cache:test:${randomUUID()}:`;
let cache: LLMResponseCache | undefined;

afterEach(() => {
  resetTelemetry();
});

afterAll(async () => {
  if (cache) {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length > 0) await redis.del(...keys);
  }
  redis.disconnect();
});

describe('prompt cache zones', () => {
  it('keeps the system prefix ahead of repository files and the failure suffix', () => {
    const assembled = new ContextRenderer().assemble({
      staticPrefix: 'SYSTEM RULES',
      repository: `${REPOSITORY_ZONE_HEADING}\n### src/a.js`,
      dynamic: `${DYNAMIC_ZONE_HEADING}\nAttempt: 2\nstderr: boom`,
    });

    expect(assembled.system).toBe('SYSTEM RULES');
    expect(assembled.system).not.toContain('stderr: boom');
    expect(assembled.user.indexOf(REPOSITORY_ZONE_HEADING)).toBeLessThan(
      assembled.user.indexOf(DYNAMIC_ZONE_HEADING),
    );
    expect(assembled.user.indexOf('### src/a.js')).toBeLessThan(
      assembled.user.indexOf('Attempt: 2'),
    );
    expect(assembled.staticPromptHash).toHaveLength(64);
    expect(assembled.failureSignature).not.toBe(assembled.repoContextHash);
  });

  it('orders a repair prompt as static rules, then files, then the latest failure', () => {
    const assembled = assembleRepairPrompt(context);

    expect(assembled.system).toBe(REPAIR_SYSTEM_PROMPT);
    expect(assembled.system).not.toContain('AssertionError');
    expect(assembled.user.indexOf(REPOSITORY_ZONE_HEADING)).toBeLessThan(
      assembled.user.indexOf('## Workspace'),
    );
    expect(assembled.user.indexOf('## Workspace')).toBeLessThan(
      assembled.user.indexOf(DYNAMIC_ZONE_HEADING),
    );
    expect(assembled.user.indexOf(DYNAMIC_ZONE_HEADING)).toBeLessThan(
      assembled.user.indexOf('AssertionError: -1 !== 5'),
    );
    expect(assembled.user).toContain('Attempt: 1');
  });

  it('orders a patcher prompt so the file graph stays in front of attempt feedback', () => {
    const assembled = assemblePatcherPrompt(
      incidentPayloadSchema.parse({ title: 'coupon' }),
      'baseline output',
      [{ path: 'src/pricing.js', content: 'export const price = 1;\n', kind: 'source' }],
      {
        summary: 's',
        rootCause: 'coupon math',
        suspectedFiles: ['src/pricing.js'],
        confidence: 'high',
      },
      [],
    );

    expect(assembled.system).toBe(PATCHER_SYSTEM_PROMPT);
    expect(assembled.user.indexOf('## Local module graph')).toBeLessThan(
      assembled.user.indexOf(DYNAMIC_ZONE_HEADING),
    );
    expect(assembled.user.indexOf('## Project files')).toBeLessThan(
      assembled.user.indexOf('## Sandbox test output'),
    );
    expect(assembled.user).toContain('Attempt: 1');
  });

  it('attaches provider cache breakpoints to the static prefix and the repository zone', () => {
    const request: LlmRequest = {
      system: 'rules',
      user: 'REPO\n\nDYN',
      cache: {
        staticPromptHash: 'a'.repeat(64),
        repoContextHash: 'b'.repeat(64),
        repository: 'REPO',
        dynamic: 'DYN',
      },
    };

    expect(openaiChatBody(request, 'gpt-test', 100)).toMatchObject({
      prompt_cache_key: 'a'.repeat(64),
      messages: [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'REPO\n\nDYN' },
      ],
    });
    expect(anthropicExtraHeaders(request)).toEqual({
      'anthropic-beta': ANTHROPIC_PROMPT_CACHE_BETA,
    });
    const anthropic = anthropicMessageBody(request, 'claude', 100);
    expect(anthropic.system).toEqual([
      { type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } },
    ]);
    expect(anthropic.messages[0]?.content).toEqual([
      { type: 'text', text: 'REPO', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'DYN' },
    ]);
    const gemini = geminiGenerateBody(request, 100);
    expect(gemini.systemInstruction.parts[0]?.text).toBe('rules');
    expect(gemini.contents[0]?.parts.map((part) => ('text' in part ? part.text : ''))).toEqual([
      'REPO',
      'DYN',
    ]);
  });
});

describe('LLMResponseCache', () => {
  it('serves an identical proposal without calling the provider, then refuses it after a sandbox failure', async () => {
    cache = await openCache();
    const audit = new AuditLogService(new MemoryAuditStore(), { maxLen: 20, retentionMs: 60_000 });
    bindAuditLog(audit);
    let calls = 0;
    const provider = new StructuredLlmRepairProvider(
      () =>
        ({
          provider: 'openai',
          model: 'gpt-test',
          async completeJson() {
            calls += 1;
            return JSON.stringify({
              reasoning: 'use addition',
              edits: [{ path: 'src/math.js', content: `token ghp_${'a'.repeat(20)}\n${FIXED}` }],
            });
          },
        }) satisfies LlmClient,
      cache,
    );

    const first = await provider.proposePatch(context);
    const second = await provider.proposePatch(context);

    expect(calls).toBe(1);
    expect(first.edits[0]?.content).toContain('ghp_');
    expect(second.reasoning).toBe(first.reasoning);
    expect(second.edits[0]?.content).toContain('[redacted]');
    expect(second.edits[0]?.content).not.toContain('ghp_');
    const body = renderMetrics();
    expect(body).toContain(
      'agentmesh_llm_cache_hits_total{model="gpt-test",tenantId="anonymous"} 1',
    );
    expect(body).toContain('type="cached"');
    const trail = await audit.query('anonymous');
    expect(trail.at(-1)).toMatchObject({
      action: 'llm.cache_hit',
      metadata: { cache_hit: true, model: 'gpt-test' },
    });

    await provider.invalidate(context);
    await provider.proposePatch(context);
    expect(calls).toBe(2);
  });
});

async function openCache(): Promise<LLMResponseCache> {
  if (redis.status === 'wait') await redis.connect();
  await redis.ping();
  return new LLMResponseCache(redis, 60, prefix);
}
