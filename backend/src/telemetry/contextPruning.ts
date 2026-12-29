import { contextPrunedTokens } from './metrics/instruments.js';

/** Records how many estimated tokens the skeleton pruner removed from one prompt. */
export function recordPrunedTokens(saved: number): void {
  if (!Number.isFinite(saved) || saved <= 0) return;
  contextPrunedTokens.inc({}, saved);
}
