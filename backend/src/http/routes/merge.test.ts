import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Incident } from '../../domain/incident.js';
import { HttpError } from '../errors.js';
import {
  mergeIncidentPullRequest,
  mergePullRequest,
  type MergeIncidentDeps,
} from '../../github/merge.js';
import type { Services } from '../../services.js';
import { createApp } from '../app.js';
import { incidentsRouter } from './incidents.js';
import { errorHandler } from '../errors.js';
import express from 'express';

const pullRequest = {
  url: 'https://github.com/acme/checkout/pull/7',
  number: 7,
  branch: 'agentmesh/fix-inc',
};

function incident(overrides?: Partial<Incident>): Incident {
  return {
    id: 'inc-1',
    title: 'negative total',
    source: 'manual',
    status: 'resolved',
    createdAt: '2026-10-18T00:00:00.000Z',
    updatedAt: '2026-10-18T00:00:00.000Z',
    payload: {
      title: 'negative total',
      source: 'manual',
      logs: '',
      failingTests: [],
      metadata: {},
      repository: { url: 'acme/checkout', ref: 'main' },
    },
    resolution: { verified: true, attempts: 1, pullRequest },
    ...overrides,
  };
}

function harness(current = incident()) {
  const stored = { value: current };
  const setResolution = vi.fn(async (_id: string, resolution: Incident['resolution']) => {
    stored.value = { ...stored.value, resolution };
    return stored.value;
  });
  const publish = vi.fn(async (event: unknown) => event);
  const merge = vi.fn(async () => ({
    sha: 'abc123',
    merged: true,
    message: 'Pull Request successfully merged',
  }));
  return { stored, setResolution, publish, merge };
}

describe('merge pull request', () => {
  it('squashes the opened pull request and records the merge', async () => {
    const deps = harness();
    const client = {
      pulls: {
        merge: vi.fn(async () => ({
          data: { sha: 'abc123', merged: true, message: 'Pull Request successfully merged' },
        })),
      },
    };

    await expect(
      mergePullRequest(client, { owner: 'acme', repo: 'checkout', pullNumber: 7 }),
    ).resolves.toMatchObject({ sha: 'abc123', merged: true });
    expect(client.pulls.merge).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'checkout',
      pull_number: 7,
      merge_method: 'squash',
    });

    const result = await mergeIncidentPullRequest(
      {
        incidentStore: { get: async () => deps.stored.value, setResolution: deps.setResolution },
        eventBus: { publish: deps.publish as never },
        token: 'ghp_test',
        configuredRepo: 'acme/checkout',
        mergePullRequest: deps.merge,
      },
      'inc-1',
    );

    expect(result).toMatchObject({ sha: 'abc123', number: 7, url: pullRequest.url });
    expect(deps.setResolution).toHaveBeenCalledWith(
      'inc-1',
      expect.objectContaining({
        pullRequest: expect.objectContaining({ merged: true, mergeSha: 'abc123', number: 7 }),
      }),
    );
    expect(deps.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'pr.merged', sha: 'abc123', number: 7, incidentId: 'inc-1' }),
    );
  });

  it('returns 409 when GitHub reports the pull request is not mergeable', async () => {
    const deps = harness();
    const conflict = Object.assign(new Error('Merge conflict'), { status: 405 });

    await expect(
      mergePullRequest(
        { pulls: { merge: async () => Promise.reject(conflict) } },
        { owner: 'acme', repo: 'checkout', pullNumber: 7 },
      ),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      mergeIncidentPullRequest(
        {
          incidentStore: { get: async () => deps.stored.value, setResolution: deps.setResolution },
          eventBus: { publish: deps.publish as never },
          token: 'ghp_test',
          mergePullRequest: async () => {
            throw conflict;
          },
        },
        'inc-1',
      ),
    ).rejects.toBeInstanceOf(HttpError);
    expect(deps.setResolution).not.toHaveBeenCalled();
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it('returns 403 when GitHub denies permission and does not throw', async () => {
    const denied = Object.assign(new Error('Resource not accessible by integration'), {
      status: 403,
    });
    await expect(
      mergeIncidentPullRequest(
        {
          incidentStore: { get: async () => incident(), setResolution: vi.fn() },
          eventBus: { publish: vi.fn() },
          token: 'ghp_test',
          configuredRepo: 'acme/checkout',
          mergePullRequest: async () => {
            throw denied;
          },
        },
        'inc-1',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('refuses to call GitHub when the token is missing', async () => {
    const merge = vi.fn();
    await expect(
      mergeIncidentPullRequest(
        {
          incidentStore: { get: async () => incident(), setResolution: vi.fn() },
          eventBus: { publish: vi.fn() },
          token: undefined,
          mergePullRequest: merge,
        },
        'inc-1',
      ),
    ).rejects.toMatchObject({ status: 409, message: 'GITHUB_TOKEN is not configured' });
    expect(merge).not.toHaveBeenCalled();
  });
});

describe('POST /api/incidents/:id/merge-pr', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  async function listen(app: express.Express) {
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const close = () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    closers.push(close);
    return `http://127.0.0.1:${address.port}`;
  }

  function appWith(mergePullRequest: MergeIncidentDeps['mergePullRequest']) {
    const deps = harness();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/incidents',
      incidentsRouter(
        {
          incidentStore: { get: async () => deps.stored.value, setResolution: deps.setResolution },
          eventBus: { publish: deps.publish },
        } as unknown as Services,
        { token: 'ghp_test', configuredRepo: 'acme/checkout', mergePullRequest },
      ),
    );
    app.use(errorHandler);
    return app;
  }

  it('returns the merge sha from the HTTP route', async () => {
    const url = await listen(
      appWith(async () => ({ sha: 'abc123', merged: true, message: 'merged' })),
    );
    const response = await fetch(`${url}/api/incidents/inc-1/merge-pr`, { method: 'POST' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      merged: true,
      sha: 'abc123',
      number: 7,
    });
  });

  it('returns 409 when GitHub reports a merge conflict', async () => {
    const url = await listen(
      appWith(async () => {
        throw Object.assign(new Error('Merge conflict'), { status: 405 });
      }),
    );
    const response = await fetch(`${url}/api/incidents/inc-1/merge-pr`, { method: 'POST' });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/not mergeable/),
    });
  });

  it('returns 409 from the app when no token is configured', async () => {
    const app = createApp({
      incidentStore: {
        get: async () => incident(),
        setResolution: vi.fn(),
        create: vi.fn(),
        list: vi.fn(),
        updateStatus: vi.fn(),
      },
      eventBus: { publish: vi.fn(), history: vi.fn(async () => []) },
      incidentQueue: { add: vi.fn() },
    } as unknown as Services);
    const url = await listen(app);

    const response = await fetch(`${url}/api/incidents/inc-1/merge-pr`, { method: 'POST' });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'GITHUB_TOKEN is not configured' });
  });
});
