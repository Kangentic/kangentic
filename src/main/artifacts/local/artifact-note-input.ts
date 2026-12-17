/**
 * The Artifacts view's notes as main accepts them (#1370), checked before any reaches an agent's
 * prompt. Kept apart from the delivery, with no Node or Electron import, so the web demo checks a
 * visitor's notes the same way before it compares them with a recorded Send (demo/artifact-send.ts).
 */

import type { ArtifactBoardSize, ArtifactNoteInput, ArtifactNoteRect } from '../../../shared/types';
import { VIEWER_MAX_STROKES } from '../../../shared/artifacts/artifact-viewer-protocol';

const MAX_NOTES = 50;
const MAX_NOTE_CHARS = 4_000;

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkedRect(value: unknown): ArtifactNoteRect | undefined {
  const rect = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  return rect && isFiniteNumber(rect.x) && isFiniteNumber(rect.y) && isFiniteNumber(rect.width) && isFiniteNumber(rect.height)
    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    : undefined;
}

function checkedBoardSize(value: unknown): ArtifactBoardSize | undefined {
  const size = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  return size && isFiniteNumber(size.width) && isFiniteNumber(size.height) && size.width > 0 && size.height > 0
    ? { width: size.width, height: size.height }
    : undefined;
}

/** The renderer's notes, checked: a malformed note never reaches the agent's prompt. */
export function checkedNotes(value: unknown): ArtifactNoteInput[] {
  if (!Array.isArray(value)) return [];
  const notes: ArtifactNoteInput[] = [];
  for (const entry of value.slice(0, MAX_NOTES)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const note = entry as Record<string, unknown>;
    if (typeof note.text !== 'string' || note.text.trim() === '' || !isFiniteNumber(note.number)) continue;
    const board = isFiniteNumber(note.board) && note.board >= 0 ? Math.floor(note.board) : null;
    const rect = checkedRect(note.rect);
    const drawn = Array.isArray(note.drawn)
      ? note.drawn.slice(0, VIEWER_MAX_STROKES).map(checkedRect).filter((shape): shape is ArtifactNoteRect => shape !== undefined)
      : [];
    const boardSize = drawn.length > 0 ? checkedBoardSize(note.boardSize) : undefined;
    notes.push({
      number: Math.floor(note.number),
      text: note.text.slice(0, MAX_NOTE_CHARS),
      board,
      ...(typeof note.boardTitle === 'string' ? { boardTitle: note.boardTitle.slice(0, 200) } : {}),
      ...(typeof note.selector === 'string' ? { selector: note.selector.slice(0, 300) } : {}),
      ...(typeof note.elementText === 'string' ? { elementText: note.elementText.slice(0, 120) } : {}),
      ...(rect ? { rect } : {}),
      ...(drawn.length > 0 ? { drawn } : {}),
      ...(boardSize ? { boardSize } : {}),
      ...(note.version === 'original' || (isFiniteNumber(note.version) && note.version >= 1) ? { version: note.version === 'original' ? 'original' as const : Math.floor(note.version) } : {}),
    });
  }
  return notes;
}
