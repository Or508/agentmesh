import { Router } from 'express';
import type { Request, Response } from 'express';
import { HttpError } from '../http/errors.js';
import { SandboxJobError, type ExecutionFile } from '../sandbox/types.js';
import { automationRequestSchema } from './dto.js';
import { AutomationService, workspaceFiles } from './service.js';

export function automationRouter(automation: AutomationService | undefined): Router {
  const router = Router();
  if (!automation) {
    router.use((_req, _res, next) => {
      next(new HttpError(503, 'Automation service is not configured'));
    });
    return router;
  }

  router.post('/', (req, res, next) => {
    void createAutomation(automation, req, res).catch(next);
  });
  router.get('/:jobId', (req, res, next) => {
    void readAutomation(automation, req, res).catch(next);
  });
  return router;
}

async function createAutomation(
  automation: AutomationService,
  req: Request,
  res: Response,
): Promise<void> {
  const body = automationRequestSchema.parse(req.body);
  let files: ExecutionFile[];
  try {
    files = workspaceFiles(body.files);
  } catch (err) {
    if (err instanceof SandboxJobError) throw new HttpError(400, err.message);
    throw err;
  }
  const job = automation.accept({
    task: body.task,
    files,
    ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
  });
  res.status(202).location(`/api/automations/${job.jobId}`).json({
    jobId: job.jobId,
    status: job.status,
    module: job.module,
  });
}

async function readAutomation(
  automation: AutomationService,
  req: Request,
  res: Response,
): Promise<void> {
  const rawId = req.params.jobId;
  const jobId = Array.isArray(rawId) ? rawId[0] : rawId;
  if (typeof jobId !== 'string' || !/^[0-9a-f-]{36}$/i.test(jobId)) {
    throw new HttpError(400, 'Automation job id must be a UUID');
  }
  const job = automation.get(jobId);
  if (!job) throw new HttpError(404, 'Automation job not found');
  res.json(job);
}
