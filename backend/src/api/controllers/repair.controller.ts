import type { NextFunction, Request, Response } from 'express';
import { REPAIR_MAX_ITERATIONS } from '../../agent/types.js';
import { env } from '../../config/env.js';
import { HttpError } from '../../http/errors.js';
import { logger } from '../../lib/logger.js';
import {
  repairJobParamsSchema,
  repairRequestSchema,
  type RepairAcceptedDto,
} from '../dtos/repair.dto.js';
import { eventsAfter, type AgentMeshEvent } from '../../events/envelope.js';
import { repairToEnvelope, type RepairStreamEvent } from '../events/repair.events.js';
import { RepairOrchestrator } from '../repair.orchestrator.js';

export class RepairController {
  constructor(private readonly orchestrator: RepairOrchestrator) {}

  async create(req: Request, res: Response): Promise<void> {
    const body = repairRequestSchema.parse(req.body);
    const maxIterations = body.maxIterations ?? env.REPAIR_MAX_ITERATIONS ?? REPAIR_MAX_ITERATIONS;
    const job = await this.orchestrator.accept({
      command: body.command,
      files: body.files,
      maxIterations,
      ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
      ...(body.goal ? { goal: body.goal } : {}),
    });

    const payload: RepairAcceptedDto = { jobId: job.id, status: 'running' };
    res.status(202).location(`/api/repair/${job.id}`).json(payload);
  }

  async get(req: Request, res: Response): Promise<void> {
    const jobId = jobIdOf(req);
    const loaded = await this.orchestrator.sessions.load(jobId);
    if (!loaded) throw new HttpError(404, 'Repair job not found');
    const job = loaded.job;
    const result = job.result;
    res.json({
      jobId: job.id,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      command: job.command,
      ...(job.goal ? { goal: job.goal } : {}),
      maxIterations: job.maxIterations,
      fileCount: job.fileCount,
      iterations: result?.iterations ?? null,
      diffs: result?.diffs ?? [],
      baseline: result?.baseline ?? null,
      logs: result?.logs ?? null,
      history: result?.history ?? [],
      files: result?.files ?? null,
      ...(job.error ? { error: job.error } : {}),
      events: loaded.events,
    });
  }

  async stream(req: Request, res: Response, next: NextFunction): Promise<void> {
    let jobId: string;
    try {
      jobId = jobIdOf(req);
    } catch (err) {
      next(err);
      return;
    }
    const loaded = await this.orchestrator.sessions.load(jobId);
    if (!loaded) {
      next(new HttpError(404, 'Repair job not found'));
      return;
    }
    const lastEventId = lastEventIdOf(req);
    if (loaded.job.status !== 'running') {
      writeReplay(res, loaded.events, lastEventId);
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write('retry: 3000\n\n');

    let lastSeq = 0;
    let closed = false;
    const buffered: RepairStreamEvent[] = [];
    let mode: 'buffer' | 'live' = 'buffer';
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const finish = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    };

    const deliver = (event: RepairStreamEvent) => {
      if (closed || event.seq <= lastSeq) return;
      lastSeq = event.seq;
      writeEnvelope(res, repairToEnvelope(event), jobId, finish);
      if (!closed && event.type === 'job:completed') finish();
    };

    const unsubscribe = await this.orchestrator.sessions.subscribe(jobId, (event) => {
      if (mode === 'buffer') buffered.push(event);
      else deliver(event);
    });

    heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(': ping\n\n');
    }, 15_000);

    const fresh = await this.orchestrator.sessions.load(jobId);
    const replayIds = new Set(
      eventsAfter((fresh?.events ?? []).map(repairToEnvelope), lastEventId).map(
        (event) => event.id,
      ),
    );
    for (const event of fresh?.events ?? []) {
      lastSeq = Math.max(lastSeq, event.seq);
      if (!replayIds.has(event.id)) continue;
      writeEnvelope(res, repairToEnvelope(event), jobId, finish);
      if (closed || event.type === 'job:completed') {
        finish();
        return;
      }
    }
    mode = 'live';
    while (buffered.length > 0) {
      const event = buffered.shift();
      if (event) deliver(event);
    }
    if (fresh?.job.status !== 'running') finish();
    req.on('close', finish);
  }
}

function writeReplay(
  res: Response,
  events: readonly RepairStreamEvent[],
  lastEventId?: string,
): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
  for (const envelope of eventsAfter(events.map(repairToEnvelope), lastEventId)) {
    res.write(encodeEvent(envelope));
  }
  res.end();
}

function writeEnvelope(
  res: Response,
  envelope: AgentMeshEvent,
  jobId: string,
  finish: () => void,
): void {
  try {
    res.write(encodeEvent(envelope));
  } catch (err) {
    logger.warn({ err, jobId }, 'Repair stream write failed');
    finish();
  }
}

function encodeEvent(envelope: AgentMeshEvent): string {
  return `id: ${envelope.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

function lastEventIdOf(req: Request): string | undefined {
  const header = req.get('last-event-id');
  const query = req.query.lastEventId;
  const value = header || (typeof query === 'string' ? query : undefined);
  return value && value.trim() !== '' ? value : undefined;
}

function jobIdOf(req: Request): string {
  const parsed = repairJobParamsSchema.safeParse(req.params);
  if (!parsed.success) throw new HttpError(404, 'Repair job not found');
  return parsed.data.jobId;
}
