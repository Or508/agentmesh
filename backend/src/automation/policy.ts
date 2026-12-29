export const SANDBOX_COMMAND_MODULE = 'sandbox-command' as const;

export const MAX_AUTOMATION_STEPS = 5;
export const MAX_ARGV = 8;
export const MAX_ARG_CHARS = 2_000;
export const MAX_STEP_OUTPUT_CHARS = 32_000;

const PROGRAM_NAME = /^[A-Za-z][A-Za-z0-9._+-]{0,40}$/;

const SHELLS = new Set([
  'sh',
  'bash',
  'dash',
  'busybox',
  'zsh',
  'fish',
  'cmd',
  'powershell',
  'pwsh',
]);

/** Programs whose argv can start a shell without being the shell. */
const LAUNCHERS = new Set([
  'env',
  'find',
  'xargs',
  'nice',
  'nohup',
  'setsid',
  'stdbuf',
  'timeout',
  'ionice',
  'watch',
]);

export class AutomationError extends Error {
  override readonly name = 'AutomationError';

  constructor(
    message: string,
    readonly code: 'invalid-plan' | 'invalid-request' = 'invalid-plan',
  ) {
    super(message);
  }
}

export interface AutomationStep {
  argv: string[];
  rationale: string;
}

export interface AutomationPlan {
  summary: string;
  steps: AutomationStep[];
}

/** Rejects shells and paths before any container is created. */
export function acceptPlan(plan: AutomationPlan): AutomationStep[] {
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new AutomationError('Plan has no steps');
  }
  if (plan.steps.length > MAX_AUTOMATION_STEPS) {
    throw new AutomationError(`Plan has more than ${MAX_AUTOMATION_STEPS} steps`);
  }
  if (typeof plan.summary !== 'string' || plan.summary.trim().length === 0) {
    throw new AutomationError('Plan is missing a summary');
  }
  return plan.steps.map((step, index) => acceptStep(step, index));
}

function acceptStep(step: AutomationStep, index: number): AutomationStep {
  const label = `Step ${index + 1}`;
  if (!step || !Array.isArray(step.argv) || step.argv.length === 0) {
    throw new AutomationError(`${label} is missing a command`);
  }
  if (step.argv.length > MAX_ARGV) {
    throw new AutomationError(`${label} has more than ${MAX_ARGV} arguments`);
  }
  const argv = step.argv.map((arg, argIndex) => {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > MAX_ARG_CHARS) {
      throw new AutomationError(`${label} argument ${argIndex + 1} is empty or too long`);
    }
    if (arg.includes('\u0000')) {
      throw new AutomationError(`${label} argument ${argIndex + 1} contains a null character`);
    }
    return arg;
  });
  const program = argv[0];
  if (!program || !PROGRAM_NAME.test(program)) {
    throw new AutomationError(`${label} must name a program, not a path`);
  }
  const name = program.toLowerCase();
  if (SHELLS.has(name)) {
    throw new AutomationError(`${label} cannot start a shell (${program})`);
  }
  if (LAUNCHERS.has(name)) {
    throw new AutomationError(`${label} cannot start a launcher (${program})`);
  }
  const rationale = typeof step.rationale === 'string' ? step.rationale.trim() : '';
  if (!rationale) throw new AutomationError(`${label} is missing a rationale`);
  return { argv, rationale };
}

export function clipOutput(value: string): string {
  if (value.length <= MAX_STEP_OUTPUT_CHARS) return value;
  return `${value.slice(0, MAX_STEP_OUTPUT_CHARS)}\n… output truncated`;
}
