import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { matchUserMessage } from '../../src/shared/automations/final-line-match';
import type { WebFrameMain } from 'electron';
import type { ArtifactNoteInput, LocalArtifact } from '../../src/shared/types';

/**
 * What the Artifacts view sends an agent, and what it accepts from the
 * renderer. An agent acts on these words, so a wrong id, a missing save
 * instruction or a note that never arrives costs a whole turn.
 */

// The link snapshot opens an offscreen page; nothing here loads one.
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ withSnapshotPage: vi.fn(), DEFAULT_LANE_WIDTH: 1280 }));
const { boardLetter, optionCode, parseCanvasManifest } = await import('../../src/shared/artifacts/canvas-manifest');

const { buildBriefMessage, buildEditMessage, buildNotesMessage, buildPublishMessage, formatNote } = await import('../../src/main/artifacts/local/artifact-messages');
const { GUIDE_REPLACES, designGuideBlock, guideInText } = await import('../../src/main/artifacts/design-guide-block');
const { designGuideVersion } = await import('../../src/main/artifacts/design-guide-version');
const { noteIdOf } = await import('../../src/main/artifacts/design-note-id');
const { checkedNotes } = await import('../../src/main/artifacts/local/artifact-note-input');
const { FIGMA_PICTURE_FILE, figmaOriginal, findClaudeContentFrame, isClaudeContentHost, linkKind, originalFromFile } = await import('../../src/main/artifacts/local/artifact-originals');

function artifact(overrides: Partial<LocalArtifact> = {}): LocalArtifact {
  return {
    id: 'art-1',
    taskId: 'task-1',
    name: 'Pricing page',
    kind: 'page',
    original: null,
    versions: [{ number: 1, savedAt: '2026-12-08T00:00:00.000Z', bytes: 10 }],
    nextVersion: 2,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

const note = (overrides: Partial<ArtifactNoteInput> = {}): ArtifactNoteInput => ({ number: 1, text: 'Make the header blue', board: null, ...overrides });

describe('choice codes', () => {
  // The owner answers "A2", so no two choices on a canvas may share a code, past Z too.
  it('letters boards A to Z, then AA, and gives every option a code no other choice has', () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(boardLetter)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA']);
    const codes = new Set<string>();
    for (let boardIndex = 0; boardIndex < 60; boardIndex += 1) {
      for (let optionIndex = 0; optionIndex < 12; optionIndex += 1) codes.add(optionCode(boardIndex, optionIndex));
    }
    expect(codes.size).toBe(60 * 12);
    expect(optionCode(0, 1)).toBe('A2');
    expect(optionCode(26, 0)).toBe('AA1');
  });
});

describe('formatNote', () => {
  it('says where a note points: board, element, or drawn area', () => {
    expect(formatNote(note({ board: 0, boardTitle: 'Plans', selector: 'h1', elementText: 'Pricing' }))).toBe('1. [board A "Plans", element h1 ("Pricing")] Make the header blue');
    expect(formatNote(note({ board: 2, rect: { x: 10.4, y: 20.6, width: 100, height: 50 } }))).toBe('1. [board C, area x 10, y 21, 100 by 50] Make the header blue');
    expect(formatNote(note({ text: '  trim me  ' }))).toBe('1. trim me');
  });

  it('names a drawing beside the element it marks, and says how far it reaches past the board', () => {
    // A line drawn in from the canvas left of the board, ending on the Apple Pay button.
    const pointed = note({
      board: 2,
      boardTitle: 'Payment',
      selector: 'button.apple',
      elementText: 'Apple Pay',
      rect: { x: -180, y: 40, width: 400, height: 60 },
      drawn: [{ x: -180, y: 60, width: 200, height: 35 }],
      boardSize: { width: 520, height: 330 },
    });
    expect(formatNote(pointed)).toBe('1. [board C "Payment", element button.apple ("Apple Pay"), drawn at x -180 to 20, y 60 to 95 (reaches 180 px left of the board)] Make the header blue');
    // Past two edges at once, and a shape that stays on the board says nothing more.
    const corner = note({ board: 0, drawn: [{ x: 500, y: 300, width: 60, height: 50 }, { x: 10, y: 10, width: 20, height: 20 }], boardSize: { width: 520, height: 330 } });
    expect(formatNote(corner)).toBe('1. [board A, drawn at x 500 to 560, y 300 to 350 (reaches 40 px right of and 20 px below the board), drawn at x 10 to 30, y 10 to 30] Make the header blue');
  });

  it('names a version other than the message one, so a mark is read on the version it was drawn on', () => {
    expect(formatNote(note({ version: 2, board: 0, selector: 'h1' }))).toBe('1. [on v2, board A, element h1] Make the header blue');
    expect(formatNote(note({ version: 'original' }))).toBe('1. [on the Original] Make the header blue');
  });
});

describe('what saves the agent a step', () => {
  const files = { folder: '/work/artifacts/art-1/v1', boardFiles: ['cart.html', 'payment.html'] };

  it('names the folder and each noted board\'s file, but not for a note on another version', () => {
    const message = buildNotesMessage(artifact(), 1, [note({ board: 1, boardTitle: 'Payment' }), note({ number: 2, board: 0, version: 3 })], null, { files });
    expect(message).toContain('Its files are in /work/artifacts/art-1/v1. Copy them, make the changes in the copy, then save the result');
    expect(message).toContain('1. [board B "Payment" in payment.html] ');
    expect(message).toContain('2. [on v3, board A] ');
  });

  it('asks for a change only when the owner\'s own text wants one', () => {
    expect(buildNotesMessage(artifact(), 1, [note()], null, { files })).toContain('Its files are in /work/artifacts/art-1/v1. If it asks for a change, copy them, make the change in the copy');
  });

  it('names the one folder a Design agent may draw in, for a copy and for a blank canvas', () => {
    const drawingFolder = '/work/drawings/task-1';
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0 })], null, { files, drawingFolder })).toContain('Copy them into /work/drawings/task-1, make the changes in the copy');
    expect(buildNotesMessage(artifact({ versions: [] }), null, [note()], null, { drawingFolder })).toContain('Draw what is asked for in /work/drawings/task-1, then');
  });

  it('says a blank canvas has nothing to read', () => {
    const message = buildNotesMessage(artifact({ versions: [] }), null, [note()], null);
    expect(message).toContain('It is blank, with no files to read.');
    expect(message).not.toContain('kangentic_artifact_read');
  });

  it('asks for the edits, the save and the picture in one response only from an agent that runs them in order', () => {
    expect(buildNotesMessage(artifact(), 1, [note()], null, { callsRunInOrder: true })).toContain('together in one response');
    expect(buildNotesMessage(artifact(), 1, [note()], null)).not.toContain('in one response');
  });
});

describe('buildNotesMessage', () => {
  it('names the artifact and version, asks for the next version with the right ids, and keeps it local', () => {
    const message = buildNotesMessage(artifact(), 1, [note({ board: 0 }), note({ number: 2, text: 'Tighten spacing', board: 1 })], 'captures/a.png');
    expect(message).toContain('<artifact name="Pricing page" id="art-1" version="1">');
    expect(message).toContain('2 notes on v1');
    expect(message).toContain('kangentic_artifact_save, taskId "task-1" and artifactId "art-1"');
    expect(message).toContain('Do not publish it');
    expect(message).toContain('@captures/a.png');
    expect(message).toContain('2. [board B] Tighten spacing');
    expect(message.trimEnd().endsWith('</artifact>')).toBe(true);
  });

  it('says which files to start from when the notes are on an older version', () => {
    const savedAt = '2026-12-08T00:00:00.000Z';
    const three = artifact({ versions: [1, 2, 3].map((number) => ({ number, savedAt, bytes: 10 })), nextVersion: 4 });
    expect(buildNotesMessage(three, 2, [note()], null)).toContain('Start from the files of v2, not v3.');
    expect(buildNotesMessage(three, 3, [note()], null)).not.toContain('Start from');
  });

  it('says once what a drawn place is measured from, only when a note drew', () => {
    const drew = buildNotesMessage(artifact(), 1, [note({ board: 0, drawn: [{ x: -40, y: 0, width: 80, height: 10 }] })], null);
    expect(drew).toContain('A drawn place is in the board\'s pixels, from its top left corner.');
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0, selector: 'h1' })], null)).not.toContain('A drawn place');
  });

  it('escapes a name that would break the tag', () => {
    expect(buildNotesMessage(artifact({ name: 'A "quoted" <b>' }), 'original', [note()], null))
      .toContain('name="A &quot;quoted&quot; &lt;b&gt;"');
  });
});

// #1495: the task's agent may pass the owner's words on, and the Design agent is told whose they are.
describe('notes the task\'s agent relayed', () => {
  it('say they came from the task\'s agent, and notes the owner sent do not', () => {
    const relayed = buildNotesMessage(artifact(), 1, [note({ text: 'Option 2' })], null, { relayedByTaskAgent: true });
    expect(relayed.startsWith('Option 2\n\n')).toBe(true);
    expect(relayed).toContain('The owner\'s words above came from the task\'s agent, which relayed them about v1 of "Pricing page".');
    expect(buildNotesMessage(artifact(), 1, [note({ text: 'Option 2' })], null)).not.toContain('task\'s agent');
  });
});

describe('a brief from the task\'s own agent', () => {
  it('names the wireframe boards of the newest canvas, and is the message alone without them', () => {
    const brief = buildBriefMessage('Draw the settings page.', { wireframeBoards: [{ index: 1, title: 'Layout' }] });
    expect(brief).toContain('Board B "Layout" is a wireframe.');
    expect(brief.endsWith('\n\nDraw the settings page.')).toBe(true);
    expect(buildBriefMessage('Draw the settings page.', { wireframeBoards: [] })).toBe('Draw the settings page.');
  });
});

describe('the owner\'s images', () => {
  it('are named by number and path, beside notes or alone', () => {
    const images = [{ number: 1, path: 'captures/one.png' }, { number: 2, path: 'captures/two.png' }];
    const alone = buildNotesMessage(artifact(), 2, [], null, {}, images);
    expect(alone).toContain('with no text');
    expect(alone).toContain('Image 1: @captures/one.png\nImage 2: @captures/two.png');
    expect(buildEditMessage(artifact(), [], null, {}, images.slice(0, 1))).toContain('Image 1: @captures/one.png');
  });
});

describe('a Design agent\'s brief', () => {
  it('goes inside the wrapper of notes and of an Edit, and is absent for the task\'s own agent', () => {
    const original = artifact({ versions: [], original: { kind: 'image', bytes: 1, savedAt: '' } });
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0 })], null, { brief: 'Only draw.' })).toMatch(/<artifact [^>]*>\nOnly draw\.\n/);
    expect(buildEditMessage(original, [], null, { brief: 'Only draw.' })).toMatch(/<artifact [^>]*>\nOnly draw\.\n/);
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0 })], null)).not.toContain('Only draw.');
  });
});

describe('the design guide', () => {
  it('rides in its own tag after the brief, in notes and in an Edit, and is absent when the session has it', () => {
    const original = artifact({ versions: [], original: { kind: 'image', bytes: 1, savedAt: '' } });
    const about = { brief: 'Only draw.', guide: 'One decision per board.\n' };
    // A copy can go again after an edit or a compaction, so each one says it replaces what came before.
    const tagged = `<design_guide>\n${GUIDE_REPLACES}\nGuide version: ${designGuideVersion('One decision per board.')}\nOne decision per board.\n</design_guide>`;
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0 })], null, about)).toMatch(/^<artifact [^>]*>\nOnly draw\.\n<design_guide>\n/m);
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0 })], null, about)).toContain(`${tagged}\n`);
    expect(buildEditMessage(original, [], null, about)).toContain(tagged);
    expect(buildNotesMessage(artifact(), 1, [note({ board: 0 })], null, { brief: 'Only draw.', guide: null })).not.toContain('design_guide');
  });

  it('is one block wherever it rides, and a message that carries it gives the guide back', () => {
    // A column's message carries `designGuideBlock`; a note carries the same lines.
    expect(designGuideBlock('One decision per board.\n')).toBe(`<design_guide>\n${GUIDE_REPLACES}\nGuide version: ${designGuideVersion('One decision per board.')}\nOne decision per board.\n</design_guide>`);
    const notes = buildNotesMessage(artifact(), 1, [note({ board: 0 })], null, { guide: 'One decision per board.\n' });
    expect(guideInText(notes)).toBe('One decision per board.');
    expect(guideInText(`Design phase.\r\n\r\n${designGuideBlock('Draw it.').replace(/\n/g, '\r\n')}`)).toBe('Draw it.');
    // An edited guide sent later is the one the agent holds.
    expect(guideInText(`${designGuideBlock('Old.')}\nnotes\n${designGuideBlock('New.')}`)).toBe('New.');
    expect(guideInText('The owner wrote <design_guide> in a note.')).toBeNull();
    expect(guideInText('{{design_guide}}')).toBeNull();
  });
});

describe('the note ids a design guide rule needs', () => {
  const idsOf = (...texts: string[]): string[] => texts.map((text) => noteIdOf('art-1', text));
  const idLine = (message: string): string | undefined => message.split('\n').find((line) => line.includes('Its noteId:'));

  it('names a pinned note by its number', () => {
    const notes = [note({ board: 0, text: 'Bluer' }), note({ number: 2, board: 1, text: 'Wider' })];
    const [first, second] = idsOf('Bluer', 'Wider');
    expect(idLine(buildNotesMessage(artifact(), 1, notes, null, { noteIds: [first, second] }))).toContain(`Its noteId: note 1 is ${first}, note 2 is ${second}.`);
  });

  it('names the text above, and says which part when there are several', () => {
    const [pinned, one, two] = idsOf('Bluer', 'Make it calm', 'Keep it short');
    const single = buildNotesMessage(artifact(), 1, [note({ board: 0, text: 'Bluer' }), note({ number: 2, text: 'Make it calm' })], null, { noteIds: [pinned, one] });
    expect(idLine(single)).toContain(`note 1 is ${pinned}, the text above is ${one}.`);
    const several = buildNotesMessage(artifact(), 1, [note({ text: 'Make it calm' }), note({ number: 2, text: 'Keep it short' })], null, { noteIds: [one, two] });
    expect(idLine(several)).toContain(`the text above (part 1) is ${one}, the text above (part 2) is ${two}.`);
  });

  it('names the text below when it opens with a command character', () => {
    const [id] = idsOf('/compact now');
    expect(idLine(buildNotesMessage(artifact(), 1, [note({ text: '/compact now' })], null, { noteIds: [id] }))).toContain(`the text below is ${id}.`);
  });

  it('names no note when the ids and the notes differ in length', () => {
    const notes = [note({ board: 0 }), note({ number: 2, board: 1, text: 'Wider' })];
    expect(idLine(buildNotesMessage(artifact(), 1, notes, null, { noteIds: idsOf('Make the header blue') }))).toBeUndefined();
    expect(idLine(buildNotesMessage(artifact(), 1, notes, null, { noteIds: [] }))).toBeUndefined();
  });
});

describe('buildPublishMessage', () => {
  it('names the version, carries the calls to make, and asks for the link with nothing saved', () => {
    const message = buildPublishMessage(artifact(), 1, ['CALL ONE', 'CALL TWO']);
    expect(message).toContain('<artifact name="Pricing page" id="art-1" version="1">');
    expect(message).toContain('The owner pressed Publish on v1 of the local artifact "Pricing page"');
    // An agent that published from this folder before took it for the earlier files, and refused.
    expect(message).toContain('Kangentic has just written the files to upload for v1');
    expect(message).toContain('Git ignores their folder');
    expect(message).toContain('CALL ONE\nCALL TWO\n');
    expect(message).toContain('Save no version with kangentic_artifact_save');
    expect(message.trimEnd().endsWith('</artifact>')).toBe(true);
  });

  it('carries a Design agent\'s brief inside the tag', () => {
    expect(buildPublishMessage(artifact(), 1, [], 'Only draw.')).toMatch(/<artifact [^>]*>\nOnly draw\.\n/);
  });
});

describe('buildEditMessage', () => {
  it('asks for v1 rebuilt from the Original as it is, and says how to read each kind', () => {
    const figma = buildEditMessage(artifact({ versions: [], original: { kind: 'figma', url: 'https://www.figma.com/file/x', bytes: 0, savedAt: '' } }), [], null);
    expect(figma).toContain('Build v1');
    expect(figma).toContain('not a redesign');
    expect(figma).toContain('Figma file: https://www.figma.com/file/x');
    const pdf = buildEditMessage(artifact({ original: { kind: 'pdf', bytes: 1, savedAt: '' } }), [], null);
    expect(pdf).toContain('kangentic_artifact_read, version "original"');
    expect(pdf).not.toContain('Once it matches');
    // Told nothing of its size, an agent drew the page in the middle of a viewer's gray.
    expect(pdf).toContain('one board per page of the PDF');
    expect(pdf).toContain('with nothing around the page');
    const image = buildEditMessage(artifact({ original: { kind: 'image', bytes: 1, savedAt: '' } }), [], null);
    expect(image).toContain('A photo or an illustration stays the picture it is');
    // An agent cannot read a Word file, so it is pointed at the copy beside it.
    const word = buildEditMessage(artifact({ original: { kind: 'document', file: 'plan.docx', readable: 'readable.md', bytes: 1, savedAt: '' } }), [], null);
    expect(word).toContain('Read readable.md beside it instead');
  });

  it('says a claude.ai canvas is one, so v1 is built from its boards and not as one page', () => {
    const original = { kind: 'claude' as const, url: 'https://claude.ai/artifact/x', file: 'index.html', bytes: 1, savedAt: '' };
    const canvas = buildEditMessage(artifact({ versions: [], original }), [], null, { originalBoards: 4 });
    expect(canvas).toContain('canvas.json lists its 4 boards in order');
    expect(canvas).toContain('build v1 as a canvas with the same boards');
    expect(buildEditMessage(artifact({ versions: [], original }), [], null, { originalBoards: 1 })).toContain('is a saved web page');
  });

  it('keeps the pictures and codes of a copied page, and never asks to keep an Original that is itself a picture', () => {
    const built = (kind: 'claude' | 'web' | 'image' | 'pdf') => buildEditMessage(artifact({ versions: [], original: { kind, bytes: 1, savedAt: '' } }), [], null);
    for (const kind of ['claude', 'web'] as const) {
      expect(built(kind), kind).toContain('Keep every picture in it as the picture it is');
      expect(built(kind), kind).toContain('only when a note asks');
    }
    for (const kind of ['image', 'pdf'] as const) expect(built(kind), kind).not.toContain('Keep every picture');
    expect(built('claude')).toContain('any option codes it has, such as 2A or 6B, as they are');
  });

  it('carries notes as the first change once it matches', () => {
    const message = buildEditMessage(artifact({ original: { kind: 'image', bytes: 1, savedAt: '' } }), [note({ board: 0 })], 'c.png');
    expect(message).toContain('Once it matches, make these changes too:');
    expect(message).toContain('1. [board A] Make the header blue');
  });

  it('puts what the owner typed with no mark first', () => {
    const message = buildEditMessage(artifact({ original: { kind: 'image', bytes: 1, savedAt: '' } }), [note({ board: 0 }), note({ number: 2, text: 'Keep it short' })], null);
    expect(message.startsWith('Keep it short\n\n<artifact ')).toBe(true);
    expect(message).toContain('make the changes in the text above and these too:\n\n1. [board A] Make the header blue');
  });
});

describe('the owner\'s own words', () => {
  const savedAt = '2026-12-08T00:00:00.000Z';
  const three = artifact({ versions: [1, 2, 3].map((number) => ({ number, savedAt, bytes: 10 })), nextVersion: 4 });
  /** The Design column's own sign-off row, as the board ships it. */
  const signOffPatterns = (() => {
    type Row = { condition?: { text?: string | { from?: string; patterns?: string[] } } };
    const board = JSON.parse(fs.readFileSync(path.join(__dirname, '../../kangentic.json'), 'utf8')) as { columns: Array<{ name: string; automations?: Record<string, Row[]> }> };
    const design = board.columns.find((column) => column.name === 'Design');
    const row = Object.values(design?.automations ?? {}).flat().find((entry) => typeof entry.condition?.text === 'object' && entry.condition.text.from === 'user');
    const text = row?.condition?.text;
    return typeof text === 'object' ? (text.patterns ?? []).join('\n') : '';
  })();
  const signsOff = (message: string): boolean => matchUserMessage(signOffPatterns, { readable: true, messages: [message] }).met;

  it('sign off the design from under the canvas, on any version and beside marked notes', () => {
    expect(signOffPatterns).toContain('signed off*');
    expect(signsOff(buildNotesMessage(three, 3, [note({ text: 'Signed off' })], 'captures/a.png'))).toBe(true);
    expect(signsOff(buildNotesMessage(three, 2, [note({ text: 'signed off, take 2A' })], null))).toBe(true);
    expect(signsOff(buildNotesMessage(three, 2, [note({ board: 0 }), note({ number: 2, text: 'signed off', version: 3 })], null))).toBe(true);
  });

  it('never sign off what the owner did not', () => {
    expect(signsOff(buildNotesMessage(three, 3, [note({ text: 'make it blue' })], null))).toBe(false);
    expect(signsOff(buildNotesMessage(three, 3, [note({ text: 'signed off', board: 0 })], null))).toBe(false);
    expect(signsOff(buildNotesMessage(three, 3, [note({ text: 'signed off' }), note({ number: 2, text: 'not signed off here', board: 0 })], null))).toBe(false);
  });

  it('keep the marked notes\' own numbers, which are the ones on the canvas', () => {
    const message = buildNotesMessage(three, 3, [note({ text: 'Good overall' }), note({ number: 2, text: 'Too tall', board: 0 }), note({ number: 3, text: 'And warmer' })], null);
    expect(message.startsWith('Good overall\n\nAnd warmer\n\n<artifact ')).toBe(true);
    expect(message).toContain('left a note on v3 of the local artifact "Pricing page", and wrote the text above.');
    expect(message).toContain('\n2. [board A] Too tall\n</artifact>');
  });

  it('follow the tag when they open like a command, so no CLI runs them', () => {
    const message = buildNotesMessage(three, 3, [note({ text: '/settings should be blue' })], null);
    expect(message.startsWith('<artifact ')).toBe(true);
    expect(message.endsWith('</artifact>\n\n/settings should be blue')).toBe(true);
    expect(message).toContain('wrote the text below');
  });
});

describe('checkedNotes', () => {
  it('drops malformed notes and keeps only known fields', () => {
    const notes = checkedNotes([
      { number: 1, text: 'ok', board: 0, selector: 'h1', rect: { x: 1, y: 2, width: 3, height: 4 }, extra: 'dropped' },
      { number: 2, text: '   ' },
      { number: 'three', text: 'bad number' },
      null,
      { number: 4, text: 'no board', board: -1, rect: { x: 'no' } },
    ]);
    expect(notes).toEqual([
      { number: 1, text: 'ok', board: 0, selector: 'h1', rect: { x: 1, y: 2, width: 3, height: 4 } },
      { number: 4, text: 'no board', board: null },
    ]);
    expect(checkedNotes('not a list')).toEqual([]);
  });

  it('keeps the drawn shapes and the board size, and drops a malformed shape or size', () => {
    const [kept, malformed] = checkedNotes([
      { number: 1, text: 'a', board: 0, drawn: [{ x: -20, y: 0, width: 40, height: 5 }, { x: 'no' }], boardSize: { width: 500, height: 300 } },
      { number: 2, text: 'b', board: 0, drawn: [{ x: 1, y: 2, width: 3, height: 4 }], boardSize: { width: 0, height: 300 } },
    ]);
    expect(kept.drawn).toEqual([{ x: -20, y: 0, width: 40, height: 5 }]);
    expect(kept.boardSize).toEqual({ width: 500, height: 300 });
    expect(malformed.boardSize).toBeUndefined();
  });

  it('keeps a note version that names a real version, and drops any other', () => {
    const notes = checkedNotes([
      { number: 1, text: 'a', board: null, version: 2 },
      { number: 2, text: 'b', board: null, version: 'original' },
      { number: 3, text: 'c', board: null, version: 0 },
      { number: 4, text: 'd', board: null, version: 'v2' },
    ]);
    expect(notes.map((entry) => entry.version)).toEqual([2, 'original', undefined, undefined]);
  });

  it('caps the number of notes and the length of each', () => {
    const many = Array.from({ length: 80 }, (_, index) => ({ number: index + 1, text: 'x'.repeat(5_000) }));
    const notes = checkedNotes(many);
    expect(notes).toHaveLength(50);
    expect(notes[0].text).toHaveLength(4_000);
  });
});

describe('originalFromFile', () => {
  const base64 = (text: string) => Buffer.from(text).toString('base64');

  it('keeps an HTML page as the page itself', async () => {
    const original = await originalFromFile('Landing.html', base64('<h1>Hi</h1>'));
    expect(original).toMatchObject({ name: 'Landing', kind: 'web' });
    expect(original.files.map((file) => file.path)).toEqual(['index.html']);
  });

  it('wraps an image or a PDF in a page that shows it', async () => {
    const image = await originalFromFile('shot.PNG', base64('png'));
    expect(image.kind).toBe('image');
    expect(image.files.map((file) => file.path)).toEqual(['shot.PNG', 'index.html']);
    expect(image.files[1].bytes.toString()).toContain('<img src="shot.PNG"');
    const pdf = await originalFromFile('Spec v2.pdf', base64('%PDF'));
    expect(pdf.kind).toBe('pdf');
    expect(pdf.files[1].bytes.toString()).toContain('<embed src="Spec%20v2.pdf" type="application/pdf">');
  });

  it('never lets a dropped name reach outside original/', async () => {
    const image = await originalFromFile('../../etc/evil.png', base64('png'));
    expect(image.files[0].path).toBe('evil.png');
  });

  it('takes a file of any type, and refuses only an empty one', async () => {
    const unknown = await originalFromFile('archive.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]).toString('base64'));
    expect(unknown.kind).toBe('file');
    expect(unknown.files.map((file) => file.path)).toEqual(['archive.zip', 'index.html']);
    await expect(originalFromFile('empty.png', '')).rejects.toThrow('That file is empty.');
  });

  it('carries no defect field into the Original it hands the store', async () => {
    // A .docx that is not a zip is the person's file: shown as its card, nothing to report.
    const notAZip = await originalFromFile('notes.docx', Buffer.from('not a zip').toString('base64'));
    expect(notAZip.kind).toBe('document');
    expect(notAZip.readable).toBeUndefined();
    expect('defect' in notAZip).toBe(false);
  });
});

describe('linkKind', () => {
  it('classifies Figma, claude.ai and any other web page', () => {
    expect(linkKind('https://www.figma.com/design/abc/Home').kind).toBe('figma');
    expect(linkKind(' https://claude.ai/artifact/xyz ').kind).toBe('claude');
    expect(linkKind('http://localhost:3000/page').kind).toBe('web');
  });

  it('refuses what is not a web address', () => {
    expect(() => linkKind('not a url')).toThrow('That is not a web address.');
    expect(() => linkKind('file:///C:/secret.html')).toThrow('That is not a web address.');
  });

  it('keeps a Figma link named from its path, with the picture the page showed', () => {
    const url = new URL('https://www.figma.com/design/abc/Home-Page');
    const pictured = figmaOriginal(url, Buffer.from('png'));
    expect(pictured).toMatchObject({ name: 'Home Page', kind: 'figma', url: 'https://www.figma.com/design/abc/Home-Page' });
    expect(pictured.files.map((file) => file.path)).toEqual([FIGMA_PICTURE_FILE, 'index.html', 'canvas.json']);
    expect(pictured.files[1].bytes.toString()).toContain(`<img src="${FIGMA_PICTURE_FILE}"`);
    // A page that drew nothing gives no picture, and the Original names the link instead.
    const unpictured = figmaOriginal(url, null);
    expect(unpictured.files.map((file) => file.path)).toEqual(['index.html', 'canvas.json']);
    expect(unpictured.files[0].bytes.toString()).toContain('Figma file: https://www.figma.com/design/abc/Home-Page');
  });

  it('makes a link Original one board, so the view gives it a Play that opens the site', () => {
    const original = figmaOriginal(new URL('https://www.figma.com/design/abc/Home-Page'), Buffer.from('png'), 'Home Page - Figma');
    const manifestFile = original.files.find((file) => file.path === 'canvas.json');
    const parsed = parseCanvasManifest(manifestFile?.bytes.toString() ?? '');
    // The viewer reads it with the same parser, so a board it refuses would show nothing.
    expect(parsed).toEqual({ manifest: { boards: [{ file: 'index.html', title: 'Home Page', width: 1280 }] } });
    // The Original's own file stays the first one, not the manifest.
    expect(original.files[0].path).toBe(FIGMA_PICTURE_FILE);
  });

  it('names a Figma Original from the page title over its link', () => {
    const community = new URL('https://www.figma.com/community/file/1035203688168086460');
    expect(figmaOriginal(community, null, 'Material 3 Design Kit | Figma').name).toBe('Material 3 Design Kit');
    expect(figmaOriginal(community, null, 'Home Page - Figma').name).toBe('Home Page');
    expect(figmaOriginal(community, null, `Pricing ${String.fromCharCode(0x2013)} Figma`).name).toBe('Pricing');
    expect(figmaOriginal(new URL('https://www.figma.com/design/abc/Home-Page'), null, '').name).toBe('Home Page');
  });
});

describe('isClaudeContentHost', () => {
  it('takes the content host and the hosts under it, so a claude.ai artifact copies its own frame', () => {
    expect(isClaudeContentHost('claudeusercontent.com')).toBe(true);
    expect(isClaudeContentHost('abc123.claudeusercontent.com')).toBe(true);
    expect(isClaudeContentHost('ABC.ClaudeUserContent.com')).toBe(true);
  });

  it('refuses a host that only ends in the same letters, so another frame on the page is never copied', () => {
    expect(isClaudeContentHost('evilclaudeusercontent.com')).toBe(false);
    expect(isClaudeContentHost('claudeusercontent.com.evil.example')).toBe(false);
    expect(isClaudeContentHost('claude.ai')).toBe(false);
  });
});

describe('findClaudeContentFrame', () => {
  const fakeFrame = (url: string): WebFrameMain => ({ url, framesInSubtree: [] }) as unknown as WebFrameMain;
  const mainWith = (children: WebFrameMain[]): WebFrameMain => {
    const main = fakeFrame('https://claude.ai/artifacts/abc');
    (main as unknown as { framesInSubtree: WebFrameMain[] }).framesInSubtree = [main, ...children];
    return main;
  };

  it('returns the content host frame, skipping main and a frame on a look-alike host', () => {
    const evil = fakeFrame('https://evilclaudeusercontent.com/x');
    const content = fakeFrame('https://abc123.claudeusercontent.com/x');
    expect(findClaudeContentFrame(mainWith([evil, content]))).toBe(content);
  });

  it('skips the blank frame claude.ai shows while a slow artifact loads, so it is never copied as one', () => {
    const warmUp = fakeFrame('https://abc123.claudeusercontent.com/_warmup');
    const content = fakeFrame('https://abc123.claudeusercontent.com/x');
    expect(findClaudeContentFrame(mainWith([warmUp]))).toBeUndefined();
    expect(findClaudeContentFrame(mainWith([warmUp, content]))).toBe(content);
  });

  it('returns undefined when only main and a look-alike host are present', () => {
    const evil = fakeFrame('https://evilclaudeusercontent.com/x');
    expect(findClaudeContentFrame(mainWith([evil]))).toBeUndefined();
  });

  it('skips a frame whose url does not parse or has no host yet, without throwing', () => {
    const broken = fakeFrame('not a url');
    const blank = fakeFrame('about:blank');
    const content = fakeFrame('https://abc123.claudeusercontent.com/x');
    expect(findClaudeContentFrame(mainWith([broken, blank, content]))).toBe(content);
    expect(findClaudeContentFrame(mainWith([broken, blank]))).toBeUndefined();
  });
});
