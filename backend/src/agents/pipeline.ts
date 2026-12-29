import { env } from '../config/env.js';
import { createOctokitPublisher } from '../github/publisher.js';
import { DryRunGitHubPublisher } from '../publishers/github/dryRun.js';
import { DefaultCommitSigner, type CommitSigner } from '../publishers/github/signer.js';
import { createLlmClient, createVisionClient } from '../llm/providers.js';
import type { LlmClient } from '../llm/types.js';
import { withRepository, type WorkspaceAgents } from '../repository/agents.js';
import { fetchRepository, type FetchRepository } from '../repository/checkout.js';
import { IncidentSandbox } from '../sandbox/incidentSandbox.js';
import type { SandboxExecutor } from '../sandbox/types.js';
import { createPatcherAgent } from './patcherAgent.js';
import { createPrAgent } from './prAgent.js';
import { createReproducerAgent } from './reproducerAgent.js';
import { createRootCauseAgent } from './rootCauseAgent.js';
import { createTriageAgent } from './triageAgent.js';
import type { AgentSet } from './types.js';
import { createVerifierAgent } from './verifierAgent.js';

function pullRequestPublisher(signer: CommitSigner) {
  if (env.NODE_ENV !== 'production' && env.GITHUB_DRY_RUN) {
    return new DryRunGitHubPublisher({ baseCommitSha: '0'.repeat(40), signer });
  }
  return env.GITHUB_TOKEN ? createOctokitPublisher(env.GITHUB_TOKEN, signer) : undefined;
}

export function createDefaultAgents(
  executor: SandboxExecutor,
  fetch: FetchRepository = fetchRepository,
): AgentSet {
  const sampleWorkspace = new IncidentSandbox(executor);
  const signer = new DefaultCommitSigner(env.GITHUB_SIGNING_KEY, env.GITHUB_SIGNING_TYPE);
  let llm: LlmClient | undefined;
  let vision: LlmClient | undefined;
  // Resolved lazily so the API can boot (and reproduce failures) without an LLM key configured.
  const getLlm = () => (llm ??= createLlmClient());
  const getVision = () => (vision ??= createVisionClient());

  const workspaceAgents = (workspace: IncidentSandbox): WorkspaceAgents => ({
    reproducer: createReproducerAgent(workspace),
    patcher: createPatcherAgent(getLlm, workspace.sourceDirs),
    verifier: createVerifierAgent(workspace),
  });

  return {
    ...withRepository({
      fetch,
      sample: workspaceAgents(sampleWorkspace),
      createAgents: workspaceAgents,
      // The typecheck and regression commands belong to the sample project.
      createSandbox: ({ files, sources, testCommand }) =>
        new IncidentSandbox(
          executor,
          {
            testCommand,
            typecheckCommand: '',
            regressionCommand: '',
            sourceDirs: ['.'],
            testDirs: [],
          },
          { files, sources },
        ),
      ...(env.GITHUB_TOKEN ? { token: env.GITHUB_TOKEN } : {}),
      allowlist: env.GITHUB_REPO_ALLOWLIST,
      defaultBaseBranch: env.GITHUB_BASE_BRANCH,
    }),
    triage: createTriageAgent(getVision),
    rootCause: createRootCauseAgent(getLlm),
    prAgent: createPrAgent(pullRequestPublisher(signer), {
      allowlist: env.GITHUB_REPO_ALLOWLIST,
      signer,
    }),
  };
}
