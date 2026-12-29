/**
 * The picture an Artifacts card shows (#1370): what the artifact looks like now,
 * drawn once per save in a page nobody sees and kept in memory. Nothing is
 * written to disk, so a remote project's pictures need nothing on its host.
 */
import { nativeImage, type NativeImage, type WebContents } from 'electron';
import { withArtifactStillPage } from '../../browser/browser-lane-manager';
import { VIEWER_SHOW_FAILURES } from '../../../shared/artifacts/artifact-viewer-protocol';
import { latestVersion, shownPdf, versionRevision } from '../../../shared/artifacts/local-artifacts';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { LocalArtifact } from '../../../shared/types';
import { END_ENTRANCES_SCRIPT, HOLD_LOOPS_SCRIPT, frameAt, within } from './board-frames';
import { PAGE_HEIGHT, PAGE_WIDTH, cropOnPage, pictureSize, type PictureCrop, type StillPurpose } from './picture-size';
import { reportPictureNotDrawn, type PictureFailureReason, type PictureFor, type PictureOutcome } from './artifact-picture-report';
import { MotionStepMiss, clickScript, stripBitmap, wheelScript, type FrameBitmap, type MotionStep } from './motion-steps';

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

/**
 * Wait until the board is drawn, or as long as one may take. Nothing it does can fail a picture.
 * A motion check (`playing`) keeps its loops running: the loop is what it came to see.
 */
async function boardDrawn(guest: WebContents, playing = false): Promise<void> {
  const frame = await within(BOARD_DRAWN_MAX_MS, () => boardFrame(guest)) as Electron.WebFrameMain | undefined | null;
  if (frame) await within(VIDEOS_LOADED_MAX_MS, () => frame.executeJavaScript(VIDEOS_LOADED_SCRIPT));
  if (frame) await within(BOARD_DRAWN_MAX_MS, () => frame.executeJavaScript(END_ENTRANCES_SCRIPT));
  // A loop is pictured at its start, so the same board draws the same picture each time.
  if (frame && !playing) await within(BOARD_DRAWN_MAX_MS, () => frame.executeJavaScript(HOLD_LOOPS_SCRIPT));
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
  /** A motion check's pictures, in the order its steps took them. `image` is the first. */
  frames?: LabeledFrame[];
}

/** One picture a motion check took, by the label its step gave it. */
export interface LabeledFrame {
  label: string;
  image: NativeImage;
  /** How long after its step the picture was taken, when Chromium failed the first tries at it. */
  lateMs?: number;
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

/** Why Chromium gave no picture, as a fixed word. Its own text is never sent. */
export type PictureCaptureFailureReason =
  | 'unknown'
  | 'not_implemented'
  | 'frame_gone'
  | 'timeout'
  | 'embedding_token_changed'
  | 'viz_sent_empty_bitmap'
  | 'unknown_viz_error'
  | 'surface_not_available'
  | 'other';

/**
 * Every message `capturePage` rejects with, word for word (Electron 45.8.2,
 * `electron_api_web_contents.cc`). A message it does not list, a reworded one included, is `other`.
 */
const CAPTURE_FAILURE_REASONS: ReadonlyMap<string, PictureCaptureFailureReason> = new Map([
  ['Unknown', 'unknown'],
  ['Not implemented', 'not_implemented'],
  ['Frame Gone', 'frame_gone'],
  ['Timeout', 'timeout'],
  ['EmbeddingTokenChanged', 'embedding_token_changed'],
  ['VizSentEmptyBitmap', 'viz_sent_empty_bitmap'],
  ['UnknownVizError', 'unknown_viz_error'],
  ['Current display surface not available for capture', 'surface_not_available'],
]);

/** The page was drawn and Chromium still handed back no picture on any try. Asking again is the fix. */
export class PictureCaptureFailed extends Error {
  readonly reason: PictureCaptureFailureReason;

  constructor(cause: unknown) {
    super('The picture could not be drawn.', { cause });
    this.name = 'PictureCaptureFailed';
    this.reason = (cause instanceof Error ? CAPTURE_FAILURE_REASONS.get(cause.message) : undefined) ?? 'other';
  }
}

/** The capture now running or last run, settled either way before the next one starts. */
let lastCapture: Promise<void> = Promise.resolve();

/**
 * How long the next capture waits on one that has not ended, counted from when that one started.
 * Past the bounded steps (a 20 s load, the ready wait, the resize, a motion check's waits and the
 * retries), so only a `capturePage` that never answers reaches it.
 */
export const CAPTURE_QUEUE_RELEASE_MS = 60_000;

/**
 * One capture at a time, in the order asked. Each holds a hidden page of its own, and ten of them
 * drawn at once made Chromium fail one with a bare compositor error (#1449). A capture that never
 * ends holds the queue only until the release, so it cannot stop every later picture.
 */
export function inCaptureOrder<T>(work: () => Promise<T>): Promise<T> {
  let release: ReturnType<typeof setTimeout> | undefined;
  let letNextStart: () => void = () => {};
  const released = new Promise<void>((resolve) => { letNextStart = resolve; });
  const running = lastCapture.then(() => {
    // Counted from here, not from the ask: a long line would otherwise run out of time while it waited, and draw all at once.
    release = setTimeout(letNextStart, CAPTURE_QUEUE_RELEASE_MS);
    release.unref?.();
    return work();
  });
  // report-ok: the same rejection goes to the capture's own caller; the next capture only waits for it to end
  const ended = running.then(() => undefined, () => undefined).finally(() => clearTimeout(release));
  lastCapture = Promise.race([ended, released]);
  return running;
}

/** The wait before each further try at a capture Chromium failed. */
export const CAPTURE_RETRY_WAITS_MS: readonly number[] = [100, 200, 400, 800];

/** After the first retry, no further try starts past this long after the first ask. The next picture waits behind this one. */
export const CAPTURE_RETRY_BOUND_MS = 2_000;

/**
 * The page's picture, asked for again while Chromium fails it. Two asks with nothing between them
 * both landed in one short compositor stall (Sentry DESKTOP-8E), so each try waits longer.
 *
 * The first retry always happens, however slowly the first ask failed. The bound stops the tries
 * after it and never cuts one off. A slow capture may still answer, and the queue release handles
 * one that never does (`CAPTURE_QUEUE_RELEASE_MS`).
 *
 * `lateMs` is how long after the first ask the answered one was made, 0 when the first answered.
 */
async function capturedPage(guest: WebContents, rect: PictureCrop | undefined): Promise<{ image: NativeImage; lateMs: number }> {
  const startedAt = Date.now();
  for (let tries = 0; ; tries += 1) {
    const lateMs = tries === 0 ? 0 : Date.now() - startedAt;
    try {
      return { image: await (rect ? guest.capturePage(rect) : guest.capturePage()), lateMs };
    } catch (error) {
      // Only Kangentic closing its windows destroys this page, so there is nothing to ask again or report.
      if (guest.isDestroyed()) throw new RefusalError('Kangentic is closing its windows. Try again.');
      const wait = CAPTURE_RETRY_WAITS_MS[tries];
      const pastBound = tries > 0 && Date.now() - startedAt + wait > CAPTURE_RETRY_BOUND_MS;
      if (wait === undefined || pastBound) throw new PictureCaptureFailed(error);
      await new Promise((resolve) => setTimeout(resolve, wait));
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

async function capture(url: string, pictureFor: PictureFor, target?: PictureTarget, steps?: readonly MotionStep[]): Promise<DrawnPicture | null> {
  const captured = await inCaptureOrder(() => captureNow(url, pictureFor === 'agent' ? 'copy' : pictureFor, target, steps));
  if (!('notDrawn' in captured)) return captured;
  // A selection off the board has nothing to draw. `not_found` is a version deleted under the capture, or a board it does not have.
  if (captured.notDrawn !== 'off_board' && captured.reason !== 'not_found') reportPictureNotDrawn(pictureFor, captured.notDrawn, captured.reason);
  return null;
}

/** The still page's own size in CSS pixels. Nothing a step does resizes it. */
async function pageSizeOf(guest: WebContents): Promise<{ width: number; height: number }> {
  const pageSize: unknown = await guest.executeJavaScript('[window.innerWidth, window.innerHeight]');
  const [width, height] = Array.isArray(pageSize) ? pageSize.map(Number) : [0, 0];
  return { width, height };
}

/**
 * The page box a picture is cut to, undefined for the whole page, or null when the cut is off the
 * board. `pageSize` is read when not passed.
 */
async function pictureRect(guest: WebContents, target: PictureTarget | undefined, pageSize?: { width: number; height: number }): Promise<PictureCrop | undefined | null> {
  if (!target) return undefined;
  const crop = 'selector' in target ? await selectorBox(guest, target.selector) : target;
  return cropOnPage(crop, pageSize ?? await pageSizeOf(guest));
}

/** The most a picture step waits for the page to draw a frame after the step before it. */
const FRAME_SETTLE_MAX_MS = 100;
const FRAME_SETTLED_SCRIPT = `new Promise((drawn) => { setTimeout(() => drawn(true), ${FRAME_SETTLE_MAX_MS}); requestAnimationFrame(() => requestAnimationFrame(() => drawn(true))); })`;

/**
 * Run a motion check's steps on the drawn board, in order, and picture it at each `picture` step
 * (#1508). Input goes to the board's own frame as a script's events, and a wait is real time at
 * the page's frame rate (`motion-steps.ts` says why). A selector is found again for every picture,
 * since a step may have moved what it names, and one that finds nothing names its step.
 */
async function runSteps(guest: WebContents, steps: readonly MotionStep[], target: PictureTarget | undefined): Promise<LabeledFrame[] | NotDrawn> {
  const frames: LabeledFrame[] = [];
  const pageSize = target ? await pageSizeOf(guest) : undefined;
  for (const [index, step] of steps.entries()) {
    if ('wait' in step) {
      await new Promise((resolve) => setTimeout(resolve, step.wait));
      continue;
    }
    if ('picture' in step) {
      // One frame drawn after the last step, so what it changed is on the page.
      await guest.executeJavaScript(FRAME_SETTLED_SCRIPT);
      let rect: PictureCrop | undefined | null;
      try {
        rect = await pictureRect(guest, target, pageSize);
      } catch (error) {
        if (error instanceof PictureSelectorMiss) throw new MotionStepMiss(index, error.reason);
        throw error;
      }
      if (rect === null) return { notDrawn: 'off_board' };
      const { image, lateMs } = await capturedPage(guest, rect);
      if (image.isEmpty()) return { notDrawn: 'empty' };
      frames.push({ label: step.picture, image, ...(lateMs > 0 ? { lateMs } : {}) });
      continue;
    }
    const frame = await boardFrame(guest);
    if (!frame) throw new MotionStepMiss(index, 'left_board');
    const answer: unknown = await frame.executeJavaScript('click' in step ? clickScript(step.click) : wheelScript(step.wheel));
    if (answer === 'invalid' || answer === 'missing') throw new MotionStepMiss(index, answer);
  }
  return frames;
}

/** The longest side a motion strip is built at, the side the answer shows (`shown-picture.ts`). */
const MOTION_STRIP_SIDE = 2000;

/** A frame as raw pixels at the size it was drawn, or null when its pixels do not match its size. */
function frameBitmap(image: NativeImage): FrameBitmap | null {
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  return bitmap.length === width * height * 4 ? { width, height, bitmap } : null;
}

/**
 * Every frame of a motion check side by side, the one picture its answer shows (#1508). Each frame
 * is scaled down first so the strip's long side fits what an answer shows, so six frames are joined
 * small and never as one wide image in memory. Null when a frame's pixels cannot be read.
 */
export function motionStrip(frames: readonly LabeledFrame[]): NativeImage | null {
  if (frames.length === 0) return null;
  const sizes = frames.map((frame) => frame.image.getSize());
  const widest = Math.max(...sizes.map((size) => size.width));
  const tallest = Math.max(...sizes.map((size) => size.height));
  // The long side is the frames' widths side by side, or the tallest frame: a tall board's one
  // frame is fit by its height.
  const scale = Math.min(1, MOTION_STRIP_SIDE / Math.max(widest * frames.length, tallest));
  const bitmaps: FrameBitmap[] = [];
  for (const frame of frames) {
    const size = frame.image.getSize();
    const sized = scale < 1 ? frame.image.resize({ width: Math.max(1, Math.round(size.width * scale)), quality: 'good' }) : frame.image;
    const bitmap = frameBitmap(sized);
    if (!bitmap) return null;
    bitmaps.push(bitmap);
  }
  const strip = stripBitmap(bitmaps);
  return nativeImage.createFromBitmap(strip.bitmap, { width: strip.width, height: strip.height });
}

async function captureNow(url: string, purpose: StillPurpose, target?: PictureTarget, steps?: readonly MotionStep[]): Promise<DrawnPicture | NotDrawn> {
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
    await boardDrawn(guest, steps !== undefined);
    await showWholeBoard(guest, resize, purpose);
    if (steps) {
      const frames = await runSteps(guest, steps, target);
      if (!Array.isArray(frames)) return frames;
      return { image: frames[0].image, frames, failedFrames: failedFrames().map(frameName) };
    }
    const rect = await pictureRect(guest, target);
    if (rect === null) return { notDrawn: 'off_board' };
    const { image } = await capturedPage(guest, rect);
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
  steps?: readonly MotionStep[],
): Promise<DrawnPicture | null> {
  const drawn = drawnVersion(artifact, version);
  if (!drawn) return null;
  const urlFor = await viewerUrl();
  return capture(urlFor({ ...drawn.query, still: '1', b: String(board) }), pictureFor, target, steps);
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
  steps?: readonly MotionStep[],
): Promise<DrawnPicture | null> {
  return capture(urlFor({ v: String(DRAFT_PICTURE_VERSION), still: '1', b: String(board) }), 'agent', target, steps);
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
