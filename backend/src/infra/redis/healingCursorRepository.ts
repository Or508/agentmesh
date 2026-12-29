import type { ChainableCommander, Redis } from 'ioredis';
import type { HealingCursorStore } from '../../domain/healing/store.js';
import {
  HEALING_PHASES,
  type HealingAssertion,
  type HealingCursor,
  type HealingFeedback,
  type HealingFeedbackEntry,
  type HealingPhase,
} from '../../domain/healing/types.js';

/** Same retention as incident event history (`agentmesh:incident:<id>:events`). */
export const HEALING_CURSOR_TTL_SECONDS = 60 * 60 * 24 * 7;

const NUMBER_FIELDS = [
  'patchAttempts',
  'modelCalls',
  'infraFaults',
  'maxPatchAttempts',
  'maxModelCalls',
  'maxInfraRetries',
] as const;

type BudgetField = (typeof NUMBER_FIELDS)[number];

export class HealingCursorError extends Error {
  override readonly name = 'HealingCursorError';
}

export function healingCursorKey(id: string): string {
  return `agentmesh:cursor:${id}`;
}

/**
 * Persists a healing cursor as a Redis hash. `save` replaces the hash in one
 * transaction so a dropped `feedback`, `feedbackHistory`, or `rejection` cannot
 * linger from the previous write, then refreshes the 7-day TTL.
 */
export class HealingCursorRepository implements HealingCursorStore {
  constructor(private readonly redis: Redis) {}

  async save(id: string, cursor: HealingCursor, attachment?: string): Promise<void> {
    assertId(id);
    const key = healingCursorKey(id);
    const fields = toHash(cursor);
    if (attachment !== undefined) fields.attachment = attachment;
    const result = await this.redis
      .multi()
      .del(key)
      .hset(key, fields)
      .expire(key, HEALING_CURSOR_TTL_SECONDS)
      .exec();
    assertTransaction(result);
  }

  async load(id: string): Promise<HealingCursor | null> {
    const fields = await this.read(id);
    if (!fields) return null;
    return fromHash(id, fields);
  }

  async loadAttachment(id: string): Promise<string | null> {
    const fields = await this.read(id);
    if (!fields?.attachment) return null;
    return fields.attachment;
  }

  async clear(id: string): Promise<void> {
    assertId(id);
    await this.redis.del(healingCursorKey(id));
  }

  private async read(id: string): Promise<Record<string, string> | null> {
    assertId(id);
    const fields = await this.redis.hgetall(healingCursorKey(id));
    if (Object.keys(fields).length === 0) return null;
    return fields;
  }
}

function toHash(cursor: HealingCursor): Record<string, string> {
  const fields: Record<string, string> = { phase: cursor.phase };
  for (const name of NUMBER_FIELDS) fields[name] = String(cursor.budgets[name]);
  if (cursor.feedback) fields.feedback = JSON.stringify(cursor.feedback);
  if (cursor.feedbackHistory && cursor.feedbackHistory.length > 0) {
    fields.feedbackHistory = JSON.stringify(cursor.feedbackHistory);
  }
  if (cursor.rejection !== undefined) fields.rejection = cursor.rejection;
  if (cursor.reason !== undefined) fields.reason = cursor.reason;
  if (cursor.baseCommitSha !== undefined) fields.baseCommitSha = cursor.baseCommitSha;
  return fields;
}

function fromHash(id: string, fields: Record<string, string>): HealingCursor {
  const phase = fields.phase;
  if (!phase || !isPhase(phase)) throw unreadable(id);
  const budgets = {} as HealingCursor['budgets'];
  for (const name of NUMBER_FIELDS) budgets[name] = readCount(id, fields, name);

  const cursor: HealingCursor = { phase, budgets };
  if (fields.feedback !== undefined) cursor.feedback = readFeedback(id, fields.feedback);
  if (fields.feedbackHistory !== undefined) {
    const history = readHistory(id, fields.feedbackHistory);
    if (history.length > 0) cursor.feedbackHistory = history;
  }
  if (fields.rejection !== undefined) cursor.rejection = fields.rejection;
  if (fields.reason !== undefined) cursor.reason = fields.reason;
  if (fields.baseCommitSha !== undefined) cursor.baseCommitSha = fields.baseCommitSha;
  return cursor;
}

function readCount(id: string, fields: Record<string, string>, name: BudgetField): number {
  const raw = fields[name];
  if (raw === undefined || !/^-?\d+$/.test(raw)) throw unreadable(id);
  return Number(raw);
}

function readFeedback(id: string, raw: string): HealingFeedback {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unreadable(id);
  }
  if (!isFeedback(parsed)) throw unreadable(id);
  return {
    summary: parsed.summary,
    stdout: parsed.stdout,
    stderr: parsed.stderr,
    assertions: parsed.assertions.map(cleanAssertion),
    typecheckErrors: [...parsed.typecheckErrors],
  };
}

function readHistory(id: string, raw: string): HealingFeedbackEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unreadable(id);
  }
  if (!Array.isArray(parsed) || !parsed.every(isHistoryEntry)) throw unreadable(id);
  return parsed.map(cleanHistoryEntry);
}

function cleanHistoryEntry(entry: HealingFeedbackEntry): HealingFeedbackEntry {
  return {
    attempt: entry.attempt,
    summary: entry.summary,
    files: [...entry.files],
    assertions: entry.assertions.map(cleanAssertion),
    typecheckErrors: [...entry.typecheckErrors],
  };
}

function isHistoryEntry(value: unknown): value is HealingFeedbackEntry {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.attempt === 'number' &&
    Number.isInteger(record.attempt) &&
    typeof record.summary === 'string' &&
    Array.isArray(record.files) &&
    record.files.every((file) => typeof file === 'string') &&
    Array.isArray(record.assertions) &&
    record.assertions.every(isAssertion) &&
    Array.isArray(record.typecheckErrors) &&
    record.typecheckErrors.every((line) => typeof line === 'string')
  );
}

function cleanAssertion(assertion: HealingAssertion): HealingAssertion {
  return {
    ...(assertion.name !== undefined ? { name: assertion.name } : {}),
    ...(assertion.message !== undefined ? { message: assertion.message } : {}),
    ...(assertion.expected !== undefined ? { expected: assertion.expected } : {}),
    ...(assertion.actual !== undefined ? { actual: assertion.actual } : {}),
  };
}

function isFeedback(value: unknown): value is HealingFeedback {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.summary === 'string' &&
    typeof record.stdout === 'string' &&
    typeof record.stderr === 'string' &&
    Array.isArray(record.assertions) &&
    record.assertions.every(isAssertion) &&
    Array.isArray(record.typecheckErrors) &&
    record.typecheckErrors.every((line) => typeof line === 'string')
  );
}

function isAssertion(value: unknown): value is HealingAssertion {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (['name', 'message', 'expected', 'actual'] as const).every(
    (key) => record[key] === undefined || typeof record[key] === 'string',
  );
}

function isPhase(value: string): value is HealingPhase {
  return (HEALING_PHASES as readonly string[]).includes(value);
}

function assertId(id: string): void {
  if (id.trim() === '') throw new HealingCursorError('Healing cursor id is empty');
}

function assertTransaction(result: Awaited<ReturnType<ChainableCommander['exec']>>): void {
  if (!result) throw new HealingCursorError('Healing cursor save was discarded');
  for (const entry of result) {
    const error = entry?.[0];
    if (error) throw error instanceof Error ? error : new HealingCursorError(String(error));
  }
}

function unreadable(id: string): HealingCursorError {
  return new HealingCursorError(`Healing cursor ${healingCursorKey(id)} is unreadable`);
}
