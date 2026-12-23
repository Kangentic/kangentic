/**
 * Which boards stay mounted when the version changes (#1527). A canvas of seven boards took about
 * a second to load and held two full sets of pages while it did, and across one canvas's 16
 * version changes 42 of its 90 board loads were pages that had not changed. A board whose page
 * and linked files are the same bytes keeps its frame, so only a changed board loads.
 *
 * Pure, so the rule is tested without a page. The viewer does the mounting (`viewer.ts`).
 */

import { CANVAS_MANIFEST_FILE, type CanvasBoard } from '../shared/artifacts/canvas-manifest';
import type { VersionDigest } from '../shared/artifacts/local-artifacts';

/** A board on screen, as the reuse rule reads it. */
export interface ShownBoard {
  board: CanvasBoard;
  /** Its own page has loaded. One still loading or that failed is not kept, since nothing would load it again. */
  loaded: boolean;
  /** Made live since its page loaded: the page may hold what the user did, and a version change resets it. */
  played: boolean;
}

/**
 * One key for every file a board's page may link: each file of the version that is not one of
 * its board pages or the manifest, with its hash. Null when any of them could not be read, so
 * nothing is kept on a guess. A board page that another board frames is not covered: each board
 * is a page of its own by the canvas format.
 */
export function linkedFilesKey(digest: VersionDigest, boards: readonly CanvasBoard[]): string | null {
  const pages = new Set(boards.map((board) => board.file));
  const lines: string[] = [];
  for (const file of Object.keys(digest.files).sort()) {
    if (file === CANVAS_MANIFEST_FILE || pages.has(file)) continue;
    const hash = digest.files[file];
    if (typeof hash !== 'string') return null;
    lines.push(`${file}\n${hash}`);
  }
  return lines.join('\n');
}

/**
 * For each board of the version about to show, the index of the shown board that stays as it, or
 * null to load it. A board stays when its manifest entry is the same (file, title, width, options,
 * fidelity), its page hashes the same, the linked files of both versions hash the same, it has loaded
 * and it was never played. Each shown board is kept at most once. With either digest missing, nothing
 * stays.
 */
export function boardsToKeep(
  shown: { boards: readonly ShownBoard[]; digest: VersionDigest | null },
  next: { boards: readonly CanvasBoard[]; digest: VersionDigest | null },
): Array<number | null> {
  const loadAll = next.boards.map(() => null);
  const shownDigest = shown.digest;
  const nextDigest = next.digest;
  if (!shownDigest || !nextDigest || shown.boards.length === 0) return loadAll;
  const shownLinked = linkedFilesKey(shownDigest, shown.boards.map((entry) => entry.board));
  if (shownLinked === null || shownLinked !== linkedFilesKey(nextDigest, next.boards)) return loadAll;
  const described = shown.boards.map((entry) => JSON.stringify(entry.board));
  const taken = new Set<number>();
  return next.boards.map((board) => {
    const hash = Object.hasOwn(nextDigest.files, board.file) ? nextDigest.files[board.file] : null;
    if (typeof hash !== 'string') return null;
    const entry = JSON.stringify(board);
    const index = shown.boards.findIndex((candidate, candidateIndex) => !taken.has(candidateIndex)
      && candidate.loaded
      && !candidate.played
      && described[candidateIndex] === entry
      && Object.hasOwn(shownDigest.files, candidate.board.file)
      && shownDigest.files[candidate.board.file] === hash);
    if (index === -1) return null;
    taken.add(index);
    return index;
  });
}
