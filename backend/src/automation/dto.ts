import { z } from 'zod';
import { assertSafeRelativePath, DEFAULT_WORKSPACE_QUOTA } from '../sandbox/workspacePolicy.js';

const MAX_FILES = DEFAULT_WORKSPACE_QUOTA.maxFiles;
const MAX_FILE_BYTES = DEFAULT_WORKSPACE_QUOTA.maxFileBytes;
const MAX_TOTAL_BYTES = DEFAULT_WORKSPACE_QUOTA.maxTotalBytes;

const fileSchema = z.object({
  path: z.string().min(1).max(240),
  content: z.string().max(MAX_FILE_BYTES),
});

export const automationRequestSchema = z
  .object({
    task: z.string().trim().min(1).max(4_000),
    files: z.array(fileSchema).max(MAX_FILES).optional(),
    timeoutMs: z.number().int().min(100).max(120_000).optional(),
  })
  .superRefine((value, ctx) => {
    const files = value.files ?? [];
    const seen = new Set<string>();
    let total = 0;
    for (const [index, file] of files.entries()) {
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

export type AutomationRequestDto = z.infer<typeof automationRequestSchema>;
