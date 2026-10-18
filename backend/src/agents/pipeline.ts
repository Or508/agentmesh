import { env } from '../config/env.js';
import { createOctokitPublisher } from '../github/publisher.js';
import { createLlmClient, createVisionClient } from '../llm/providers.js';
import type { LlmClient } from '../llm/types.js';
import type { SandboxWorkspace } from '../sandbox/sandboxWorkspace.js';
import { createPatcherAgent } from './patcherAgent.js';
import { createPrAgent } from './prAgent.js';
import { createReproducerAgent } from './reproducerAgent.js';
import { createRootCauseAgent } from './rootCauseAgent.js';
import { createTriageAgent } from './triageAgent.js';
import type { AgentSet } from './types.js';
import { createVerifierAgent } from './verifierAgent.js';

export function createDefaultAgents(workspace: SandboxWorkspace): AgentSet {
  let llm: LlmClient | undefined;
  let vision: LlmClient | undefined;
  // Resolved lazily so the API can boot (and reproduce failures) without an LLM key configured.
  const getLlm = () => (llm ??= createLlmClient());
  const getVision = () => (vision ??= createVisionClient());

  return {
    triage: createTriageAgent(getVision),
    reproducer: createReproducerAgent(workspace),
    rootCause: createRootCauseAgent(getLlm),
    patcher: createPatcherAgent(getLlm, workspace.sourceDirs),
    verifier: createVerifierAgent(workspace),
    prAgent: createPrAgent(env.GITHUB_TOKEN ? createOctokitPublisher(env.GITHUB_TOKEN) : undefined),
  };
}
