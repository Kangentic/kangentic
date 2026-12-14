import { describe, expect, it } from 'vitest';
import { alignDiffLines, buildPickDiff, pickLabel, type PickLineChange } from '../../src/renderer/components/dialogs/task-detail/changes/changes-pick-diff';

const original = ['a', 'b', 'c', 'd', 'e'].join('\n') + '\n';
// b replaced by B1 and B2, d removed, f added at the end.
const modified = ['a', 'B1', 'B2', 'c', 'e', 'f'].join('\n') + '\n';
const changes: PickLineChange[] = [
  { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 3 },
  { originalStartLineNumber: 4, originalEndLineNumber: 4, modifiedStartLineNumber: 4, modifiedEndLineNumber: 0 },
  { originalStartLineNumber: 5, originalEndLineNumber: 0, modifiedStartLineNumber: 6, modifiedEndLineNumber: 6 },
];

describe('alignDiffLines', () => {
  it('lays both sides out in order', () => {
    expect(alignDiffLines(original, modified, changes).map((line) => `${line.kind}${line.text}`)).toEqual([
      ' a', '-b', '+B1', '+B2', ' c', '-d', ' e', '+f',
    ]);
  });
});

describe('buildPickDiff', () => {
  it('takes a changed line with the old line it replaced', () => {
    expect(buildPickDiff(original, modified, changes, { side: 'modified', start: 2, end: 3 })).toBe('-b\n+B1\n+B2');
  });

  it('keeps a removed line that sits inside a picked range', () => {
    expect(buildPickDiff(original, modified, changes, { side: 'modified', start: 4, end: 5 })).toBe(' c\n-d\n e');
  });

  it('picks old-side lines by their old numbers', () => {
    expect(buildPickDiff(original, modified, changes, { side: 'original', start: 4, end: 4 })).toBe('-d');
  });

  it('reads CRLF text as the same lines', () => {
    const crlf = (text: string) => text.replace(/\n/g, '\r\n');
    expect(buildPickDiff(crlf(original), crlf(modified), changes, { side: 'modified', start: 6, end: 6 })).toBe('+f');
  });

  it('returns nothing for a pick past the end', () => {
    expect(buildPickDiff(original, modified, changes, { side: 'modified', start: 40, end: 41 })).toBe('');
  });
});

describe('pickLabel', () => {
  it('names one line, a range, and the old side', () => {
    expect(pickLabel({ side: 'modified', start: 3, end: 3 })).toBe('3');
    expect(pickLabel({ side: 'modified', start: 3, end: 5 })).toBe('3-5');
    expect(pickLabel({ side: 'original', start: 3, end: 5 })).toBe('old 3-5');
  });
});
