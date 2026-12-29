import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useRepairStream } from '../hooks/useRepairStream.ts';
import { api } from '../lib/api.ts';
import { downloadText } from '../lib/format.ts';
import { zipTextFiles } from '../lib/zip.ts';
import {
  currentIteration,
  repairUiStatus,
  type RepairFile,
  type RepairJob,
  type RepairUiStatus,
  type WorkspaceDraft,
} from '../repairTypes.ts';
import { DiffView } from './DiffView.tsx';
import { Panel } from './Panel.tsx';
import { RepairTerminal } from './RepairTerminal.tsx';

const FIELD =
  'w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-sky-500';

const STATUS_STYLE: Record<RepairUiStatus, string> = {
  idle: 'bg-slate-700/60 text-slate-300',
  running: 'bg-sky-500/15 text-sky-300',
  verifying: 'bg-amber-500/15 text-amber-200',
  success: 'bg-emerald-500/15 text-emerald-300',
  failed: 'bg-rose-500/15 text-rose-300',
};

const STATUS_LABEL: Record<RepairUiStatus, string> = {
  idle: 'Idle',
  running: 'Running',
  verifying: 'Verifying',
  success: 'Success',
  failed: 'Failed',
};

function draftId(): string {
  return crypto.randomUUID();
}

function pathProblem(path: string): string | null {
  const value = path.trim();
  if (!value) return 'Each file needs a relative path.';
  if (value.length > 240 || /[\u0000-\u001f:\\]/.test(value) || value.startsWith('/')) {
    return `Path is not a relative workspace path: ${value}`;
  }
  if (value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return `Path escapes the workspace: ${value}`;
  }
  return null;
}

async function readLocalFiles(list: FileList): Promise<WorkspaceDraft[]> {
  const drafts: WorkspaceDraft[] = [];
  for (const file of list) {
    const path = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
    const content = await file.text();
    if (content.includes('\u0000')) {
      throw new Error(`${path} is not a text file`);
    }
    drafts.push({ id: draftId(), path, content });
  }
  return drafts;
}

export function RepairWorkspace() {
  const [command, setCommand] = useState('npm test');
  const [goal, setGoal] = useState('');
  const [files, setFiles] = useState<WorkspaceDraft[]>([
    { id: draftId(), path: '', content: '' },
  ]);
  const [selectedId, setSelectedId] = useState(files[0]?.id ?? '');
  const [jobId, setJobId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [job, setJob] = useState<RepairJob | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [diffIndex, setDiffIndex] = useState(0);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    folderPicker.current?.setAttribute('webkitdirectory', '');
    folderPicker.current?.setAttribute('directory', '');
  }, []);
  const { events, connection } = useRepairStream(jobId);

  const completed = [...events].reverse().find((event) => event.type === 'job:completed');
  const status = repairUiStatus(events, pending || (jobId !== null && completed === undefined));
  const iteration = currentIteration(events);
  const diffs =
    job?.diffs ??
    (completed?.type === 'job:completed' ? completed.diffs : []);
  const resultFiles: RepairFile[] | null =
    job?.files ?? (completed?.type === 'job:completed' ? completed.files : null);
  const activeDiff = diffs[diffIndex] ?? diffs.at(-1) ?? '';
  const selected = files.find((file) => file.id === selectedId) ?? files[0];

  const completedSeq = completed?.seq;
  useEffect(() => {
    if (!jobId || completedSeq === undefined) return;
    let cancelled = false;
    api
      .getRepair(jobId)
      .then((record) => {
        if (!cancelled) setJob(record);
      })
      .catch((err: unknown) => {
        if (!cancelled) setSubmitError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, completedSeq]);

  useEffect(() => {
    setDiffIndex(Math.max(0, diffs.length - 1));
  }, [diffs.length, jobId]);

  const formError = useMemo(() => {
    if (!command.trim()) return 'A test command is required.';
    const filled = files.filter((file) => file.path.trim() || file.content.length > 0);
    if (filled.length === 0) return 'Add at least one source file.';
    for (const file of filled) {
      const problem = pathProblem(file.path);
      if (problem) return problem;
    }
    const paths = filled.map((file) => file.path.trim());
    if (new Set(paths).size !== paths.length) return 'File paths must be unique.';
    return null;
  }, [command, files]);

  const replaceFiles = (incoming: WorkspaceDraft[]) => {
    setFiles((current) => {
      const next = [...current.filter((file) => file.path.trim() || file.content.length > 0)];
      for (const file of incoming) {
        const index = next.findIndex((item) => item.path === file.path);
        if (index === -1) next.push(file);
        else next[index] = { ...next[index]!, content: file.content };
      }
      return next.length > 0 ? next : incoming;
    });
    const first = incoming[0];
    if (first) setSelectedId(first.id);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setAttempted(true);
    if (formError || status === 'running' || status === 'verifying') return;
    setPending(true);
    setSubmitError(null);
    setJob(null);
    setAccepted(false);
    setJobId(null);
    try {
      const created = await api.createRepair({
        command: command.trim(),
        files: files
          .filter((file) => file.path.trim())
          .map((file) => ({ path: file.path.trim(), content: file.content })),
        ...(goal.trim() ? { goal: goal.trim() } : {}),
      });
      setJobId(created.jobId);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const exportTree = () => {
    if (!resultFiles || !jobId) return;
    const blob = zipTextFiles(resultFiles.map((file) => ({ path: file.path, content: file.content })));
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `repair-${jobId}.zip`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const verified = status === 'success' && resultFiles !== null;

  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-4 p-4 xl:grid-cols-[24rem_minmax(0,1fr)]">
      <Panel
        title="Workspace"
        actions={
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[status]}`}>
            {STATUS_LABEL[status]}
            {iteration !== null && status !== 'idle' ? ` · ${iteration}` : ''}
          </span>
        }
      >
        <form onSubmit={(event) => void submit(event)} className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Test command</span>
            <input
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              className={FIELD}
              spellCheck={false}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Goal</span>
            <input
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder="Optional note for the repair model"
              className={FIELD}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => filePicker.current?.click()}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:border-slate-500"
            >
              Load files
            </button>
            <button
              type="button"
              onClick={() => folderPicker.current?.click()}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:border-slate-500"
            >
              Load folder
            </button>
            <button
              type="button"
              onClick={() => {
                const file = { id: draftId(), path: '', content: '' };
                setFiles((current) => [...current, file]);
                setSelectedId(file.id);
              }}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:border-slate-500"
            >
              New file
            </button>
          </div>
          <input
            ref={filePicker}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const list = event.target.files;
              event.target.value = '';
              if (!list || list.length === 0) return;
              void readLocalFiles(list).then(replaceFiles).catch((err: unknown) => {
                setSubmitError(err instanceof Error ? err.message : String(err));
              });
            }}
          />
          <input
            ref={folderPicker}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const list = event.target.files;
              event.target.value = '';
              if (!list || list.length === 0) return;
              void readLocalFiles(list)
                .then(replaceFiles)
                .catch((err: unknown) => {
                  setSubmitError(err instanceof Error ? err.message : String(err));
                });
            }}
          />
          <ul className="max-h-28 space-y-1 overflow-auto">
            {files.map((file) => (
              <li key={file.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(file.id)}
                  className={`w-full truncate rounded px-2 py-1 text-left font-mono text-xs ${
                    file.id === selected?.id ? 'bg-slate-800 text-slate-100' : 'text-slate-400'
                  }`}
                >
                  {file.path || 'untitled'}
                </button>
              </li>
            ))}
          </ul>
          {selected && (
            <div className="space-y-2">
              <input
                value={selected.path}
                onChange={(event) => {
                  const path = event.target.value;
                  setFiles((current) =>
                    current.map((file) => (file.id === selected.id ? { ...file, path } : file)),
                  );
                }}
                placeholder="src/math.js"
                spellCheck={false}
                className={`${FIELD} font-mono text-xs`}
              />
              <textarea
                value={selected.content}
                onChange={(event) => {
                  const content = event.target.value;
                  setFiles((current) =>
                    current.map((file) => (file.id === selected.id ? { ...file, content } : file)),
                  );
                }}
                rows={12}
                spellCheck={false}
                placeholder="File contents"
                className={`${FIELD} resize-y font-mono text-xs`}
              />
              <button
                type="button"
                onClick={() => {
                  const next = files.filter((file) => file.id !== selected.id);
                  const replacement =
                    next.length > 0 ? next : [{ id: draftId(), path: '', content: '' }];
                  setFiles(replacement);
                  setSelectedId(replacement[0]?.id ?? '');
                }}
                className="text-xs text-rose-300 hover:text-rose-200"
              >
                Remove file
              </button>
            </div>
          )}
          {(submitError || (attempted && formError)) && (
            <p className="text-xs text-rose-400">{submitError ?? formError}</p>
          )}
          <p className="text-[11px] text-slate-500">
            Stream {connection}
            {jobId ? ` · ${jobId}` : ''}
          </p>
          <button
            type="submit"
            disabled={Boolean(formError) || status === 'running' || status === 'verifying'}
            className="w-full rounded-md bg-sky-600 px-3 py-2 text-sm font-medium hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {status === 'running' || status === 'verifying' ? 'Repair in progress' : 'Run repair'}
          </button>
        </form>
      </Panel>

      <div className="flex min-h-0 flex-col gap-4">
        <Panel title="Execution" className="min-h-64 flex-1">
          <RepairTerminal events={events} />
        </Panel>
        <Panel
          title="Verified patch"
          className="min-h-64 flex-1"
          actions={
            <div className="flex items-center gap-2">
              {diffs.length > 1 && (
                <select
                  value={diffIndex}
                  onChange={(event) => setDiffIndex(Number(event.target.value))}
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
                >
                  {diffs.map((_, index) => (
                    <option key={index} value={index}>
                      Iteration {index + 1}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                disabled={!verified || accepted}
                onClick={() => setAccepted(true)}
                className="rounded-md border border-emerald-700 px-2 py-1 text-xs text-emerald-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {accepted ? 'Accepted' : 'Accept patch'}
              </button>
              <button
                type="button"
                disabled={!accepted || !resultFiles}
                onClick={exportTree}
                className="rounded-md bg-emerald-700 px-2 py-1 text-xs text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                Download tree
              </button>
            </div>
          }
        >
          {activeDiff ? (
            <DiffView diff={activeDiff} />
          ) : (
            <p className="text-sm text-slate-500">
              {status === 'success'
                ? 'The command passed without a code change.'
                : 'The side-by-side diff appears when the agent proposes a patch.'}
            </p>
          )}
          {verified && resultFiles && (
            <div className="mt-3 flex flex-wrap gap-2">
              {resultFiles.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => downloadText(file.path.split('/').pop() || file.path, file.content)}
                  className="rounded border border-slate-700 px-2 py-1 font-mono text-[11px] text-slate-300"
                >
                  {file.path}
                </button>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
