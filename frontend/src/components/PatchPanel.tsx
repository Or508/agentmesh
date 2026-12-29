import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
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

function signLabel(status: 'gpg' | 'ssh' | 'unsigned' | undefined): string {
  if (status === 'gpg') return 'Signed (GPG)';
  if (status === 'ssh') return 'Signed (SSH)';
  return 'Unsigned';
}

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

export function PatchPanel({ view, incidentId }: { view: ResolutionView; incidentId?: string }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergedSha, setMergedSha] = useState<string | null>(null);
  const latest = view.attempts.at(-1)?.attempt ?? null;

  useEffect(() => setSelected(latest), [latest]);
  useEffect(() => {
    setMergedSha(null);
    setMergeError(null);
  }, [incidentId, view.pullRequest?.number]);

  const merged = Boolean(view.merged || mergedSha);

  const merge = async () => {
    if (!incidentId) return;
    setMerging(true);
    setMergeError(null);
    try {
      const result = await api.mergePullRequest(incidentId);
      setMergedSha(result.sha);
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(false);
    }
  };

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
        {view.prSkipped && current?.proposal?.diff ? (
          <span className="text-slate-400">
            {view.prSkipped === 'repo_not_allowlisted'
              ? 'Pull request skipped (repository is not allowlisted). Download the patch to apply it yourself.'
              : 'Pull request skipped (no GitHub token). Download the patch to apply it yourself.'}
          </span>
        ) : null}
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
        <div className="flex flex-wrap items-center gap-2">
          {view.pullRequest.dryRun ? (
            <span className="rounded-md border border-indigo-800 bg-indigo-950/40 px-3 py-2 text-sm text-indigo-200">
              Dry-Run · PR #{view.pullRequest.number}
            </span>
          ) : (
            <a
              href={view.pullRequest.url}
              target="_blank"
              rel="noreferrer"
              className="rounded-md border border-indigo-800 bg-indigo-950/40 px-3 py-2 text-sm text-indigo-200 hover:border-indigo-500"
            >
              Pull request #{view.pullRequest.number} on {view.pullRequest.branch}
            </a>
          )}
          <span
            className={`rounded-md border px-3 py-2 text-sm ${
              view.pullRequest.signStatus === 'gpg' || view.pullRequest.signStatus === 'ssh'
                ? 'border-emerald-800 bg-emerald-950/40 text-emerald-200'
                : 'border-slate-700 bg-slate-900 text-slate-300'
            }`}
          >
            {signLabel(view.pullRequest.signStatus)}
          </span>
          {view.pullRequest.baseCommitSha ? (
            <code
              title={view.pullRequest.baseCommitSha}
              className="rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-300"
            >
              base {view.pullRequest.baseCommitSha.slice(0, 7)}
            </code>
          ) : null}
          {view.pullRequest.dryRun ? null : merged ? (
            <span className="rounded-md border border-emerald-800 bg-emerald-950/40 px-3 py-2 text-sm text-emerald-200">
              Merged {(view.merged?.sha ?? mergedSha)?.slice(0, 7)}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => void merge()}
              disabled={merging || !incidentId}
              className="rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {merging ? 'Merging…' : 'Merge PR'}
            </button>
          )}
          {mergeError && <p className="w-full text-xs text-rose-300">{mergeError}</p>}
        </div>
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
