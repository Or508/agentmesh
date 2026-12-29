import { useMemo, useState } from 'react';

type DiffLineKind = 'file' | 'hunk' | 'add' | 'remove' | 'context' | 'meta';

interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNumber?: number;
  newNumber?: number;
}

interface SideCell {
  text: string;
  number?: number;
  marker: ' ' | '+' | '-';
}

type SideRow =
  | { kind: 'file'; text: string }
  | { kind: 'hunk'; text: string }
  | { kind: 'row'; left?: SideCell; right?: SideCell };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diff.split('\n')) {
    const text = raw.replace(/\r$/, '');
    if (text.startsWith('diff --git')) {
      lines.push({ kind: 'file', text: text.replace(/^diff --git a\/(\S+) b\/\S+$/, '$1') });
    } else if (text.startsWith('--- ') || text.startsWith('+++ ')) {
      continue;
    } else if (HUNK_HEADER.test(text)) {
      const [, oldStart, newStart] = HUNK_HEADER.exec(text)!;
      oldLine = Number(oldStart);
      newLine = Number(newStart);
      lines.push({ kind: 'hunk', text });
    } else if (text.startsWith('+')) {
      lines.push({ kind: 'add', text: text.slice(1), newNumber: newLine++ });
    } else if (text.startsWith('-')) {
      lines.push({ kind: 'remove', text: text.slice(1), oldNumber: oldLine++ });
    } else if (text.startsWith('\\')) {
      lines.push({ kind: 'meta', text });
    } else if (text.startsWith(' ')) {
      lines.push({
        kind: 'context',
        text: text.slice(1),
        oldNumber: oldLine++,
        newNumber: newLine++,
      });
    }
  }
  return lines;
}

function toSideBySide(lines: DiffLine[]): SideRow[] {
  const rows: SideRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.kind === 'file' || line.kind === 'hunk') {
      rows.push(
        line.kind === 'file'
          ? { kind: 'file', text: line.text }
          : { kind: 'hunk', text: line.text },
      );
      index += 1;
      continue;
    }
    if (line.kind !== 'remove' && line.kind !== 'add') {
      rows.push({
        kind: 'row',
        left: { text: line.text, number: line.oldNumber, marker: ' ' },
        right: { text: line.text, number: line.newNumber, marker: ' ' },
      });
      index += 1;
      continue;
    }

    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (index < lines.length && lines[index]?.kind === 'remove') removed.push(lines[index++]!);
    while (index < lines.length && lines[index]?.kind === 'add') added.push(lines[index++]!);
    const count = Math.max(removed.length, added.length);
    for (let row = 0; row < count; row += 1) {
      const before = removed[row];
      const after = added[row];
      rows.push({
        kind: 'row',
        ...(before && {
          left: { text: before.text, number: before.oldNumber, marker: '-' as const },
        }),
        ...(after && {
          right: { text: after.text, number: after.newNumber, marker: '+' as const },
        }),
      });
    }
  }
  return rows;
}

const ROW_STYLES: Record<DiffLineKind, string> = {
  file: 'bg-slate-800 text-slate-200 font-semibold',
  hunk: 'bg-sky-950/50 text-sky-300',
  add: 'bg-emerald-950/60 text-emerald-200',
  remove: 'bg-rose-950/60 text-rose-200',
  context: 'text-slate-300',
  meta: 'text-slate-500 italic',
};

const MARKERS: Partial<Record<DiffLineKind, string>> = { add: '+', remove: '-' };

function cellClass(marker: SideCell['marker'] | undefined): string {
  if (marker === '-') return 'bg-rose-950/60 text-rose-200';
  if (marker === '+') return 'bg-emerald-950/60 text-emerald-200';
  return 'text-slate-300';
}

function SideCellView({ cell }: { cell?: SideCell }) {
  return (
    <div className={`grid grid-cols-[2.5rem_1fr] ${cellClass(cell?.marker)}`}>
      <span className="select-none px-2 text-right text-slate-600">{cell?.number ?? ''}</span>
      <span className="whitespace-pre pr-3">
        <span className="select-none opacity-70">
          {cell?.marker === ' ' ? '' : (cell?.marker ?? '')}
        </span>
        {cell?.text ?? ''}
      </span>
    </div>
  );
}

export function DiffView({ diff }: { diff: string }) {
  const [mode, setMode] = useState<'split' | 'unified'>('split');
  const lines = useMemo(() => parseDiff(diff), [diff]);
  const side = useMemo(() => toSideBySide(lines), [lines]);

  return (
    <div className="space-y-2">
      <div className="flex gap-1 text-xs">
        <button
          type="button"
          onClick={() => setMode('split')}
          className={`rounded-md border px-2 py-1 ${mode === 'split' ? 'border-sky-600 text-sky-200' : 'border-slate-700 text-slate-400'}`}
        >
          Side by side
        </button>
        <button
          type="button"
          onClick={() => setMode('unified')}
          className={`rounded-md border px-2 py-1 ${mode === 'unified' ? 'border-sky-600 text-sky-200' : 'border-slate-700 text-slate-400'}`}
        >
          Unified
        </button>
      </div>
      {mode === 'unified' ? (
        <div className="overflow-x-auto rounded-md border border-slate-800 bg-slate-950 font-mono text-xs">
          <table className="w-full border-collapse">
            <tbody>
              {lines.map((line, index) =>
                line.kind === 'file' || line.kind === 'hunk' ? (
                  <tr key={index} className={ROW_STYLES[line.kind]}>
                    <td colSpan={4} className="px-3 py-1 whitespace-pre">
                      {line.text}
                    </td>
                  </tr>
                ) : (
                  <tr key={index} className={ROW_STYLES[line.kind]}>
                    <td className="w-10 select-none px-2 text-right text-slate-600">
                      {line.oldNumber ?? ''}
                    </td>
                    <td className="w-10 select-none px-2 text-right text-slate-600">
                      {line.newNumber ?? ''}
                    </td>
                    <td className="w-4 select-none text-center opacity-70">
                      {MARKERS[line.kind] ?? ''}
                    </td>
                    <td className="whitespace-pre pr-3">{line.text}</td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-md border border-slate-800 bg-slate-950 font-mono text-xs">
          <div className="min-w-[44rem]">
          <div className="grid grid-cols-2 border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-500">
            <div className="px-3 py-1">Original</div>
            <div className="border-l border-slate-800 px-3 py-1">Proposed</div>
          </div>
          {side.map((row, index) =>
            row.kind === 'file' || row.kind === 'hunk' ? (
              <div key={index} className={`px-3 py-1 ${ROW_STYLES[row.kind]}`}>
                {row.text}
              </div>
            ) : (
              <div key={index} className="grid grid-cols-2 border-t border-slate-900">
                <SideCellView cell={row.left} />
                <div className="border-l border-slate-800">
                  <SideCellView cell={row.right} />
                </div>
              </div>
            ),
          )}
          </div>
        </div>
      )}
    </div>
  );
}
