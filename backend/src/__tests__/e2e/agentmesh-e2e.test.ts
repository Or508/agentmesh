import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentMeshEvent } from '../../events/envelope.js';
import { FIXTURES, type BenchmarkFixture } from './fixtures/index.js';
import { bootBenchmark, type BenchmarkHarness, type BenchmarkRun } from './harness.js';

describe('synthetic incident benchmark', () => {
  let harness: BenchmarkHarness;

  beforeAll(async () => {
    harness = await bootBenchmark();
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('runs the three fixtures in order through the API, worker, and mock sandbox', async () => {
    const runs: BenchmarkRun[] = [];
    for (const fixture of FIXTURES) {
      const run = await harness.dispatch(fixture);
      assertFixture(fixture, run);
      runs.push(run);
    }

    const types = new Set(runs.flatMap((run) => run.events.map((event) => event.type)));
    expect(types.has('loop:transition')).toBe(true);
    expect(types.has('sandbox:log')).toBe(true);
    expect(types.has('pr:opened') || types.has('pr:skipped')).toBe(true);
    expect(await harness.deadLetters()).toBe(0);
  });
});

function assertFixture(fixture: BenchmarkFixture, run: BenchmarkRun): void {
  expect(run.jobState, fixture.id).toBe('completed');
  expect(run.phase, fixture.id).toBe(fixture.expect.phase);
  expect(run.incident.status, fixture.id).toBe(fixture.expect.status);
  expect(run.cursor.phase, fixture.id).toBe(fixture.expect.phase);
  expect(run.cursor.budgets.patchAttempts, fixture.id).toBe(fixture.expect.patchAttempts);
  expect(run.cursor.budgets.infraFaults, fixture.id).toBe(0);
  expect(
    run.sandbox.map((call) => call.phase),
    fixture.id,
  ).toEqual([...fixture.expect.sandboxPhases]);

  const transitions = run.events
    .filter((event) => event.type === 'loop:transition')
    .map(transitionOf);
  expect(transitions, fixture.id).toEqual([...fixture.expect.transitions]);
  expect(
    run.events.some((event) => event.type === 'sandbox:log'),
    fixture.id,
  ).toBe(true);

  const publication = run.events.filter(
    (event) => event.type === 'pr:opened' || event.type === 'pr:skipped',
  );
  if (fixture.expect.publication === 'required') {
    expect(publication, fixture.id).toHaveLength(1);
    expect(
      run.audit.some((entry) => entry.action === 'pr.opened' || entry.action === 'pr.skipped'),
      fixture.id,
    ).toBe(true);
  } else {
    expect(publication, fixture.id).toHaveLength(0);
  }

  const actions = run.audit.map((entry) => entry.action);
  for (const action of fixture.expect.auditActions) {
    expect(actions, `${fixture.id} ${action}`).toContain(action);
  }
  if (fixture.expect.publication === 'absent') {
    expect(
      actions.some((action) => action.startsWith('pr.')),
      fixture.id,
    ).toBe(false);
  }
  expect(
    run.audit.every((entry) => entry.tenantId === 'benchmark'),
    fixture.id,
  ).toBe(true);
  expect(
    run.audit.every((entry) => entry.incidentId === run.incident.id),
    fixture.id,
  ).toBe(true);
}

function transitionOf(event: AgentMeshEvent): {
  previousPhase: string;
  currentPhase: string;
  action: string;
} {
  const payload = event.payload as {
    previousPhase?: string;
    currentPhase?: string;
    action?: string;
  };
  return {
    previousPhase: String(payload.previousPhase),
    currentPhase: String(payload.currentPhase),
    action: String(payload.action),
  };
}
