/**
 * The lines a person picked in the Changes panel diff, as the small diff a
 * comment carries to the agent: each line prefixed `-` (only on the old side),
 * `+` (only on the new side) or a space (on both). A pick on the new side also
 * takes the old lines its first changed line replaced, so a reworded line
 * arrives with what it said before.
 */

/** One change between the two sides, in Monaco's `ILineChange` shape: an end of 0 means none on that side. */
export interface PickLineChange {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
}

export type PickSide = 'original' | 'modified';

/** A picked range of lines on one side of the diff, inclusive. */
export interface LinePick {
  side: PickSide;
  start: number;
  end: number;
}

interface AlignedLine {
  kind: ' ' | '-' | '+';
  originalLine: number | null;
  modifiedLine: number | null;
  text: string;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  // A final newline ends the last line; it does not start another.
  if (lines.length > 0 && lines[lines.length - 1] === '' && text.endsWith('\n')) lines.pop();
  return lines;
}

/** Both sides laid out as one sequence of unchanged, removed and added lines. */
export function alignDiffLines(original: string, modified: string, changes: readonly PickLineChange[]): AlignedLine[] {
  const originalLines = splitLines(original);
  const modifiedLines = splitLines(modified);
  const aligned: AlignedLine[] = [];
  let originalCursor = 1;
  let modifiedCursor = 1;
  const pushUnchanged = (originalUntil: number, modifiedUntil: number) => {
    while (originalCursor <= originalUntil && modifiedCursor <= modifiedUntil) {
      aligned.push({ kind: ' ', originalLine: originalCursor, modifiedLine: modifiedCursor, text: modifiedLines[modifiedCursor - 1] ?? '' });
      originalCursor++;
      modifiedCursor++;
    }
  };
  const sorted = [...changes].sort((first, second) => first.modifiedStartLineNumber - second.modifiedStartLineNumber
    || first.originalStartLineNumber - second.originalStartLineNumber);
  for (const change of sorted) {
    const hasOriginal = change.originalEndLineNumber > 0;
    const hasModified = change.modifiedEndLineNumber > 0;
    pushUnchanged(
      hasOriginal ? change.originalStartLineNumber - 1 : change.originalStartLineNumber,
      hasModified ? change.modifiedStartLineNumber - 1 : change.modifiedStartLineNumber,
    );
    if (hasOriginal) {
      for (let line = change.originalStartLineNumber; line <= change.originalEndLineNumber; line++) {
        aligned.push({ kind: '-', originalLine: line, modifiedLine: null, text: originalLines[line - 1] ?? '' });
      }
      originalCursor = change.originalEndLineNumber + 1;
    } else {
      originalCursor = change.originalStartLineNumber + 1;
    }
    if (hasModified) {
      for (let line = change.modifiedStartLineNumber; line <= change.modifiedEndLineNumber; line++) {
        aligned.push({ kind: '+', originalLine: null, modifiedLine: line, text: modifiedLines[line - 1] ?? '' });
      }
      modifiedCursor = change.modifiedEndLineNumber + 1;
    } else {
      modifiedCursor = change.modifiedStartLineNumber + 1;
    }
  }
  pushUnchanged(originalLines.length, modifiedLines.length);
  return aligned;
}

/** The label a pick goes by: `12`, `12-14`, or `old 12-14` on the old side. */
export function pickLabel(pick: LinePick): string {
  const range = pick.start === pick.end ? `${pick.start}` : `${pick.start}-${pick.end}`;
  return pick.side === 'original' ? `old ${range}` : range;
}

/** The picked lines as a small diff. */
export function buildPickDiff(original: string, modified: string, changes: readonly PickLineChange[], pick: LinePick): string {
  const aligned = alignDiffLines(original, modified, changes);
  const lineOf = (entry: AlignedLine) => (pick.side === 'modified' ? entry.modifiedLine : entry.originalLine);
  let first = -1;
  let last = -1;
  aligned.forEach((entry, index) => {
    const line = lineOf(entry);
    if (line === null || line < pick.start || line > pick.end) return;
    if (first === -1) first = index;
    last = index;
  });
  if (first === -1) return '';
  // The old lines a picked added line replaced, directly above it.
  if (pick.side === 'modified' && aligned[first].kind === '+') {
    while (first > 0 && aligned[first - 1].kind === '-') first--;
  }
  return aligned.slice(first, last + 1).map((entry) => `${entry.kind}${entry.text}`).join('\n');
}
