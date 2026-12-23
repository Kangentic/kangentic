import { describe, expect, it } from 'vitest';
import {
  EMPTY_NOTES_DRAFT,
  MAX_VIEW_IMAGES,
  MAX_VIEW_NOTES,
  addImageNote,
  addNote,
  addStroke,
  canSend,
  imageNumbers,
  imagesToSend,
  notesToSend,
  notePick,
  notesVersion,
  placePick,
  readNotesDraft,
  removeNote,
  updateNote,
  viewerMarks,
  withoutNotes,
  type ArtifactNotesDraft,
} from '../../src/renderer/components/artifacts/view/artifact-notes-model';
import { appendStrokePoint, boxBoard, clipToBoard, movedPastSlop, nearestBoard, strokeBoard } from '../../src/artifact-viewer/mark-math';
import { ARTIFACT_TOOL_KEYS, ARTIFACT_ZOOM_KEYS, nextArtifactTool } from '../../src/renderer/components/artifacts/view/artifact-tool-choice';
import { VIEWER_MAX_STROKE_POINTS, VIEWER_PRESSED_TOOLS, VIEWER_ZOOM_KEYS } from '../../src/shared/artifacts/artifact-viewer-protocol';
import { getKeybinding } from '../../src/shared/keybindings/keybindings';

const button = { selector: 'button.primary', text: 'Buy now', rect: { x: 10, y: 20, width: 100, height: 30 } };

/** A click's pick placed the way the view places it, on the original unless a version is named. */
function pickElement(
  draft: ArtifactNotesDraft,
  board: number,
  boardTitle: string,
  element: Parameters<typeof notePick>[0],
  shown: Parameters<typeof placePick>[4] = 'original',
): ArtifactNotesDraft {
  return placePick(draft, board, boardTitle, notePick(element), shown);
}

describe('artifact notes model', () => {
  it('turns typed text into note 1 with the waiting mark, then waits for the next mark', () => {
    let draft = pickElement(EMPTY_NOTES_DRAFT, 0, 'Pricing', button);
    draft = addNote(draft, '  Make this green  ', 2, 'a');
    expect(draft.pending).toBeNull();
    expect(draft.notes).toEqual([{ id: 'a', text: 'Make this green', version: 2, mark: { board: 0, boardTitle: 'Pricing', picks: [{ rect: button.rect, selector: 'button.primary', elementText: 'Buy now' }] } }]);
  });

  it('adds a note with no mark when nothing waits, and none for blank text', () => {
    const draft = addNote(EMPTY_NOTES_DRAFT, 'Tighter spacing overall', 1, 'a');
    expect(draft.notes[0].mark).toBeNull();
    expect(addNote(draft, '   ', 1, 'b')).toBe(draft);
  });

  it('joins strokes on one board into one drawing, and starts over on another board', () => {
    let draft = addStroke(EMPTY_NOTES_DRAFT, 0, 'A', [{ x: 1, y: 1 }]);
    draft = addStroke(draft, 0, 'A', [{ x: 5, y: 9 }]);
    expect(draft.pending?.strokes).toHaveLength(2);
    draft = addStroke(draft, 1, 'B', [{ x: 2, y: 2 }]);
    expect(draft.pending).toEqual({ board: 1, boardTitle: 'B', strokes: [[{ x: 2, y: 2 }]] });
  });

  it('joins every mark on one board into the note being written, each element once', () => {
    const heading = { selector: 'h1', text: '', rect: { x: 0, y: 0, width: 40, height: 10 } };
    let draft = pickElement(addStroke(EMPTY_NOTES_DRAFT, 0, 'A', [{ x: 1, y: 1 }]), 0, 'A', button);
    draft = pickElement(pickElement(draft, 0, 'A', heading), 0, 'A', button);
    expect(draft.pending?.strokes).toHaveLength(1);
    expect(draft.pending?.picks?.map((pick) => pick.selector)).toEqual(['h1', 'button.primary']);
    expect(notesToSend(addNote(draft, 'both', 1, 'a'))).toEqual([
      { number: 1, text: 'both', board: 0, boardTitle: 'A', selector: 'h1, button.primary', elementText: 'Buy now', rect: { x: 0, y: 0, width: 110, height: 50 }, drawn: [{ x: 1, y: 1, width: 0, height: 0 }] },
    ]);
    expect(pickElement(draft, 1, 'B', heading).pending).toEqual({ board: 1, boardTitle: 'B', picks: [{ rect: heading.rect, selector: 'h1' }] });
  });

  it('rewrites a note in place, and leaves it for blank text', () => {
    const draft = addNote(pickElement(EMPTY_NOTES_DRAFT, 0, 'A', button), 'first', 1, 'a');
    expect(updateNote(draft, 'a', ' second ').notes).toEqual([{ ...draft.notes[0], text: 'second' }]);
    expect(updateNote(draft, 'a', '  ')).toBe(draft);
  });

  it('stops at the note cap', () => {
    let draft: ArtifactNotesDraft = EMPTY_NOTES_DRAFT;
    for (let index = 0; index < MAX_VIEW_NOTES + 3; index++) draft = addNote(draft, `note ${index}`, 1, String(index));
    expect(draft.notes).toHaveLength(MAX_VIEW_NOTES);
  });

  it('sends a drawing as its box, numbered in order after a removal', () => {
    let draft = addNote(EMPTY_NOTES_DRAFT, 'first', 3, 'a');
    draft = addStroke(draft, 1, 'Hero', [{ x: 10, y: 40 }, { x: 60, y: 20 }]);
    draft = addNote(draft, 'second', 3, 'b');
    draft = removeNote(draft, 'a');
    expect(notesToSend(draft)).toEqual([
      { number: 1, text: 'second', board: 1, boardTitle: 'Hero', rect: { x: 10, y: 20, width: 50, height: 20 }, drawn: [{ x: 10, y: 20, width: 50, height: 20 }] },
    ]);
  });

  it('sends each shape whole with the board size, beside the pick, so a line drawn from past the board keeps where it came from', () => {
    const size = { width: 520, height: 330 };
    let draft = addStroke(EMPTY_NOTES_DRAFT, 2, 'Payment', [{ x: -180.4, y: 95 }, { x: 20, y: 60.2 }], size);
    draft = pickElement(draft, 2, 'Payment', button);
    const [sent] = notesToSend(addNote(draft, 'Bolder name', 1, 'a'));
    expect(sent.selector).toBe('button.primary');
    expect(sent.drawn).toEqual([{ x: -180, y: 60, width: 200, height: 35 }]);
    expect(sent.boardSize).toEqual(size);
    // A saved draft keeps the size, so a note sent after a restart still says what reaches past the board.
    expect(readNotesDraft(JSON.parse(JSON.stringify(draft))).pending?.boardSize).toEqual(size);
  });

  it('draws only the shown version, plus the waiting mark under the next number', () => {
    let draft = pickElement(EMPTY_NOTES_DRAFT, 0, 'A', button);
    draft = addNote(draft, 'on v1', 1, 'a');
    draft = pickElement(draft, 0, 'A', button);
    draft = addNote(draft, 'on v2', 2, 'b');
    draft = addStroke(draft, 0, 'A', [{ x: 1, y: 2 }]);
    expect(viewerMarks(draft, 2)).toEqual([
      { number: 2, board: 0, rects: [button.rect] },
      { number: 3, board: 0, pending: true, strokes: [[{ x: 1, y: 2 }]] },
    ]);
    expect(notesVersion(draft, 2)).toBe(1);
  });

  it('sends a note written on another version than the first with its own version', () => {
    let draft = addNote(EMPTY_NOTES_DRAFT, 'on v1', 1, 'a');
    draft = addNote(draft, 'also v1', 1, 'b');
    draft = addNote(draft, 'on the Original', 'original', 'c');
    expect(notesToSend(draft).map((note) => note.version)).toEqual([undefined, undefined, 'original']);
  });

  it('can send typed text alone, and nothing when there is nothing', () => {
    expect(canSend(EMPTY_NOTES_DRAFT, '')).toBe(false);
    expect(canSend(EMPTY_NOTES_DRAFT, 'hi')).toBe(true);
  });

  it('leaves out the notes on their way, and numbers what is left from one', () => {
    let draft = addNote(pickElement(EMPTY_NOTES_DRAFT, 0, 'A', button), 'going', 1, 'a');
    draft = addNote(pickElement(draft, 0, 'A', button), 'staying', 1, 'b');
    const left = withoutNotes(draft, ['a']);
    expect(left.notes.map((note) => note.id)).toEqual(['b']);
    expect(viewerMarks(left, 1).map((mark) => mark.number)).toEqual([1]);
    expect(withoutNotes(draft, [])).toBe(draft);
    expect(withoutNotes(draft, ['gone'])).toBe(draft);
  });

  it('reads a saved draft back and drops what it cannot read', () => {
    const draft = readNotesDraft({
      notes: [
        { id: 'a', text: 'kept', version: 'original', mark: { board: 0, boardTitle: 'A', picks: [{ selector: 'h1', rect: { x: 1, y: 2, width: 3, height: 4 } }] } },
        { id: 'b', text: 'bad version', version: 0, mark: null },
        { id: 'c', text: 'mark dropped', version: 2, mark: { board: -1 } },
        'junk',
      ],
      pending: { board: 0, strokes: [[{ x: 1, y: 1 }, { x: 'no', y: 1 }]] },
    });
    expect(draft.notes.map((note) => note.id)).toEqual(['a', 'c']);
    expect(draft.notes[1].mark).toBeNull();
    expect(draft.pending).toEqual({ board: 0, boardTitle: '', strokes: [[{ x: 1, y: 1 }]] });
    expect(readNotesDraft('nonsense')).toEqual(EMPTY_NOTES_DRAFT);
  });
});

describe('image notes', () => {
  const image = (name: string) => ({ path: `/tmp/${name}.png`, thumbnail: 'data:image/webp;base64,AA', width: 800, height: 600 });

  it('hold a place in the list, count apart from text, and leave every mark its number', () => {
    let draft = addNote(pickElement(EMPTY_NOTES_DRAFT, 0, 'Pricing', button), 'Bluer', 2, 'a');
    draft = addImageNote(draft, image('one'), 2, 'b');
    draft = addNote(pickElement(draft, 0, 'Pricing', { ...button, rect: { x: 10, y: 200, width: 100, height: 30 } }, 2), 'Taller', 2, 'c');
    draft = addImageNote(draft, image('two'), 2, 'd');
    expect([...imageNumbers(draft.notes)]).toEqual([['b', 1], ['d', 2]]);
    expect(imagesToSend(draft)).toEqual([{ number: 1, path: '/tmp/one.png' }, { number: 2, path: '/tmp/two.png' }]);
    // What the agent reads is numbered as the list and the canvas number it.
    expect(notesToSend(draft).map((note) => [note.number, note.text])).toEqual([[1, 'Bluer'], [3, 'Taller']]);
    expect(viewerMarks(draft, 2).map((mark) => mark.number)).toEqual([1, 3]);
  });

  it('leave a waiting mark for the note typed at it, and can be sent alone', () => {
    const waiting = pickElement(EMPTY_NOTES_DRAFT, 0, 'Pricing', button);
    expect(addImageNote(waiting, image('one'), 2, 'a').pending).toEqual(waiting.pending);
    expect(canSend(addImageNote(EMPTY_NOTES_DRAFT, image('one'), 2, 'a'), '')).toBe(true);
  });

  it('never name the message\'s version while a text note does', () => {
    const draft = addNote(addImageNote(EMPTY_NOTES_DRAFT, image('one'), 1, 'a'), 'Bluer', 2, 'b');
    expect(notesVersion(draft, 3)).toBe(2);
    expect(notesToSend(draft)[0]).not.toHaveProperty('version');
  });

  it('stop at the image cap and come back from a saved draft', () => {
    let draft = EMPTY_NOTES_DRAFT;
    for (let index = 0; index <= MAX_VIEW_IMAGES; index += 1) draft = addImageNote(draft, image(`n${index}`), 1, `id-${index}`);
    expect(draft.notes).toHaveLength(MAX_VIEW_IMAGES);
    expect(readNotesDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);
    expect(readNotesDraft({ notes: [{ ...draft.notes[0], image: { path: 4 } }] }).notes).toEqual([]);
  });
});

describe('mark math', () => {
  it('calls a press a click until it moves four pixels', () => {
    expect(movedPastSlop(0, 0, 2, 2)).toBe(false);
    expect(movedPastSlop(0, 0, 3, 3)).toBe(true);
  });

  it('thins close points and stops at the point cap', () => {
    expect(appendStrokePoint([{ x: 0, y: 0 }], { x: 1, y: 0 })).toHaveLength(1);
    expect(appendStrokePoint([{ x: 0, y: 0 }], { x: 3, y: 0 })).toHaveLength(2);
    const full = Array.from({ length: VIEWER_MAX_STROKE_POINTS }, (_, index) => ({ x: index * 5, y: 0 }));
    expect(appendStrokePoint(full, { x: 99999, y: 0 })).toBe(full);
  });

  it('outlines only the part of an element its board shows', () => {
    expect(clipToBoard({ x: 20, y: 30, width: 10, height: 10 }, 400, 300)).toEqual({ x: 20, y: 30, width: 10, height: 10 });
    expect(clipToBoard({ x: -50, y: 250, width: 900, height: 200 }, 400, 300)).toEqual({ x: 0, y: 250, width: 400, height: 50 });
  });

  it('gives a stroke to the first board its line crosses, else the board nearest its start', () => {
    const top = { x: 100, y: 0, width: 400, height: 300 };
    const bottom = { x: 100, y: 340, width: 400, height: 300 };
    // Starts in the gap nearer the top board, then runs into the bottom one: the bottom one is crossed first.
    expect(strokeBoard([{ x: 300, y: 310 }, { x: 300, y: 360 }], [top, bottom])).toBe(1);
    // Crosses nothing: the nearest to where it started.
    expect(strokeBoard([{ x: 40, y: 330 }, { x: 60, y: 335 }], [top, bottom])).toBe(1);
    expect(strokeBoard([{ x: 40, y: 20 }, { x: 60, y: 25 }], [top, bottom])).toBe(0);
    expect(strokeBoard([{ x: 40, y: 20 }], [])).toBe(-1);
    expect(nearestBoard({ x: 300, y: 650 }, [top, bottom])).toBe(1);
  });

  it('gives a box to the board it starts on, else the board it covers most, else the board nearest its start', () => {
    const top = { x: 100, y: 0, width: 400, height: 300 };
    const bottom = { x: 100, y: 340, width: 400, height: 300 };
    // Starts on the top board and runs well into the bottom one: still the top board's.
    expect(boxBoard({ x: 200, y: 280 }, { x: 200, y: 280, width: 100, height: 300 }, [top, bottom])).toBe(0);
    // Starts left of both and covers more of the bottom one.
    expect(boxBoard({ x: 40, y: 250 }, { x: 40, y: 250, width: 200, height: 200 }, [top, bottom])).toBe(1);
    // Covers neither: the nearest to where it started.
    expect(boxBoard({ x: 20, y: 20 }, { x: 20, y: 20, width: 30, height: 30 }, [top, bottom])).toBe(0);
    expect(boxBoard({ x: 20, y: 20 }, { x: 20, y: 20, width: 30, height: 30 }, [])).toBe(-1);
  });
});

describe('selections never nest', () => {
  const card = { selector: 'section.card', text: 'Card', rect: { x: 0, y: 0, width: 300, height: 200 } };
  const title = { selector: 'section.card h2', text: 'Title', rect: { x: 10, y: 10, width: 120, height: 24 } };
  const footer = { selector: 'footer', text: 'Footer', rect: { x: 0, y: 400, width: 300, height: 60 } };
  const selectors = (draft: ArtifactNotesDraft) => draft.pending?.picks?.map((pick) => pick.selector);

  it('a pick inside or around the waiting mark replaces it', () => {
    const outer = pickElement(EMPTY_NOTES_DRAFT, 0, 'A', card, 1);
    expect(selectors(pickElement(outer, 0, 'A', title, 1))).toEqual(['section.card h2']);
    expect(selectors(pickElement(pickElement(EMPTY_NOTES_DRAFT, 0, 'A', title, 1), 0, 'A', card, 1))).toEqual(['section.card']);
    // One beside it joins it, as before.
    expect(selectors(pickElement(outer, 0, 'A', footer, 1))).toEqual(['section.card', 'footer']);
  });

  it('a pick nested in a note on the shown version joins that note, keeping its number and text', () => {
    let draft = addNote(pickElement(EMPTY_NOTES_DRAFT, 0, 'A', footer, 1), 'Shorter footer', 1, 'f');
    draft = addNote(pickElement(draft, 0, 'A', card, 1), 'Round the card', 1, 'c');
    draft = pickElement(draft, 0, 'A', title, 1);
    expect(draft.pending).toBeNull();
    expect(draft.notes.map((note) => note.id)).toEqual(['f', 'c']);
    expect(draft.notes[1]).toMatchObject({ text: 'Round the card', mark: { picks: [{ selector: 'section.card h2' }] } });
    // A note on another version is not drawn, so it is not matched.
    expect(pickElement(draft, 0, 'A', card, 2).pending?.picks?.map((pick) => pick.selector)).toEqual(['section.card']);
  });

  it('a box around the marks of two notes merges them into the lower number with both texts', () => {
    let draft = addNote(pickElement(EMPTY_NOTES_DRAFT, 0, 'A', title, 1), 'Bigger title', 1, 'a');
    draft = addNote(addStroke(draft, 0, 'A', [{ x: 500, y: 500 }]), 'Drawn note', 1, 'b');
    const button = { selector: 'section.card button', text: 'Go', rect: { x: 10, y: 150, width: 80, height: 30 } };
    draft = addNote(pickElement(draft, 0, 'A', button, 1), 'Green button', 1, 'c');
    const box = { selector: 'section.card', text: 'Card', rect: { x: 0, y: 0, width: 300, height: 200 } };
    draft = placePick(draft, 0, 'A', notePick(box), 1);
    expect(draft.notes.map((note) => note.id)).toEqual(['a', 'b']);
    expect(draft.notes[0].text).toBe('Bigger title\nGreen button');
    expect(draft.notes[0].mark?.picks?.map((pick) => pick.selector)).toEqual(['section.card']);
    expect(draft.notes[1].text).toBe('Drawn note');
  });

  it('a box that held no element is its own mark, sent with no selector', () => {
    const empty = notePick({ selector: '', text: '', rect: { x: 40, y: 40, width: 60, height: 60 } });
    const draft = addNote(placePick(EMPTY_NOTES_DRAFT, 0, 'A', empty, 1), 'Add an icon here', 1, 'a');
    const [sent] = notesToSend(draft);
    expect(sent.selector).toBeUndefined();
    expect(sent.rect).toEqual({ x: 40, y: 40, width: 60, height: 60 });
  });
});

describe('the canvas toolbar', () => {
  it('turns the lit tool off and an unlit one on', () => {
    expect(nextArtifactTool('draw', 'draw')).toBe('none');
    expect(nextArtifactTool('draw', 'select')).toBe('select');
    expect(nextArtifactTool('none', 'draw')).toBe('draw');
    expect(nextArtifactTool('select', 'select')).toBe('none');
  });

  it('numbers its hotkeys 1 and 2 in toolbar order, each a registry entry', () => {
    expect(VIEWER_PRESSED_TOOLS.map((tool) => getKeybinding(ARTIFACT_TOOL_KEYS[tool])?.defaultCombo)).toEqual(['1', '2']);
  });

  it('numbers the zoom control on from the tools, 3 to 5 in its own order', () => {
    expect(VIEWER_ZOOM_KEYS.map((part) => getKeybinding(ARTIFACT_ZOOM_KEYS[part])?.defaultCombo)).toEqual(['3', '4', '5']);
  });
});
