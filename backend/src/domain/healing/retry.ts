import { HealingInfrastructureError } from '../../lib/errors.js';
import type { HealingCursor, HealingSignal } from './types.js';

/**
 * Cursor a BullMQ retry should resume from after the infrastructure budget is spent.
 * The failed phase is not stored: the next attempt starts at the last open phase
 * with a fresh infrastructure budget. Patch and model counters stay as they were.
 */
export function cursorForInfrastructureRetry(
  previous: HealingCursor,
  reason: string | undefined,
): HealingCursor {
  return {
    phase: previous.phase,
    budgets: { ...previous.budgets, infraFaults: 0 },
    ...(previous.feedback ? { feedback: structuredClone(previous.feedback) } : {}),
    ...(previous.feedbackHistory
      ? { feedbackHistory: structuredClone(previous.feedbackHistory) }
      : {}),
    ...(previous.rejection !== undefined ? { rejection: previous.rejection } : {}),
    ...(previous.diff !== undefined ? { diff: previous.diff } : {}),
    ...(reason ? { reason } : {}),
    ...(previous.baseCommitSha !== undefined ? { baseCommitSha: previous.baseCommitSha } : {}),
  };
}

/**
 * Persist a normal step, or rewind and throw when infrastructure retries are spent.
 * Resolved and exhausted cursors are persisted and returned so the BullMQ job completes.
 */
export async function settleHealingStep(
  previous: HealingCursor,
  signal: HealingSignal,
  cursor: HealingCursor,
  persist: (cursor: HealingCursor) => Promise<void>,
  onInfrastructureFailure?: (reason: string) => Promise<void>,
): Promise<HealingCursor> {
  if (signal.type === 'infra_fault' && cursor.phase === 'failed') {
    const reason = cursor.reason ?? 'Infrastructure retry budget exhausted';
    await persist(cursorForInfrastructureRetry(previous, reason));
    if (onInfrastructureFailure) await onInfrastructureFailure(reason);
    throw new HealingInfrastructureError(reason);
  }
  await persist(cursor);
  return cursor;
}
