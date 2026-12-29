import { useEffect, useState, type FormEvent } from 'react';
import { api, type AutomationJob } from '../lib/api.ts';
import { Panel } from './Panel.tsx';

const FIELD =
  'w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-sky-500';

const STATUS_STYLE: Record<AutomationJob['status'], string> = {
  running: 'bg-sky-500/15 text-sky-300',
  completed: 'bg-emerald-500/15 text-emerald-300',
  failed: 'bg-rose-500/15 text-rose-300',
  rejected: 'bg-amber-500/15 text-amber-200',
};

export function AutomationWorkspace() {
  const [task, setTask] = useState('Print the sum of 2 and 3 with node.');
  const [filePath, setFilePath] = useState('');
  const [fileContent, setFileContent] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<AutomationJob | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const load = () => {
      api
        .getAutomation(jobId)
        .then((next) => {
          if (cancelled) return;
          setJob(next);
          setPending(false);
          if (next.status !== 'running' && timer) clearInterval(timer);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : String(err));
          setPending(false);
        });
    };

    load();
    timer = setInterval(load, 1000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [jobId]);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = task.trim();
    if (!trimmed) {
      setError('Describe the task to run in the sandbox.');
      return;
    }
    const path = filePath.trim();
    if (path.length === 0 && fileContent.length > 0) {
      setError('A workspace file needs a relative path.');
      return;
    }
    setError(null);
    setJob(null);
    setPending(true);
    void api
      .createAutomation({
        task: trimmed,
        timeoutMs: 15_000,
        ...(path ? { files: [{ path, content: fileContent }] } : {}),
      })
      .then((accepted) => setJobId(accepted.jobId))
      .catch((err: unknown) => {
        setPending(false);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  const status = job?.status ?? (pending ? 'running' : null);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 lg:grid-cols-[24rem_minmax(0,1fr)]">
      <Panel title="Sandbox task">
        <form className="space-y-3" onSubmit={onSubmit}>
          <p className="text-xs leading-5 text-slate-400">
            The model plans up to five commands. Each command runs in a fresh isolated container
            with no network. A shell is rejected before Docker starts.
          </p>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Task</span>
            <textarea
              value={task}
              onChange={(event) => setTask(event.target.value)}
              rows={6}
              className={`${FIELD} resize-y`}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Workspace file path</span>
            <input
              value={filePath}
              onChange={(event) => setFilePath(event.target.value)}
              placeholder="main.js"
              spellCheck={false}
              className={`${FIELD} font-mono text-xs`}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Workspace file</span>
            <textarea
              value={fileContent}
              onChange={(event) => setFileContent(event.target.value)}
              rows={8}
              spellCheck={false}
              placeholder="Optional file mounted at /workspace"
              className={`${FIELD} resize-y font-mono text-xs`}
            />
          </label>
          <button
            type="submit"
            disabled={pending || job?.status === 'running'}
            className="rounded-md bg-sky-500 px-3 py-1.5 text-sm font-medium text-slate-950 disabled:opacity-50"
          >
            Run in sandbox
          </button>
          {error && <p className="text-xs text-rose-300">{error}</p>}
        </form>
      </Panel>

      <Panel
        title="Plan and sandbox output"
        actions={
          status ? (
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] uppercase ${STATUS_STYLE[status]}`}
            >
              {status}
            </span>
          ) : undefined
        }
      >
        {!job && !pending && (
          <p className="text-sm text-slate-500">
            Submit a task to see the plan and command output.
          </p>
        )}
        {pending && !job && <p className="text-sm text-slate-400">Starting the sandbox job…</p>}
        {job && (
          <div className="space-y-4">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Summary
              </p>
              <p className="mt-1 text-sm text-slate-200">
                {job.summary || 'Waiting for the plan…'}
              </p>
              {job.error && <p className="mt-2 text-xs text-rose-300">{job.error}</p>}
            </div>
            <ol className="space-y-3">
              {job.steps.map((step, index) => (
                <li
                  key={`${step.argv.join('\0')}-${index}`}
                  className="rounded-lg border border-slate-800"
                >
                  <div className="flex items-center justify-between gap-3 border-b border-slate-800 px-3 py-2">
                    <code className="truncate text-xs text-slate-100">{step.argv.join(' ')}</code>
                    <span className="shrink-0 text-[10px] uppercase text-slate-500">
                      {step.skipped ? 'skipped' : `exit ${step.exitCode ?? '—'}`}
                    </span>
                  </div>
                  <p className="px-3 py-2 text-xs text-slate-400">{step.rationale}</p>
                  {(step.stdout || step.stderr) && (
                    <pre className="overflow-auto border-t border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-300">
                      {step.stdout}
                      {step.stderr}
                    </pre>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
      </Panel>
    </div>
  );
}
