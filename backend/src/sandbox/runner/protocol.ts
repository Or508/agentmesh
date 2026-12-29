import { z } from 'zod';
import type { ExecutionParams, ExecutionResult, LogChunk } from '../types.js';

/** Workspace quota is 16 MiB. Leave room for the JSON envelope. */
export const RUNNER_BODY_LIMIT_BYTES = 20 * 1024 * 1024;

const fileSchema = z.object({
  path: z.string().min(1).max(240),
  content: z.string().max(1024 * 1024),
});

/**
 * The only privileged call the runner accepts. `image` is absent on purpose:
 * the daemon's configured toolchain is the only image it will start.
 * `signal` is an AbortSignal and is not part of the wire format.
 */
export const executeJobSchema = z
  .object({
    command: z.union([
      z.string().min(1).max(16_384),
      z.array(z.string().min(1).max(4_096)).min(1).max(64),
    ]),
    files: z.array(fileSchema).max(500).optional(),
    env: z.record(z.string().max(128), z.string().max(8_192)).optional(),
    timeoutMs: z.number().optional(),
    memoryMb: z.number().optional(),
    cpus: z.number().optional(),
    maxOutputBytes: z.number().int().optional(),
    labels: z.record(z.string().max(128), z.string().max(1_024)).optional(),
    workingDir: z.string().max(512).optional(),
  })
  .strict();

export const executionResultSchema = z
  .object({
    jobId: z.string().min(1),
    containerId: z.string(),
    exitCode: z.number(),
    timedOut: z.boolean(),
    aborted: z.boolean(),
    oomKilled: z.boolean(),
    durationMs: z.number(),
    stdout: z.string(),
    stderr: z.string(),
    output: z.string(),
  })
  .strict();

export const sessionStartSchema = z
  .object({
    files: z.array(fileSchema).max(500).optional(),
    env: z.record(z.string().max(128), z.string().max(8_192)).optional(),
    labels: z.record(z.string().max(128), z.string().max(1_024)).optional(),
  })
  .strict();

export const sessionOpenedSchema = z
  .object({
    sessionId: z.string().uuid(),
    containerId: z.string().min(1),
  })
  .strict();

export function parseExecuteJob(value: unknown): ExecutionParams {
  return executeJobSchema.parse(value);
}

export function parseSessionStart(value: unknown): {
  files?: ExecutionParams['files'];
  env?: ExecutionParams['env'];
  labels?: ExecutionParams['labels'];
} {
  return sessionStartSchema.parse(value);
}

export function parseSessionOpened(value: unknown): { sessionId: string; containerId: string } {
  return sessionOpenedSchema.parse(value);
}

export function parseExecutionResult(value: unknown): ExecutionResult {
  return executionResultSchema.parse(value);
}

export type ExecutionFrame =
  | { type: 'log'; stream: LogChunk['stream']; data: string; containerId?: string }
  | { type: 'result'; result: ExecutionResult }
  | { type: 'error'; error: string };

/** One NDJSON line from `POST /v1/execute`. A bare result object is accepted too. */
export function readExecutionLine(
  line: string,
):
  | { kind: 'log'; chunk: LogChunk }
  | { kind: 'result'; result: ExecutionResult }
  | { kind: 'error'; message: string }
  | { kind: 'ignore' } {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'ignore' };
  const value: unknown = JSON.parse(trimmed);
  if (!value || typeof value !== 'object') return { kind: 'ignore' };
  const record = value as { type?: unknown; result?: unknown; error?: unknown; jobId?: unknown };
  if (record.type === 'log') {
    const chunk = value as { stream?: unknown; data?: unknown; containerId?: unknown };
    if (
      (chunk.stream === 'stdout' || chunk.stream === 'stderr') &&
      typeof chunk.data === 'string'
    ) {
      return {
        kind: 'log',
        chunk: {
          stream: chunk.stream,
          data: chunk.data,
          ...(typeof chunk.containerId === 'string' ? { containerId: chunk.containerId } : {}),
        },
      };
    }
    return { kind: 'ignore' };
  }
  if (record.type === 'result')
    return { kind: 'result', result: parseExecutionResult(record.result) };
  if (record.type === 'error' && typeof record.error === 'string') {
    return { kind: 'error', message: record.error };
  }
  if (typeof record.jobId === 'string')
    return { kind: 'result', result: parseExecutionResult(value) };
  return { kind: 'ignore' };
}

export function executeJobBody(params: ExecutionParams): ExecutionParams {
  return {
    command: params.command,
    ...(params.files ? { files: params.files } : {}),
    ...(params.env ? { env: params.env } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.memoryMb !== undefined ? { memoryMb: params.memoryMb } : {}),
    ...(params.cpus !== undefined ? { cpus: params.cpus } : {}),
    ...(params.maxOutputBytes !== undefined ? { maxOutputBytes: params.maxOutputBytes } : {}),
    ...(params.labels ? { labels: params.labels } : {}),
    ...(params.workingDir ? { workingDir: params.workingDir } : {}),
  };
}
