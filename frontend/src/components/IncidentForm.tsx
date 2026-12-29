import { useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import { api } from '../lib/api.ts';
import type { IncidentSummary } from '../types.ts';

const MAX_IMAGE_BYTES = 1_400_000;
const ACCEPTED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const INPUT_CLASS =
  'w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-sky-500 disabled:cursor-not-allowed disabled:opacity-50';

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!ACCEPTED.has(file.type)) {
      reject(new Error('Use a PNG, JPEG, WebP, or GIF screenshot'));
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      reject(new Error('Screenshot must be smaller than 1.4 MB'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read the screenshot'));
    reader.readAsDataURL(file);
  });
}

function imageFile(data: DataTransfer | null): File | undefined {
  return [...(data?.files ?? [])].find((file) => file.type.startsWith('image/'));
}

export function IncidentForm({ onCreated }: { onCreated: (incident: IncidentSummary) => void }) {
  const [title, setTitle] = useState('');
  const [logs, setLogs] = useState('');
  const [repository, setRepository] = useState('');
  const [branch, setBranch] = useState('');
  const [testCommand, setTestCommand] = useState('');
  const [screenshot, setScreenshot] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const attach = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      setScreenshot(await readImage(file));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    const url = repository.trim();
    const ref = branch.trim();
    const command = testCommand.trim();
    try {
      const incident = await api.createIncident({
        title,
        logs,
        source: 'manual',
        ...(url && {
          repository: { url, ...(ref && { ref }), ...(command && { testCommand: command }) },
        }),
        ...(screenshot && { screenshot }),
      });
      onCreated(incident);
      setTitle('');
      setLogs('');
      setRepository('');
      setBranch('');
      setTestCommand('');
      setScreenshot(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLFormElement>) => {
    const file = imageFile(event.clipboardData);
    if (!file) return;
    event.preventDefault();
    void attach(file);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    void attach(imageFile(event.dataTransfer));
  };

  return (
    <form onSubmit={submit} onPaste={onPaste} className="space-y-3">
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Incident title, e.g. checkout total goes negative"
        required
        className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm outline-none focus:border-sky-500"
      />
      <textarea
        value={logs}
        onChange={(e) => setLogs(e.target.value)}
        placeholder="Paste failing test output or incident logs"
        rows={5}
        className="w-full resize-y rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs outline-none focus:border-sky-500"
      />
      <div className="space-y-2">
        <div>
          <input
            value={repository}
            onChange={(e) => setRepository(e.target.value)}
            placeholder="Repository (optional), e.g. owner/repo"
            aria-label="Repository"
            aria-describedby="incident-repository-hint"
            className={INPUT_CLASS}
          />
          <p id="incident-repository-hint" className="mt-1 text-[11px] text-slate-500">
            Leave empty to run the sample project.
          </p>
        </div>
        <input
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
          placeholder="Branch, tag, or commit (default main)"
          aria-label="Branch"
          disabled={!repository.trim()}
          className={INPUT_CLASS}
        />
        <input
          value={testCommand}
          onChange={(e) => setTestCommand(e.target.value)}
          placeholder="Test command (auto-detected)"
          aria-label="Test command"
          maxLength={500}
          disabled={!repository.trim()}
          className={`${INPUT_CLASS} font-mono`}
        />
      </div>
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`rounded-md border border-dashed px-3 py-3 ${
          dragging ? 'border-sky-400 bg-sky-950/40' : 'border-slate-700 bg-slate-950/40'
        }`}
      >
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => {
            void attach(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        {screenshot ? (
          <div className="flex items-start gap-3">
            <img
              src={screenshot}
              alt="Attached bug screenshot"
              className="h-20 w-28 rounded border border-slate-700 object-cover"
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-slate-300">Screenshot attached</p>
              <p className="mt-1 text-[11px] text-slate-500">Vision triage will read this image.</p>
              <button
                type="button"
                onClick={() => setScreenshot(null)}
                className="mt-2 text-xs text-rose-300 hover:text-rose-200"
              >
                Remove
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="w-full text-left text-xs text-slate-400"
          >
            Drop a screenshot, click to browse, or press Ctrl+V to paste an image.
          </button>
        )}
      </div>
      {error && <p className="text-xs text-rose-400">{error}</p>}
      <button
        type="submit"
        disabled={submitting || !title.trim()}
        className="w-full rounded-md bg-sky-600 px-3 py-2 text-sm font-medium hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitting ? 'Submitting…' : 'Submit incident'}
      </button>
    </form>
  );
}
