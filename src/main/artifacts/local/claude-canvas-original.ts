/**
 * A claude.ai Design canvas link, saved as a canvas: one HTML file per board and
 * the `canvas.json` that lists them, in claude.ai's order, with its titles and sizes.
 *
 * claude.ai draws each board in a frame of its own inside the artifact's content
 * frame, so the page around them holds only its toolbar, the titles and empty boxes.
 * Each board's frame is read instead. claude.ai mounts every board of a page that
 * holds ten or fewer, starts them one after another, and past ten mounts only those
 * in view. A board it has not mounted is brought up by its address (`#artboard-...`).
 *
 * The names read here (`data-mega-artboard`, `project/canvas.json`, `#dc-root`) are
 * claude.ai's own markup and can change without notice. A page where they are missing
 * answers null, and the caller saves it as one page, as it saves any other. Where the list says
 * there were boards, that is reported (`claude-layout-report.ts`). The caller hands the report in:
 * it loads Electron, and a browser test runs this file without it. The editor's names
 * (`LEAVE_OUT_EDITOR_SCRIPT`) can change too, and a board without them is saved as it stands.
 */

import type { WebContents, WebFrameMain } from 'electron';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import { beforeBodyEnd } from '../../../artifact-viewer/board-height-reporter';
import {
  MAX_BOARD_TITLE_LENGTH, MAX_CANVAS_BOARDS, PAGE_ENTRY_FILE, isRecord, validateCanvasManifest,
} from '../../../shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_VERSION_BYTES } from '../../../shared/artifacts/local-artifacts';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { allowedBoardWidth, canvasManifestFile } from './canvas-manifest-file';
import { translateText } from '../../i18n/main-i18n';
import { escapeHtml } from '../../shared/escape-html';
import type { ClaudeLayoutReport } from './claude-layout-report';
import { wrapperPage } from './file-originals';
import type { ArtifactFileInput } from './local-artifact-store';
import { savedFrame } from './page-serializer';

/** One board of a claude.ai canvas. `file` is claude.ai's name for it, never a path this app writes. */
export interface ClaudeBoard {
  file: string;
  title: string;
  width: number;
  /** The height claude.ai gives the board, or null when it names none. */
  height: number | null;
}

/** A board as the page's markup names it. */
export interface MarkedBoard {
  file: string;
  title: string;
  width: number | null;
  height: number | null;
}

const DEFAULT_BOARD_WIDTH = 1280;
const MAX_BOARD_HEIGHT = 20_000;
const BOARD_FILE_ENDING = /\.dc\.html$/i;

/** How long the canvas's board list may take to arrive. */
const LIST_FETCH_TIMEOUT_MS = 5_000;
/** How long a page whose list says it is a canvas may take to draw its boards' places. */
const MARKUP_WAIT_MS = 10_000;
const POLL_MS = 250;
/** How long a question to a frame may take. One that went away never answers. */
const FRAME_ANSWER_TIMEOUT_MS = 5_000;
/** How long one board may take to be read, its images included. */
const BOARD_READ_TIMEOUT_MS = 30_000;
/** How long nothing may happen before a board that has not mounted is asked for by its address. */
const MOUNT_QUIET_MS = 4_000;
/** How long a board asked for by its address may take. */
const ADDRESSED_BOARD_WAIT_MS = 8_000;
const READ_BASE_MS = 20_000;
const READ_PER_BOARD_MS = 3_000;
const READ_MAX_MS = 150_000;

function sizeOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

function boardTitle(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const title = candidate.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, MAX_BOARD_TITLE_LENGTH).trim();
    if (title !== '') return title;
  }
  // English in every language: it is saved as the board's title, and an agent reads it back.
  return 'Board';
}

/**
 * Every board of the canvas, in its order, page by page: the ones `project/canvas.json`
 * orders, then any it lists and does not order, then any only the page shows, since
 * claude.ai draws a board file whether or not the list names it.
 */
export function canvasBoardList(manifest: unknown, marked: readonly MarkedBoard[]): ClaudeBoard[] {
  const source = isRecord(manifest) ? manifest : {};
  const listed = isRecord(source.boards) ? source.boards : {};
  const pageIds = (Array.isArray(source.pages) ? source.pages as unknown[] : []).map((page) => (isRecord(page) ? page.id : undefined));
  const ordered = (Array.isArray(source.order) ? source.order as unknown[] : [])
    .filter((file): file is string => typeof file === 'string' && Object.hasOwn(listed, file));
  const markedByFile = new Map(marked.map((board) => [board.file, board]));
  const files = [...new Set([...ordered, ...Object.keys(listed), ...markedByFile.keys()])];
  // A board with no page, or one the list does not name, is on the first.
  const pageOf = (file: string): number => {
    const entry = listed[file];
    return isRecord(entry) && typeof entry.page === 'string' ? Math.max(0, pageIds.indexOf(entry.page)) : 0;
  };
  return files
    .map((file) => {
      const entry = isRecord(listed[file]) ? listed[file] : {};
      const shown = markedByFile.get(file);
      const width = sizeOf(entry.w) ?? shown?.width ?? DEFAULT_BOARD_WIDTH;
      const height = sizeOf(entry.h) ?? shown?.height ?? null;
      return {
        page: pageOf(file),
        board: {
          file,
          title: boardTitle(entry.title, shown?.title, file.replace(BOARD_FILE_ENDING, '')),
          width: allowedBoardWidth(width),
          height: height === null ? null : Math.min(MAX_BOARD_HEIGHT, height),
        },
      };
    })
    .sort((first, second) => first.page - second.page)
    .map((entry) => entry.board);
}

/** claude.ai's address for a board: its file name in lowercase, every run of other characters a dash. */
export function boardSlug(file: string): string {
  return file.replace(BOARD_FILE_ENDING, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** A board's file in `original/`. The first is the page entry, which every reader of an Original opens. */
function boardFileName(index: number): string {
  return index === 0 ? PAGE_ENTRY_FILE : `board-${String(index + 1).padStart(2, '0')}.html`;
}

/**
 * A board that says in words what it stands for. Never a blank box. The page is saved, so it
 * keeps the language the app ran in when the canvas was copied.
 */
function noticePage(title: string, reason: MessageDescriptor): Buffer {
  const playButton = translateText(msg`Play`);
  const nextStep = translateText(msg({
    message: '{playButton} opens the canvas on claude.ai.',
    comment: 'playButton is the label of the Play button on the board, already translated.',
  }), { playButton });
  return wrapperPage(title, `<div class="link">${escapeHtml(translateText(reason))}<br><br>${escapeHtml(nextStep)}</div>`);
}

const NOT_READ = msg`This board could not be copied. claude.ai did not show it in time.`;
const TOO_LARGE = msg`This board could not be copied. It is larger than 25 MB.`;
const NO_ROOM = msg`This board could not be copied. The boards before it fill the 80 MB a copy may hold.`;

/** How many of a canvas's boards a copy reads. Past the limit, the last place says how many were left out. */
function boardsToRead(boards: readonly ClaudeBoard[]): ClaudeBoard[] {
  return boards.length > MAX_CANVAS_BOARDS ? boards.slice(0, MAX_CANVAS_BOARDS - 1) : [...boards];
}

/**
 * The files of the copy. `pages` holds each board's HTML by its claude.ai file name, or
 * null for one that was read and is larger than a file may be. A board not in it, one too
 * large and one past the copy's total each become a page that says so. `listRead` is false
 * when only the page shown could be listed.
 */
export function canvasOriginalFiles(boards: readonly ClaudeBoard[], pages: ReadonlyMap<string, string | null>, listRead: boolean): ArtifactFileInput[] {
  const entries: { title: string; width: number; page: string | null | undefined }[] = boardsToRead(boards)
    .map((board) => ({ title: board.title, width: board.width, page: pages.get(board.file) }));
  const notices: { title: MessageDescriptor; reason: MessageDescriptor }[] = [];
  const leftOut = boards.length - entries.length;
  if (leftOut > 0) {
    notices.push({
      title: msg`${plural({ leftOut }, { one: '# more board', other: '# more boards' })}`,
      reason: msg`${plural({ leftOut }, {
        one: 'This canvas has # more board than a copy can hold.',
        other: 'This canvas has # more boards than a copy can hold.',
      })}`,
    });
  } else if (!listRead && entries.length < MAX_CANVAS_BOARDS) {
    notices.push({
      title: msg`Other pages`,
      reason: msg`The list of this canvas's boards could not be read, so a board on another of its pages is not here.`,
    });
  }

  // Set aside first, so a notice always fits whatever the boards take.
  const noticeBytes = new Map(entries.map((entry) => [entry, noticePage(entry.title, NO_ROOM).length]));
  let room = MAX_ARTIFACT_VERSION_BYTES - 1024 * 1024 - [...noticeBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
  const files: ArtifactFileInput[] = entries.map((entry, index) => {
    const path = boardFileName(index);
    if (entry.page === undefined) return { path, bytes: noticePage(entry.title, NOT_READ) };
    if (entry.page === null) return { path, bytes: noticePage(entry.title, TOO_LARGE) };
    const size = Buffer.byteLength(entry.page, 'utf8');
    if (size > MAX_ARTIFACT_FILE_BYTES) return { path, bytes: noticePage(entry.title, TOO_LARGE) };
    if (size > room) return { path, bytes: noticePage(entry.title, NO_ROOM) };
    room -= size;
    return { path, bytes: Buffer.from(entry.page, 'utf8') };
  });
  const listedBoards = entries.map((entry, index) => ({ file: boardFileName(index), title: entry.title, width: entry.width }));
  for (const notice of notices) {
    const path = boardFileName(files.length);
    // Held to a title's length: a longer one fails the manifest check below, and the whole copy with it.
    const title = boardTitle(translateText(notice.title));
    files.push({ path, bytes: noticePage(title, notice.reason) });
    listedBoards.push({ file: path, title, width: DEFAULT_BOARD_WIDTH });
  }

  const manifest = { boards: listedBoards };
  const checked = validateCanvasManifest(manifest);
  if ('error' in checked) throw new Error('The copy of a claude.ai canvas listed its boards wrongly');
  return [...files, canvasManifestFile(manifest)];
}

/** Runs in the content frame: the canvas's own list of its boards, as claude.ai's page fetches it, or null. */
const READ_LIST_SCRIPT = `(async () => {
  try {
    const response = await fetch(new URL('project/canvas.json', document.baseURI), { credentials: 'same-origin', signal: AbortSignal.timeout(${LIST_FETCH_TIMEOUT_MS}) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
})()`;

/** Runs in the content frame: each board the page shown has a place for, mounted or not. */
const READ_MARKUP_SCRIPT = `Array.from(document.querySelectorAll('[data-mega-artboard]')).map((board) => ({
  file: board.getAttribute('data-mega-artboard') || '',
  title: board.querySelector('[data-mega-title]')?.getAttribute('data-mega-title') || '',
  width: parseFloat(board.style.width) || null,
  height: parseFloat(board.style.height) || null,
}))`;

/**
 * Runs in a frame under the content frame: the board it draws, and whether it has drawn
 * it. A board's source sits in a hidden \`x-dc\` until its runtime replaces it with
 * \`#dc-root\`, so a page that still holds one has not drawn. A frame that is no board, or
 * one that may not see its parent, answers null.
 */
const READ_FRAME_SCRIPT = `(() => {
  let file = null;
  try { file = window.frameElement?.closest('[data-mega-artboard]')?.getAttribute('data-mega-artboard') ?? null; } catch {}
  if (!file) return null;
  const root = document.getElementById('dc-root');
  const drawn = document.readyState === 'complete' && !document.querySelector('x-dc')
    && (root ? root.querySelector('.sc-host > *, :scope > :not(.sc-host)') !== null : (document.body?.childElementCount ?? 0) > 0);
  return { file, drawn };
})()`;

/**
 * Runs on the copy of a board (`cleanCopy` in `page-serializer.ts`): claude.ai's editor taken out.
 * claude.ai turns its editor on in a board, the first one when a canvas opens, and its rules then make
 * the board as tall as its frame, on white, with no animation and no text to select. Its stylesheet is
 * in every board and applies to nothing once these are gone, so it stays. A `contenteditable` of the
 * board's own stays too. The live board is never touched: it is the owner's canvas and saves itself.
 */
const LEAVE_OUT_EDITOR_SCRIPT = `
  inCopy('[data-dc-editor-overlay-root], [data-dc-editor-overlay], [data-dc-editor-drag-proxy]').forEach((node) => { if (!node.querySelector('.sc-host')) node.remove(); });
  inCopy('[data-dc-editor-editing]').forEach((node) => node.removeAttribute('contenteditable'));
  for (const node of [clone, ...inCopy('*')]) {
    for (const name of node.getAttributeNames()) { if (/^data-dc-(editor-|dragging$|drag-follower$)/.test(name)) node.removeAttribute(name); }
  }
  for (const name of Array.from(clone.style)) { if (/^--dc-(editor-|chrome-unit$)/.test(name)) clone.style.removeProperty(name); }
`;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** `work`, or a rejection once `milliseconds` pass: a script in a frame that went away never settles. */
function within<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The frame did not answer')), milliseconds);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** What a frame answers, or null when it cannot: it is still loading, or it went away. */
async function ask(frame: WebFrameMain, script: string, milliseconds: number = FRAME_ANSWER_TIMEOUT_MS): Promise<unknown> {
  try {
    return await within(frame.executeJavaScript(script), milliseconds);
  } catch {
    // report-ok: claude.ai replaces frames as it draws, so one that goes mid-question is expected; the caller asks again until its deadline
    return null;
  }
}

function markedBoards(value: unknown): MarkedBoard[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).filter(isRecord).flatMap((entry) => (typeof entry.file === 'string' && entry.file !== ''
    ? [{ file: entry.file, title: typeof entry.title === 'string' ? entry.title : '', width: sizeOf(entry.width), height: sizeOf(entry.height) }]
    : []));
}

function isBoardFrame(value: unknown): value is { file: string; drawn: boolean } {
  return isRecord(value) && typeof value.file === 'string' && typeof value.drawn === 'boolean';
}

/** The frames under `content` now, or none once it has gone. */
function framesUnder(content: WebFrameMain): WebFrameMain[] {
  try {
    return content.framesInSubtree.filter((frame) => frame !== content);
  } catch {
    // report-ok: the content frame went with its page, so no board is left to read and each unread one says so
    return [];
  }
}

/** The addresses that name exactly one board. claude.ai ignores one that could mean two. */
function boardAddresses(boards: readonly ClaudeBoard[]): Map<string, string> {
  const bySlug = new Map<string, string[]>();
  for (const { file } of boards) {
    const slug = boardSlug(file);
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), file]);
  }
  return new Map([...bySlug].flatMap(([slug, files]) => (slug !== '' && files.length === 1 ? [[files[0], `#artboard-${slug}`] as const] : [])));
}

/** The page went away under the read, as it does when the app closes its windows. */
function refuseIfClosed(guest: WebContents): void {
  if (guest.isDestroyed()) throw new RefusalError('Kangentic is closing its windows. Try again.');
}

/**
 * Each wanted board's HTML, by its claude.ai file name, or null for one larger than a file
 * may be, which is not held while the rest are read. Every board that has drawn is read
 * as it appears, and when nothing new appears the next missing one is asked for by its
 * address. What is not read by the deadline is left out, and its place says so.
 */
async function readBoards(guest: WebContents, content: WebFrameMain, all: readonly ClaudeBoard[]): Promise<Map<string, string | null>> {
  const wanted = new Map(boardsToRead(all).map((board) => [board.file, board]));
  const addresses = boardAddresses(all);
  const toAsk = [...wanted.keys()].filter((file) => addresses.has(file));
  const pages = new Map<string, string | null>();
  // Frames whose board is done with. One that answered null may still become a board, so it is asked again.
  const finished = new Set<WebFrameMain>();
  const seenDrawn = new Set<string>();
  const failures = new Map<string, number>();
  const waiting = (file: string): boolean => wanted.has(file) && !pages.has(file) && (failures.get(file) ?? 0) < 2;
  const deadline = Date.now() + Math.min(READ_MAX_MS, READ_BASE_MS + wanted.size * READ_PER_BOARD_MS);
  let askAt = Date.now() + MOUNT_QUIET_MS;

  while (Date.now() < deadline && !guest.isDestroyed() && [...wanted.keys()].some(waiting)) {
    const frames = framesUnder(content).filter((frame) => !finished.has(frame));
    const answers = await Promise.all(frames.map((frame) => ask(frame, READ_FRAME_SCRIPT)));
    for (const [index, answer] of answers.entries()) {
      if (!isBoardFrame(answer) || !answer.drawn || !waiting(answer.file)) continue;
      // Read on the second look, so what the board draws just after its first elements is in the copy.
      if (!seenDrawn.has(answer.file)) {
        seenDrawn.add(answer.file);
        askAt = Math.max(askAt, Date.now() + POLL_MS * 2);
        continue;
      }
      const timeLeft = deadline - Date.now();
      if (timeLeft <= 0) break;
      const height = wanted.get(answer.file)?.height ?? null;
      try {
        const { html } = await within(savedFrame(guest.session, frames[index], LEAVE_OUT_EDITOR_SCRIPT), Math.min(BOARD_READ_TIMEOUT_MS, timeLeft));
        // claude.ai's frame is the board's height, and a board may fill it (`height: 100%`).
        const page = height === null ? html : beforeBodyEnd(html, `<style>html{height:${height}px!important}</style>`);
        pages.set(answer.file, Buffer.byteLength(page, 'utf8') > MAX_ARTIFACT_FILE_BYTES ? null : page);
        finished.add(frames[index]);
      } catch {
        // report-ok: a board that went away mid-read is tried once more, and one that fails twice says so on the canvas
        failures.set(answer.file, (failures.get(answer.file) ?? 0) + 1);
      }
      askAt = Math.max(askAt, Date.now() + MOUNT_QUIET_MS);
    }
    if (Date.now() >= askAt) {
      const next = toAsk.findIndex(waiting);
      const [file] = next === -1 ? [] : toAsk.splice(next, 1);
      // Nothing is left to ask for, so a board still missing has had every chance but time.
      if (file === undefined || guest.isDestroyed()) break;
      await ask(guest.mainFrame, `location.hash = ${JSON.stringify(addresses.get(file))}`);
      askAt = Date.now() + ADDRESSED_BOARD_WAIT_MS;
    }
    await delay(POLL_MS);
  }
  return pages;
}

/**
 * The canvas `content` shows as an Original's name and files, or null when the page is no
 * canvas, or one whose markup this does not know. Null costs a plain artifact one fetch.
 * A canvas with no board read is refused, so a retake never puts a canvas of notices over
 * a good copy. One with some read is saved, as any page is saved as it stands.
 */
export async function originalFromClaudeCanvas(guest: WebContents, content: WebFrameMain, report: ClaudeLayoutReport): Promise<{ title: string | null; files: ArtifactFileInput[] } | null> {
  const list = await ask(content, READ_LIST_SCRIPT, LIST_FETCH_TIMEOUT_MS + FRAME_ANSWER_TIMEOUT_MS);
  const manifest = isRecord(list) && isRecord(list.boards) ? list : null;
  let marked = markedBoards(await ask(content, READ_MARKUP_SCRIPT));
  const deadline = Date.now() + (manifest ? MARKUP_WAIT_MS : 0);
  while (marked.length === 0 && Date.now() < deadline && !guest.isDestroyed()) {
    await delay(POLL_MS);
    marked = markedBoards(await ask(content, READ_MARKUP_SCRIPT));
  }
  refuseIfClosed(guest);
  if (marked.length === 0) {
    // A canvas whose list is empty has no board to mark.
    if (isRecord(manifest?.boards) && Object.keys(manifest.boards).length > 0) report('canvas_without_boards');
    return null;
  }
  const boards = canvasBoardList(manifest, marked);
  const pages = await readBoards(guest, content, boards);
  refuseIfClosed(guest);
  if (pages.size === 0) {
    report('no_board_read');
    throw new RefusalError('claude.ai did not show this canvas\'s boards in time. Try again.');
  }
  // One too large to keep was read. One whose address could mean two boards could not be asked for.
  const addresses = boardAddresses(boards);
  if (boardsToRead(boards).some(({ file }) => addresses.has(file) && !pages.has(file))) report('boards_missing');
  return { title: typeof manifest?.title === 'string' ? manifest.title : null, files: canvasOriginalFiles(boards, pages, manifest !== null) };
}
