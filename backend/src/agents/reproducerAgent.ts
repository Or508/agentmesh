import type { SandboxWorkspace } from '../sandbox/sandboxWorkspace.js';
import { sandboxEvent } from './sandboxEvents.js';
import type { Agent } from './types.js';

/** Runs the real test suite in a fresh sandbox and captures the failure output. */
export function createReproducerAgent(workspace: SandboxWorkspace): Agent {
  return {
    role: 'reproducer',
    status: 'reproducing',
    async run({ state, emit, emitNonBlocking }) {
      const result = await workspace.runTests(
        (stream, line, containerId) =>
          emitNonBlocking({ type: 'sandbox.log', phase: 'reproduce', containerId, stream, line }),
        (phase, event) => emitNonBlocking(sandboxEvent(phase, event)),
      );
      state.reproduction = result;

      await emit({
        type: 'reproduction.completed',
        reproduced: !result.passed,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
      });

      if (result.passed) {
        return { summary: `Test suite passed in ${result.durationMs} ms; failure not reproduced` };
      }

      state.sources = await workspace.readSources((phase, event) =>
        emitNonBlocking(sandboxEvent(phase, event)),
      );
      const outcome = result.timedOut ? 'timed out' : `exited with code ${result.exitCode}`;
      return {
        summary: `Failure reproduced: test suite ${outcome} after ${result.durationMs} ms; captured ${state.sources.length} files for analysis`,
      };
    },
  };
}
