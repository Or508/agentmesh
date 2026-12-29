import { metricsRegistry } from './registry.js';

/** Process metrics scraped from `GET /metrics`. */
export const incidentDuration = metricsRegistry.histogram(
  'agentmesh_incident_duration_seconds',
  'Wall time from the first healing transition to a terminal phase',
);

export const healingTransitions = metricsRegistry.counter(
  'agentmesh_healing_loop_transitions_total',
  'Healing loop transitions',
);

export const sandboxDuration = metricsRegistry.histogram(
  'agentmesh_sandbox_execution_duration_seconds',
  'Sandbox command duration',
);

export const llmTokens = metricsRegistry.counter(
  'agentmesh_llm_token_usage_total',
  'Estimated model tokens',
);

export const llmCacheHits = metricsRegistry.counter(
  'agentmesh_llm_cache_hits_total',
  'Logical model steps served from the response cache',
);

export const astRejections = metricsRegistry.counter(
  'agentmesh_ast_rejections_total',
  'Patches rejected by the syntax filter',
);

export const contextPrunedTokens = metricsRegistry.counter(
  'agentmesh_context_pruned_tokens_saved_total',
  'Estimated tokens removed by AST skeleton pruning',
);

export const prDeliveries = metricsRegistry.counter(
  'agentmesh_pr_deliveries_total',
  'Pull request publication outcomes',
);

export const patchFuzzyAdjustments = metricsRegistry.counter(
  'agentmesh_patch_fuzzy_adjustments_total',
  'Unified diffs recovered by whitespace normalization or hunk sliding',
);

export const targetedTestRuns = metricsRegistry.counter(
  'agentmesh_targeted_test_runs_total',
  'Tier-1 test runs selected by impact analysis',
);

export const testTimeSaved = metricsRegistry.counter(
  'agentmesh_test_time_saved_seconds_total',
  'Full-suite seconds avoided when targeted tests fail before the regression gate',
);

export const sandboxPoolIdle = metricsRegistry.gauge(
  'agentmesh_sandbox_pool_idle_count',
  'Warm sandbox instances waiting to be leased',
);

export const sandboxPoolActive = metricsRegistry.gauge(
  'agentmesh_sandbox_pool_active_count',
  'Sandbox instances currently leased to a job',
);

export const sandboxPoolRecycleDuration = metricsRegistry.histogram(
  'agentmesh_sandbox_pool_recycle_duration_seconds',
  'Time to reset a dirty sandbox workspace and return it to the pool',
);

export const sandboxPoolAcquisitions = metricsRegistry.counter(
  'agentmesh_sandbox_pool_acquisitions_total',
  'Sandbox pool acquisitions',
);

export function renderMetrics(): string {
  return metricsRegistry.render();
}

export function resetMetrics(): void {
  metricsRegistry.reset();
}
