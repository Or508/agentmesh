import { useEffect, useRef } from 'react';
import type { RepairStreamEvent } from '../repairTypes.ts';

interface TermLine {
  stream: 'stdout' | 'stderr' | 'meta' | 'reason';
  text: string;
}

const LINE_CLASS: Record<TermLine['stream'], string> = {
  stdout: 'text-slate-200',
  stderr: 'text-rose-300',
  meta: 'text-sky-300',
  reason: 'text-amber-200',
};

function pushBlock(lines: TermLine[], stream: TermLine['stream'], text: string) {
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 0) lines.push({ stream, text: line });
  }
}

export function terminalLines(events: readonly RepairStreamEvent[]): TermLine[] {
  const lines: TermLine[] = [];
  for (const event of events) {
    if (event.type === 'job:started') {
      lines.push({
        stream: 'meta',
        text: `job ${event.jobId} · ${event.command} · ${event.fileCount} files`,
      });
    } else if (event.type === 'sandbox:executing') {
      lines.push({
        stream: 'meta',
        text: `iteration ${event.iteration} · executing ${event.command}`,
      });
    } else if (event.type === 'sandbox:log') {
      pushBlock(lines, event.stream, event.data);
    } else if (event.type === 'sandbox:result') {
      const timeout = event.timedOut ? ' · timed out' : '';
      lines.push({
        stream: 'meta',
        text: `iteration ${event.iteration} · exit ${event.exitCode} · ${event.durationMs} ms${timeout}`,
      });
      pushBlock(lines, 'stdout', event.stdout);
      pushBlock(lines, 'stderr', event.stderr);
    } else if (event.type === 'agent:thinking') {
      lines.push({ stream: 'meta', text: `iteration ${event.iteration} · ${event.phase}` });
      if (event.reasoning) pushBlock(lines, 'reason', event.reasoning);
      if (event.error) pushBlock(lines, 'stderr', event.error);
    } else if (event.type === 'agent:diff_generated') {
      const paths = event.files.map((file) => file.path).join(', ');
      lines.push({
        stream: 'meta',
        text: `iteration ${event.iteration} · diff ${paths || 'generated'}`,
      });
    } else if (event.type === 'job:completed') {
      lines.push({
        stream: event.status === 'RESOLVED' ? 'meta' : 'stderr',
        text: event.error
          ? `completed ${event.status} · ${event.error}`
          : `completed ${event.status} · ${event.iterations} iterations`,
      });
    }
  }
  return lines;
}

export function RepairTerminal({ events }: { events: readonly RepairStreamEvent[] }) {
  const lines = terminalLines(events);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [lines.length]);

  return (
    <div className="h-full overflow-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-5">
      {lines.length === 0 ? (
        <p className="text-slate-500">Sandbox output appears here once a job starts.</p>
      ) : (
        lines.map((line, index) => (
          <div key={index} className={`whitespace-pre-wrap ${LINE_CLASS[line.stream]}`}>
            {line.stream === 'stderr' ? 'stderr  ' : line.stream === 'stdout' ? 'stdout  ' : ''}
            {line.text}
          </div>
        ))
      )}
      <div ref={bottom} />
    </div>
  );
}
