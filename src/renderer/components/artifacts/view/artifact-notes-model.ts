/**
 * The notes a person writes on one artifact in the Artifacts view (#1370 [6],
 * [17]), as pure data with every edit a function from one state to the next.
 *
 * One mark waits at a time: a click on a board picks an element, a drag draws.
 * Enter turns the text being typed, with that mark, into note N. A note with
 * no mark is about the whole artifact. Send carries every note at once.
 *
 * This is not the Browser pane's `annotation-model`: a note here holds one
 * place, a board and either an element or a drawing, which is what the
 * message an agent reads names (`formatNote` in main).
 */

import { VIEWER_MAX_STROKES, type ViewerMark, type ViewerPoint, type ViewerRect, type ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { strokesBox } from '../../../../shared/artifacts/artifact-marks';
import type { ArtifactNoteInput } from '../../../../shared/types';

/** The most notes one Send carries, as main keeps (`artifact-delivery.ts`). */
export const MAX_VIEW_NOTES = 50;

/** Where a note points: one board, and an element there or a drawing on it. */
export interface ArtifactNoteMark {
  board: number;
  boardTitle: string;
  /** The picked element's box. A drawing's box is read from its strokes. */
  rect?: ViewerRect;
  strokes?: ViewerPoint[][];
  selector?: string;
  elementText?: string;
}

export interface ArtifactViewNote {
  id: string;
  text: string;
  /** The version the note was written on. */
  version: ViewerVersionRef;
  mark: ArtifactNoteMark | null;
}

export interface ArtifactNotesDraft {
  notes: ArtifactViewNote[];
  /** The mark made since the last note, waiting for the note that takes it. */
  pending: ArtifactNoteMark | null;
}

export const EMPTY_NOTES_DRAFT: ArtifactNotesDraft = { notes: [], pending: null };

/**
 * A stroke on the board of a waiting drawing joins it, so an arrow drawn in
 * two strokes is one mark. Any other stroke starts a new waiting drawing.
 */
export function addStroke(draft: ArtifactNotesDraft, board: number, boardTitle: string, points: ViewerPoint[]): ArtifactNotesDraft {
  if (points.length === 0) return draft;
  const pending = draft.pending;
  if (pending && pending.board === board && pending.strokes) {
    if (pending.strokes.length >= VIEWER_MAX_STROKES) return draft;
    return { ...draft, pending: { ...pending, strokes: [...pending.strokes, points] } };
  }
  return { ...draft, pending: { board, boardTitle, strokes: [points] } };
}

/** A picked element becomes the waiting mark, in place of any other. */
export function pickElement(
  draft: ArtifactNotesDraft,
  board: number,
  boardTitle: string,
  element: { selector: string; text: string; rect: ViewerRect },
): ArtifactNotesDraft {
  return {
    ...draft,
    pending: {
      board,
      boardTitle,
      rect: element.rect,
      selector: element.selector,
      ...(element.text ? { elementText: element.text } : {}),
    },
  };
}

export function clearPending(draft: ArtifactNotesDraft): ArtifactNotesDraft {
  return draft.pending ? { ...draft, pending: null } : draft;
}

/** Whether Enter would add a note: some text, and room for it. */
export function canAddNote(draft: ArtifactNotesDraft, text: string): boolean {
  return text.trim() !== '' && draft.notes.length < MAX_VIEW_NOTES;
}

/** The text typed becomes the next note, taking the waiting mark with it. */
export function addNote(draft: ArtifactNotesDraft, text: string, version: ViewerVersionRef, id: string): ArtifactNotesDraft {
  if (!canAddNote(draft, text)) return draft;
  return {
    notes: [...draft.notes, { id, text: text.trim(), version, mark: draft.pending }],
    pending: null,
  };
}

/** A note taken off the list. The notes after it are numbered one lower. */
export function removeNote(draft: ArtifactNotesDraft, noteId: string): ArtifactNotesDraft {
  const notes = draft.notes.filter((note) => note.id !== noteId);
  return notes.length === draft.notes.length ? draft : { ...draft, notes };
}

/** Whether Send has anything to carry: a note, or text that Send makes the last note. */
export function canSend(draft: ArtifactNotesDraft, text: string): boolean {
  return draft.notes.length > 0 || canAddNote(draft, text);
}

function markRect(mark: ArtifactNoteMark): ViewerRect | null {
  return mark.rect ?? (mark.strokes ? strokesBox(mark.strokes) : null);
}

/**
 * The marks the viewer draws for the version it shows: each note's under its
 * number, and the waiting one under the number the next note will take. A
 * note written on another version is listed but not drawn.
 */
export function viewerMarks(draft: ArtifactNotesDraft, shown: ViewerVersionRef): ViewerMark[] {
  const marks: ViewerMark[] = [];
  draft.notes.forEach((note, index) => {
    if (!note.mark || note.version !== shown) return;
    marks.push({
      number: index + 1,
      board: note.mark.board,
      ...(note.mark.strokes ? { strokes: note.mark.strokes } : note.mark.rect ? { rect: note.mark.rect } : {}),
    });
  });
  const pending = draft.pending;
  if (pending) {
    marks.push({
      number: draft.notes.length + 1,
      board: pending.board,
      pending: true,
      ...(pending.strokes ? { strokes: pending.strokes } : pending.rect ? { rect: pending.rect } : {}),
    });
  }
  return marks;
}

/** The notes as main reads them, numbered in order. */
export function notesToSend(draft: ArtifactNotesDraft): ArtifactNoteInput[] {
  // The message names the first note's version; a note written on another one says its own.
  const messageVersion = draft.notes[0]?.version;
  return draft.notes.map((note, index) => {
    const mark = note.mark;
    const rect = mark ? markRect(mark) : null;
    return {
      number: index + 1,
      text: note.text,
      board: mark ? mark.board : null,
      ...(mark ? { boardTitle: mark.boardTitle } : {}),
      ...(mark?.selector ? { selector: mark.selector } : {}),
      ...(mark?.elementText ? { elementText: mark.elementText } : {}),
      ...(rect ? { rect } : {}),
      ...(note.version !== messageVersion ? { version: note.version } : {}),
    };
  });
}

/** The version the notes were written on, which the message names: the first note's. */
export function notesVersion(draft: ArtifactNotesDraft, shown: ViewerVersionRef): ViewerVersionRef {
  return draft.notes[0]?.version ?? shown;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isVersionRef(value: unknown): value is ViewerVersionRef {
  return value === 'original' || (typeof value === 'number' && Number.isInteger(value) && value >= 1);
}

function readRect(value: unknown): ViewerRect | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const rect = value as Record<string, unknown>;
  return isFiniteNumber(rect.x) && isFiniteNumber(rect.y) && isFiniteNumber(rect.width) && isFiniteNumber(rect.height)
    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    : undefined;
}

function readStrokes(value: unknown): ViewerPoint[][] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strokes = value.slice(0, VIEWER_MAX_STROKES).filter(Array.isArray).map((stroke: unknown[]) => stroke
    .filter((point): point is ViewerPoint => typeof point === 'object' && point !== null
      && isFiniteNumber((point as Record<string, unknown>).x) && isFiniteNumber((point as Record<string, unknown>).y))
    .map((point) => ({ x: point.x, y: point.y })));
  return strokes.length > 0 ? strokes : undefined;
}

function readMark(value: unknown): ArtifactNoteMark | null {
  if (typeof value !== 'object' || value === null) return null;
  const mark = value as Record<string, unknown>;
  if (typeof mark.board !== 'number' || !Number.isInteger(mark.board) || mark.board < 0) return null;
  const rect = readRect(mark.rect);
  const strokes = readStrokes(mark.strokes);
  if (!rect && !strokes) return null;
  return {
    board: mark.board,
    boardTitle: typeof mark.boardTitle === 'string' ? mark.boardTitle : '',
    ...(rect ? { rect } : {}),
    ...(strokes ? { strokes } : {}),
    ...(typeof mark.selector === 'string' ? { selector: mark.selector } : {}),
    ...(typeof mark.elementText === 'string' ? { elementText: mark.elementText } : {}),
  };
}

/** A saved draft read back, checked field by field: it is JSON from disk. */
export function readNotesDraft(value: unknown): ArtifactNotesDraft {
  if (typeof value !== 'object' || value === null) return EMPTY_NOTES_DRAFT;
  const draft = value as Record<string, unknown>;
  const notes: ArtifactViewNote[] = [];
  if (Array.isArray(draft.notes)) {
    for (const entry of draft.notes.slice(0, MAX_VIEW_NOTES)) {
      if (typeof entry !== 'object' || entry === null) continue;
      const note = entry as Record<string, unknown>;
      if (typeof note.id !== 'string' || typeof note.text !== 'string' || note.text.trim() === '' || !isVersionRef(note.version)) continue;
      notes.push({ id: note.id, text: note.text, version: note.version, mark: readMark(note.mark) });
    }
  }
  return { notes, pending: readMark(draft.pending) };
}

export function isNotesDraftEmpty(draft: ArtifactNotesDraft): boolean {
  return draft.notes.length === 0 && draft.pending === null;
}
