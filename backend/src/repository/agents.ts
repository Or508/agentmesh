import type { Agent, AgentContext, AgentSet, PipelineState } from '../agents/types.js';
import { ConfigurationError } from '../lib/errors.js';
import { parseGitHubRepo } from '../github/repo.js';
import { isRepoAllowlisted } from '../publishers/github/allowlist.js';
import type { IncidentSandbox } from '../sandbox/incidentSandbox.js';
import type { ExecutionFile } from '../sandbox/types.js';
import { COMMIT_SHA, type FetchRepository } from './checkout.js';
import { classifySources, detectTestCommand, missingDependency } from './project.js';

export type WorkspaceAgents = Pick<AgentSet, 'reproducer' | 'patcher' | 'verifier'>;

export interface RepositoryAgentsOptions {
  fetch: FetchRepository;
  /** Agents for an incident without a repository. They run the bundled sample project. */
  sample: WorkspaceAgents;
  createSandbox(project: RepositoryProject): IncidentSandbox;
  createAgents(workspace: IncidentSandbox): WorkspaceAgents;
  token?: string;
  allowlist: readonly string[];
  /** Pull-request base when the incident names a commit instead of a branch. */
  defaultBaseBranch: string;
}

export interface RepositoryProject {
  files: ExecutionFile[];
  sources: ReturnType<typeof classifySources>;
  testCommand: string;
}

interface Prepared {
  agents: WorkspaceAgents;
  project: RepositoryProject;
  summary: string;
}

/**
 * Runs the reproducer, patcher, and verifier against the repository named by the
 * incident. The commit is pinned on the first fetch, so a worker that resumes the
 * incident verifies the same code even when the branch has moved.
 */
export function withRepository(options: RepositoryAgentsOptions): WorkspaceAgents {
  // Keyed by the pipeline state: one entry per run, released with the run.
  const prepared = new WeakMap<PipelineState, Promise<Prepared>>();

  const resolve = (context: AgentContext): Promise<Prepared> => {
    let entry = prepared.get(context.state);
    if (!entry) {
      entry = prepare(context, options);
      prepared.set(context.state, entry);
    }
    return entry;
  };

  const route = (role: keyof WorkspaceAgents): Agent => ({
    role: options.sample[role].role,
    status: options.sample[role].status,
    async run(context) {
      if (!context.payload.repository) return options.sample[role].run(context);
      return (await resolve(context)).agents[role].run(context);
    },
  });

  return {
    reproducer: {
      ...route('reproducer'),
      async run(context) {
        if (!context.payload.repository) return options.sample.reproducer.run(context);
        const { agents, project, summary } = await resolve(context);
        const result = await agents.reproducer.run(context);
        const run = context.state.reproduction;
        const missing = run && !run.passed ? missingDependency(run.output, project.files) : '';
        if (missing) {
          throw new ConfigurationError(
            `The sandbox has no "${missing}". It runs without a network, so add the project's dependencies to the image in SANDBOX_ENGINE_IMAGE`,
          );
        }
        return { summary: `${summary}. ${result.summary}` };
      },
    },
    patcher: route('patcher'),
    verifier: route('verifier'),
  };
}

async function prepare(
  { payload, state }: AgentContext,
  options: RepositoryAgentsOptions,
): Promise<Prepared> {
  const requested = payload.repository!;
  const repo = parseGitHubRepo(requested.url);
  if (!repo) {
    throw new ConfigurationError(
      `"${requested.url}" is not a GitHub repository. Use owner/repo or its github.com URL`,
    );
  }
  const name = `${repo.owner}/${repo.repo}`;
  const { files, commitSha, skipped } = await options.fetch({
    repo,
    ref: state.checkout?.commitSha ?? requested.ref,
    ...(options.token && isRepoAllowlisted(name, options.allowlist)
      ? { token: options.token }
      : {}),
  });

  const testCommand = requested.testCommand ?? detectTestCommand(files);
  if (!testCommand) {
    throw new ConfigurationError(
      `${name} has no test script in package.json and no Python tests. Set repository.testCommand`,
    );
  }
  const project = { files, sources: classifySources(files), testCommand };
  state.checkout = {
    repo,
    commitSha,
    baseBranch: baseBranch(requested.ref, options.defaultBaseBranch),
  };
  // The pull request starts from the commit that was tested.
  state.baseCommitSha ??= commitSha;

  const left = skipped.length > 0 ? `, ${skipped.length} binary or oversized files left out` : '';
  return {
    agents: options.createAgents(options.createSandbox(project)),
    project,
    summary: `Checked out ${name}@${commitSha.slice(0, 7)} (${files.length} files${left}), running "${testCommand}"`,
  };
}

function baseBranch(ref: string, fallback: string): string {
  return COMMIT_SHA.test(ref) ? fallback : ref;
}
