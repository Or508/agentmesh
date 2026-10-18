import { useEffect, useState } from 'react';
import { downloadText, formatDuration } from '../lib/format.ts';
import type { AttemptView, ResolutionView } from '../lib/resolution.ts';
import { DiffView } from './DiffView.tsx';

type Verdict = 'passed' | 'failed' | 'pending' | 'rejected';

function verdictOf(attempt: AttemptView): Verdict {
  if (attempt.proposal?.rejection) return 'rejected';
  if (!attempt.verification) return 'pending';
  return attempt.verification.passed ? 'passed' : 'failed';
}

const VERDICT_STYLES: Record<Verdict, { label: string; className: string }> = {
  passed: {
    label: 'Tests passed',
    className: 'bg-emerald-500/15 text-emerald-300 border-emerald-700',
  },
  failed: { label: 'Tests failed', className: 'bg-rose-500/15 text-rose-300 border-rose-800' },
  rejected: { label: 'Rejected', className: 'bg-amber-500/15 text-amber-300 border-amber-800' },
  pending: {
    label: 'Verifying…',
    className: 'bg-sky-500/15 text-sky-300 border-sky-800 animate-pulse',
  },
};

function OutcomeBanner({ view }: { view: ResolutionView }) {
  const finalAttempt = view.attempts.at(-1);
  let tone = 'border-slate-700 bg-slate-800/40 text-slate-300';
  let message: string | null = null;

  if (view.status === 'resolved' && finalAttempt) {
    tone = 'border-emerald-700 bg-emerald-950/40 text-emerald-200';
    message = `Fix verified: all container tests passed on attempt ${finalAttempt.attempt}.`;
  } else if (view.status === 'unreproducible') {
    tone = 'border-amber-700 bg-amber-950/30 text-amber-200';
    message = 'The test suite passed in the sandbox, so the failure could not be reproduced.';
  } else if (view.status === 'failed') {
    tone = 'border-rose-800 bg-rose-950/40 text-rose-200';
    message = view.error ?? 'The incident pipeline failed.';
  } else if (view.status) {
    message = `In progress: ${view.status}…`;
  }

  return message ? (
    <div className={`rounded-md border px-3 py-2 text-sm ${tone}`}>{message}</div>
  ) : null;
}

export function PatchPanel({ view }: { view: ResolutionView }) {
  const [selected, setSelected] = useState<number | null>(null);
  const latest = view.attempts.at(-1)?.attempt ?? null;

  useEffect(() => setSelected(latest), [latest]);

  const current =
    view.attempts.find((attempt) => attempt.attempt === selected) ?? view.attempts.at(-1);
  const retriesUsed = Math.max(0, view.attempts.length - 1);

  return (
    <div className="space-y-3">
      <OutcomeBanner view={view} />

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
        <span
          className={`rounded-full border px-2 py-0.5 ${
            retriesUsed > 0 ? 'border-amber-700 bg-amber-500/10 text-amber-200' : 'border-slate-700'
          }`}
        >
          Retries {retriesUsed}/{view.maxPatchRetries}
        </span>
        {current?.proposal?.diff ? (
          <button
            type="button"
            onClick={() =>
              downloadText(
                `agentmesh-attempt-${current.attempt}.patch`,
                current.proposal!.diff,
                'text/x-patch',
              )
            }
            className="rounded-md border border-slate-700 px-2.5 py-1 text-slate-200 hover:border-sky-600 hover:text-sky-200"
          >
            Download patch
          </button>
        ) : null}
      </div>

      {view.analysis && (
        <div className="rounded-md border border-slate-800 bg-slate-950/60 p-3 text-sm">
          <div className="mb-1 flex items-center gap-2 text-xs uppercase tracking-wider text-slate-500">
            Root cause <span className="normal-case">· confidence {view.analysis.confidence}</span>
          </div>
          <p className="text-slate-200">{view.analysis.rootCause}</p>
        </div>
      )}

      {view.pullRequest && (
        <a
          href={view.pullRequest.url}
          target="_blank"
          rel="noreferrer"
          className="block rounded-md border border-indigo-800 bg-indigo-950/40 px-3 py-2 text-sm text-indigo-200 hover:border-indigo-500"
        >
          Pull request #{view.pullRequest.number} on {view.pullRequest.branch}
        </a>
      )}

      {view.attempts.length === 0 ? (
        <p className="text-sm text-slate-500">No patch generated yet.</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {view.attempts.map((attempt) => {
              const verdict = VERDICT_STYLES[verdictOf(attempt)];
              const active = attempt.attempt === current?.attempt;
              return (
                <button
                  key={attempt.attempt}
                  onClick={() => setSelected(attempt.attempt)}
                  className={`rounded-md border px-2.5 py-1 text-xs ${verdict.className} ${active ? 'ring-1 ring-slate-300' : 'opacity-70 hover:opacity-100'}`}
                >
                  Attempt {attempt.attempt} · {verdict.label}
                </button>
              );
            })}
          </div>

          {current?.proposal && (
            <div className="space-y-2">
              <p className="text-sm text-slate-300">{current.proposal.explanation}</p>
              {current.verification?.reason && (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-rose-900 bg-rose-950/30 p-2 font-mono text-xs text-rose-200">
                  {current.verification.reason}
                </pre>
              )}
              {current.verification && !current.verification.reason && (
                <p className="text-xs text-slate-500">
                  Sandbox exit code {current.verification.exitCode ?? 'n/a'} ·{' '}
                  {formatDuration(current.verification.durationMs)}
                </p>
              )}
              {current.proposal.diff ? (
                <DiffView diff={current.proposal.diff} />
              ) : (
                <p className="text-sm text-amber-300">{current.proposal.rejection}</p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
