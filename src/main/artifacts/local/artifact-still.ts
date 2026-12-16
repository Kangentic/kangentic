/**
 * The picture an Artifacts card shows (#1370): what the artifact looks like now,
 * drawn once per save in a page nobody sees and kept in memory. Nothing is
 * written to disk, so a remote project's pictures need nothing on its host.
 */
import type { NativeImage, WebContents } from 'electron';
import { withArtifactStillPage } from '../../browser/browser-lane-manager';
import { VIEWER_SHOW_FAILURES } from '../../../shared/artifacts/artifact-viewer-protocol';
import { latestVersion, shownPdf, versionRevision } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact } from '../../../shared/types';
import { END_ENTRANCES_SCRIPT, frameAt, within } from './board-frames';
import { PAGE_HEIGHT, PAGE_WIDTH, pictureSize, type StillPurpose } from './picture-size';
import { reportPictureNotDrawn, type PictureFailureReason, type PictureFor, type PictureOutcome } from './artifact-picture-report';

/** How long the page may take to lay out again at its board's height. */
const RESIZE_TIMEOUT_MS = 1_000;
const RESIZE_POLL_MS = 30;
/** A card's picture: twice the widest card, so it stays sharp on a high-density screen. */
const CARD_STILL_WIDTH = 524;
const CARD_STILL_JPEG_QUALITY = 82;
/** The Timeline's: as wide as it was drawn, since it stands in for the board itself. */
const BOARD_STILL_JPEG_QUALITY = 92;
/** How long a page may take to say its boards are drawn. */
const READY_TIMEOUT_MS = 12_000;
const READY_POLL_MS = 30;
/**
 * The longest a loaded board may go on drawing before its picture is taken. All of it is spent
 * only on a board with scripts, frames or videos of its own. Nothing says when the first two are
 * done, and a video that says it holds a frame has not drawn it yet.
 */
const BOARD_DRAWN_MAX_MS = 700;
/** How long a board's videos may take to load a frame before that wait starts. */
const VIDEOS_LOADED_MAX_MS = 3_000;
const MAX_KEPT_STILLS = 120;
/** The most the kept pictures hold together, about 48 MB of text: a board's picture is a data URL that can pass a megabyte. */
const MAX_KEPT_STILL_CHARACTERS = 48 * 1024 * 1024;

/**
 * Pictures kept by key, the oldest dropped first once they pass a count or a total length. The
 * one just kept always stays, even when it alone is past the length.
 */
export function keptStillCache(maxCount: number, maxCharacters: number): { get(key: string): string | undefined; keep(key: string, still: string): void } {
  // Oldest first: a Map keeps the order its keys were set in.
  const stills = new Map<string, string>();
  let characters = 0;
  return {
    get: (key) => stills.get(key),
    keep(key, still) {
      characters += still.length - (stills.get(key)?.length ?? 0);
      stills.delete(key);
      stills.set(key, still);
      for (const [oldestKey, oldest] of stills) {
        if (oldestKey === key || (stills.size <= maxCount && characters <= maxCharacters)) break;
        stills.delete(oldestKey);
        characters -= oldest.length;
      }
    },
  };
}

const keptStills = keptStillCache(MAX_KEPT_STILLS, MAX_KEPT_STILL_CHARACTERS);
const stillsInFlight = new Map<string, Promise<string | null>>();

/** What a picture is of, or null when there is nothing to draw: its card keeps an icon. */
function drawnVersion(artifact: LocalArtifact, asked: number | 'original' | undefined): { query: Record<string, string>; savedAt: string } | null {
  const number = asked === undefined ? latestVersion(artifact) : asked === 'original' ? null : asked;
  // Chromium's PDF viewer draws its own chrome.
  if (shownPdf(artifact, number ?? 'original') !== null) return null;
  if (number !== null) {
    const savedAt = artifact.versions.find((version) => version.number === number)?.savedAt;
    if (savedAt === undefined) return null;
    const revision = versionRevision(savedAt);
    return { query: { v: String(number), ...(revision ? { r: revision } : {}) }, savedAt };
  }
  const original = artifact.original;
  // Audio and a plain file have no picture.
  if (!original || original.kind === 'pdf' || original.kind === 'audio' || original.kind === 'file') return null;
  return { query: { v: 'original' }, savedAt: original.savedAt };
}

/**
 * Run in the pictured board's own frame: settled once a page with nothing but markup has drawn
 * its fonts and pictures. False for any other page, and for one without the script the server adds. That script is the page's only one (`board-height-reporter.ts`).
 */
const BOARD_DRAWN_SCRIPT = `(async () => {
  if (document.scripts.length > 1 || document.querySelector('iframe, frame, object, embed, video')) return false;
  await document.fonts.ready;
  await Promise.allSettled([...document.images].map((image) => image.decode()));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return true;
})()`;

/**
 * Run in the pictured board's own frame: settled once each of its videos has a frame, or has none
 * to load. The picture leaves out their controls, whose loading circle goes on turning for a while
 * over a video that has loaded, and so was in every picture of one.
 */
const VIDEOS_LOADED_SCRIPT = `Promise.all([...document.querySelectorAll('video')].map((video) => {
  video.controls = false;
  if (video.readyState >= 2 || video.error || video.preload === 'none' || video.networkState === 0 || video.networkState === 3) return null;
  return new Promise((resolve) => { for (const event of ['loadeddata', 'error']) video.addEventListener(event, () => resolve(null), { once: true }); });
})).then(() => true)`;

/** The frame of the board the still page shows. */
async function boardFrame(guest: WebContents): Promise<Electron.WebFrameMain | undefined> {
  const source: unknown = await guest.executeJavaScript("document.querySelector('[data-still-board] iframe')?.src ?? null");
  return frameAt(guest, source);
}

/** Wait until the board is drawn, or as long as one may take. Nothing it does can fail a picture. */
async function boardDrawn(guest: WebContents): Promise<void> {
  const frame = await within(BOARD_DRAWN_MAX_MS, () => boardFrame(guest)) as Electron.WebFrameMain | undefined | null;
  if (frame) await within(VIDEOS_LOADED_MAX_MS, () => frame.executeJavaScript(VIDEOS_LOADED_SCRIPT));
  if (frame) await within(BOARD_DRAWN_MAX_MS, () => frame.executeJavaScript(END_ENTRANCES_SCRIPT));
  const longest = new Promise<void>((resolve) => setTimeout(resolve, BOARD_DRAWN_MAX_MS));
  const drawn = frame ? within(BOARD_DRAWN_MAX_MS, () => frame.executeJavaScript(BOARD_DRAWN_SCRIPT)) : Promise.resolve(null);
  await Promise.race([longest, drawn.then((answer) => (answer === true ? undefined : longest))]);
}

/** A number the still page reports on its root, or null when it reported none. */
async function readNumber(guest: WebContents, field: 'stillHeight' | 'stillWidth'): Promise<number | null> {
  const reported: unknown = await guest.executeJavaScript(`Number(document.documentElement.dataset.${field})`);
  return typeof reported === 'number' && Number.isFinite(reported) && reported > 0 ? reported : null;
}

/**
 * Make the page as big as its board. The Timeline lays a picture over the
 * board while its slider moves, so one cut short would leave the rest uncovered.
 */
async function showWholeBoard(guest: WebContents, resize: (width: number, height: number) => void, purpose: StillPurpose): Promise<void> {
  const { width, height } = pictureSize(purpose, await readNumber(guest, 'stillHeight'), await readNumber(guest, 'stillWidth'));
  if (width === PAGE_WIDTH && height === PAGE_HEIGHT) return;
  resize(width, height);
  const deadline = Date.now() + RESIZE_TIMEOUT_MS;
  while (Date.now() < deadline && JSON.stringify(await guest.executeJavaScript('[window.innerWidth, window.innerHeight]')) !== JSON.stringify([width, height])) {
    await new Promise((resolve) => setTimeout(resolve, RESIZE_POLL_MS));
  }
  // Drawn at the new size. The timer ends it on a page that draws no frame.
  await guest.executeJavaScript('new Promise((drawn) => { setTimeout(() => drawn(true), 500); requestAnimationFrame(() => requestAnimationFrame(() => drawn(true))); })');
}

/** A part of a board, in its own pixels: the selection a copy is cut to. */
export interface PictureCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Room left around a copied selection, so its edges are not cut flush. */
const CROP_MARGIN = 16;

/** The crop, widened by the margin and held inside the page. Null when nothing of it is on the page. */
export function cropOnPage(crop: PictureCrop, page: { width: number; height: number }): PictureCrop | null {
  const left = Math.max(0, Math.floor(crop.x - CROP_MARGIN));
  const top = Math.max(0, Math.floor(crop.y - CROP_MARGIN));
  const right = Math.min(page.width, Math.ceil(crop.x + crop.width + CROP_MARGIN));
  const bottom = Math.min(page.height, Math.ceil(crop.y + crop.height + CROP_MARGIN));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** What a picture is cut to: a box in the board's own pixels, or the element a CSS selector finds on it. */
export type PictureTarget = PictureCrop | { selector: string };

/** Why a selector cut no picture: it is not a selector, or it finds nothing on the board. */
export class PictureSelectorMiss extends Error {
  constructor(readonly reason: 'invalid' | 'missing') {
    super(reason === 'invalid' ? 'That is not a CSS selector.' : 'Nothing on the board matches that selector.');
    this.name = 'PictureSelectorMiss';
  }
}

/**
 * The page box of the element `selector` finds on the board the still page shows. The board is a
 * sandboxed frame the page cannot read, so main asks the frame itself, then places its answer
 * where the frame is drawn: the frame the page shows most of, at the zoom it is scaled to.
 */
async function selectorBox(guest: WebContents, selector: string): Promise<PictureCrop> {
  const framesOnPage: unknown = await guest.executeJavaScript(`JSON.stringify([...document.querySelectorAll('iframe')].map((frame) => {
    const box = frame.getBoundingClientRect();
    const shown = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0)) * Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
    return { src: frame.src, x: box.left, y: box.top, zoom: frame.offsetWidth > 0 ? box.width / frame.offsetWidth : 1, shown };
  }))`);
  const frames = typeof framesOnPage === 'string' ? JSON.parse(framesOnPage) as Array<{ src: string; x: number; y: number; zoom: number; shown: number }> : [];
  const board = frames.filter((frame) => frame.shown > 0).sort((first, second) => second.shown - first.shown)[0];
  const frame = board ? guest.mainFrame.framesInSubtree.find((candidate) => candidate !== guest.mainFrame && candidate.url === board.src) : undefined;
  if (!board || !frame) throw new PictureSelectorMiss('missing');
  const found: unknown = await frame.executeJavaScript(`(() => {
    let element;
    try { element = document.querySelector(${JSON.stringify(selector)}); } catch { return 'invalid'; }
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return [box.left, box.top, box.width, box.height];
  })()`);
  if (found === 'invalid') throw new PictureSelectorMiss('invalid');
  if (!Array.isArray(found) || found.length !== 4 || !found.every((part) => typeof part === 'number' && Number.isFinite(part)) || found[2] <= 0 || found[3] <= 0) {
    throw new PictureSelectorMiss('missing');
  }
  const [left, top, width, height] = found as number[];
  return { x: board.x + left * board.zoom, y: board.y + top * board.zoom, width: width * board.zoom, height: height * board.zoom };
}

/** One board drawn, and the frames on it that did not load, each by its path in the artifact or its address. */
export interface DrawnPicture {
  image: NativeImage;
  failedFrames: string[];
}

/** A failed frame as the agent knows it: a file of its own by its path, anything else by its address. */
function frameName(url: string): string {
  try {
    const { pathname, hostname } = new URL(url);
    const ownFile = hostname === '127.0.0.1' ? /^\/a\/[^/]+\/[^/]+\/(.+)$/.exec(pathname) : null;
    return ownFile ? decodeURIComponent(ownFile[1]) : url;
  } catch { // report-ok: an address that does not parse is named as the page wrote it
    return url;
  }
}

/** The page was drawn and Chromium still handed back no picture, twice. Asking again is the fix. */
export class PictureCaptureFailed extends Error {
  constructor(cause: unknown) {
    super('The picture could not be drawn.', { cause });
    this.name = 'PictureCaptureFailed';
  }
}

/** The capture now running or last run, settled either way before the next one starts. */
let lastCapture: Promise<void> = Promise.resolve();

/**
 * How long the next capture waits on one that has not ended. Past the bounded steps (a 20 s load,
 * the ready wait, the resize), so only a `capturePage` that never answers reaches it.
 */
export const CAPTURE_QUEUE_RELEASE_MS = 60_000;

/**
 * One capture at a time, in the order asked. Each holds a hidden page of its own, and ten of them
 * drawn at once made Chromium fail one with a bare compositor error (#1449). A capture that never
 * ends holds the queue only until the release, so it cannot stop every later picture.
 */
export function inCaptureOrder<T>(work: () => Promise<T>): Promise<T> {
  const running = lastCapture.then(work);
  let release: ReturnType<typeof setTimeout> | undefined;
  const released = new Promise<void>((resolve) => {
    release = setTimeout(resolve, CAPTURE_QUEUE_RELEASE_MS);
    release.unref?.();
  });
  // report-ok: the same rejection goes to the capture's own caller; the next capture only waits for it to end
  const ended = running.then(() => undefined, () => undefined).finally(() => clearTimeout(release));
  lastCapture = Promise.race([ended, released]);
  return running;
}

/** The page's picture, asked for a second time when the first ask throws. */
async function capturedPage(guest: WebContents, rect: PictureCrop | undefined): Promise<NativeImage> {
  const take = (): Promise<NativeImage> => (rect ? guest.capturePage(rect) : guest.capturePage());
  try {
    return await take();
  } catch {
    // report-ok: asked once more below, and that failure is thrown to the caller, which reports it
    try {
      return await take();
    } catch (error) {
      throw new PictureCaptureFailed(error);
    }
  }
}

/** A capture that drew nothing: how it ended, and the page's reason when it gave one. */
interface NotDrawn {
  notDrawn: PictureOutcome | 'off_board';
  reason?: PictureFailureReason;
}

/** The reasons a still page gives (`data-still-reason`). Anything else reads `unknown`, so no page text can be one. */
const PICTURE_FAILURE_REASONS: ReadonlySet<unknown> = new Set<PictureFailureReason>([...VIEWER_SHOW_FAILURES, 'no_board']);

function isPictureFailureReason(value: unknown): value is PictureFailureReason {
  return PICTURE_FAILURE_REASONS.has(value);
}

async function capture(url: string, pictureFor: PictureFor, target?: PictureTarget): Promise<DrawnPicture | null> {
  const captured = await inCaptureOrder(() => captureNow(url, pictureFor === 'agent' ? 'copy' : pictureFor, target));
  if (!('notDrawn' in captured)) return captured;
  // A selection off the board has nothing to draw. `not_found` is a version deleted under the capture, or a board it does not have.
  if (captured.notDrawn !== 'off_board' && captured.reason !== 'not_found') reportPictureNotDrawn(pictureFor, captured.notDrawn, captured.reason);
  return null;
}

async function captureNow(url: string, purpose: StillPurpose, target?: PictureTarget): Promise<DrawnPicture | NotDrawn> {
  return withArtifactStillPage({ url, width: PAGE_WIDTH, height: PAGE_HEIGHT }, async (guest, resize, failedFrames): Promise<DrawnPicture | NotDrawn> => {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const state: unknown = await guest.executeJavaScript('document.documentElement.dataset.still ?? ""');
      if (state === 'ready') break;
      if (state === 'failed') {
        const reason: unknown = await guest.executeJavaScript('document.documentElement.dataset.stillReason ?? ""');
        return { notDrawn: 'failed', reason: isPictureFailureReason(reason) ? reason : 'unknown' };
      }
      if (Date.now() > deadline) return { notDrawn: 'timed_out' };
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
    await boardDrawn(guest);
    await showWholeBoard(guest, resize, purpose);
    let rect: PictureCrop | undefined;
    if (target) {
      const crop = 'selector' in target ? await selectorBox(guest, target.selector) : target;
      const pageSize: unknown = await guest.executeJavaScript('[window.innerWidth, window.innerHeight]');
      const [pageWidth, pageHeight] = Array.isArray(pageSize) ? pageSize.map(Number) : [0, 0];
      rect = cropOnPage(crop, { width: pageWidth, height: pageHeight }) ?? undefined;
      if (!rect) return { notDrawn: 'off_board' };
    }
    const image = await capturedPage(guest, rect);
    return image.isEmpty() ? { notDrawn: 'empty' } : { image, failedFrames: failedFrames().map(frameName) };
  });
}

async function draw(url: string, boardSized: boolean): Promise<string | null> {
  const drawn = await capture(url, boardSized ? 'board' : 'card');
  if (!drawn) return null;
  const { image } = drawn;
  const still = boardSized
    ? image.toJPEG(BOARD_STILL_JPEG_QUALITY)
    : image.resize({ width: CARD_STILL_WIDTH, quality: 'good' }).toJPEG(CARD_STILL_JPEG_QUALITY);
  return `data:image/jpeg;base64,${still.toString('base64')}`;
}

/**
 * One board of a version, or of the Original, at its own size, for the clipboard. Drawn fresh
 * each time and kept nowhere: it is asked for once, by a person, and is larger than a still.
 * With `target`, only that part of the board: a selection's box (#1370 [80]), or the element an
 * agent's selector finds (`kangentic_artifact_picture`).
 * Null when there is nothing to draw (a PDF, an audio file, a plain file) or the page failed,
 * which is reported under `pictureFor`.
 */
export async function artifactPicture(
  artifact: LocalArtifact,
  viewerUrl: () => Promise<(query: Record<string, string>) => string>,
  version: number | 'original',
  board: number,
  pictureFor: Extract<PictureFor, 'copy' | 'agent'>,
  target?: PictureTarget,
): Promise<DrawnPicture | null> {
  const drawn = drawnVersion(artifact, version);
  if (!drawn) return null;
  const urlFor = await viewerUrl();
  return capture(urlFor({ ...drawn.query, still: '1', b: String(board) }), pictureFor, target);
}

/** The version a draft's files are asked for under. No version holds them, so the number names nothing. */
const DRAFT_PICTURE_VERSION = 1;

/**
 * One board of files no version lists as one: a folder an agent has not saved yet, or one HTML
 * file served as a board of its own (`kangentic_artifact_picture`, #1449). Drawn the way a
 * version's board is. The caller serves the files and stops serving them after.
 */
export async function draftPicture(
  urlFor: (query: Record<string, string>) => string,
  board: number,
  target?: PictureTarget,
): Promise<DrawnPicture | null> {
  return capture(urlFor({ v: String(DRAFT_PICTURE_VERSION), still: '1', b: String(board) }), 'agent', target);
}

/**
 * The artifact's picture as a data URL, from memory when this save was drawn before. The newest
 * version's, or the Original's before any version, sized for a card. With `version`, that
 * version's, sized for the Timeline to lay over its board.
 */
export async function artifactStill(
  artifactKey: string,
  artifact: LocalArtifact,
  viewerUrl: () => Promise<(query: Record<string, string>) => string>,
  version?: number | 'original',
): Promise<string | null> {
  const drawn = drawnVersion(artifact, version);
  if (!drawn) return null;
  const boardSized = version !== undefined;
  const key = `${artifactKey}:${drawn.query.v}:${drawn.savedAt}:${boardSized ? 'board' : 'card'}`;
  const kept = keptStills.get(key);
  if (kept) return kept;
  const running = stillsInFlight.get(key);
  if (running) return running;
  const work = (async () => {
    const urlFor = await viewerUrl();
    const still = await draw(urlFor({ ...drawn.query, still: '1', b: '0' }), boardSized);
    if (still) keptStills.keep(key, still);
    return still;
  })().finally(() => stillsInFlight.delete(key));
  stillsInFlight.set(key, work);
  return work;
}
