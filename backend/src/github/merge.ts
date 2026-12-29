import { Octokit } from '@octokit/rest';
import type { Incident } from '../domain/incident.js';
import type { EventBus } from '../events/eventBus.js';
import { HttpError } from '../http/errors.js';
import type { IncidentStore } from '../incidents/incidentStore.js';
import { resolveTargetRepo } from './repo.js';

export interface MergePullRequestInput {
  owner: string;
  repo: string;
  pullNumber: number;
}

export interface MergePullRequestResult {
  sha: string;
  merged: boolean;
  message: string;
}

export interface PullRequestMergeClient {
  pulls: {
    merge(params: {
      owner: string;
      repo: string;
      pull_number: number;
      merge_method?: 'merge' | 'squash' | 'rebase';
    }): Promise<{ data: { sha?: string | null; merged?: boolean; message?: string } }>;
  };
}

export interface MergeIncidentDeps {
  incidentStore: Pick<IncidentStore, 'get' | 'setResolution'>;
  eventBus: Pick<EventBus, 'publish'>;
  token?: string;
  configuredRepo?: string;
  mergePullRequest(input: MergePullRequestInput): Promise<MergePullRequestResult>;
}

function githubStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

/** Turns an Octokit failure into an HTTP error the dashboard can show. */
export function toMergeHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const status = githubStatus(err);
  const detail = err instanceof Error ? err.message : 'GitHub merge failed';
  if (status === 405 || status === 409) {
    return new HttpError(409, `Pull request is not mergeable: ${detail}`);
  }
  if (status === 401 || status === 403) {
    return new HttpError(403, `GitHub refused the merge: ${detail}`);
  }
  if (status === 404) {
    return new HttpError(404, `Pull request was not found: ${detail}`);
  }
  return new HttpError(502, `GitHub merge failed: ${detail}`);
}

export async function mergePullRequest(
  client: PullRequestMergeClient,
  input: MergePullRequestInput,
): Promise<MergePullRequestResult> {
  try {
    const { data } = await client.pulls.merge({
      owner: input.owner,
      repo: input.repo,
      pull_number: input.pullNumber,
      merge_method: 'squash',
    });
    if (!data.merged || !data.sha) {
      throw new HttpError(409, data.message || 'Pull request was not merged');
    }
    return { sha: data.sha, merged: true, message: data.message || 'Pull request merged' };
  } catch (err) {
    throw toMergeHttpError(err);
  }
}

export function createOctokitMerger(token: string) {
  const octokit = new Octokit({ auth: token, userAgent: 'agentmesh' });
  return (input: MergePullRequestInput) => mergePullRequest(octokit, input);
}

export async function mergeIncidentPullRequest(
  deps: MergeIncidentDeps,
  incidentId: string,
): Promise<MergePullRequestResult & { number: number; url: string }> {
  if (!deps.token) throw new HttpError(409, 'GITHUB_TOKEN is not configured');

  const incident = await deps.incidentStore.get(incidentId);
  if (!incident) throw new HttpError(404, 'Incident not found');

  const pullRequest = incident.resolution?.pullRequest;
  if (!pullRequest) throw new HttpError(409, 'This incident has no pull request to merge');
  if (pullRequest.merged) throw new HttpError(409, 'Pull request is already merged');

  const repo = resolveTargetRepo(deps.configuredRepo, incident.payload.repository?.url);
  if (!repo) throw new HttpError(409, 'GitHub repository is not configured');

  let result: MergePullRequestResult;
  try {
    result = await deps.mergePullRequest({
      owner: repo.owner,
      repo: repo.repo,
      pullNumber: pullRequest.number,
    });
  } catch (err) {
    throw toMergeHttpError(err);
  }

  const updated: Incident['resolution'] = {
    ...incident.resolution!,
    pullRequest: { ...pullRequest, merged: true, mergeSha: result.sha },
  };
  await deps.incidentStore.setResolution(incidentId, updated);
  await deps.eventBus.publish({
    type: 'pr.merged',
    incidentId,
    url: pullRequest.url,
    number: pullRequest.number,
    branch: pullRequest.branch,
    sha: result.sha,
  });

  return { ...result, number: pullRequest.number, url: pullRequest.url };
}
