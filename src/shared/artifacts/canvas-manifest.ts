/**
 * The canvas format of a local artifact (#1370): `canvas.json` beside the
 * board HTML files of one saved version. The Artifacts view stacks the boards
 * top to bottom and measures each board's height itself, so the manifest says
 * only which file, its title and the width it was drawn at.
 *
 * Read by main (the save validates it) and the viewer page, so it is pure: no
 * imports, no I/O. Agent-written, so every field is checked and a refusal names
 * what to fix.
 */

export const CANVAS_MANIFEST_FILE = 'canvas.json';

/** A page artifact is one HTML file at this name. */
export const PAGE_ENTRY_FILE = 'index.html';

export const MAX_CANVAS_BOARDS = 60;
export const MIN_BOARD_WIDTH = 240;
export const MAX_BOARD_WIDTH = 3840;
export const MAX_BOARD_TITLE_LENGTH = 120;
export const MAX_BOARD_OPTIONS = 12;

export interface CanvasBoardOption {
  label: string;
  recommended?: boolean;
  /**
   * The owner's pick (#1495). A board with a picked option is settled: the guide collapses it to
   * Current beside the pick and moves it to the end of the canvas, the viewer marks it Resolved,
   * and `kangentic_artifact_read` lists it with its pick.
   */
  picked?: boolean;
}

/** The option the owner picked on a board, with its place, or null while the board is open. */
export function pickedOption(board: CanvasBoard): { option: CanvasBoardOption; index: number } | null {
  const index = (board.options ?? []).findIndex((option) => option.picked === true);
  return index === -1 || !board.options ? null : { option: board.options[index], index };
}

export interface CanvasBoard {
  /** An HTML file in the same version folder, by a plain relative path. */
  file: string;
  title: string;
  /** The width the board was drawn at, in CSS pixels. */
  width: number;
  /** Labeled choices drawn on the board, at most one recommended. */
  options?: CanvasBoardOption[];
  /**
   * How the board is drawn (#1488): a wireframe for a decision about shape, which a pick
   * redraws real in the next version. Absent is real, so "real" is never kept.
   */
  fidelity?: 'wireframe';
}

/** The fidelities a board may name in canvas.json. Only `wireframe` is kept on `CanvasBoard`. */
const BOARD_FIDELITIES = ['wireframe', 'real'] as const;

export interface CanvasManifest {
  boards: CanvasBoard[];
}

export type CanvasManifestResult = { manifest: CanvasManifest } | { error: string };

/**
 * A board's letter, by its place on the canvas: A, B ... Z, then AA, AB. With the option
 * codes below it gives every choice on a canvas a name of its own, so the owner can answer
 * "A2" (#1370).
 */
export function boardLetter(boardIndex: number): string {
  let letter = '';
  let remaining = boardIndex;
  do {
    letter = String.fromCharCode(65 + (remaining % 26)) + letter;
    remaining = Math.floor(remaining / 26) - 1;
  } while (remaining >= 0);
  return letter;
}

/** An option's code: its board's letter, then its place from 1 (A1, A2, B1). */
export function optionCode(boardIndex: number, optionIndex: number): string {
  return `${boardLetter(boardIndex)}${optionIndex + 1}`;
}

/** A Windows device name, which names the device in any folder and with any extension. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * A relative file path inside a version folder: forward slashes, no `..`, no
 * leading slash or drive, no empty segment. The server and the save both
 * resolve inside the folder too; this refuses the obvious escape up front with
 * a sentence the agent can act on.
 *
 * A name Windows cannot hold is refused on every OS, so an artifact saved on a
 * Linux host opens the same on a Windows computer: a character Windows reserves
 * (`< > " | ? *` beside `\` and `:`), a device name (`nul.html`), and a segment
 * ending in a dot or a space, which Windows drops.
 */
export function isSafeRelativeFile(file: string): boolean {
  if (file === '' || file.length > 240) return false;
  if (/[\\:<>"|?*\p{Cc}]/u.test(file)) return false;
  if (file.startsWith('/')) return false;
  return file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'
    && !WINDOWS_DEVICE_NAME.test(segment) && !/[. ]$/.test(segment));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a parsed `canvas.json`. */
export function validateCanvasManifest(value: unknown): CanvasManifestResult {
  if (!isRecord(value) || !Array.isArray(value.boards)) {
    return { error: `${CANVAS_MANIFEST_FILE} must be an object with a "boards" array.` };
  }
  if (value.boards.length === 0) return { error: `${CANVAS_MANIFEST_FILE} lists no boards. Add at least one.` };
  if (value.boards.length > MAX_CANVAS_BOARDS) {
    return { error: `${CANVAS_MANIFEST_FILE} lists ${value.boards.length} boards; a canvas holds at most ${MAX_CANVAS_BOARDS}.` };
  }
  const boards: CanvasBoard[] = [];
  const seenFiles = new Set<string>();
  for (const [index, candidate] of value.boards.entries()) {
    const where = `boards[${index}]`;
    if (!isRecord(candidate)) return { error: `${where} must be an object with "file", "title" and "width".` };
    const { file, title, width, options, fidelity } = candidate;
    if (typeof file !== 'string' || !isSafeRelativeFile(file) || !/\.html?$/i.test(file)) {
      return { error: `${where}.file must be a relative path to an .html file inside the canvas folder.` };
    }
    // Case-blind: on Windows and macOS `Board.html` and `board.html` are one file.
    const fileKey = file.toLowerCase();
    if (seenFiles.has(fileKey)) return { error: `${where}.file "${file}" is listed twice.` };
    seenFiles.add(fileKey);
    if (typeof title !== 'string' || title.trim() === '' || title.length > MAX_BOARD_TITLE_LENGTH) {
      return { error: `${where}.title must be a non-empty string of at most ${MAX_BOARD_TITLE_LENGTH} characters.` };
    }
    if (typeof width !== 'number' || !Number.isInteger(width) || width < MIN_BOARD_WIDTH || width > MAX_BOARD_WIDTH) {
      return { error: `${where}.width must be a whole number of pixels from ${MIN_BOARD_WIDTH} to ${MAX_BOARD_WIDTH}.` };
    }
    const board: CanvasBoard = { file, title: title.trim(), width };
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length > MAX_BOARD_OPTIONS) {
        return { error: `${where}.options must be an array of at most ${MAX_BOARD_OPTIONS} options.` };
      }
      const parsed: CanvasBoardOption[] = [];
      for (const [optionIndex, option] of options.entries()) {
        if (!isRecord(option) || typeof option.label !== 'string' || option.label.trim() === '') {
          return { error: `${where}.options[${optionIndex}] must have a non-empty "label".` };
        }
        if (option.recommended !== undefined && typeof option.recommended !== 'boolean') {
          return { error: `${where}.options[${optionIndex}].recommended must be true or false.` };
        }
        if (option.picked !== undefined && typeof option.picked !== 'boolean') {
          return { error: `${where}.options[${optionIndex}].picked must be true or false.` };
        }
        parsed.push({
          label: option.label.trim(),
          ...(option.recommended ? { recommended: true } : {}),
          ...(option.picked ? { picked: true } : {}),
        });
      }
      if (parsed.filter((option) => option.recommended).length > 1) {
        return { error: `${where}.options marks more than one option recommended. Mark one.` };
      }
      if (parsed.filter((option) => option.picked).length > 1) {
        return { error: `${where}.options marks more than one option picked. A settled board marks only the owner's pick.` };
      }
      board.options = parsed;
    }
    if (fidelity !== undefined) {
      if (typeof fidelity !== 'string' || !(BOARD_FIDELITIES as readonly string[]).includes(fidelity)) {
        return { error: `${where}.fidelity must be "wireframe" or "real".` };
      }
      if (fidelity === 'wireframe') board.fidelity = 'wireframe';
    }
    boards.push(board);
  }
  return { manifest: { boards } };
}

/** Parse and validate the text of a `canvas.json`. */
export function parseCanvasManifest(text: string): CanvasManifestResult {
  let value: unknown;
  try {
    // A byte order mark is legal at the start of a UTF-8 file, and JSON.parse refuses it.
    value = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
  } catch { // report-ok: an agent's malformed file is an expected refusal, returned to the agent
    return { error: `${CANVAS_MANIFEST_FILE} is not valid JSON.` };
  }
  return validateCanvasManifest(value);
}
