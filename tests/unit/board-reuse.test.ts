/**
 * Which boards stay mounted across a version change (#1527). A wrong keep shows the owner a board
 * from the version before under the new version's number, so every reason to load is pinned here.
 */
import { describe, expect, it } from 'vitest';
import { boardsToKeep, linkedFilesKey, type ShownBoard } from '../../src/artifact-viewer/board-reuse';
import type { CanvasBoard } from '../../src/shared/artifacts/canvas-manifest';
import type { VersionDigest } from '../../src/shared/artifacts/local-artifacts';

const board = (file: string, extra: Partial<CanvasBoard> = {}): CanvasBoard => ({ file, title: file, width: 900, ...extra });
const shown = (boards: CanvasBoard[], played: number[] = []): ShownBoard[] => boards.map((entry, index) => ({ board: entry, played: played.includes(index), loaded: true }));
const digest = (files: Record<string, string | null>): VersionDigest => ({ files: { 'canvas.json': 'manifest', ...files } });

describe('boardsToKeep', () => {
  const before = [board('a.html'), board('b.html'), board('c.html')];
  const beforeDigest = digest({ 'a.html': 'a1', 'b.html': 'b1', 'c.html': 'c1', 'kit/styles.css': 'kit1' });

  it('keeps the boards whose page is the same bytes and loads the one that changed', () => {
    const next = digest({ 'a.html': 'a1', 'b.html': 'b2', 'c.html': 'c1', 'kit/styles.css': 'kit1' });
    expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards: before, digest: next })).toEqual([0, null, 2]);
  });

  it('follows a board to its new place, and loads a board the version added', () => {
    const boards = [board('c.html'), board('d.html'), board('a.html')];
    const next = digest({ 'a.html': 'a1', 'c.html': 'c1', 'd.html': 'd1', 'kit/styles.css': 'kit1' });
    expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards, digest: next })).toEqual([2, null, 0]);
  });

  it('loads every board when a file they may link changed, was added or went', () => {
    const changed = digest({ 'a.html': 'a1', 'b.html': 'b1', 'c.html': 'c1', 'kit/styles.css': 'kit2' });
    const added = digest({ 'a.html': 'a1', 'b.html': 'b1', 'c.html': 'c1', 'kit/styles.css': 'kit1', 'shot.png': 'shot' });
    const gone = digest({ 'a.html': 'a1', 'b.html': 'b1', 'c.html': 'c1' });
    for (const next of [changed, added, gone]) {
      expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards: before, digest: next })).toEqual([null, null, null]);
    }
  });

  it('loads a board whose title, width, options or fidelity changed, since its header is drawn from them', () => {
    const variants: CanvasBoard[] = [
      board('a.html', { title: 'Renamed' }),
      board('a.html', { width: 1200 }),
      board('a.html', { options: [{ label: 'A1', picked: true }] }),
      board('a.html', { fidelity: 'wireframe' }),
    ];
    for (const variant of variants) {
      const boards = [variant, before[1], before[2]];
      expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards, digest: beforeDigest })).toEqual([null, 1, 2]);
    }
  });

  it('loads a board that was played, so what the user did in it is gone as it was before', () => {
    expect(boardsToKeep({ boards: shown(before, [1]), digest: beforeDigest }, { boards: before, digest: beforeDigest })).toEqual([0, null, 2]);
  });

  it('never keeps a board still loading, since a load that fails is never tried again, and keeps its neighbours', () => {
    const loading = shown(before).map((entry, index) => ({ ...entry, loaded: index !== 1 }));
    expect(boardsToKeep({ boards: loading, digest: beforeDigest }, { boards: before, digest: beforeDigest })).toEqual([0, null, 2]);
  });

  it('keeps a shown board once, when two boards of the next version are the same page', () => {
    const boards = [board('a.html'), board('a.html')];
    const next = digest({ 'a.html': 'a1', 'b.html': 'b1', 'c.html': 'c1', 'kit/styles.css': 'kit1' });
    // `b.html` and `c.html` are linked files of the next version, and the version before framed them, so every board loads.
    expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards, digest: next })).toEqual([null, null]);
    const twice = [board('a.html'), board('a.html')];
    const sameFiles = digest({ 'a.html': 'a1' });
    expect(boardsToKeep({ boards: shown([board('a.html')]), digest: sameFiles }, { boards: twice, digest: sameFiles })).toEqual([0, null]);
  });

  it('loads every board without a digest for both versions, or with a file that could not be read', () => {
    expect(boardsToKeep({ boards: shown(before), digest: null }, { boards: before, digest: beforeDigest })).toEqual([null, null, null]);
    expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards: before, digest: null })).toEqual([null, null, null]);
    const unread = digest({ 'a.html': 'a1', 'b.html': 'b1', 'c.html': 'c1', 'kit/styles.css': null });
    expect(boardsToKeep({ boards: shown(before), digest: unread }, { boards: before, digest: unread })).toEqual([null, null, null]);
    const unreadPage = digest({ 'a.html': null, 'b.html': 'b1', 'c.html': 'c1', 'kit/styles.css': 'kit1' });
    expect(boardsToKeep({ boards: shown(before), digest: beforeDigest }, { boards: before, digest: unreadPage })).toEqual([null, 1, 2]);
  });

  it('never takes a file named like an object property for a hash', () => {
    const odd = [board('constructor')];
    expect(boardsToKeep({ boards: shown(odd), digest: digest({}) }, { boards: odd, digest: digest({}) })).toEqual([null]);
  });
});

describe('linkedFilesKey', () => {
  it('leaves out the manifest and the board pages, whatever order the files came in', () => {
    const boards = [board('a.html')];
    const first = linkedFilesKey({ files: { 'canvas.json': 'm1', 'a.html': 'a1', 'kit/styles.css': 'kit', 'shot.png': 'shot' } }, boards);
    const second = linkedFilesKey({ files: { 'shot.png': 'shot', 'kit/styles.css': 'kit', 'a.html': 'a2', 'canvas.json': 'm2' } }, boards);
    expect(first).toBe(second);
    expect(first).toContain('kit/styles.css');
    expect(first).not.toContain('a.html');
  });
});
