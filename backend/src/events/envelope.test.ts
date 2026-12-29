import { describe, expect, it } from 'vitest';
import { repairToEnvelope, type RepairStreamEvent } from '../api/events/repair.events.js';
import type { MeshEvent } from '../domain/events.js';
import { eventsAfter, meshToEnvelope, readStoredEvent } from './envelope.js';

describe('AgentMeshEvent envelope', () => {
  it('stamps sandbox logs with the attempt and sandbox id', () => {
    const event: MeshEvent = {
      id: 'evt-1',
      incidentId: 'inc-1',
      timestamp: '2026-10-29T00:00:00.000Z',
      type: 'sandbox.log',
      phase: 'verify',
      containerId: 'container-9',
      stream: 'stderr',
      line: 'AssertionError',
      attempt: 2,
    };

    const envelope = meshToEnvelope(event);

    expect(envelope).toMatchObject({
      id: 'evt-1',
      streamId: 'inc-1',
      attempt: 2,
      sandboxId: 'container-9',
      type: 'sandbox:log',
    });
    expect(envelope.payload).toMatchObject({
      stream: 'stderr',
      line: 'AssertionError',
      phase: 'verify',
    });
    expect(envelope.phase).toBeUndefined();
  });

  it('puts the healing phase on a loop transition', () => {
    const event: MeshEvent = {
      id: 'evt-2',
      incidentId: 'inc-1',
      timestamp: '2026-10-29T00:00:00.000Z',
      type: 'loop:transition',
      previousPhase: 'baseline',
      currentPhase: 'proposing',
      action: 'tests_failed',
      counters: {
        patchAttempts: 0,
        modelCalls: 0,
        infraFaults: 0,
        maxPatchAttempts: 3,
        maxModelCalls: 6,
        maxInfraRetries: 2,
      },
      attempt: 0,
      phase: 'proposing',
    };

    expect(meshToEnvelope(event)).toMatchObject({
      streamId: 'inc-1',
      type: 'loop:transition',
      phase: 'proposing',
      attempt: 0,
      payload: { previousPhase: 'baseline', currentPhase: 'proposing', action: 'tests_failed' },
    });
  });

  it('keeps a repair sandbox chunk on the same envelope', () => {
    const event = {
      id: 'log-1',
      seq: 4,
      jobId: 'job-1',
      timestamp: '2026-10-29T00:00:00.000Z',
      type: 'sandbox:log',
      iteration: 1,
      stream: 'stdout',
      data: 'not ok',
      sandboxId: 'container-2',
    } as RepairStreamEvent;

    expect(repairToEnvelope(event)).toMatchObject({
      id: 'log-1',
      streamId: 'job-1',
      attempt: 1,
      sandboxId: 'container-2',
      type: 'sandbox:log',
    });
  });

  it('replays only events after lastEventId', () => {
    const events = ['a', 'b', 'c'].map((id) =>
      meshToEnvelope({
        id,
        incidentId: 'inc-1',
        timestamp: '2026-10-29T00:00:00.000Z',
        type: 'incident.created',
        title: id,
      }),
    );

    expect(eventsAfter(events, 'b').map((event) => event.id)).toEqual(['c']);
    expect(eventsAfter(events, 'missing').map((event) => event.id)).toEqual(['a', 'b', 'c']);
    expect(eventsAfter(events).map((event) => event.id)).toEqual(['a', 'b', 'c']);
  });

  it('reads a legacy incident record as an envelope', () => {
    const legacy = JSON.stringify({
      id: 'old-1',
      incidentId: 'inc-9',
      timestamp: '2026-10-29T00:00:00.000Z',
      type: 'patch.proposed',
      attempt: 1,
      explanation: 'fix',
      diff: 'diff',
      files: ['src/a.js'],
    });

    expect(readStoredEvent(legacy)).toMatchObject({
      id: 'old-1',
      streamId: 'inc-9',
      attempt: 1,
      type: 'patch:proposed',
    });
  });
});
