import { Router } from 'express';
import type { RepairService } from '../../agent/repair.service.js';
import { HttpError } from '../../http/errors.js';
import { RepairController } from '../controllers/repair.controller.js';
import { RepairOrchestrator, type RepairDispatch } from '../repair.orchestrator.js';
import { RepairSessionStore } from '../repair.session.js';

export function repairRouter(
  repair: RepairService | undefined,
  orchestrator?: RepairOrchestrator,
): Router {
  const router = Router();
  if (!repair) {
    router.use((_req, _res, next) => {
      next(new HttpError(503, 'Repair service is not configured'));
    });
    return router;
  }

  const controller = new RepairController(orchestrator ?? inlineRepairOrchestrator(repair));
  router.post('/', (req, res, next) => {
    void controller.create(req, res).catch(next);
  });
  router.get('/:jobId/stream', (req, res, next) => {
    void controller.stream(req, res, next).catch(next);
  });
  router.get('/:jobId', (req, res, next) => {
    void controller.get(req, res).catch(next);
  });
  return router;
}

/** Runs the repair in this process. Used by tests and the standalone e2e script. */
export function inlineRepairOrchestrator(repair: RepairService): RepairOrchestrator {
  const sessions = new RepairSessionStore();
  let orchestrator!: RepairOrchestrator;
  const dispatch: RepairDispatch = {
    enqueue(job) {
      void orchestrator.run(job.jobId, job.overrides);
      return Promise.resolve();
    },
  };
  orchestrator = new RepairOrchestrator(repair, sessions, dispatch);
  return orchestrator;
}
