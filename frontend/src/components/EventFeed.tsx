import { useEffect, useRef } from 'react';
import type { MeshEvent } from '../types.ts';

function agentLabel(agent: string, attempt?: number): string {
  return attempt ? `[${agent} #${attempt}]` : `[${agent}]`;
}

function describe(event: MeshEvent): string {
  switch (event.type) {
    case 'incident.created':
      return `incident created: ${event.title}`;
    case 'incident.status':
      return `status → ${event.status}${event.error ? ` (${event.error})` : ''}`;
    case 'agent.started':
      return `${agentLabel(event.agent, event.attempt)} started`;
    case 'pipeline.started':
      return `pipeline started (up to ${event.maxPatchRetries} patch retries)`;
    case 'agent.completed':
      return `${agentLabel(event.agent, event.attempt)} ${event.summary} (${event.durationMs} ms)`;
    case 'agent.failed':
      return `${agentLabel(event.agent, event.attempt)} failed in ${event.durationMs} ms: ${event.error}`;
    case 'pr.opened':
    case 'pr:opened':
      return `opened PR #${event.number}${event.dryRun ? ' (dry-run)' : ''} [${event.signStatus ?? 'unsigned'}]: ${event.url}`;
    case 'pr:updated':
      return `updated PR #${event.number}${event.dryRun ? ' (dry-run)' : ''} [${event.signStatus ?? 'unsigned'}]`;
    case 'pr.merged':
      return `merged PR #${event.number} (${event.sha.slice(0, 7)})`;
    case 'pr:skipped':
      return event.reason === 'repo_not_allowlisted'
        ? 'pull request skipped: repository is not allowlisted. The verified patch is ready to download.'
        : 'pull request skipped: no GitHub token. The verified patch is ready to download.';
    case 'loop:transition':
      return `loop ${event.previousPhase} → ${event.currentPhase} (${event.action})`;
    case 'sandbox.started':
      return `sandbox ${event.phase} started (${event.containerId.slice(0, 12)})`;
    case 'sandbox.completed':
      return `sandbox ${event.phase} completed exit ${event.exitCode} in ${event.durationMs} ms`;
    case 'sandbox.timed_out':
      return `sandbox ${event.phase} timed out after ${event.durationMs} ms (exit ${event.exitCode})`;
    case 'sandbox.log':
      return `${event.phase}${event.attempt ? `#${event.attempt}` : ''} ${event.containerId.slice(0, 12)} ${event.stream}: ${event.line}`;
    case 'triage.vision_analyzed':
      return `vision: ${event.defect}${event.texts.length ? ` · text: ${event.texts.join(', ')}` : ''}${event.suspectedFiles.length ? ` · files: ${event.suspectedFiles.join(', ')}` : ''}`;
    case 'reproduction.completed':
      return event.reproduced
        ? `failure reproduced (exit ${event.exitCode}, ${event.durationMs} ms)`
        : `failure NOT reproduced (tests passed in ${event.durationMs} ms)`;
    case 'analysis.completed':
      return `root cause (${event.confidence}): ${event.rootCause}`;
    case 'patch.proposed':
      return event.rejection
        ? `patch #${event.attempt} rejected: ${event.rejection}`
        : `patch #${event.attempt} proposed for ${event.files.join(', ')}`;
    case 'patch:normalized':
      return `patch #${event.attempt} normalized (${event.adjustments.join(', ') || 'context'}${
        event.offsets.length > 0 ? `, offset ${event.offsets.join(', ')}` : ''
      })`;
    case 'test:targeted_passed':
      return `targeted tests passed (#${event.attempt}) in ${event.durationMs} ms: ${event.files.join(', ')}; starting the full suite`;
    case 'patch:syntax_rejected':
      return `patch #${event.attempt} rejected before the sandbox: ${event.errors
        .map((error) =>
          error.line
            ? `${error.file}:${error.line} ${error.message}`
            : `${error.file} ${error.message}`,
        )
        .join('; ')}`;
    case 'patch.verification':
      return `patch #${event.attempt} ${event.passed ? 'PASSED' : 'FAILED'} verification${event.reason ? `: ${event.reason.split('\n')[0]}` : ''}`;
  }
}

function tone(event: MeshEvent): string {
  if (event.type === 'agent.failed') return 'text-rose-400';
  if (event.type === 'patch:syntax_rejected') return 'text-amber-300 font-semibold';
  if (event.type === 'patch:normalized') return 'text-sky-300';
  if (event.type === 'test:targeted_passed') return 'text-emerald-300';
  if (event.type === 'patch.verification')
    return event.passed ? 'text-emerald-300 font-semibold' : 'text-rose-400 font-semibold';
  if (event.type === 'sandbox.log' && event.stream === 'stderr') return 'text-amber-300';
  if (event.type === 'sandbox.timed_out') return 'text-rose-300';
  if (event.type === 'sandbox.completed' || event.type === 'sandbox.started')
    return 'text-slate-300';
  if (event.type === 'sandbox.log') return 'text-slate-400';
  if (event.type === 'agent.completed') return 'text-emerald-300';
  if (
    event.type === 'pr.opened' ||
    event.type === 'pr:opened' ||
    event.type === 'pr:updated' ||
    event.type === 'pr.merged'
  )
    return 'text-indigo-300';
  if (
    event.type === 'analysis.completed' ||
    event.type === 'patch.proposed' ||
    event.type === 'triage.vision_analyzed'
  )
    return 'text-violet-300';
  return 'text-slate-200';
}

export function EventFeed({ events }: { events: MeshEvent[] }) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [events.length]);

  if (events.length === 0) {
    return <p className="text-sm text-slate-500">Waiting for events…</p>;
  }

  return (
    <div className="space-y-0.5 font-mono text-xs">
      {events.map((event) => (
        <div key={event.id} className="flex gap-3">
          <span className="shrink-0 text-slate-600">
            {new Date(event.timestamp).toLocaleTimeString()}
          </span>
          <span className={`break-all ${tone(event)}`}>{describe(event)}</span>
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  );
}
