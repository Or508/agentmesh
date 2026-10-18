import { useMemo } from 'react';

type DiffLineKind = 'file' | 'hunk' | 'add' | 'remove' | 'context' | 'meta';

interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNumber?: number;
  newNumber?: number;
}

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

const ROW_STYLES: Record<DiffLineKind, string> = {
  file: 'bg-slate-800 text-slate-200 font-semibold',
  hunk: 'bg-sky-950/50 text-sky-300',
  add: 'bg-emerald-950/60 text-emerald-200',
  remove: 'bg-rose-950/60 text-rose-200',
  context: 'text-slate-300',
  meta: 'text-slate-500 italic',
};

const MARKERS: Partial<Record<DiffLineKind, string>> = { add: '+', remove: '-' };

export function DiffView({ diff }: { diff: string }) {
  const lines = useMemo(() => parseDiff(diff), [diff]);

  return (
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
  );
}
