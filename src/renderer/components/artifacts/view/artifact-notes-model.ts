/**
 * The notes a person writes on one artifact in the Artifacts view (#1370 [6],
 * [17]), as pure data with every edit a function from one state to the next.
 *
 * One mark waits at a time: a click on a board picks an element, a Select drag
 * picks what it holds, a drag draws, and every one made on that board before
 * its note is written joins it. Picks never nest (`placePick`).
 * Enter turns the text typed at the mark into note N. A note with no mark is
 * about the whole artifact. Send carries every note at once.
 *
 * This is not the Browser pane's `annotation-model`: a note here is on one
 * board, which is what the message an agent reads names (`formatNote` in main).
 *
 * An image pasted or dropped into the message box is a note too (#1457). It holds a place in the
 * list like any other, and its own "Image N" counts images alone.
 */

import { VIEWER_MAX_STROKES, type ViewerMark, type ViewerPoint, type ViewerRect, type ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { boxAround, shapeBoxes, strokesBox } from '../../../../shared/artifacts/artifact-marks';
import { MAX_MESSAGE_IMAGES } from '../../../../shared/artifacts/local-artifacts';
import type { ArtifactBoardSize, ArtifactImageInput, ArtifactNoteInput } from '../../../../shared/types';

/** The most notes one Send carries, as main keeps (`artifact-delivery.ts`). */
export const MAX_VIEW_NOTES = 50;

/** The most images one Send carries. */
export const MAX_VIEW_IMAGES = MAX_MESSAGE_IMAGES;

/** The most elements one mark holds. */
export const MAX_MARK_PICKS = 12;

/** An element a click picked. */
export interface ArtifactNotePick {
  rect: ViewerRect;
  selector: string;
  elementText?: string;
}

/** Where a note points: one board, and the elements there or a drawing on it. */
export interface ArtifactNoteMark {
  board: number;
  boardTitle: string;
  picks?: ArtifactNotePick[];
  strokes?: ViewerPoint[][];
  /** The board's size when it was last drawn on: a stroke can reach past its edges. */
  boardSize?: ArtifactBoardSize;
}

/**
 * The image an image note carries: the saved PNG, and a small picture of it for the row. The whole
 * image is never kept here, since the draft is saved with the view's state.
 */
export interface ArtifactNoteImage {
  path: string;
  thumbnail: string;
  width: number;
  height: number;
}

export interface ArtifactViewNote {
  id: string;
  /** Empty on an image note. */
  text: string;
  image?: ArtifactNoteImage;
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
 * A stroke on the waiting mark's board joins it, so an arrow drawn in two
 * strokes is one mark. A stroke on another board starts a new one.
 */
export function addStroke(draft: ArtifactNotesDraft, board: number, boardTitle: string, points: ViewerPoint[], boardSize?: ArtifactBoardSize): ArtifactNotesDraft {
  if (points.length === 0) return draft;
  const pending = draft.pending;
  const size = boardSize ? { boardSize } : {};
  if (pending && pending.board === board) {
    const strokes = pending.strokes ?? [];
    if (strokes.length >= VIEWER_MAX_STROKES) return draft;
    return { ...draft, pending: { ...pending, strokes: [...strokes, points], ...size } };
  }
  return { ...draft, pending: { board, boardTitle, strokes: [points], ...size } };
}

/** How far, in board pixels, one box may stick out of another and still be inside it. */
const NEST_SLOP_PX = 2;

function holds(outer: ViewerRect, inner: ViewerRect): boolean {
  return inner.x >= outer.x - NEST_SLOP_PX
    && inner.y >= outer.y - NEST_SLOP_PX
    && inner.x + inner.width <= outer.x + outer.width + NEST_SLOP_PX
    && inner.y + inner.height <= outer.y + outer.height + NEST_SLOP_PX;
}

/** Two picks nest when one's box holds the other's: the same element picked twice included. */
function nests(first: ViewerRect, second: ViewerRect): boolean {
  return holds(first, second) || holds(second, first);
}

function samePick(first: ArtifactNotePick, second: ArtifactNotePick): boolean {
  return first.selector !== '' ? first.selector === second.selector : nests(first.rect, second.rect);
}

/** A mark with these picks, dropping the picks field when none is left. */
function withPicks(mark: ArtifactNoteMark, picks: ArtifactNotePick[]): ArtifactNoteMark {
  const { picks: _replaced, ...rest } = mark;
  return picks.length > 0 ? { ...rest, picks } : rest;
}

/**
 * A pick on a board (#1370 [17], [79]): a click's element, or what a Select drag held. Selections
 * never nest: a pick inside a mark's element, or around one, replaces that element and keeps its
 * note's number and text. One around the marks of several notes merges them into the lowest
 * number, keeping each note's text. Otherwise it joins the waiting mark on its board, or starts a
 * new one. Only marks on the version shown are drawn, so only those are matched.
 */
export function placePick(
  draft: ArtifactNotesDraft,
  board: number,
  boardTitle: string,
  pick: ArtifactNotePick,
  shown: ViewerVersionRef,
): ArtifactNotesDraft {
  const nestedIn = (mark: ArtifactNoteMark | null) => mark?.board === board
    && (mark.picks ?? []).some((entry) => nests(entry.rect, pick.rect));
  const hitNotes = draft.notes.flatMap((note, index) => (note.version === shown && nestedIn(note.mark) ? [index] : []));
  const pending = draft.pending;
  const hitPending = nestedIn(pending);
  const keepUnnested = (mark: ArtifactNoteMark) => (mark.picks ?? []).filter((entry) => !nests(entry.rect, pick.rect));

  if (hitNotes.length === 0) {
    if (pending && pending.board === board) {
      // The same element picked twice is one pick, and one nested in another replaces it.
      const picks = (pending.picks ?? []).filter((entry) => !samePick(entry, pick) && !nests(entry.rect, pick.rect));
      if (!hitPending && picks.length >= MAX_MARK_PICKS) return draft;
      return { ...draft, pending: withPicks(pending, [...picks, pick]) };
    }
    return { ...draft, pending: { board, boardTitle, picks: [pick] } };
  }

  // The lowest note takes the pick, and every other note it touched folds into it.
  const [targetIndex, ...mergedIndexes] = hitNotes;
  const target = draft.notes[targetIndex];
  const targetMark = target.mark as ArtifactNoteMark;
  const folded = [...mergedIndexes.map((index) => draft.notes[index]), ...(hitPending && pending ? [{ text: '', mark: pending }] : [])];
  const picks = [...keepUnnested(targetMark), ...folded.flatMap((note) => (note.mark ? keepUnnested(note.mark) : [])), pick].slice(-MAX_MARK_PICKS);
  const strokes = [...(targetMark.strokes ?? []), ...folded.flatMap((note) => note.mark?.strokes ?? [])].slice(0, VIEWER_MAX_STROKES);
  const boardSize = targetMark.boardSize ?? folded.find((note) => note.mark?.boardSize)?.mark?.boardSize;
  const text = [target.text, ...folded.map((note) => note.text).filter((entry) => entry !== '')].join('\n');
  const mark: ArtifactNoteMark = {
    ...withPicks(targetMark, picks),
    ...(strokes.length > 0 ? { strokes } : {}),
    ...(boardSize ? { boardSize } : {}),
  };
  const notes = draft.notes
    .filter((_note, index) => !mergedIndexes.includes(index))
    .map((note) => (note.id === target.id ? { ...note, text, mark } : note));
  return { notes, pending: hitPending ? null : pending };
}

/** A picked element, as `placePick` takes it. A box that held no element is its own pick, with no selector. */
export function notePick(element: { selector: string; text: string; rect: ViewerRect }): ArtifactNotePick {
  return { rect: element.rect, selector: element.selector, ...(element.text ? { elementText: element.text } : {}) };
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

function imageCount(draft: ArtifactNotesDraft): number {
  return draft.notes.filter((note) => note.image).length;
}

/** An image becomes the next note. It takes no mark: a waiting one stays for the note typed at it. */
export function addImageNote(draft: ArtifactNotesDraft, image: ArtifactNoteImage, version: ViewerVersionRef, id: string): ArtifactNotesDraft {
  if (draft.notes.length >= MAX_VIEW_NOTES || imageCount(draft) >= MAX_VIEW_IMAGES) return draft;
  return { ...draft, notes: [...draft.notes, { id, text: '', image, version, mark: null }] };
}

/** What each image note is called, by its id: "Image 1" counts images apart from the text notes. */
export function imageNumbers(notes: readonly ArtifactViewNote[]): Map<string, number> {
  return new Map(notes.filter((note) => note.image).map((note, index) => [note.id, index + 1]));
}

/** A note's text rewritten. Blank text leaves it as it was. */
export function updateNote(draft: ArtifactNotesDraft, noteId: string, text: string): ArtifactNotesDraft {
  const trimmed = text.trim();
  if (trimmed === '') return draft;
  return { ...draft, notes: draft.notes.map((note) => (note.id === noteId ? { ...note, text: trimmed } : note)) };
}

/** A note taken off the list. The notes after it are numbered one lower. */
export function removeNote(draft: ArtifactNotesDraft, noteId: string): ArtifactNotesDraft {
  const notes = draft.notes.filter((note) => note.id !== noteId);
  return notes.length === draft.notes.length ? draft : { ...draft, notes };
}

/** The draft without the notes on their way to the agent: what the view still shows. */
export function withoutNotes(draft: ArtifactNotesDraft, noteIds: readonly string[]): ArtifactNotesDraft {
  if (noteIds.length === 0) return draft;
  const notes = draft.notes.filter((note) => !noteIds.includes(note.id));
  return notes.length === draft.notes.length ? draft : { ...draft, notes };
}

/** Whether Send has anything to carry: a note, or text that Send makes the last note. */
export function canSend(draft: ArtifactNotesDraft, text: string): boolean {
  return draft.notes.length > 0 || canAddNote(draft, text);
}

function markRect(mark: ArtifactNoteMark): ViewerRect | null {
  const drawing = mark.strokes ? strokesBox(mark.strokes) : null;
  return boxAround([...(mark.picks ?? []).map((pick) => pick.rect), ...(drawing ? [drawing] : [])]);
}

function drawnParts(mark: ArtifactNoteMark): Pick<ViewerMark, 'rects' | 'strokes'> {
  return {
    ...(mark.picks ? { rects: mark.picks.map((pick) => pick.rect) } : {}),
    ...(mark.strokes ? { strokes: mark.strokes } : {}),
  };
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
      ...drawnParts(note.mark),
    });
  });
  const pending = draft.pending;
  if (pending) {
    marks.push({
      number: draft.notes.length + 1,
      board: pending.board,
      pending: true,
      ...drawnParts(pending),
    });
  }
  return marks;
}

function roundedRect(rect: ViewerRect): ViewerRect {
  return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
}

/** The note whose version the message names: the first with text, or the first image when there is none. */
function leadNote(draft: ArtifactNotesDraft): ArtifactViewNote | undefined {
  return draft.notes.find((note) => !note.image) ?? draft.notes[0];
}

/** The images as main reads them, each under the number its row shows. */
export function imagesToSend(draft: ArtifactNotesDraft): ArtifactImageInput[] {
  return draft.notes.flatMap((note) => (note.image ? [note.image.path] : [])).map((path, index) => ({ number: index + 1, path }));
}

/** The text notes as main reads them, numbered as the list shows them: an image note takes a number too. */
export function notesToSend(draft: ArtifactNotesDraft): ArtifactNoteInput[] {
  // The message names the first note's version; a note written on another one says its own.
  const messageVersion = leadNote(draft)?.version;
  return draft.notes.flatMap((note, index) => {
    if (note.image) return [];
    const mark = note.mark;
    const rect = mark ? markRect(mark) : null;
    // Several elements are one CSS selector list, and their texts one line. A box that held no
    // element has no selector: its rect says where it is.
    const selector = mark?.picks?.map((pick) => pick.selector).filter(Boolean).join(', ');
    const elementText = mark?.picks?.map((pick) => pick.elementText).filter(Boolean).join('; ');
    // Each shape drawn, whole: a line drawn in from past the board's edge says where it came from.
    const drawn = mark?.strokes ? shapeBoxes(mark.strokes).map(roundedRect) : [];
    return [{
      number: index + 1,
      text: note.text,
      board: mark ? mark.board : null,
      ...(mark ? { boardTitle: mark.boardTitle } : {}),
      ...(selector ? { selector } : {}),
      ...(elementText ? { elementText } : {}),
      ...(rect ? { rect } : {}),
      ...(drawn.length > 0 ? { drawn } : {}),
      ...(drawn.length > 0 && mark?.boardSize ? { boardSize: mark.boardSize } : {}),
      ...(note.version !== messageVersion ? { version: note.version } : {}),
    }];
  });
}

/** The version the notes were written on, which the message names. */
export function notesVersion(draft: ArtifactNotesDraft, shown: ViewerVersionRef): ViewerVersionRef {
  return leadNote(draft)?.version ?? shown;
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

function readPicks(value: unknown): ArtifactNotePick[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const picks: ArtifactNotePick[] = [];
  for (const entry of value.slice(0, MAX_MARK_PICKS)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const pick = entry as Record<string, unknown>;
    const rect = readRect(pick.rect);
    if (!rect || typeof pick.selector !== 'string') continue;
    picks.push({ rect, selector: pick.selector, ...(typeof pick.elementText === 'string' ? { elementText: pick.elementText } : {}) });
  }
  return picks.length > 0 ? picks : undefined;
}

function readMark(value: unknown): ArtifactNoteMark | null {
  if (typeof value !== 'object' || value === null) return null;
  const mark = value as Record<string, unknown>;
  if (typeof mark.board !== 'number' || !Number.isInteger(mark.board) || mark.board < 0) return null;
  const picks = readPicks(mark.picks);
  const strokes = readStrokes(mark.strokes);
  if (!picks && !strokes) return null;
  const boardSize = readBoardSize(mark.boardSize);
  return {
    board: mark.board,
    boardTitle: typeof mark.boardTitle === 'string' ? mark.boardTitle : '',
    ...(picks ? { picks } : {}),
    ...(strokes ? { strokes } : {}),
    ...(boardSize ? { boardSize } : {}),
  };
}

function readBoardSize(value: unknown): ArtifactBoardSize | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const size = value as Record<string, unknown>;
  return isFiniteNumber(size.width) && isFiniteNumber(size.height) && size.width > 0 && size.height > 0
    ? { width: size.width, height: size.height }
    : undefined;
}

function readImage(value: unknown): ArtifactNoteImage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const image = value as Record<string, unknown>;
  return typeof image.path === 'string' && typeof image.thumbnail === 'string' && image.thumbnail.startsWith('data:image/')
    && isFiniteNumber(image.width) && isFiniteNumber(image.height) && image.width > 0 && image.height > 0
    ? { path: image.path, thumbnail: image.thumbnail, width: image.width, height: image.height }
    : undefined;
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
      if (typeof note.id !== 'string' || typeof note.text !== 'string' || !isVersionRef(note.version)) continue;
      const image = readImage(note.image);
      if (image) {
        notes.push({ id: note.id, text: '', image, version: note.version, mark: null });
        continue;
      }
      if (note.text.trim() === '') continue;
      notes.push({ id: note.id, text: note.text, version: note.version, mark: readMark(note.mark) });
    }
  }
  return { notes, pending: readMark(draft.pending) };
}

export function isNotesDraftEmpty(draft: ArtifactNotesDraft): boolean {
  return draft.notes.length === 0 && draft.pending === null;
}
