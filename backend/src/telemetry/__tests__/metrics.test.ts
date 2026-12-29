import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import express from 'express';
import type { Services } from '../../services.js';
import { createApp } from '../../http/app.js';
import { completeStructured } from '../../llm/structured.js';
import type { LlmClient } from '../../llm/types.js';
import { AuditLogService, MemoryAuditStore, metadataHash } from '../../audit/service.js';
import { renderMetrics } from '../metrics/instruments.js';
import { metricsRouter } from '../routes.js';
import {
  bindAuditLog,
  recordAstRejection,
  recordHealingTransition,
  recordLlmTokens,
  recordPrDelivery,
  recordSandboxExecution,
  resetTelemetry,
} from '../record.js';

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  resetTelemetry();
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('prometheus metrics', () => {
  it('exposes the control-plane families and counts healing transitions', async () => {
    const audit = new AuditLogService(new MemoryAuditStore(), {
      maxLen: 100,
      retentionMs: 60_000,
    });
    bindAuditLog(audit);

    await recordHealingTransition({
      tenantId: 'acme',
      incidentId: 'inc-1',
      fromPhase: 'idle',
      toPhase: 'baseline',
      action: 'start',
      now: 1_000,
    });
    await recordHealingTransition({
      tenantId: 'acme',
      incidentId: 'inc-1',
      fromPhase: 'verifying',
      toPhase: 'resolved',
      action: 'tests_passed',
      now: 2_500,
    });
    await recordSandboxExecution({
      backend: 'docker',
      exitCode: 0,
      durationMs: 250,
      tenantId: 'acme',
      incidentId: 'inc-1',
    });
    await recordSandboxExecution({
      backend: 'cloud',
      exitCode: 1,
      durationMs: 500,
      tenantId: 'acme',
      incidentId: 'inc-1',
    });
    recordLlmTokens({
      tenantId: 'acme',
      model: 'gpt-test',
      promptTokens: 4,
      completionTokens: 2,
    });
    await recordAstRejection({
      tenantId: 'acme',
      incidentId: 'inc-1',
      files: ['src/app.ts', 'src/app.js'],
    });
    await recordPrDelivery({ tenantId: 'acme', incidentId: 'inc-1', status: 'opened' });
    await recordPrDelivery({
      tenantId: 'acme',
      incidentId: 'inc-1',
      status: 'skipped',
      reason: 'repo_not_allowlisted',
    });

    const body = renderMetrics();
    expect(body).toContain('# TYPE agentmesh_incident_duration_seconds histogram');
    expect(body).toContain('# TYPE agentmesh_healing_loop_transitions_total counter');
    expect(body).toContain('# TYPE agentmesh_sandbox_execution_duration_seconds histogram');
    expect(body).toContain('# TYPE agentmesh_llm_token_usage_total counter');
    expect(body).toContain('# TYPE agentmesh_ast_rejections_total counter');
    expect(body).toContain('# TYPE agentmesh_pr_deliveries_total counter');
    expect(body).toContain('# TYPE agentmesh_sandbox_pool_idle_count gauge');
    expect(body).toContain('# TYPE agentmesh_sandbox_pool_active_count gauge');
    expect(body).toContain('# TYPE agentmesh_sandbox_pool_recycle_duration_seconds histogram');
    expect(body).toContain('# TYPE agentmesh_sandbox_pool_acquisitions_total counter');
    expect(body).toContain(
      'agentmesh_healing_loop_transitions_total{action="start",fromPhase="idle",toPhase="baseline"} 1',
    );
    expect(body).toContain(
      'agentmesh_healing_loop_transitions_total{action="tests_passed",fromPhase="verifying",toPhase="resolved"} 1',
    );
    expect(body).toContain(
      'agentmesh_incident_duration_seconds_bucket{le="1",status="resolved",tenantId="acme"} 0',
    );
    expect(body).toContain(
      'agentmesh_incident_duration_seconds_bucket{le="2.5",status="resolved",tenantId="acme"} 1',
    );
    expect(body).toContain(
      'agentmesh_incident_duration_seconds_sum{status="resolved",tenantId="acme"} 1.5',
    );
    expect(body).toContain(
      'agentmesh_sandbox_execution_duration_seconds_count{backend="docker",exitCode="0"} 1',
    );
    expect(body).toContain(
      'agentmesh_sandbox_execution_duration_seconds_count{backend="cloud",exitCode="1"} 1',
    );
    expect(body).toContain(
      'agentmesh_llm_token_usage_total{model="gpt-test",tenantId="acme",type="prompt"} 4',
    );
    expect(body).toContain(
      'agentmesh_llm_token_usage_total{model="gpt-test",tenantId="acme",type="completion"} 2',
    );
    expect(body).toContain(
      'agentmesh_ast_rejections_total{language="typescript",tenantId="acme"} 1',
    );
    expect(body).toContain(
      'agentmesh_ast_rejections_total{language="javascript",tenantId="acme"} 1',
    );
    expect(body).toContain('agentmesh_pr_deliveries_total{status="opened",tenantId="acme"} 1');
    expect(body).toContain('agentmesh_pr_deliveries_total{status="skipped",tenantId="acme"} 1');

    const trail = await audit.query('acme', { incidentId: 'inc-1' });
    expect(trail.map((entry) => entry.action)).toEqual([
      'healing.transition',
      'healing.transition',
      'sandbox.executed',
      'sandbox.executed',
      'ast.rejected',
      'pr.opened',
      'pr.skipped',
    ]);
    expect(trail[0]).toMatchObject({
      tenantId: 'acme',
      incidentId: 'inc-1',
      actor: 'agent',
      metadataHash: metadataHash({
        fromPhase: 'idle',
        toPhase: 'baseline',
        action: 'start',
      }),
    });
  });

  it('serves GET /metrics as Prometheus text', async () => {
    await recordHealingTransition({
      tenantId: 'acme',
      incidentId: 'inc-2',
      fromPhase: 'idle',
      toPhase: 'baseline',
      action: 'start',
      now: 5_000,
    });
    const routed = express();
    routed.use(metricsRouter());
    const server = await listen(routed);
    const response = await fetch(`${server.url}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(response.headers.get('content-type')).toContain('version=0.0.4');
    const body = await response.text();
    expect(body).toContain(
      'agentmesh_healing_loop_transitions_total{action="start",fromPhase="idle",toPhase="baseline"} 1',
    );

    const app = await listen(createApp(stubServices()));
    const mounted = await fetch(`${app.url}/metrics`);
    expect(mounted.status).toBe(200);
    expect(await mounted.text()).toContain('agentmesh_healing_loop_transitions_total');
  });

  it('counts tokens from a structured model call', async () => {
    const llm: LlmClient = {
      provider: 'openai',
      model: 'gpt-test',
      async completeJson() {
        return '{"ok":true}';
      },
    };
    await completeStructured(llm, z.object({ ok: z.boolean() }), { system: 's', user: 'u' });
    const body = renderMetrics();
    expect(body).toContain(
      'agentmesh_llm_token_usage_total{model="gpt-test",tenantId="anonymous",type="prompt"} 1',
    );
    expect(body).toContain(
      'agentmesh_llm_token_usage_total{model="gpt-test",tenantId="anonymous",type="completion"} 3',
    );
  });
});

function stubServices(): Services {
  return {
    incidentStore: {},
    incidentQueue: {},
    eventBus: { publish: async () => undefined },
    executor: {
      async ping() {
        return true;
      },
    },
  } as unknown as Services;
}

async function listen(app: express.Express) {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  closers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  return { url: `http://127.0.0.1:${address.port}` };
}
