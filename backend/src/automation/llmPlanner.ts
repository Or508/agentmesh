import { z } from 'zod';
import { completeStructured } from '../llm/structured.js';
import { createLlmClient } from '../llm/providers.js';
import type { LlmClient } from '../llm/types.js';
import { MAX_ARG_CHARS, MAX_ARGV, MAX_AUTOMATION_STEPS, type AutomationPlan } from './policy.js';

const planSchema = z.object({
  summary: z.string().min(1).max(1_000),
  steps: z
    .array(
      z.object({
        argv: z.array(z.string().min(1).max(MAX_ARG_CHARS)).min(1).max(MAX_ARGV),
        rationale: z.string().min(1).max(500),
      }),
    )
    .min(1)
    .max(MAX_AUTOMATION_STEPS),
});

export const AUTOMATION_SYSTEM_PROMPT = `You plan a short task for an isolated sandbox container.
The container has no network, a read-only root filesystem, and a workspace at /workspace, which is the working directory.
You are given the task and the PATHS of the uploaded workspace files, not their contents. Paths are relative to /workspace.
Each step runs in a fresh container with the same uploaded files. A later step cannot see files or output created by an earlier step. Steps run in order, and the run stops at the first step that fails.

Rules:
- Return 1 to ${MAX_AUTOMATION_STEPS} steps. Prefer one step when the task is a single computation.
- argv is a program followed by its arguments: 1 to ${MAX_ARGV} strings, each 1 to ${MAX_ARG_CHARS} characters. Keep inline code short enough to fit in one argument.
- argv[0] is a bare program name such as node, python3, or pytest. It must start with a letter, use only letters, digits, ".", "_", "+" or "-", and be at most 41 characters. It must not be a path such as ./run.sh or /usr/bin/node.
- The argv runs directly, including a single program name. It is not passed to a shell.
- Never start a shell: sh, bash, dash, zsh, fish, busybox, cmd, powershell, pwsh.
- Never start a launcher that can reach a shell: env, find, xargs, nice, nohup, setsid, stdbuf, timeout, ionice, watch.
- There is no shell, so pipes, redirects, globs, && and variable expansion do nothing. Do not install packages; there is no network.
- Only refer to workspace files listed in the user message. Do not invent files, and do not depend on a file that an earlier step would have to create.
- "summary" is at most 1000 characters. Each "rationale" is at most 500 characters.

Respond with ONLY a JSON object of this exact shape:
{
  "summary": "what the steps do",
  "steps": [{ "argv": ["node", "-e", "console.log(1)"], "rationale": "why this step exists" }]
}`;

export interface AutomationPrompt {
  task: string;
  filePaths: readonly string[];
}

export interface AutomationPlanner {
  plan(input: AutomationPrompt): Promise<AutomationPlan>;
}

export class StructuredAutomationPlanner implements AutomationPlanner {
  private client: LlmClient | undefined;

  constructor(private readonly getClient: () => LlmClient = () => createLlmClient()) {}

  async plan(input: AutomationPrompt): Promise<AutomationPlan> {
    const files =
      input.filePaths.length > 0 ? input.filePaths.map((path) => `- ${path}`).join('\n') : '(none)';
    return completeStructured(this.clientInstance(), planSchema, {
      system: AUTOMATION_SYSTEM_PROMPT,
      user: `Task:\n${input.task}\n\nWorkspace files:\n${files}`,
    });
  }

  private clientInstance(): LlmClient {
    return (this.client ??= this.getClient());
  }
}
