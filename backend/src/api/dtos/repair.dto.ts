import { z } from 'zod';
import { assertSafeRelativePath, DEFAULT_WORKSPACE_QUOTA } from '../../sandbox/workspacePolicy.js';

const MAX_FILES = DEFAULT_WORKSPACE_QUOTA.maxFiles;
const MAX_FILE_BYTES = DEFAULT_WORKSPACE_QUOTA.maxFileBytes;
const MAX_TOTAL_BYTES = DEFAULT_WORKSPACE_QUOTA.maxTotalBytes;

const fileSchema = z.object({
  path: z.string().min(1).max(240),
  content: z.string().max(MAX_FILE_BYTES),
  writable: z.boolean().optional(),
});

export const repairRequestSchema = z
  .object({
    command: z.union([
      z.string().trim().min(1).max(16_384),
      z.array(z.string().min(1).max(4_096)).min(1).max(64),
    ]),
    files: z.array(fileSchema).min(1).max(MAX_FILES),
    maxIterations: z.number().int().min(0).max(10).optional(),
    timeoutMs: z.number().int().min(100).max(120_000).optional(),
    goal: z.string().trim().min(1).max(4_000).optional(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    let total = 0;
    for (const [index, file] of value.files.entries()) {
      let path = file.path;
      try {
        path = assertSafeRelativePath(file.path.replace(/^\.\//, ''));
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['files', index, 'path'],
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (seen.has(path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['files', index, 'path'],
          message: `Duplicate workspace file: ${path}`,
        });
      }
      seen.add(path);
      total += Buffer.byteLength(file.content);
    }
    if (total > MAX_TOTAL_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['files'],
        message: `Workspace files exceed ${MAX_TOTAL_BYTES} bytes in total`,
      });
    }
  });

export type RepairRequestDto = z.infer<typeof repairRequestSchema>;

export const repairJobParamsSchema = z.object({
  jobId: z.string().uuid(),
});

export interface RepairAcceptedDto {
  jobId: string;
  status: 'running';
}
