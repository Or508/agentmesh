import { createHealingCursor, type HealingCursor } from './types.js';

/** Infrastructure faults absorbed before the loop fails. The next fault is terminal. */
export const HEALING_INFRA_RETRIES = 2;

/**
 * Cursor persistence. `attachment` is caller state that must survive a crash
 * (pipeline scratch or the repair workspace) and is stored with the cursor.
 */
export interface HealingCursorStore {
  save(id: string, cursor: HealingCursor, attachment?: string): Promise<void>;
  load(id: string): Promise<HealingCursor | null>;
  loadAttachment(id: string): Promise<string | null>;
  clear(id: string): Promise<void>;
}

export function freshHealingCursor(
  maxPatchAttempts: number,
  maxModelCalls = maxPatchAttempts,
): HealingCursor {
  return createHealingCursor({
    maxPatchAttempts,
    maxModelCalls,
    maxInfraRetries: HEALING_INFRA_RETRIES,
  });
}

/** Process-local store used when a caller does not supply Redis. */
export class MemoryHealingCursorStore implements HealingCursorStore {
  private readonly cursors = new Map<string, HealingCursor>();
  private readonly attachments = new Map<string, string>();

  async save(id: string, cursor: HealingCursor, attachment?: string): Promise<void> {
    this.cursors.set(id, structuredClone(cursor));
    if (attachment === undefined) this.attachments.delete(id);
    else this.attachments.set(id, attachment);
  }

  async load(id: string): Promise<HealingCursor | null> {
    const cursor = this.cursors.get(id);
    return cursor ? structuredClone(cursor) : null;
  }

  async loadAttachment(id: string): Promise<string | null> {
    return this.attachments.get(id) ?? null;
  }

  async clear(id: string): Promise<void> {
    this.cursors.delete(id);
    this.attachments.delete(id);
  }
}
