/**
 * The canvas viewer page itself (#1370), built from src/artifact-viewer and
 * served through page.route on a fake origin with a tiny two-board canvas.
 *
 * The pure height arithmetic is in tests/unit/artifact-viewer-math.test.ts. This
 * pins what only a page proves:
 * - a board's height report is taken only from that board's own frame (every
 *   board is a sandboxed frame running agent-written script);
 * - show() names why it failed, in its result and in the event the renderer
 *   reads through `next()`, and a show that a newer one replaced never lands;
 * - setView and zoomBy refuse what is not a finite view and clamp the zoom;
 * - a canvas opens in Fit view, or in Fit width when the whole of it would be too small to read;
 * - the view stops where the boards end, and a restored view waits for the
 *   boards to grow into it.
 *
 * What a user loses if this goes: a board any script can resize, a failure the
 * Artifacts view cannot explain, a slow old version drawn over the newer one the
 * user picked, or a canvas that a bad number sends off screen.
 *
 * The built viewer comes from scripts/build-artifact-viewer.js into a temp
 * folder, so no `npm run build` is needed and no source path is loaded in the page.
 */
import { test, expect, type Frame, type Locator, type Page, type Route } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { MOUSE_BACK_BUTTON, type ViewerEvent, type ViewerShowResult, type ViewerViewState } from '../../src/shared/artifacts/artifact-viewer-protocol';
import { MAX_ZOOM, MIN_ZOOM } from '../../src/artifact-viewer/view-math';
import { boardHeightReporter } from '../../src/artifact-viewer/board-height-reporter';
import { convertFile } from '../../src/main/artifacts/local/file-originals';
import { DESIGNER_BREATH_MS, DESIGNER_FADE_OUT_MS } from '../../src/shared/artifacts/designer-sign';
import { HOLD_LOOPS_SCRIPT } from '../../src/main/artifacts/local/board-frames';
import { clickScript, wheelScript } from '../../src/main/artifacts/local/motion-steps';
import { PAGE_HEIGHT, PAGE_WIDTH, pictureSize } from '../../src/main/artifacts/local/picture-size';

const { buildArtifactViewer } = require('../../scripts/build-artifact-viewer.js') as {
  buildArtifactViewer: (projectDir: string, options?: { outDir?: string }) => Promise<string>;
};

const ORIGIN = 'http://artifact-host.invalid';
const TOKEN = 'a'.repeat(48);
const BOARD_WIDTH = 400;
// startingBoardHeight(400): a board starts 16 by 10.
const STARTING_HEIGHT = 250;

const MANIFEST = JSON.stringify({
  boards: [
    { file: 'board-one.html', title: 'Board one', width: BOARD_WIDTH },
    // Options the view does not draw over the board: they are headed on the board itself.
    { file: 'board-two.html', title: 'Board two', width: BOARD_WIDTH, options: [{ label: 'Compact' }, { label: 'Roomy', recommended: true }] },
  ],
});
const ONE_BOARD_MANIFEST = JSON.stringify({
  boards: [{ file: 'board-one.html', title: 'Only board', width: BOARD_WIDTH }],
});
const BOARD_HTML = '<!doctype html><html><body><p>A board</p></body></html>';

/** Two frames, red then blue, 1 pixel, looping. */
const ANIMATED_GIF = 'R0lGODlhAQABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==';
/** Two seconds of a 16 by 16 VP8 clip, made with ffmpeg's color source (746 bytes). */
const WEBM_CLIP = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAK6EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggKk7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDBXQYxMYXZmNjMuMS4xMDBEiYhAn0AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIk5bzyPN8ocCcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QO5rKA4JCwgRC6gRCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAwc3PVY8CLY8WIk5bzyPN8ocBnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAwIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnVA7eeBAKPFgQAAgFADAJ0BKhAAEAAARwiFhYiFhIgCAgJ1qgP4A/oCDUx6KKFXgP7//qQCiQN9Zv/8WDU1KW/45t/5+YoyDbj/8VEAo5WBAPoAsQEAARAQABgAGFgv9AAIAACjloEB9ADRAQABEBAAGAAYWC/0ARjwAACjlYEC7gCxAQABEBAAGAAYWC/0AAgAAKOVgQPoALEBAAEQEAAYABhYGC/oDAAAo5WBBOIAsQEAARAQABgAGFgYL+gMAACjloEF3ADRAQABEBAAGAAYWC/0ARjwAACjlYEG1gCxAQABEBAUYABhYL/QACAAABxTu2uRu4+zgQC3iveBAfGCAbHwgQM=';

/**
 * A board that moves in every way a page can: CSS keyframes in a style attribute and in a sheet,
 * looping and once, a transition a class starts and one a hover starts, the Web Animations API,
 * requestAnimationFrame, setInterval, SVG SMIL, an animated GIF and a muted autoplay video. Its
 * lowest element is a spinner, whose turning box reaches lower at some angles than at others.
 */
const MOTION_BOARD = `<head><style>
  body { margin: 0; }
  @keyframes slide { from { transform: translateX(0); } to { transform: translateX(200px); } }
  @keyframes drift { from { transform: translateX(0); } to { transform: translateX(6000px); } }
  @keyframes spin { to { transform: rotate(360deg); } }
  .box { width: 20px; height: 20px; margin-bottom: 4px; background: #888; }
  #sheet-loop { animation: slide 1s linear infinite alternate; }
  #one-shot { animation: drift 600s linear forwards; }
  #lift { transition: transform 30s linear; }
  #lift.lifted { transform: translateX(3000px); }
  #hover { width: 160px; height: 60px; transition: opacity 30s linear; }
  #hover:hover { opacity: 0; }
  #spinner { position: absolute; left: 20px; top: 320px; width: 60px; height: 60px; animation: spin 1s linear infinite; }
</style></head><body>
<div class="box" id="inline-loop" style="animation: slide 1s linear infinite alternate"></div>
<div class="box" id="sheet-loop"></div>
<div class="box" id="one-shot"></div>
<div class="box" id="lift"></div>
<div class="box" id="hover"></div>
<div class="box" id="scripted"></div>
<svg width="200" height="20"><rect id="smil" x="0" y="0" width="10" height="10"><animate attributeName="x" from="0" to="190" dur="2s" repeatCount="indefinite"/></rect></svg>
<img id="gif" width="20" height="20" alt="" src="data:image/gif;base64,${ANIMATED_GIF}">
<video id="video" width="16" height="16" muted autoplay loop playsinline src="data:video/webm;base64,${WEBM_CLIP}"></video>
<div class="box" id="spinner"></div>
<script>
  window.rafTicks = 0;
  const tick = () => { window.rafTicks += 1; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  window.intervalTicks = 0;
  setInterval(() => { window.intervalTicks += 1; }, 50);
  document.getElementById('scripted').animate([{ transform: 'translateX(0)' }, { transform: 'translateX(200px)' }], { duration: 1000, iterations: Infinity, direction: 'alternate' });
</script>`;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

let viewerDir = '';

test.beforeAll(async () => {
  viewerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-viewer-page-'));
  await buildArtifactViewer(path.join(__dirname, '..', '..'), { outDir: viewerDir });
});

test.afterAll(() => {
  fs.rmSync(viewerDir, { recursive: true, force: true });
});

function isArtifactHost(url: URL): boolean {
  return url.origin === ORIGIN;
}

type ManifestResponder = (version: number, route: Route) => Promise<void>;

function fulfillManifest(route: Route): Promise<void> {
  return route.fulfill({ status: 200, contentType: 'application/json', body: MANIFEST });
}

/** Serve the built viewer and a canvas; `manifest` answers each version's `canvas.json`. */
async function serveViewer(page: Page, manifest: ManifestResponder = (_version, route) => fulfillManifest(route)): Promise<void> {
  await page.route(isArtifactHost, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/viewer/')) {
      const file = path.join(viewerDir, path.basename(pathname));
      if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({
        status: 200,
        contentType: CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
        body: fs.readFileSync(file),
      });
    }
    const artifactFile = new RegExp(`^/a/${TOKEN}/v(\\d+)(?:\\.r[0-9a-z]+)?/(.+)$`).exec(pathname);
    if (artifactFile && artifactFile[2] === 'canvas.json') return manifest(Number(artifactFile[1]), route);
    if (artifactFile && artifactFile[2].endsWith('.html')) {
      return route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: BOARD_HTML });
    }
    // A page stands in for the PDF: where its frame sits is what is measured, not Chromium's PDF viewer.
    if (pathname === `/a/${TOKEN}/original/Brief.pdf`) {
      return route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: BOARD_HTML });
    }
    return route.fulfill({ status: 404, body: '' });
  });
}

async function gotoViewer(page: Page, query: string): Promise<void> {
  await page.goto(`${ORIGIN}/viewer/index.html${query}`);
}

/** Call `window.__kngViewer.<method>(...args)` in the page. */
async function callViewer(page: Page, method: string, args: unknown[] = []): Promise<unknown> {
  return page.evaluate(({ methodName, methodArgs }) => {
    const viewer = (window as unknown as { __kngViewer: Record<string, (...values: unknown[]) => unknown> }).__kngViewer;
    return viewer[methodName](...methodArgs);
  }, { methodName: method, methodArgs: args });
}

async function showVersion(page: Page, request: unknown): Promise<ViewerShowResult> {
  return await callViewer(page, 'show', [request]) as ViewerShowResult;
}

/** The events the renderer's long poll would read now (it resolves at once when any are queued). */
async function takeEvents(page: Page): Promise<ViewerEvent[]> {
  return await callViewer(page, 'next') as ViewerEvent[];
}

async function currentView(page: Page): Promise<ViewerViewState> {
  return await callViewer(page, 'getView') as ViewerViewState;
}

async function openViewer(page: Page): Promise<void> {
  await serveViewer(page);
  await gotoViewer(page, `?a=${TOKEN}`);
  const shown = await showVersion(page, { version: 1, kind: 'canvas' });
  expect(shown.ok).toBe(true);
}

async function boardFrame(page: Page, index: number): Promise<Frame> {
  const boardName = index === 0 ? 'board-one.html' : 'board-two.html';
  let found: Frame | undefined;
  await expect.poll(() => {
    found = page.frames().find((frame) => frame.url().endsWith(boardName));
    return found !== undefined;
  }, { timeout: 5000 }).toBe(true);
  return found as Frame;
}

async function postFromFrame(frame: Frame, message: unknown): Promise<void> {
  await frame.evaluate((payload) => { window.parent.postMessage(payload, '*'); }, message);
}

/** A board page that says its height, so a version of them lays out. */
function boardPage(text: string): string {
  return `<!doctype html><html><body style="margin:0"><p>${text}</p>${boardHeightReporter('*')}</body></html>`;
}

const KEPT_ONE = { file: 'board-one.html', title: 'Board one', width: BOARD_WIDTH };
const KEPT_TWO = { file: 'board-two.html', title: 'Board two', width: BOARD_WIDTH };
const KEPT_PAGES = { 'board-one.html': boardPage('one'), 'board-two.html': boardPage('two'), 'kit/styles.css': 'p{margin:0}' };

/** One version's manifest and files, and whether the server answers for its digest. */
interface ServedVersion {
  boards: object[];
  files: Record<string, string>;
  digest: boolean;
}

/**
 * Open the viewer over `versions`, asking for digests (`keep=1`). The returned list takes every board
 * page the server answers. A route a test adds later wins over this one, to hold a single file back.
 */
async function openKeepingViewer(page: Page, versions: Record<number, ServedVersion>): Promise<string[]> {
  const loaded: string[] = [];
  await page.route(isArtifactHost, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/viewer/')) {
      const file = path.join(viewerDir, path.basename(pathname));
      return route.fulfill({ status: 200, contentType: CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream', body: fs.readFileSync(file) });
    }
    const digest = new RegExp(`^/d/${TOKEN}/v(\\d+)$`).exec(pathname);
    if (digest) {
      const version = versions[Number(digest[1])];
      if (!version.digest) return route.fulfill({ status: 404, body: '' });
      const files: Record<string, string> = { 'canvas.json': createHash('sha256').update(JSON.stringify(version.boards)).digest('hex') };
      for (const [file, text] of Object.entries(version.files)) files[file] = createHash('sha256').update(text).digest('hex');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files }) });
    }
    const artifactFile = new RegExp(`^/a/${TOKEN}/v(\\d+)/(.+)$`).exec(pathname);
    if (!artifactFile) return route.fulfill({ status: 404, body: '' });
    const version = versions[Number(artifactFile[1])];
    if (artifactFile[2] === 'canvas.json') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ boards: version.boards }) });
    if (artifactFile[2].endsWith('.html')) loaded.push(`v${artifactFile[1]}/${artifactFile[2]}`);
    return route.fulfill({ status: 200, contentType: CONTENT_TYPES[path.extname(artifactFile[2])] ?? 'text/plain', body: version.files[artifactFile[2]] });
  });
  await gotoViewer(page, `?a=${TOKEN}&keep=1`);
  return loaded;
}

/** Show a version, wait until it is the only one on screen, and say which board pages it loaded. */
async function showSettled(page: Page, loaded: string[], version: number, labels?: Record<string, string>): Promise<string[]> {
  loaded.length = 0;
  expect((await showVersion(page, { version, kind: 'canvas', labels })).ok).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
  await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
  return [...loaded].sort();
}

/** What a script inside the page reads and keeps across one `evaluate` and the next. */
interface ViewerPageWindow {
  __kngViewer: { show(request: unknown): Promise<unknown>; setMarks(marks: unknown): void; next(): Promise<unknown> };
  savedFrames: Element[];
}

/** Each board's frame in the page's order: its title, and whether it is one saved before. */
async function framesAgainstSaved(page: Page): Promise<Array<{ title: string; same: boolean }>> {
  return page.evaluate(() => {
    const { savedFrames } = window as unknown as ViewerPageWindow;
    return [...document.querySelectorAll<HTMLIFrameElement>('section.board iframe')].map((frame) => ({ title: frame.title, same: savedFrames.includes(frame) }));
  });
}

test.describe('Canvas viewer page', () => {
  test('a version shown at a revision loads its boards from that revision\'s address', async ({ page }) => {
    test.setTimeout(30_000);
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas', revision: 'mk2x9f0a' })).ok).toBe(true);
    const frame = await boardFrame(page, 0);
    expect(frame.url()).toContain(`/a/${TOKEN}/v1.rmk2x9f0a/`);
    // A revision that is not one is dropped, never put into the address.
    expect((await showVersion(page, { version: 1, kind: 'canvas', revision: '../x' })).ok).toBe(true);
    await expect.poll(() => page.frames().some((candidate) => candidate.url().includes(`/a/${TOKEN}/v1/`))).toBe(true);
  });

  test('served under a base path, the boards load from beside the page, and it is laid out once each reports a height', async ({ page }) => {
    test.setTimeout(30_000);
    // The web demo serves the viewer and its artifact under its own base, never at the origin's root.
    await page.route(isArtifactHost, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith('/demo/viewer/')) {
        const file = path.join(viewerDir, path.basename(pathname));
        return route.fulfill({ status: 200, contentType: CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream', body: fs.readFileSync(file) });
      }
      if (pathname === `/demo/a/${TOKEN}/v1/canvas.json`) return fulfillManifest(route);
      if (pathname.startsWith(`/demo/a/${TOKEN}/v1/`)) return route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: BOARD_HTML });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${ORIGIN}/demo/viewer/index.html?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    const firstBoard = await boardFrame(page, 0);
    const secondBoard = await boardFrame(page, 1);
    expect(firstBoard.url()).toBe(`${ORIGIN}/demo/a/${TOKEN}/v1/board-one.html`);
    const state = page.locator('html');
    // Both pages have loaded, but these boards carry no reporter, so none has said its height yet.
    await expect(page.locator('#layer')).toHaveCSS('opacity', '1');
    await expect(state).toHaveAttribute('data-viewer-state', 'loading');
    await postFromFrame(firstBoard, { kngBoardHeight: 300 });
    await expect(state).toHaveAttribute('data-viewer-state', 'loading');
    // A height equal to where the board started changes nothing, and still counts as said.
    await postFromFrame(secondBoard, { kngBoardHeight: STARTING_HEIGHT });
    await expect(state).toHaveAttribute('data-viewer-state', 'laid-out');
  });

  test('a wireframe board is marked in the view\'s own header, in the language the renderer sends, and a real board is not (#1488)', async ({ page }) => {
    test.setTimeout(30_000);
    const manifest = JSON.stringify({
      boards: [
        { file: 'board-one.html', title: 'Board one', width: BOARD_WIDTH },
        { file: 'board-two.html', title: 'Board two', width: BOARD_WIDTH, fidelity: 'wireframe' },
      ],
    });
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: manifest }));
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas', labels: { wireframe: 'Drahtmodell' } })).ok).toBe(true);
    const boxes = page.locator('section.board');
    await expect(boxes).toHaveCount(2);
    await expect(boxes.nth(0).locator('.board-fidelity')).toHaveCount(0);
    await expect(boxes.nth(1).locator('.board-header .board-fidelity')).toHaveText('Drahtmodell');
  });

  test('a wireframe board reads "Wireframe" when the renderer sends no label for it (#1488)', async ({ page }) => {
    test.setTimeout(30_000);
    const manifest = JSON.stringify({ boards: [{ file: 'board-one.html', title: 'Board one', width: BOARD_WIDTH, fidelity: 'wireframe' }] });
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: manifest }));
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await expect(page.locator('section.board .board-header .board-fidelity')).toHaveText('Wireframe');
  });

  // What a user loses if this goes: a board that stands still in the view when its drawing moves (a
  // spinner, a pulse, a video), Play read as the switch that starts it, a board whose height jumps
  // with every turn of a loop, a card picture that differs each time it is drawn, or a canvas that
  // does not say which decisions are still open.
  test('a board moves in every way a page can, before Play and after it, and says whether its decision is open (#1495)', async ({ page }) => {
    test.setTimeout(60_000);
    const manifest = JSON.stringify({
      boards: [
        { file: 'motion.html', title: 'Motion', width: BOARD_WIDTH },
        { file: 'settled.html', title: 'Settled', width: BOARD_WIDTH, options: [{ label: 'Compact' }, { label: 'Roomy', recommended: true, picked: true }] },
        { file: 'unsettled.html', title: 'Unsettled', width: BOARD_WIDTH, options: [{ label: 'Compact' }, { label: 'Roomy', recommended: true }] },
      ],
    });
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: manifest }));
    await page.route((url) => isArtifactHost(url) && url.pathname.startsWith(`/a/${TOKEN}/v1/`) && url.pathname.endsWith('.html'), (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      const body = name === 'motion.html' ? MOTION_BOARD : '<body style="margin:0"><p>A board</p>';
      return route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: `<!doctype html><html>${body}${boardHeightReporter('*')}</body></html>` });
    });
    await gotoViewer(page, `?a=${TOKEN}`);
    // Every height the motion board says, from its first.
    await page.evaluate(() => {
      const heights: number[] = [];
      Object.assign(window, { motionHeights: heights });
      addEventListener('message', (event) => {
        const height = (event.data as { kngBoardHeight?: unknown } | null)?.kngBoardHeight;
        const motionFrame = document.querySelector<HTMLIFrameElement>('section.board iframe[title="Motion"]');
        if (typeof height === 'number' && event.source === motionFrame?.contentWindow) heights.push(height);
      });
    });
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out', { timeout: 15_000 });
    const boards = page.locator('section.board');
    const motion = page.frames().find((frame) => frame.url().endsWith('/motion.html'));
    if (!motion) throw new Error('no motion board');
    const play = boards.nth(0).locator('.board-play');

    await test.step('a decision with a pick reads Resolved, one without reads Open, and a board with no options reads neither', async () => {
      await expect(boards.nth(0).locator('.board-status')).toHaveCount(0);
      await expect(boards.nth(1).locator('.board-header .board-status')).toHaveText('Resolved');
      await expect(boards.nth(1).locator('.board-status')).toHaveAttribute('data-state', 'resolved');
      // Told apart by a mark as well as a color: a check, or a hollow dot.
      await expect(boards.nth(1).locator('.board-status svg')).toHaveCount(1);
      await expect(boards.nth(2).locator('.board-header .board-status')).toHaveText('Open');
      await expect(boards.nth(2).locator('.board-status')).toHaveAttribute('data-state', 'open');
      await expect(boards.nth(2).locator('.board-status svg')).toHaveCount(0);
    });

    await test.step('Play reached by the keyboard shows its tip, and Escape closes it', async () => {
      await boards.nth(0).locator('.board-copy').focus();
      await page.keyboard.press('Tab');
      await expect(play).toBeFocused();
      const tip = page.locator('.viewer-tip');
      await expect(tip).toHaveText('Click and type in this board');
      await expect(tip).toBeInViewport({ ratio: 1 });
      await expect(play).toHaveAccessibleDescription('Click and type in this board');
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
    });

    await test.step('Play hovered shows its tip only after the dwell, and leaving hides it', async () => {
      const tip = page.locator('.viewer-tip');
      // Dispatched in the page and read in the same task, so the dwell cannot elapse between the two.
      const shownAtOnce = await play.evaluate((element) => {
        element.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }));
        return document.querySelectorAll('.viewer-tip').length;
      });
      expect(shownAtOnce).toBe(0);
      await expect(tip).toHaveText('Click and type in this board', { timeout: 5_000 });
      await play.evaluate((element) => element.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false })));
      await expect(tip).toHaveCount(0);
    });

    // Every kind is read twice from the board's own frame: a loop that runs moves between two reads.
    const read = () => motion.evaluate(() => {
      const transformOf = (id: string) => getComputedStyle(document.getElementById(id) as HTMLElement).transform;
      const video = document.getElementById('video') as HTMLVideoElement;
      const smil = document.getElementById('smil') as unknown as SVGRectElement;
      const counters = window as unknown as { rafTicks: number; intervalTicks: number };
      return {
        inlineLoop: transformOf('inline-loop'),
        sheetLoop: transformOf('sheet-loop'),
        oneShot: transformOf('one-shot'),
        transition: transformOf('lift'),
        hover: getComputedStyle(document.getElementById('hover') as HTMLElement).opacity,
        script: transformOf('scripted'),
        smil: smil.x.animVal.value,
        raf: counters.rafTicks,
        interval: counters.intervalTicks,
        video: video.currentTime,
      };
    });
    type Kind = keyof Awaited<ReturnType<typeof read>>;
    const KIND_NAMES: Partial<Record<Kind, string>> = {
      inlineLoop: 'CSS keyframes in a style attribute, looping',
      sheetLoop: 'CSS keyframes in a style sheet, looping',
      oneShot: 'CSS keyframes in a style sheet, once',
      script: 'the Web Animations API',
      smil: 'SVG SMIL',
      raf: 'requestAnimationFrame',
      interval: 'setInterval',
      video: 'a muted autoplay video',
    };
    const advances = async (kinds: Kind[]) => {
      for (const kind of kinds) {
        await test.step(`${KIND_NAMES[kind] ?? kind} moves`, async () => {
          const first = (await read())[kind];
          await expect.poll(async () => (await read())[kind], { timeout: 5000 }).not.toBe(first);
        });
      }
    };
    const moving = Object.keys(KIND_NAMES) as Kind[];

    await test.step('before Play, everything the page runs moves', async () => {
      await expect(boards.nth(0)).toHaveAttribute('data-live', 'false');
      // A hover cannot reach a still board, which the pointer pans. A transition a class starts runs, as a hover's would.
      await motion.evaluate(() => document.getElementById('lift')?.classList.add('lifted'));
      await advances([...moving, 'transition']);
      // A GIF's frames are drawn by the browser, and no script can read which one shows, so only that it decoded is checked.
      expect(await motion.evaluate(async () => {
        const gif = document.getElementById('gif') as HTMLImageElement;
        await gif.decode();
        return gif.naturalWidth;
      })).toBe(1);
    });

    await test.step('a loop that turns the board\'s lowest element does not change the board\'s height', async () => {
      const motionFrame = boards.nth(0).locator('iframe');
      const height = await motionFrame.evaluate((frame) => frame.style.height);
      const said = await page.evaluate(() => (window as unknown as { motionHeights: number[] }).motionHeights.length);
      const spinnerTime = () => motion.evaluate(() => {
        const spin = document.getAnimations().find((animation) => ((animation.effect as KeyframeEffect | null)?.target as Element | null)?.id === 'spinner');
        return Number(spin?.currentTime ?? 0);
      });
      // Three turns of the spinner.
      const start = await spinnerTime();
      await expect.poll(spinnerTime, { timeout: 10_000 }).toBeGreaterThan(start + 3000);
      expect(await page.evaluate(() => (window as unknown as { motionHeights: number[] }).motionHeights.length)).toBe(said);
      expect(await motionFrame.evaluate((frame) => frame.style.height)).toBe(height);
    });

    await test.step('after Play, everything still moves, and a hover reaches the board', async () => {
      await play.click();
      await expect(boards.nth(0)).toHaveAttribute('data-live', 'true');
      await expect(play).toHaveAccessibleDescription('Leave this board');
      // With Draw lit, the shield is back over a playing page, so the pointer goes to the canvas. A hover needs the tool off.
      await callViewer(page, 'setTool', ['none']);
      await expect(boards.nth(0).locator('.board-shield')).toBeHidden();
      await page.frameLocator('section.board iframe[title="Motion"]').locator('#hover').hover();
      await advances([...moving, 'hover']);
    });

    await test.step('a picture holds every loop at its start and leaves a one-shot to run', async () => {
      const held = await motion.evaluate((script) => {
        new Function(script)();
        return document.getAnimations().map((animation) => ({
          id: ((animation.effect as KeyframeEffect | null)?.target as Element | null)?.id ?? '',
          loops: animation.effect?.getComputedTiming().endTime === Infinity,
          playState: animation.playState,
          currentTime: Number(animation.currentTime),
        }));
      }, HOLD_LOOPS_SCRIPT);
      const loops = held.filter((animation) => animation.loops);
      expect(loops.map((animation) => animation.id).sort()).toEqual(['inline-loop', 'scripted', 'sheet-loop', 'spinner']);
      for (const loop of loops) expect(loop, loop.id).toMatchObject({ playState: 'paused', currentTime: 0 });
      expect(held.find((animation) => animation.id === 'one-shot')).toMatchObject({ playState: 'running' });
      expect(await motion.evaluate(() => getComputedStyle(document.getElementById('spinner') as HTMLElement).transform)).toBe('matrix(1, 0, 0, 1, 0, 0)');
      // SMIL runs on its SVG's own clock, which getAnimations() never lists.
      expect(await motion.evaluate(() => {
        const svg = document.querySelector('svg') as SVGSVGElement;
        return { paused: svg.animationsPaused(), time: svg.getCurrentTime() };
      })).toEqual({ paused: true, time: 0 });
    });
  });

  test('a PDF fills the room the floating controls leave, so they never cover its toolbar', async ({ page }) => {
    test.setTimeout(30_000);
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 'original', kind: 'page', pdf: 'Brief.pdf', insets: { top: 60, bottom: 64 } })).ok).toBe(true);
    const box = await page.locator('#document').boundingBox();
    const viewport = page.viewportSize();
    expect(box?.y).toBeCloseTo(60, 0);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeCloseTo((viewport?.height ?? 0) - 64, 0);
  });

  test('a board height report is taken only from that board\'s own frame', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    const boxes = page.locator('section.board');
    await expect(boxes).toHaveCount(2);
    // A canvas of more than one board names each board over it.
    await expect(page.locator('section.board .board-title')).toHaveCount(2);
    // Only the title: the board's letter and its options' codes (B1, B2) are headed on the
    // board itself, so nothing over it repeats them.
    await expect(page.locator('section.board .board-title')).toHaveText(['Board one', 'Board two']);
    await expect(boxes.nth(1).locator('.board-header')).not.toContainText('B1');
    const firstFrameBox = boxes.nth(0).locator('iframe');
    const secondFrameBox = boxes.nth(1).locator('iframe');
    await expect(firstFrameBox).toHaveCSS('height', `${STARTING_HEIGHT}px`);
    await expect(secondFrameBox).toHaveCSS('height', `${STARTING_HEIGHT}px`);
    const firstBoard = await boardFrame(page, 0);
    const secondBoard = await boardFrame(page, 1);

    await test.step('a report from the board\'s own frame grows that board only', async () => {
      await postFromFrame(firstBoard, { kngBoardHeight: 900 });
      await expect(firstFrameBox).toHaveCSS('height', '900px');
      await expect(secondFrameBox).toHaveCSS('height', `${STARTING_HEIGHT}px`);
    });

    await test.step('reports from the top window and non-records move nothing', async () => {
      // Messages from one page reach it in the order they were posted, so the last,
      // valid one below shows every earlier one was already read and ignored.
      await page.evaluate(() => { window.postMessage({ kngBoardHeight: 1500 }, '*'); });
      await postFromFrame(firstBoard, 1500);
      await postFromFrame(firstBoard, [{ kngBoardHeight: 1500 }]);
      await postFromFrame(firstBoard, 'kngBoardHeight');
      await postFromFrame(firstBoard, null);
      await postFromFrame(secondBoard, { kngBoardHeight: 700 });
      await expect(secondFrameBox).toHaveCSS('height', '700px');
      await expect(firstFrameBox).toHaveCSS('height', '900px');
    });
  });

  test('a board says it is as tall as what it shows, not as what a box on it crops', async ({ page }) => {
    // Resolves with the first height this board's own frame says. A board also posts its color, and two frames
    // after its load that it has drawn, so either from the board before can reach this board's listener.
    const reported = (body: string): Promise<number> => page.evaluate((srcdoc) => new Promise<number>((resolve) => {
      const frame = document.createElement('iframe');
      frame.width = '400';
      frame.height = '250';
      frame.srcdoc = srcdoc;
      const onMessage = (event: MessageEvent) => {
        const height = (event.data as { kngBoardHeight?: unknown } | null)?.kngBoardHeight;
        if (event.source !== frame.contentWindow || typeof height !== 'number') return;
        removeEventListener('message', onMessage);
        resolve(height);
      };
      addEventListener('message', onMessage);
      document.body.replaceChildren(frame);
    }), `<!doctype html><body style="margin:0">${body}${boardHeightReporter('*')}</body>`);
    const tall = (style = '') => `<div style="height:900px;${style}"></div>`;
    await test.step('a tall picture cropped by its box counts as far as the box', async () => {
      expect(await reported(`<div style="height:300px;overflow:hidden">${tall('margin-top:-100px')}</div>`)).toBe(300);
    });
    await test.step('what hangs out of a box that does not crop it still counts', async () => {
      expect(await reported(`<div style="height:300px">${tall()}</div>`)).toBe(900);
    });
    await test.step('an absolutely placed part is cropped only by a box it is placed in', async () => {
      const placed = tall('position:absolute;top:0');
      expect(await reported(`<div style="height:300px;overflow:hidden">${placed}</div>`)).toBe(900);
      expect(await reported(`<div style="height:300px;overflow:hidden;position:relative">${placed}</div>`)).toBe(300);
    });
    await test.step('an inline box and a table row crop nothing, an inline-block box does', async () => {
      // The span is one line high, so only a part placed in it can hang below it.
      expect(await reported(`<span style="display:inline;position:relative;overflow:hidden">x${tall('position:absolute;top:0')}</span>`)).toBe(900);
      // The row grows to its cell, so only a part placed in the cell can hang below the row.
      const hangs = '<div style="height:300px"></div><div style="position:absolute;top:0;height:900px"></div>';
      expect(await reported(`<table style="border-collapse:collapse"><tr style="overflow:hidden"><td style="position:relative;padding:0">${hangs}</td></tr></table>`)).toBe(900);
      expect(await reported(`<div style="display:inline-block;width:100px;height:300px;overflow:hidden">${tall()}</div>`)).toBe(300);
    });
    await test.step('a fixed part is cropped only by a box that holds it', async () => {
      const fixed = '<div style="position:fixed;top:0;height:900px"></div>';
      expect(await reported(`<div style="height:300px;overflow:hidden">${fixed}</div>`)).toBe(900);
      expect(await reported(`<div style="height:300px;overflow:hidden;transform:translateZ(0)">${fixed}</div>`)).toBe(300);
    });
    await test.step('an absolute part is cropped by a static box that holds it', async () => {
      const placed = tall('position:absolute;top:0');
      for (const holds of ['filter:blur(1px)', 'will-change:transform', 'contain:layout']) {
        expect(await reported(`<div style="height:300px;overflow:hidden;${holds}">${placed}</div>`), holds).toBe(300);
      }
    });
    await test.step('of two boxes the tighter one decides', async () => {
      expect(await reported(`<div style="height:200px;overflow:hidden"><div style="height:300px;overflow:hidden">${tall()}</div></div>`)).toBe(200);
    });
    await test.step('contain: paint crops with overflow left visible', async () => {
      expect(await reported(`<div style="height:300px;contain:paint">${tall()}</div>`)).toBe(300);
    });
  });

  test('a board whose content slides into place is as tall as where it comes to rest', async ({ page }) => {
    const show = (body: string) => page.evaluate((srcdoc) => {
      const heights: number[] = [];
      Object.assign(window, { heights });
      addEventListener('message', (event) => {
        const height = (event.data as { kngBoardHeight?: number }).kngBoardHeight;
        if (height !== undefined) heights.push(height);
      });
      const frame = document.createElement('iframe');
      frame.width = '400';
      frame.height = '250';
      frame.srcdoc = srcdoc;
      document.body.replaceChildren(frame);
    }, `<!doctype html><body style="margin:0">${body}${boardHeightReporter('*')}</body>`);
    const heights = () => page.evaluate(() => (window as unknown as { heights: number[] }).heights);
    // True once the board's load listeners have run, so the reporter is waiting on every animation the page
    // started, and once the board has drawn a frame. The reporter also measures when fonts are ready and at
    // its observer's first delivery, and both can come well after the load. One that came after the test
    // ended an animation would read where it ended. That delivery comes after a frame's requestAnimationFrame
    // callbacks, and a timeout queued from one runs after it. Registered before the reporter's script.
    const markLoaded = `<script>addEventListener('load', () => document.fonts.ready.then(
      () => requestAnimationFrame(() => setTimeout(() => { window.loaded = true; }))))</script>`;
    const loaded = () => expect.poll(() => page.evaluate(
      () => (document.querySelector('iframe')?.contentWindow as { loaded?: boolean } | null | undefined)?.loaded === true,
    )).toBe(true);
    // The animation of the board's element `selector`, ended or paused at its end by the test. Returns once
    // the frame has run what that queued and a message posted after it has reached this page, so a height
    // the board was going to say has been said.
    const act = (selector: string, action: 'finish' | 'pause-at-end') => page.evaluate(async ([target, what]) => {
      const frame = document.querySelector('iframe');
      const frameWindow = frame?.contentWindow;
      const animation = frame?.contentDocument?.getAnimations().find((candidate) => (candidate.effect as KeyframeEffect | null)?.target?.matches(target));
      if (!frameWindow || !animation) throw new Error(`no animation on ${target}`);
      if (what === 'finish') {
        animation.finish();
        await animation.finished;
      } else {
        animation.pause();
        animation.currentTime = 60_000;
      }
      await new Promise<void>((resolve) => frameWindow.setTimeout(resolve));
      await new Promise<void>((resolve) => {
        const onMessage = (event: MessageEvent) => {
          if (event.data !== 'after-the-board') return;
          removeEventListener('message', onMessage);
          resolve();
        };
        addEventListener('message', onMessage);
        postMessage('after-the-board', '*');
      });
    }, [selector, action] as const);
    // Each slide holds its start for 60 s and jumps to its end, so a measure on the way always reads the
    // same height, and the test says when each one ends.
    const slides = `@keyframes slide { from { transform: translateY(-400px); } }
      @keyframes spin { to { transform: rotate(360deg); } }
      .slide { animation: slide 60s steps(1, end); } .forever { animation: spin 1s linear infinite; }`;

    await test.step('says its height once all of it is at rest, not at each part\'s end', async () => {
      // On the way: first ends at 300, last at 500. First at rest ends at 700, last at rest at 900.
      await show(`<style>${slides}</style>${markLoaded}<div class="forever" style="width:10px;height:10px"></div>
        <div class="slide" id="first" style="height:690px"></div><div class="slide" id="last" style="height:200px"></div>`);
      await loaded();
      await expect.poll(heights).toEqual([500]);
      // A post at first's end would say 700, which only first at rest gives.
      await act('#first', 'finish');
      expect(await heights()).toEqual([500]);
      await act('#last', 'finish');
      await expect.poll(heights).toEqual([500, 900]);
    });

    // Moved by a script, which fires no event on the page when it ends.
    await test.step('takes a slide a script runs', async () => {
      await show(`<div style="height:800px"></div><script>document.querySelector('div').animate([{ transform: 'translateY(-400px)' }, {}], 300)</script>`);
      await expect.poll(async () => (await heights()).at(-1)).toBe(800);
    });

    // Started after the load, so the load's look found nothing: only the animation's own start says so.
    await test.step('takes a slide a style starts after the load', async () => {
      await show(`<style>${slides}</style>${markLoaded}<div style="height:100px"></div>`);
      await loaded();
      await expect.poll(heights).toEqual([100]);
      await page.evaluate(() => {
        const board = document.querySelector('iframe')?.contentDocument;
        if (!board) throw new Error('no board');
        const late = board.createElement('div');
        late.className = 'slide';
        late.id = 'late';
        late.style.height = '900px';
        board.body.append(late);
      });
      // The page grew, so it says where the slide is on its way.
      await expect.poll(heights).toEqual([100, 600]);
      await act('#late', 'finish');
      await expect.poll(heights).toEqual([100, 600, 1000]);
    });

    await test.step('does not wait for an animation that cannot move', async () => {
      // The empty box's animation follows the scroll, so it has no end to wait for.
      await show(`<style>${slides} .scrolled { animation: spin linear; animation-timeline: scroll(); }</style>${markLoaded}
        <div class="scrolled" style="width:0;height:0"></div><div id="held" style="height:50px"></div>
        <div class="slide" id="arrives" style="height:900px"></div>
        <script>document.getElementById('held').animate([{ transform: 'translateY(-400px)' }, {}], 60000).playbackRate = 0</script>`);
      await loaded();
      await expect.poll(heights).toEqual([550]);
      await act('#arrives', 'finish');
      await expect.poll(heights).toEqual([550, 950]);
    });

    await test.step('reports the board\'s arrival after a script pauses what it was waiting for', async () => {
      await show(`<style>${slides}</style>${markLoaded}<div class="slide" id="paused" style="height:900px"></div>`);
      await loaded();
      await expect.poll(heights).toEqual([500]);
      // Paused at its end it looks at rest, and it never ends. The board looks again each second.
      await act('#paused', 'pause-at-end');
      await expect.poll(heights, { timeout: 10_000 }).toEqual([500, 900]);
    });

    await test.step('leaves a transition alone: a hover moves a card without resizing the board', async () => {
      await show(`<style>#card { height: 900px; transform: translateY(-400px); transition: transform 60s steps(1, end); }</style>${markLoaded}
        <div id="card"></div>
        <script>document.body.getBoundingClientRect(); document.getElementById('card').style.transform = 'none'</script>`);
      await loaded();
      await expect.poll(heights).toEqual([500]);
      await act('#card', 'finish');
      expect(await heights()).toEqual([500]);
    });
  });

  test('a file\'s page keeps as much space under what it shows as over it', async ({ page }) => {
    for (const [fileName, selector, bytes] of [
      ['Release bundle.zip', '.card', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0])],
      ['Chime.mp3', 'audio', Buffer.from([0])],
      ['Orders.csv', '.grid', Buffer.from('a,b\n1,2\n')],
    ] as const) {
      const entry = convertFile(fileName, bytes).files.find((file) => file.path === 'index.html');
      if (!entry || !('bytes' in entry)) throw new Error(`no page for ${fileName}`);
      // The player stays: a file that cannot play swaps it for the card.
      const html = entry.bytes.toString('utf8').replace(/ onerror="[^"]*"/, '').replace('</body>', `${boardHeightReporter('*')}</body>`);
      await page.setContent('<iframe style="width:800px;height:900px;border:0"></iframe>');
      const height = await page.locator('iframe').evaluate((frame: HTMLIFrameElement, source) => new Promise<number>((resolve) => {
        addEventListener('message', (event) => { if (event.data?.kngBoardHeight) resolve(event.data.kngBoardHeight); });
        frame.srcdoc = source;
      }), html);
      const box = await page.frameLocator('iframe').locator(selector).evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });
      expect(box.top, fileName).toBeGreaterThan(0);
      expect(Math.abs(height - box.bottom - box.top), fileName).toBeLessThanOrEqual(1);
    }
  });

  test('a board wider than the view holds its header in view, title at the left and Play at the right, and Play makes it live (#1505)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 800, height: 600 });
    // A link's Original: one board as wide as the page it copied.
    const wideManifest = JSON.stringify({ boards: [{ file: 'board-one.html', title: 'Checkout', width: 1280 }] });
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: wideManifest }));
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await takeEvents(page);
    const play = page.locator('.board-play');
    await expect(play).toBeVisible();

    const inView = async () => {
      const box = await play.boundingBox();
      if (!box) throw new Error('Play has no box');
      return box.x >= 0 && box.x + box.width <= 800;
    };
    await expect.poll(inView).toBe(true);
    const title = page.locator('.board-title');
    const headerBox = async () => {
      const box = await page.locator('.board-header').boundingBox();
      if (!box) throw new Error('the header has no box');
      return box;
    };

    // At rest the board's right edge is past the view, so the header ends 12px inside it, Play last.
    await callViewer(page, 'setView', [{ x: 0, y: 0, zoom: 1 }]);
    await expect.poll(async () => {
      const box = await headerBox();
      return Math.abs(box.x + box.width - (800 - 12));
    }).toBeLessThanOrEqual(2);

    // Panned left by most of the board, the strip moves as one: the title 24px in from the view's
    // left, and Play still on the board, inside the view.
    await callViewer(page, 'setView', [{ x: -900, y: 0, zoom: 1 }]);
    await expect.poll(async () => Math.abs(((await title.boundingBox())?.x ?? -1) - 24)).toBeLessThanOrEqual(2);
    await expect.poll(inView).toBe(true);

    // Zoomed out and still wider than the view, the header is drawn up by the zoom, and both ends
    // keep the same screen room: its width is set inside that scale and its shift outside it.
    await callViewer(page, 'setView', [{ x: 0, y: 40, zoom: 0.75 }]);
    await expect.poll(async () => {
      const box = await headerBox();
      return Math.abs(box.x + box.width - (800 - 12));
    }).toBeLessThanOrEqual(2);
    await callViewer(page, 'setView', [{ x: -400, y: 40, zoom: 0.75 }]);
    await expect.poll(async () => Math.abs(((await title.boundingBox())?.x ?? -1) - 24)).toBeLessThanOrEqual(2);
    await callViewer(page, 'setView', [{ x: 0, y: 0, zoom: 1 }]);

    // Zoomed out, the board shrinks and Play does not, at the board's right edge, and the header,
    // drawn up by the zoom, still ends at the frame's top at the frame's width.
    const atFull = await play.boundingBox();
    await callViewer(page, 'setView', [{ x: 0, y: 40, zoom: 0.5 }]);
    await expect.poll(async () => Math.abs(((await play.boundingBox())?.height ?? 0) - (atFull?.height ?? 0))).toBeLessThan(2);
    await expect.poll(inView).toBe(true);
    const header = await page.locator('.board-header').boundingBox();
    const frame = await page.locator('.board-frame').boundingBox();
    if (!header || !frame) throw new Error('the board has no box');
    expect(header.y + header.height).toBeLessThanOrEqual(frame.y + 1);
    expect(Math.abs(header.width - frame.width)).toBeLessThan(4);

    await play.click();
    await expect.poll(() => takeEvents(page)).toContainEqual({ type: 'live', board: 0 });
  });

  test('a board taller than it is wide holds its buttons in a side tab at its frame\'s right, and its header scrolls away (#1508 B7)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 700 });
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    const insets = { top: 38, bottom: 52 };
    expect((await showVersion(page, { version: 1, kind: 'canvas', insets })).ok).toBe(true);
    await takeEvents(page);
    const board = page.locator('section.board').first();
    const header = board.locator('.board-header');
    const sideTab = board.locator('.board-side-tab');
    const boxes = async () => {
      const headerBox = await header.boundingBox();
      const tabBox = await sideTab.boundingBox();
      const frameBox = await board.locator('.board-frame').boundingBox();
      if (!headerBox || !tabBox || !frameBox) throw new Error('the board has no box');
      return { header: headerBox, tab: tabBox, frame: frameBox };
    };

    await test.step('a board wider than it is tall keeps the tab on its header', async () => {
      await expect(header.locator('.board-actions')).toHaveCount(1);
      await expect(sideTab).toHaveAttribute('data-hidden', 'true');
    });

    await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 4000 });

    await test.step('taller than wide, the tab moves to the frame\'s right, level with its top', async () => {
      await expect(sideTab.locator('.board-actions')).toHaveCount(1);
      await expect(header.locator('.board-actions')).toHaveCount(0);
      await callViewer(page, 'setView', [{ x: 40, y: 38, zoom: 1 }]);
      await expect(sideTab).toHaveAttribute('data-hidden', 'false');
      await expect.poll(async () => {
        const { tab, frame } = await boxes();
        return Math.abs(tab.x - (frame.x + frame.width)) <= 2 && Math.abs(tab.y - frame.y) <= 2;
      }).toBe(true);
    });

    await test.step('panned down the board, the tab is held 4px under the band and the header scrolls away', async () => {
      await callViewer(page, 'setView', [{ x: 40, y: -1500, zoom: 1 }]);
      await expect.poll(async () => Math.abs((await boxes()).tab.y - (insets.top + 24 + 4))).toBeLessThanOrEqual(2);
      const { header: headerBox } = await boxes();
      expect(headerBox.y + headerBox.height).toBeLessThan(0);
      // Still pressable where it is held.
      await sideTab.locator('.board-play').click();
      await expect.poll(() => takeEvents(page)).toContainEqual({ type: 'live', board: 0 });
    });

    await test.step('past the frame\'s bottom it stops with the frame', async () => {
      await callViewer(page, 'setView', [{ x: 40, y: -3990, zoom: 1 }]);
      await expect.poll(async () => {
        const { tab, frame } = await boxes();
        return tab.y + tab.height - (frame.y + frame.height);
      }).toBeLessThanOrEqual(2);
    });

    await test.step('zoomed in until the view no longer reaches right of the board, it hides', async () => {
      await callViewer(page, 'setView', [{ x: -100, y: 0, zoom: 2.5 }]);
      await expect(sideTab).toHaveAttribute('data-hidden', 'true');
      await expect(sideTab).toBeHidden();
    });
  });

  test('a motion check\'s click and wheel reach a prototype\'s own listeners, and a wheel nobody takes scrolls its box (#1508)', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body style="margin:0">
      <div role="group"><button id="b2" aria-pressed="true">B2</button><button id="b7" aria-pressed="false">B7</button></div>
      <div id="view" style="height:200px;overflow:auto"><div style="height:2000px">page</div></div>
      <div id="taken" style="height:100px"></div>
      <script>
        const log = [];
        window.__log = log;
        for (const button of document.querySelectorAll('[aria-pressed]')) {
          button.addEventListener('pointerdown', () => log.push('pointerdown'));
          button.addEventListener('click', (event) => {
            log.push('click');
            window.__clickAt = [event.clientX, event.clientY];
            for (const other of document.querySelectorAll('[aria-pressed]')) other.setAttribute('aria-pressed', String(other === button));
          });
        }
        document.getElementById('taken').addEventListener('wheel', (event) => { event.preventDefault(); log.push('wheel ' + event.deltaY); }, { passive: false });
      </script></body></html>`);

    await test.step('a click presses the element at its center, as the prototype\'s own buttons read it', async () => {
      expect(await page.evaluate(clickScript('#b7'))).toBe('ok');
      await expect(page.locator('#b7')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#b2')).toHaveAttribute('aria-pressed', 'false');
      const box = await page.locator('#b7').boundingBox();
      const log = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(log).toEqual(['pointerdown', 'click']);
      const [clickX, clickY] = await page.evaluate(() => (window as unknown as { __clickAt: number[] }).__clickAt);
      expect(Math.abs(clickX - ((box?.x ?? 0) + (box?.width ?? 0) / 2))).toBeLessThanOrEqual(1);
      expect(Math.abs(clickY - ((box?.y ?? 0) + (box?.height ?? 0) / 2))).toBeLessThanOrEqual(1);
    });

    await test.step('a wheel nobody takes scrolls the nearest box that scrolls, and one a listener takes scrolls nothing', async () => {
      expect(await page.evaluate(wheelScript({ selector: '#view > div', deltaX: 0, deltaY: 300, shiftKey: false }))).toBe('ok');
      expect(await page.locator('#view').evaluate((view) => view.scrollTop)).toBe(300);
      expect(await page.evaluate(wheelScript({ selector: '#taken', deltaX: 0, deltaY: 120, shiftKey: false }))).toBe('ok');
      expect(await page.evaluate(() => (window as unknown as { __log: string[] }).__log.at(-1))).toBe('wheel 120');
      expect(await page.locator('#view').evaluate((view) => view.scrollTop)).toBe(300);
    });

    await test.step('a selector that finds nothing, or is not one, says which', async () => {
      expect(await page.evaluate(clickScript('#nothing'))).toBe('missing');
      expect(await page.evaluate(clickScript('[['))).toBe('invalid');
      expect(await page.evaluate(wheelScript({ selector: '#nothing', deltaX: 0, deltaY: 10, shiftKey: false }))).toBe('missing');
    });
  });

  test('a motion check\'s wheel turns sideways with shift or deltaX, scrolls the box under the center with no selector, and names a bad selector (#1508)', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body style="margin:0;overflow:hidden">
      <div id="center" style="position:fixed;inset:0;overflow:auto"><div style="width:4000px;height:4000px">page</div></div>
    </body></html>`);
    const scrollOf = () => page.locator('#center').evaluate((box) => ({ left: box.scrollLeft, top: box.scrollTop }));

    await test.step('shift with only deltaY scrolls a horizontal box sideways', async () => {
      expect(await page.evaluate(wheelScript({ selector: '#center > div', deltaX: 0, deltaY: 250, shiftKey: true }))).toBe('ok');
      await expect.poll(scrollOf).toEqual({ left: 250, top: 0 });
    });

    await test.step('an explicit deltaX scrolls a horizontal box', async () => {
      expect(await page.evaluate(wheelScript({ selector: '#center > div', deltaX: 100, deltaY: 0, shiftKey: false }))).toBe('ok');
      await expect.poll(scrollOf).toEqual({ left: 350, top: 0 });
    });

    await test.step('with no selector, the box under the page\'s center scrolls', async () => {
      expect(await page.evaluate(wheelScript({ deltaX: 0, deltaY: 200, shiftKey: false }))).toBe('ok');
      await expect.poll(scrollOf).toEqual({ left: 350, top: 200 });
    });

    await test.step('a selector that is not one says invalid', async () => {
      expect(await page.evaluate(wheelScript({ selector: '[[', deltaX: 0, deltaY: 10, shiftKey: false }))).toBe('invalid');
    });
  });

  test('a board that grows tall and shrinks again moves its tab to the side and back, and rescues focus when the side tab hides (#1508 B7)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 700 });
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas', insets: { top: 38, bottom: 52 } })).ok).toBe(true);
    const board = page.locator('section.board').first();
    const header = board.locator('.board-header');
    const sideTab = board.locator('.board-side-tab');
    const playInTab = (tab: Locator) => tab.locator('.board-play');
    const focusedInside = (selector: string) => page.evaluate((scope) => document.activeElement?.closest(scope) !== null && document.activeElement?.closest(scope) !== undefined, selector);

    await expect(board).toHaveAttribute('data-tab', 'top');
    // A view that reaches right of the board, so the side tab shows once the tab moves there.
    await callViewer(page, 'setView', [{ x: 40, y: 38, zoom: 1 }]);

    await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 4000 });

    await test.step('tall: the tab is on the side, shown', async () => {
      await expect(board).toHaveAttribute('data-tab', 'side');
      await expect(sideTab).toHaveAttribute('data-hidden', 'false');
      await expect(sideTab.locator('.board-actions')).toHaveCount(1);
      await expect(header.locator('.board-actions')).toHaveCount(0);
    });

    await test.step('hidden by zooming in, focus leaves the side tab for the canvas', async () => {
      await playInTab(sideTab).focus();
      await expect.poll(() => focusedInside('.board-side-tab')).toBe(true);
      await callViewer(page, 'setView', [{ x: -100, y: 0, zoom: 2.5 }]);
      await expect(sideTab).toHaveAttribute('data-hidden', 'true');
      await expect.poll(() => focusedInside('.board-side-tab')).toBe(false);
      await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? '')).toBe('canvas');
    });

    await test.step('shrunk wider than tall again, the tab is back in the header', async () => {
      await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 300, kngOwnChange: true });
      await expect(board).toHaveAttribute('data-tab', 'top');
      await expect(header.locator('.board-actions')).toHaveCount(1);
      await expect(sideTab.locator('.board-actions')).toHaveCount(0);
    });
  });

  // Moving a node drops its focus. holdHeaderInView focuses the moved button again only after the
  // side tab's visibility is settled, and its hide rescue looks only inside the side tab, so a
  // tab that just moved back to the header keeps its focus.
  test('a focused Copy or Play keeps its focus when the tab moves between the header and the side (#1508 B7)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 700 });
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas', insets: { top: 38, bottom: 52 } })).ok).toBe(true);
    const board = page.locator('section.board').first();
    const activeIsPlayWithin = (scope: string) => page.evaluate((selector) => {
      const active = document.activeElement;
      return active !== null && active.classList.contains('board-action') && active.closest(selector) !== null;
    }, scope);

    await callViewer(page, 'setView', [{ x: 40, y: 38, zoom: 1 }]);
    await board.locator('.board-header .board-play').focus();
    await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 4000 });
    await expect(board).toHaveAttribute('data-tab', 'side');
    await expect.poll(() => activeIsPlayWithin('.board-side-tab')).toBe(true);

    await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 300, kngOwnChange: true });
    await expect(board).toHaveAttribute('data-tab', 'top');
    await expect.poll(() => activeIsPlayWithin('.board-header')).toBe(true);
  });

  test('a board wider than it is tall but taller than the view keeps its top tab, and lets it scroll away (#1508 B7)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 800, height: 500 });
    const wideManifest = JSON.stringify({ boards: [{ file: 'board-one.html', title: 'Checkout', width: 1280 }] });
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: wideManifest }));
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas', insets: { top: 38, bottom: 52 } })).ok).toBe(true);
    await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 1100 });
    const header = page.locator('.board-header');
    await expect(header.locator('.board-actions')).toHaveCount(1);
    await callViewer(page, 'setView', [{ x: 0, y: -600, zoom: 1 }]);
    await expect.poll(async () => {
      const box = await header.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    }).toBeLessThan(0);
  });

  test('a lit tool marks a board that is playing, and turning it off hands the page its input (#1489)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 600, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    const board = page.locator('section.board').first();
    const shield = board.locator('.board-shield');
    const frame = await board.locator('.board-frame').boundingBox();
    if (!frame) throw new Error('no board');
    const spot = { x: frame.x + frame.width / 2, y: frame.y + 60 };

    await callViewer(page, 'setTool', ['none']);
    await callViewer(page, 'setLive', [0]);
    await expect(board).toHaveAttribute('data-live', 'true');
    await expect(shield).toBeHidden();
    await takeEvents(page);

    await test.step('with Select lit the shield is back, and a drag boxes the playing page where it is', async () => {
      await callViewer(page, 'setTool', ['select']);
      await expect(shield).toBeVisible();
      await page.mouse.move(spot.x, spot.y);
      await page.mouse.down();
      await page.mouse.move(spot.x + 60, spot.y + 40, { steps: 6 });
      await page.mouse.up();
      await expect.poll(async () => (await takeEvents(page)).map((event) => event.type)).toContain('box');
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('turning the tool off hides the shield again, and the board still plays', async () => {
      await callViewer(page, 'setTool', ['none']);
      await expect(shield).toBeHidden();
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('Escape still stills it', async () => {
      await page.locator('#canvas').focus();
      await page.keyboard.press('Escape');
      await expect(board).toHaveAttribute('data-live', 'false');
    });
  });

  test('with Draw lit a playing board wears its shield, a press draws on the canvas, and a click on the shield leaves it playing (#1489)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 600, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    const board = page.locator('section.board').first();
    const shield = board.locator('.board-shield');
    const frame = await board.locator('.board-frame').boundingBox();
    if (!frame) throw new Error('no board');
    const spot = { x: frame.x + frame.width / 2, y: frame.y + 60 };

    await callViewer(page, 'setTool', ['none']);
    await callViewer(page, 'setLive', [0]);
    await expect(board).toHaveAttribute('data-live', 'true');
    await expect(shield).toBeHidden();

    await test.step('no tool lit: a click on the playing board leaves it playing', async () => {
      await page.mouse.click(spot.x, spot.y);
      // The canvas's pointerdown runs inside the click, so a leave would already show.
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('Draw lit: the shield is back, and a drag across it is a stroke, not a press on the page', async () => {
      await callViewer(page, 'setTool', ['draw']);
      await expect(shield).toBeVisible();
      await takeEvents(page);
      await page.mouse.move(spot.x, spot.y);
      await page.mouse.down();
      await page.mouse.move(spot.x + 60, spot.y + 40, { steps: 6 });
      await page.mouse.up();
      await expect.poll(async () => (await takeEvents(page)).map((event) => event.type)).toContain('stroke');
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('a single click on the shield leaves the board playing', async () => {
      await page.mouse.click(spot.x, spot.y);
      await expect(board).toHaveAttribute('data-live', 'true');
    });
  });

  test('the app\'s muted and border colors reach the viewer document, and a value that is not a color does not (#1489)', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    const rootValue = (property: string) => page.evaluate((name) => document.documentElement.style.getPropertyValue(name), property);
    await callViewer(page, 'setTheme', ['dark', { background: 'rgb(10, 11, 12)', dot: 'rgb(20, 21, 22)', muted: 'rgb(110, 120, 130)', border: 'rgb(40, 50, 60)' }]);
    await expect.poll(() => rootValue('--viewer-muted')).toBe('rgb(110, 120, 130)');
    expect(await rootValue('--viewer-border')).toBe('rgb(40, 50, 60)');
    await callViewer(page, 'setTheme', ['dark', { muted: 'not a color', border: 'rgb(1, 2, 3)' }]);
    await expect.poll(() => rootValue('--viewer-border')).toBe('rgb(1, 2, 3)');
    expect(await rootValue('--viewer-muted')).toBe('rgb(110, 120, 130)');

    await test.step('the accent in the page\'s address is there from its first paint (#1526)', async () => {
      await gotoViewer(page, `?a=${TOKEN}&accent=${encodeURIComponent('rgb(4, 5, 6)')}`);
      await expect.poll(() => rootValue('--viewer-working')).toBe('rgb(4, 5, 6)');
    });
  });

  test('the canvas\'s dots take the accent while the Designer works, pan with the canvas, and rest once it stops (#1526)', async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    await callViewer(page, 'setTheme', ['dark', { accent: 'rgb(1, 2, 3)' }]);
    const dots = page.locator('#designer-dots');
    const look = () => dots.evaluate((element) => ({
      opacity: Number(getComputedStyle(element).opacity),
      moving: element.getAnimations({ subtree: true }).map((animation) => animation.constructor.name),
    }));
    expect(await look()).toEqual({ opacity: 0, moving: [] });

    // The first word after a load is what the page was reloaded into, not news.
    await callViewer(page, 'setDesignerWorking', [true, false]);
    expect(await look()).toEqual({ opacity: 1, moving: ['CSSAnimation'] });
    expect(await dots.evaluate((element) => getComputedStyle(element, '::before').backgroundImage)).toContain('0.0039');
    // In step with the app's edge, which is another page: both breathe from whole breaths on the wall clock.
    const offBeat = await dots.evaluate((element, breathMs) => {
      const startTime = element.getAnimations({ subtree: true }).find((animation) => animation instanceof CSSAnimation)?.startTime;
      if (typeof startTime !== 'number') return Number.POSITIVE_INFINITY;
      const past = (performance.timeOrigin + startTime) % breathMs;
      return Math.min(past, breathMs - past);
    }, DESIGNER_BREATH_MS);
    expect(offBeat).toBeLessThan(5);

    // Until its boards are seen, a canvas holds its dots still.
    await expect(page.locator('#layer')).toHaveCSS('opacity', '1');
    const places = () => page.evaluate(() => ({
      gray: getComputedStyle(document.getElementById('canvas') as HTMLElement).backgroundPosition,
      accent: getComputedStyle(document.getElementById('designer-dots') as HTMLElement, '::before').backgroundPosition,
    }));
    const before = await places();
    await callViewer(page, 'zoomBy', [1.3]);
    await callViewer(page, 'setView', [{ x: -37, y: -53, zoom: 1.3 }]);
    await expect.poll(async () => (await places()).gray).not.toBe(before.gray);
    const after = await places();
    expect(after.accent).toBe(after.gray);

    // The breath runs on under the fade out, or the fade would jump. Read in the page, inside the 500ms.
    const goingOut = await page.evaluate(async () => {
      const viewer = (window as unknown as { __kngViewer: { setDesignerWorking: (working: boolean, motionOff: boolean) => void } }).__kngViewer;
      viewer.setDesignerWorking(false, false);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const animations = document.getElementById('designer-dots')?.getAnimations({ subtree: true }) ?? [];
      return animations.map((animation) => animation.constructor.name).sort();
    });
    expect(goingOut).toEqual(['CSSAnimation', 'CSSTransition']);
    await expect.poll(look).toEqual({ opacity: 0, moving: [] });

    await test.step('a turn that starts again inside the fade out keeps its breath', async () => {
      await callViewer(page, 'setDesignerWorking', [true, false]);
      await expect.poll(look).toEqual({ opacity: 1, moving: ['CSSAnimation'] });
      await page.evaluate(async (fadeOutMs) => {
        const viewer = (window as unknown as { __kngViewer: { setDesignerWorking: (working: boolean, motionOff: boolean) => void } }).__kngViewer;
        viewer.setDesignerWorking(false, false);
        viewer.setDesignerWorking(true, false);
        // Nothing to poll for, since the fade's timer must not fire. A longer timer set after it fires after it.
        await new Promise((resolve) => setTimeout(resolve, fadeOutMs + 100));
      }, DESIGNER_FADE_OUT_MS);
      expect(await look()).toEqual({ opacity: 1, moving: ['CSSAnimation'] });
    });

    // The web build's reduced motion, which the page hears from its own stylesheet.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await callViewer(page, 'setDesignerWorking', [true, false]);
    await expect(dots).toHaveAttribute('data-breathes', '');
    expect(await look()).toEqual({ opacity: 1, moving: [] });
    await callViewer(page, 'setDesignerWorking', [false, false]);
    expect(await look()).toEqual({ opacity: 0, moving: [] });
    await page.emulateMedia({ reducedMotion: null });
    // The app's Animations off, which it sends with each word.
    await callViewer(page, 'setDesignerWorking', [true, true]);
    expect(await look()).toEqual({ opacity: 1, moving: [] });
    await callViewer(page, 'setDesignerWorking', [false, true]);
    expect(await look()).toEqual({ opacity: 0, moving: [] });
  });

  test('an Escape sent by the live board leaves live, and one from a still board does nothing', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    const firstBoard = await boardFrame(page, 0);
    const secondBoard = await boardFrame(page, 1);
    await callViewer(page, 'setTool', ['none']);
    await takeEvents(page);

    await callViewer(page, 'setLive', [0]);
    expect(await takeEvents(page)).toContainEqual({ type: 'live', board: 0 });

    // The still board's message arrives first; the live board's later one proves it was read.
    await postFromFrame(secondBoard, { kngGesture: { kind: 'escape' } });
    await postFromFrame(firstBoard, { kngGesture: { kind: 'escape' } });
    await expect.poll(() => takeEvents(page)).toEqual([{ type: 'live', board: null }]);
  });

  test('Escape undoes one thing: a drag, then the lit tool, which the view turns off, then the live board (#1539)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 600, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    const board = page.locator('section.board').first();
    const liveFrame = await boardFrame(page, 0);
    const box = await board.locator('.board-frame').boundingBox();
    if (!box) throw new Error('no board');
    const spot = { x: box.x + box.width / 2, y: box.y + 60 };
    const ESCAPE_EVENTS = ['escape', 'live', 'viewKey', 'stroke', 'box', 'pick'];
    const seen: ViewerEvent[] = [];
    /** What Escape and the drags said since the last look. An Enter's own event closes the list, so nothing is still on its way. */
    const said = async () => {
      seen.length = 0;
      await page.keyboard.press('Control+Enter');
      await expect.poll(async () => {
        seen.push(...await takeEvents(page));
        return seen.some((event) => event.type === 'send');
      }).toBe(true);
      return seen.filter((event) => ESCAPE_EVENTS.includes(event.type)).map((event) => event.type);
    };
    await callViewer(page, 'setTool', ['none']);
    await callViewer(page, 'setLive', [0]);
    await page.locator('#canvas').focus();
    await said();

    for (const tool of ['draw', 'select']) {
      await test.step(`with ${tool} lit, Escape on the canvas or in the live page asks the view and leaves the board live`, async () => {
        await callViewer(page, 'setTool', [tool]);
        await page.keyboard.press('Escape');
        expect(await said()).toEqual(['escape']);
        expect(seen.filter((event) => event.type === 'escape')).toStrictEqual([{ type: 'escape' }]);
        // The board's own is marked, since its page can forge one.
        await postFromFrame(liveFrame, { kngGesture: { kind: 'escape' } });
        const fromBoard: ViewerEvent[] = [];
        await expect.poll(async () => {
          fromBoard.push(...(await takeEvents(page)).filter((event) => event.type === 'escape'));
          return fromBoard;
        }).toStrictEqual([{ type: 'escape', fromBoard: true }]);
        await expect(board).toHaveAttribute('data-live', 'true');
      });

      await test.step(`Escape in the middle of a ${tool} drag drops it, and the next drag marks`, async () => {
        await page.mouse.move(spot.x, spot.y);
        await page.mouse.down();
        await page.mouse.move(spot.x + 60, spot.y + 40, { steps: 6 });
        const drawn = board.locator(tool === 'draw' ? '.mark-stroke' : '.mark-box-drag');
        await expect(drawn).toHaveCount(1);
        await page.keyboard.press('Escape');
        await expect(drawn).toHaveCount(0);
        // The rest of the same drag draws nothing.
        await page.mouse.move(spot.x + 90, spot.y + 60, { steps: 4 });
        await expect(drawn).toHaveCount(0);
        await page.mouse.up();
        expect(await said()).toEqual([]);
        await expect(page.locator('#canvas')).toHaveAttribute('data-tool', tool);

        await page.mouse.move(spot.x, spot.y);
        await page.mouse.down();
        await page.mouse.move(spot.x + 60, spot.y + 40, { steps: 6 });
        await page.mouse.up();
        expect(await said()).toEqual([tool === 'draw' ? 'stroke' : 'box']);
        await callViewer(page, 'setMarks', [[]]);
      });
    }

    await test.step('held down it is one press, on the canvas and with the tool off in between', async () => {
      await page.keyboard.down('Escape');
      await callViewer(page, 'setTool', ['none']);
      await page.keyboard.down('Escape');
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      expect(await said()).toEqual(['escape']);
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('the Timeline takes it before a live board', async () => {
      await callViewer(page, 'setViewOnly', [true]);
      await page.keyboard.press('Escape');
      await callViewer(page, 'setViewOnly', [false]);
      expect(await said()).toEqual(['viewKey']);
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('no tool lit: it stills the board, and the next one is the view\'s', async () => {
      await page.keyboard.press('Escape');
      await expect(board).toHaveAttribute('data-live', 'false');
      await page.keyboard.press('Escape');
      expect(await said()).toEqual(['live', 'escape']);
    });

    await test.step('stilled from inside its page, the board hands the keyboard back, so the next Escape is heard', async () => {
      await callViewer(page, 'setLive', [0]);
      await page.mouse.click(spot.x, spot.y);
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');
      await postFromFrame(liveFrame, { kngGesture: { kind: 'escape' } });
      await expect(board).toHaveAttribute('data-live', 'false');
      await said();
      await page.keyboard.press('Escape');
      expect(await said()).toEqual(['escape']);
    });

    await test.step('a canvas that takes no marks has no lit tool, so it stills the board at once', async () => {
      await callViewer(page, 'setTool', ['draw']);
      await callViewer(page, 'setMarking', [false]);
      await callViewer(page, 'setLive', [0]);
      await page.locator('#canvas').focus();
      await page.keyboard.press('Escape');
      await expect(board).toHaveAttribute('data-live', 'false');
    });
  });

  test('the mouse back button on the canvas, or sent by the live board, asks to go back', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    const firstBoard = await boardFrame(page, 0);
    const secondBoard = await boardFrame(page, 1);
    // Without the canvas's own `view`, which settles on its own time.
    const gestures = async () => (await takeEvents(page)).filter((event) => event.type !== 'view');
    await takeEvents(page);

    await test.step('the back button over the canvas goes back; the right button does not', async () => {
      await page.evaluate((button) => {
        const target = document.querySelector('section.board') ?? document.body;
        target.dispatchEvent(new MouseEvent('mouseup', { button: 2, bubbles: true }));
        target.dispatchEvent(new MouseEvent('mouseup', { button, bubbles: true }));
      }, MOUSE_BACK_BUTTON);
      await expect.poll(gestures).toEqual([{ type: 'back' }]);
    });

    await test.step('only the live board\'s back gesture counts', async () => {
      await callViewer(page, 'setLive', [0]);
      expect(await takeEvents(page)).toContainEqual({ type: 'live', board: 0 });
      // The still board's message arrives first; the live board's later one proves it was read.
      await postFromFrame(secondBoard, { kngGesture: { kind: 'back' } });
      await postFromFrame(firstBoard, { kngGesture: { kind: 'back' } });
      await expect.poll(gestures).toEqual([{ type: 'back' }]);
    });
  });

  test('Enter and Ctrl+Enter on the canvas ask to send, and Shift or a held key does not', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    await takeEvents(page);
    await page.locator('#canvas').focus();
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Control+Shift+Enter');
    // A second down with no up between is the key repeating.
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.keyboard.press('Control+Enter');
    const sends = async () => (await takeEvents(page)).filter((event) => event.type === 'send');
    await expect.poll(sends).toEqual([{ type: 'send' }, { type: 'send' }]);
  });

  test('view only: a click and the keys go to the app, a drag pans, and nothing is marked', async ({ page }) => {
    test.setTimeout(30_000);
    // Shorter than the two boards at 100%, so there is somewhere to drag to.
    await page.setViewportSize({ width: 600, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    await callViewer(page, 'setViewOnly', [true]);
    await takeEvents(page);
    const seen: ViewerEvent[] = [];
    const settled = async () => {
      seen.push(...(await takeEvents(page)).filter((event) => event.type !== 'view' && event.type !== 'moving'));
      return seen;
    };
    const board = await page.locator('section.board').first().boundingBox();
    if (!board) throw new Error('no board');
    const spot = { x: board.x + board.width / 2, y: board.y + board.height / 2 };

    await test.step('a drag moves the canvas and is no click', async () => {
      const before = await currentView(page);
      await page.mouse.move(spot.x, spot.y);
      await page.mouse.down();
      await page.mouse.move(spot.x, spot.y - 60, { steps: 4 });
      await page.mouse.up();
      await expect.poll(async () => (await currentView(page)).y).toBeLessThan(before.y);
    });
    await test.step('a click says only that, once no second click made it a double one', async () => {
      await page.mouse.click(spot.x, spot.y);
      await expect.poll(settled).toEqual([{ type: 'viewClick' }]);
    });
    await test.step('the keys reach the app, and Enter sends nothing', async () => {
      seen.length = 0;
      for (const key of ['ArrowLeft', 'ArrowRight', 'Enter', 'Escape']) await page.keyboard.press(key);
      await expect.poll(settled).toEqual(['left', 'right', 'enter', 'escape'].map((key) => ({ type: 'viewKey', key })));
    });
  });

  test('Draw, Select and neither: what a press on the canvas does with each tool', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 600, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    await takeEvents(page);
    const seen: ViewerEvent[] = [];
    const marked = async () => {
      seen.push(...(await takeEvents(page)).filter((event) => event.type === 'stroke' || event.type === 'pick' || event.type === 'pickMissed' || event.type === 'pickWithdrawn' || event.type === 'box'));
      return seen;
    };
    const canvas = page.locator('#canvas');
    const frame = await page.locator('section.board').first().locator('.board-frame').boundingBox();
    if (!frame) throw new Error('no board');
    const spot = { x: frame.x + frame.width / 2, y: frame.y + 60 };
    // A second spot far enough from the first that two clicks never make a double click.
    const otherSpot = { x: spot.x + 80, y: spot.y };
    const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 6 });
      await page.mouse.up();
    };

    await test.step('Draw is on at first: a drag from off every board draws on the board it crosses', async () => {
      await expect(canvas).toHaveAttribute('data-tool', 'draw');
      const before = await currentView(page);
      await drag({ x: frame.x - 40, y: spot.y }, { x: frame.x + 60, y: spot.y });
      await expect.poll(async () => (await marked()).map((event) => event.type)).toEqual(['stroke']);
      const stroke = seen[0];
      if (stroke.type !== 'stroke') throw new Error('not a stroke');
      expect(stroke.board).toBe(0);
      // It starts off the board's left edge, in that board's pixels.
      expect(stroke.points[0].x).toBeLessThan(0);
      expect(await currentView(page)).toEqual(before);
    });

    await test.step('Select: a click picks one element, a drag boxes what it holds and moves nothing', async () => {
      seen.length = 0;
      // Clicked in Draw first: Draw picks nothing, so the one pick that arrives is Select's.
      await page.mouse.click(spot.x, spot.y);
      await callViewer(page, 'setTool', ['select']);
      await expect(canvas).toHaveAttribute('data-tool', 'select');
      await page.mouse.click(otherSpot.x, otherSpot.y);
      await expect.poll(marked).toEqual([expect.objectContaining({ type: 'pick', board: 0 })]);
      const before = await currentView(page);
      // A slanted drag, since a box with no width or no height picks nothing.
      await drag(spot, { x: spot.x + 60, y: spot.y + 40 });
      await expect.poll(async () => (await marked()).map((event) => event.type)).toEqual(['pick', 'box']);
      const boxed = seen[1];
      if (boxed.type !== 'box') throw new Error('not a box');
      expect(boxed.board).toBe(0);
      expect(boxed.boardTitle).toBe('Board one');
      expect(boxed.rect.width).toBeGreaterThan(0);
      expect(boxed.rect.height).toBeGreaterThan(0);
      // The drag only boxes: the canvas stays where it was.
      expect(await currentView(page)).toEqual(before);
      // A click off every board picks nothing, and says so, so the app can drop the waiting mark.
      const offBoard = await page.locator('section.board').first().locator('.board-frame').boundingBox();
      if (!offBoard) throw new Error('no board');
      await page.mouse.click(offBoard.x - 40, offBoard.y + 60);
      await expect.poll(async () => (await marked()).map((event) => event.type)).toEqual(['pick', 'box', 'pickMissed']);
    });

    await test.step('Select: a click picks at once, and a double click takes its pick back as the board goes live', async () => {
      seen.length = 0;
      // Sent on the click itself: no wait for the double-click window to pass.
      await page.mouse.click(spot.x, spot.y);
      expect((await marked()).map((event) => event.type)).toEqual(['pick']);
      seen.length = 0;
      await page.mouse.click(otherSpot.x, otherSpot.y, { clickCount: 2, delay: 20 });
      await expect.poll(async () => (await marked()).map((event) => event.type)).toEqual(['pick', 'pickWithdrawn']);
      const [picked, withdrawn] = seen;
      if (picked.type !== 'pick' || withdrawn.type !== 'pickWithdrawn') throw new Error('not a pick and its withdrawal');
      expect(withdrawn.pickId).toBe(picked.pickId);
      await expect(page.locator('section.board[data-live="true"]')).toHaveCount(1);
      await callViewer(page, 'setLive', [null]);
    });

    await test.step('neither: a drag moves the canvas and a click does nothing', async () => {
      seen.length = 0;
      await callViewer(page, 'setTool', ['none']);
      await expect(canvas).toHaveAttribute('data-tool', 'none');
      const before = await currentView(page);
      // Up, since the view starts at the top of the boards and cannot go further down.
      await drag(spot, { x: spot.x, y: spot.y - 40 });
      await expect.poll(async () => (await currentView(page)).y).toBeLessThan(before.y);
      await page.mouse.click(spot.x, spot.y);
      await callViewer(page, 'setTool', ['select']);
      await page.mouse.click(otherSpot.x, otherSpot.y);
      await expect.poll(marked).toEqual([expect.objectContaining({ type: 'pick' })]);
    });
  });

  test('a version change keeps the one before on screen until the next one has loaded', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => isArtifactHost(url) && url.pathname.includes('/v2/') && url.pathname.endsWith('.html'), async (route) => {
      await held;
      await route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: BOARD_HTML });
    });
    const leaving = page.locator('section.board[data-leaving]');
    const arriving = page.locator('section.board:not([data-leaving])');
    // Boards shorter than the height a board waits at.
    for (const index of [0, 1]) await postFromFrame(await boardFrame(page, index), { kngBoardHeight: 120 });
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
    const before = await currentView(page);
    expect(before.fit).toBeTruthy();
    // Read in the same turn as the show: the viewer holds the version before for 1.5 s at most.
    const during = await page.evaluate(async (view) => {
      const viewer = (window as unknown as { __kngViewer: { show(request: unknown): Promise<unknown>; getView(): unknown } }).__kngViewer;
      await viewer.show({ version: 2, kind: 'canvas', view });
      const opacities = (selector: string) => [...document.querySelectorAll(selector)].map((board) => getComputedStyle(board).opacity);
      return { leaving: opacities('section.board[data-leaving]'), arriving: opacities('section.board:not([data-leaving])'), view: viewer.getView() };
    }, before);
    // The next one waits at a height nobody measured yet, on white. Shown, it stuck out below a
    // shorter board, and a fit that counted it zoomed the canvas out and back.
    expect(during).toEqual({ leaving: ['1', '1'], arriving: ['0', '0'], view: before });
    release();
    await expect(leaving).toHaveCount(0);
    await expect(page.locator('section.board')).toHaveCount(2);
    for (const board of await arriving.all()) await expect(board).toHaveCSS('opacity', '1');
    // Drawn now, so the fit takes their size.
    await expect.poll(() => currentView(page)).not.toEqual(before);

    // A kept view that reaches past the boards waits for them to grow into it. A board that grows
    // while the version before still shows must not move it there early.
    const far = { x: 0, y: -1500, zoom: 1 };
    const grown = await page.evaluate(async (view) => {
      const viewer = (window as unknown as { __kngViewer: { show(request: unknown): Promise<unknown>; getView(): unknown } }).__kngViewer;
      await viewer.show({ version: 3, kind: 'canvas', view });
      const atShow = viewer.getView();
      const source = document.querySelector<HTMLIFrameElement>('section.board:not([data-leaving]) iframe')?.contentWindow;
      window.dispatchEvent(new MessageEvent('message', { data: { kngBoardHeight: 3000 }, source }));
      return { atShow, afterReport: viewer.getView() };
    }, far);
    expect(grown.afterReport).toEqual(grown.atShow);
    await expect.poll(async () => (await currentView(page)).y).toBe(far.y);
  });

  test('a version change keeps the boards it did not change, and loads the rest (#1527)', async ({ page }) => {
    test.setTimeout(60_000);
    const redrawn = { ...KEPT_PAGES, 'board-two.html': boardPage('two, redrawn') };
    const relinked = { ...redrawn, 'kit/styles.css': 'p{margin:1px}' };
    const loaded = await openKeepingViewer(page, {
      1: { boards: [KEPT_ONE, KEPT_TWO], files: KEPT_PAGES, digest: true },
      2: { boards: [KEPT_ONE, KEPT_TWO], files: redrawn, digest: true },
      3: { boards: [KEPT_TWO, KEPT_ONE], files: redrawn, digest: true },
      4: { boards: [KEPT_TWO, KEPT_ONE], files: redrawn, digest: true },
      5: { boards: [KEPT_TWO, KEPT_ONE], files: relinked, digest: true },
      6: { boards: [KEPT_TWO, KEPT_ONE], files: relinked, digest: false },
    });
    const step = (version: number, labels?: Record<string, string>): Promise<string[]> => showSettled(page, loaded, version, labels);
    /** Mark every board's page, so a page that loaded again is one without its mark. */
    const markPages = async (): Promise<void> => {
      for (const frame of page.frames().filter((candidate) => candidate.url().endsWith('.html') && candidate.url().includes('/a/'))) {
        await frame.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
      }
    };
    /** Each board on screen in the page's order: its title, and whether its page is one that was marked. */
    const boardsShown = async (): Promise<Array<{ title: string | null; kept: boolean }>> => {
      const shown: Array<{ title: string | null; kept: boolean }> = [];
      for (const board of await page.locator('section.board').all()) {
        const frame = await (await board.locator('iframe').elementHandle())?.contentFrame();
        const kept = frame ? await frame.evaluate(() => (window as unknown as { kept?: boolean }).kept === true) : false;
        shown.push({ title: await board.locator('.board-title').textContent(), kept });
      }
      return shown;
    };

    await test.step('only the board whose page changed loads', async () => {
      expect(await step(1)).toEqual(['v1/board-one.html', 'v1/board-two.html']);
      await markPages();
      expect(await step(2)).toEqual(['v2/board-two.html']);
      expect(await boardsShown()).toEqual([{ title: 'Board one', kept: true }, { title: 'Board two', kept: false }]);
    });

    await test.step('boards that changed places keep their pages, in the new order on the canvas and in the page', async () => {
      await markPages();
      loaded.length = 0;
      const stillLeaving = await page.evaluate(async () => {
        const viewerWindow = window as unknown as ViewerPageWindow;
        await viewerWindow.__kngViewer.show({ version: 3, kind: 'canvas' });
        // Read what the show itself queued. The boards have not moved yet.
        await viewerWindow.__kngViewer.next();
        return document.querySelectorAll('section.board[data-leaving]').length;
      });
      expect(stillLeaving).toBe(2);
      // Nothing loads, so no height report follows. The view is said once more as the boards move,
      // which is when the renderer reads again where its marks are.
      await expect.poll(async () => (await takeEvents(page)).map((event) => event.type)).toContain('view');
      await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
      expect(loaded).toEqual([]);
      expect(await boardsShown()).toEqual([{ title: 'Board two', kept: true }, { title: 'Board one', kept: true }]);
      const tops = await page.locator('section.board').evaluateAll((boards) => boards.map((board) => Number.parseFloat((board as HTMLElement).style.top)));
      expect(tops[0]).toBeLessThan(tops[1]);
      // Play still acts on the board it sits on, at its new place.
      await page.locator('section.board').nth(1).locator('.board-play').click();
      await expect(page.locator('section.board').nth(1)).toHaveAttribute('data-live', 'true');
      await expect(page.locator('section.board').nth(0)).toHaveAttribute('data-live', 'false');
    });

    await test.step('a board that was played loads again, so nothing done in it carries over', async () => {
      await page.locator('section.board').nth(1).locator('.board-play').click();
      await expect(page.locator('section.board').nth(1)).toHaveAttribute('data-live', 'false');
      expect(await step(4)).toEqual(['v4/board-one.html']);
      expect(await boardsShown()).toEqual([{ title: 'Board two', kept: true }, { title: 'Board one', kept: false }]);
    });

    await test.step('a changed file the boards link, or a version with no digest, loads every board', async () => {
      await markPages();
      expect(await step(5)).toEqual(['v5/board-one.html', 'v5/board-two.html']);
      await markPages();
      expect(await step(6)).toEqual(['v6/board-one.html', 'v6/board-two.html']);
      // The version on screen has no digest now, so nothing is known to be the same.
      await markPages();
      expect(await step(5)).toEqual(['v5/board-one.html', 'v5/board-two.html']);
      expect(await boardsShown()).toEqual([{ title: 'Board two', kept: false }, { title: 'Board one', kept: false }]);
    });

    // Last, since the labels stay with the page. A board draws its own once, so new ones need a new board.
    await test.step('a changed label set loads every board of an unchanged version', async () => {
      expect(await step(5)).toEqual([]);
      await markPages();
      const labels = { play: 'Abspielen', fit: 'Einpassen', fitTip: 'Auf dieses Board zoomen', leaveTip: 'Board verlassen' };
      expect(await step(5, labels)).toEqual(['v5/board-one.html', 'v5/board-two.html']);
      expect(await boardsShown()).toEqual([{ title: 'Board two', kept: false }, { title: 'Board one', kept: false }]);
      await expect(page.locator('section.board .board-play')).toHaveText(['Abspielen', 'Abspielen']);
      // Every label the app translates has to be taken, or it stays in English.
      await expect(page.locator('section.board .board-fit')).toHaveText(['Einpassen', 'Einpassen']);
      const first = page.locator('section.board').first();
      await expect(first.locator('.board-fit')).toHaveAccessibleDescription(labels.fitTip);
      await first.locator('.board-play').click();
      await expect(first.locator('.board-play')).toHaveAccessibleDescription(labels.leaveTip);
    });
  });

  test('a digest that never answers does not hold a first show, and holds a version change only for its bound (#1527)', async ({ page }) => {
    test.setTimeout(30_000);
    // Paused below, so a first show that set any wait on the digest would never come back.
    await page.clock.install();
    const unchanged = { boards: [KEPT_ONE, KEPT_TWO], files: KEPT_PAGES, digest: true };
    const loaded = await openKeepingViewer(page, { 1: unchanged, 2: unchanged });
    const digestsAsked: string[] = [];
    await page.route((url) => isArtifactHost(url) && url.pathname.startsWith('/d/'), (route) => {
      digestsAsked.push(new URL(route.request().url()).pathname);
    });
    await page.clock.pauseAt(Date.now() + 60_000);

    await test.step('a first open mounts and draws its boards', async () => {
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await expect(page.locator('section.board')).toHaveCount(2);
      await page.clock.resume();
      await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
      expect([...loaded].sort()).toEqual(['v1/board-one.html', 'v1/board-two.html']);
    });

    await test.step('a version change waits for the digests a while, then loads every board', async () => {
      const startedAt = Date.now();
      expect(await showSettled(page, loaded, 2)).toEqual(['v2/board-one.html', 'v2/board-two.html']);
      // The bound is 500 ms. Only a floor is timed, which a slow runner cannot break.
      expect(Date.now() - startedAt).toBeGreaterThan(450);
      expect(digestsAsked).toEqual([`/d/${TOKEN}/v1`, `/d/${TOKEN}/v2`]);
    });
  });

  test('a version change over boards still loading or still showing keeps only what loaded, where it was drawn (#1527)', async ({ page }) => {
    test.setTimeout(60_000);
    const changed = { ...KEPT_PAGES, 'board-two.html': boardPage('two, redrawn') };
    const movedPages = { ...KEPT_PAGES, 'board-two.html': boardPage('two, moved') };
    const pageVersion = (text: string): ServedVersion => ({ boards: [], files: { 'index.html': boardPage(text) }, digest: true });
    const loaded = await openKeepingViewer(page, {
      1: { boards: [KEPT_ONE, KEPT_TWO], files: KEPT_PAGES, digest: true },
      2: { boards: [KEPT_ONE, KEPT_TWO], files: KEPT_PAGES, digest: true },
      3: { boards: [KEPT_ONE, KEPT_TWO], files: changed, digest: true },
      4: { boards: [KEPT_TWO, KEPT_ONE], files: movedPages, digest: true },
      5: { boards: [KEPT_ONE, KEPT_TWO], files: KEPT_PAGES, digest: true },
      6: { boards: [KEPT_ONE, KEPT_TWO], files: KEPT_PAGES, digest: true },
      7: pageVersion('seven'),
      8: pageVersion('eight'),
      9: pageVersion('nine'),
    });
    const holdPage = (file: string, answer: (route: Route) => Promise<void> = async () => {}) =>
      page.route((url) => isArtifactHost(url) && url.pathname === `/a/${TOKEN}/${file}`, answer);
    const boards = page.locator('section.board');
    const leaving = page.locator('section.board[data-leaving]');
    const expectAllSeen = async (): Promise<void> => {
      await expect(leaving).toHaveCount(0);
      await expect(page.locator('#layer')).toHaveJSProperty('style.opacity', '');
      for (const board of await boards.all()) await expect(board).toHaveCSS('opacity', '1');
    };
    const boardTop = (title: string): Promise<number> =>
      boards.filter({ hasText: title }).evaluate((board) => Number.parseFloat((board as HTMLElement).style.top));

    await test.step('a board that had not finished loading loads again, and the loaded one beside it stays', async () => {
      await holdPage('v1/board-two.html');
      await page.evaluate(async () => {
        const viewerWindow = window as unknown as ViewerPageWindow;
        await viewerWindow.__kngViewer.show({ version: 1, kind: 'canvas' });
        viewerWindow.savedFrames = [...document.querySelectorAll('section.board iframe')];
        // Added after the viewer's own listeners, so the viewer has heard this load and height too.
        const boardOne = viewerWindow.savedFrames[0] as HTMLIFrameElement;
        await Promise.all([
          new Promise((resolve) => boardOne.addEventListener('load', resolve, { once: true })),
          new Promise<void>((resolve) => window.addEventListener('message', (event) => {
            if (event.source === boardOne.contentWindow && typeof event.data?.kngBoardHeight === 'number') resolve();
          })),
        ]);
      });
      expect(await showSettled(page, loaded, 2)).toEqual(['v2/board-two.html']);
      expect(await framesAgainstSaved(page)).toEqual([{ title: 'Board one', same: true }, { title: 'Board two', same: false }]);
    });

    await test.step('back to the version on screen while the next one loads keeps its frames', async () => {
      await holdPage('v3/board-two.html');
      loaded.length = 0;
      // In one turn: the viewer holds the version before for 1.5 s at most.
      const during = await page.evaluate(async () => {
        const viewerWindow = window as unknown as ViewerPageWindow;
        viewerWindow.savedFrames = [...document.querySelectorAll('section.board iframe')];
        await viewerWindow.__kngViewer.show({ version: 3, kind: 'canvas' });
        const arriving = [...document.querySelectorAll('section.board:not([data-leaving]) iframe')].map((frame) => frame.getAttribute('title'));
        const held = document.querySelectorAll('section.board[data-leaving]').length;
        await viewerWindow.__kngViewer.show({ version: 2, kind: 'canvas' });
        return { arriving, held };
      });
      expect(during).toEqual({ arriving: ['Board two'], held: 2 });
      await expectAllSeen();
      expect(await framesAgainstSaved(page)).toEqual([{ title: 'Board one', same: true }, { title: 'Board two', same: true }]);
      expect(loaded).toEqual([]);
      expect(await boardTop('Board one')).toBeLessThan(await boardTop('Board two'));
    });

    // A page says its height when it changes and not again, so one said while it leaves is the only one.
    await test.step('a height said by a board of the version before is its height when a later show keeps it', async () => {
      await page.evaluate(async () => {
        const viewerWindow = window as unknown as ViewerPageWindow;
        viewerWindow.savedFrames = [...document.querySelectorAll('section.board iframe')];
        // In one turn, as above. Version 3 keeps Board one, so only Board two is of the version before alone.
        await viewerWindow.__kngViewer.show({ version: 3, kind: 'canvas' });
        const before = document.querySelector<HTMLIFrameElement>('section.board[data-leaving] iframe[title="Board two"]');
        if (!before) throw new Error('Board two of version 2 is not leaving');
        window.dispatchEvent(new MessageEvent('message', { data: { kngBoardHeight: 600, kngOwnChange: true }, source: before.contentWindow }));
        await viewerWindow.__kngViewer.show({ version: 2, kind: 'canvas' });
      });
      await expectAllSeen();
      expect(await framesAgainstSaved(page)).toEqual([{ title: 'Board one', same: true }, { title: 'Board two', same: true }]);
      await expect(page.locator('section.board iframe[title="Board two"]')).toHaveJSProperty('style.height', '600px');
    });

    await test.step('a kept board holds its place and marks until the next version is drawn, then copies as its new number', async () => {
      let release = () => {};
      const released = new Promise<void>((resolve) => { release = resolve; });
      await holdPage('v4/board-two.html', async (route) => {
        await released;
        await route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: movedPages['board-two.html'] });
      });
      const topBefore = await boardTop('Board one');
      await callViewer(page, 'setMarks', [[{ number: 1, board: 0, rects: [{ x: 10, y: 10, width: 80, height: 20 }] }]]);
      const during = await page.evaluate(async () => {
        const viewerWindow = window as unknown as ViewerPageWindow;
        await viewerWindow.__kngViewer.show({ version: 4, kind: 'canvas' });
        // The next version's marks, where its boards are: Board one is its second.
        viewerWindow.__kngViewer.setMarks([{ number: 2, board: 1, rects: [{ x: 10, y: 10, width: 80, height: 20 }] }]);
        const kept = [...document.querySelectorAll<HTMLElement>('section.board[data-leaving]')]
          .find((board) => board.querySelector('.board-title')?.textContent === 'Board one');
        return {
          top: Number.parseFloat(kept?.style.top ?? ''),
          title: kept?.querySelector('.board-title')?.textContent,
          marks: [...(kept?.querySelectorAll('.mark-badge') ?? [])].map((badge) => badge.textContent),
        };
      });
      expect(during).toEqual({ top: topBefore, title: 'Board one', marks: ['1'] });
      release();
      await expectAllSeen();
      await expect.poll(() => boardTop('Board one')).toBeGreaterThan(await boardTop('Board two'));
      await expect(boards.filter({ hasText: 'Board one' }).locator('.mark-badge')).toHaveText(['2']);

      await takeEvents(page);
      await boards.filter({ hasText: 'Board one' }).locator('.board-copy').click();
      const copies: ViewerEvent[] = [];
      await expect.poll(async () => {
        copies.push(...(await takeEvents(page)).filter((event) => event.type === 'copyBoard'));
        return copies;
      }).toEqual([{ type: 'copyBoard', board: 1 }]);
    });

    // A frame fires `load` for a refused page too, so a blank one would stay through every later version.
    await test.step('a board whose page the server could not give loads again', async () => {
      await holdPage('v5/board-two.html', (route) => route.fulfill({ status: 404, body: '' }));
      const refused = page.waitForResponse((response) => response.url().endsWith('/v5/board-two.html'));
      expect((await showVersion(page, { version: 5, kind: 'canvas' })).ok).toBe(true);
      expect((await refused).status()).toBe(404);
      await expect(leaving).toHaveCount(0);
      expect(await showSettled(page, loaded, 6)).toEqual(['v6/board-two.html']);
    });

    // A page version has no manifest to read, so the wait for digests is all that stands between
    // the two shows.
    await test.step('a show still waiting for its digests gives way to a newer one, and never mounts over it', async () => {
      expect((await showVersion(page, { version: 7, kind: 'page' })).ok).toBe(true);
      await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
      await expectAllSeen();
      await page.route((url) => isArtifactHost(url) && url.pathname === `/d/${TOKEN}/v8`, () => {});
      const results = await page.evaluate(async () => {
        const viewerWindow = window as unknown as ViewerPageWindow;
        const older = viewerWindow.__kngViewer.show({ version: 8, kind: 'page' });
        const newer = viewerWindow.__kngViewer.show({ version: 9, kind: 'page' });
        return { newer: await newer, older: await older };
      });
      expect(results).toMatchObject({ newer: { ok: true }, older: { ok: false } });
      await expectAllSeen();
      await expect(page.locator('section.board iframe')).toHaveAttribute('src', /\/v9\/index\.html$/);
    });
  });

  test('a new version on a canvas nobody moved stays put until its boards are drawn, then keeps the fit it opened in', async ({ page }) => {
    test.setTimeout(30_000);
    // Twelve boards: too tall to read whole, so a canvas opening on them would pick Fit width. This
    // one has opened already, and a version never picks a fit of its own once it has.
    const tallManifest = JSON.stringify({
      boards: Array.from({ length: 12 }, (_, index) => ({ file: `board-${index}.html`, title: `Board ${index}`, width: BOARD_WIDTH })),
    });
    await serveViewer(page, (version, route) => version === 2
      ? route.fulfill({ status: 200, contentType: 'application/json', body: tallManifest })
      : fulfillManifest(route));
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    for (const index of [0, 1]) await postFromFrame(await boardFrame(page, index), { kngBoardHeight: 120 });
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
    const before = await currentView(page);
    expect(before.fit).toBe('view');
    // The renderer sends no view with another version number.
    const during = await page.evaluate(async () => {
      const viewer = (window as unknown as { __kngViewer: { show(request: unknown): Promise<unknown>; getView(): unknown } }).__kngViewer;
      await viewer.show({ version: 2, kind: 'canvas' });
      return viewer.getView();
    });
    expect(during).toEqual(before);
    await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    // Fit view is still on, and fits the twelve boards: every one shows, so the zoom goes down.
    await expect.poll(async () => (await currentView(page)).zoom).toBeLessThan(before.zoom);
    expect((await currentView(page)).fit).toBe('view');
  });

  test('once a canvas has opened, a new version keeps where the user left it, on the board they were reading', async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const BOARD_TALL = 1400;
    const manifests: Record<number, string> = {
      // Board one is gone, so board two moves up the canvas. A board under it leaves room to scroll,
      // so the pan limit alone cannot put board two back where it was.
      5: JSON.stringify({ boards: [{ file: 'board-two.html', title: 'Board two', width: BOARD_WIDTH }, { file: 'board-three.html', title: 'Board three', width: BOARD_WIDTH }] }),
      // No board the canvas showed before: the place is kept in pixels.
      6: JSON.stringify({ boards: [{ file: 'board-new.html', title: 'New board', width: BOARD_WIDTH }, { file: 'board-also-new.html', title: 'Also new', width: BOARD_WIDTH }] }),
    };
    await serveViewer(page, (version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: manifests[version] ?? MANIFEST }));
    await gotoViewer(page, `?a=${TOKEN}`);
    const canvas = await page.locator('#canvas').boundingBox();
    if (!canvas) throw new Error('the canvas has no box');
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);

    /** The frames of one version's boards, which report their heights only when told: they start short. */
    const versionFrames = async (version: number): Promise<Frame[]> => {
      let found: Frame[] = [];
      await expect.poll(() => {
        found = page.frames().filter((frame) => frame.url().includes(`/v${version}/`));
        return found.length;
      }, { timeout: 5000 }).toBeGreaterThan(0);
      return found;
    };
    const growBoards = async (version: number) => {
      for (const frame of await versionFrames(version)) await postFromFrame(frame, { kngBoardHeight: BOARD_TALL });
    };
    /** Show the version and read the view in the same turn, before anything else runs. */
    const showNow = (version: number) => page.evaluate(async (shownVersion) => {
      const viewer = (window as unknown as { __kngViewer: { show(request: unknown): Promise<unknown>; getView(): unknown } }).__kngViewer;
      await viewer.show({ version: shownVersion, kind: 'canvas' });
      return viewer.getView() as ViewerViewState;
    }, version);
    const drawn = () => expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    /** Show the version, as the renderer does with no view, and grow its boards once they are drawn. */
    const showAndGrow = async (version: number) => {
      const during = await showNow(version);
      await drawn();
      await growBoards(version);
      return during;
    };
    const boardTwoTop = () => page.evaluate(() => {
      const board = [...document.querySelectorAll('section.board:not([data-leaving])')]
        .find((element) => element.querySelector('iframe')?.getAttribute('src')?.endsWith('board-two.html'));
      return board ? board.getBoundingClientRect().top : null;
    });

    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await growBoards(1);
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');

    await test.step('a pan, then a new version whose boards start short and grow: the view waits for them and comes back', async () => {
      // The canvas opened in Fit view, which shows every board and has nowhere to pan to.
      await callViewer(page, 'reset', [true]);
      for (let turn = 0; turn < 3; turn += 1) await page.mouse.wheel(0, 500);
      await expect.poll(async () => (await currentView(page)).y).toBeLessThan(-1000);
      const before = await currentView(page);
      expect(before.fit).toBeUndefined();
      // Inside show(), before v2 paints: the jump this pins happened here.
      expect(await showNow(2)).toEqual(before);
      await drawn();
      // The new boards are short, so the view is held up for now, and must come back once they grow.
      await growBoards(2);
      await expect.poll(() => currentView(page)).toEqual(before);
    });

    await test.step('a zoom, then a new version: the zoom and the place hold', async () => {
      await callViewer(page, 'zoomBy', [1.43]);
      await page.mouse.wheel(0, 300);
      await expect.poll(async () => (await currentView(page)).zoom).toBeCloseTo(1.43, 2);
      const before = await currentView(page);
      expect(await showAndGrow(3)).toEqual(before);
      await expect.poll(() => currentView(page)).toEqual(before);
    });

    await test.step('Fit width scrolled down, then a new version: still Fit width, at the same spot', async () => {
      await callViewer(page, 'fitWidth', [true]);
      await expect.poll(async () => (await currentView(page)).fit).toBe('width');
      const before = await currentView(page);
      expect(before.y).toBeLessThan(-500);
      await showAndGrow(4);
      await expect.poll(() => currentView(page)).toEqual(before);
    });

    await test.step('a board above the view taken out: the board being read stays where it was on screen', async () => {
      // On board two, which sits under board one.
      await page.mouse.wheel(0, 600);
      const before = await boardTwoTop();
      if (before === null) throw new Error('board two is not on the canvas');
      expect(before).toBeLessThan(0);
      const zoom = (await currentView(page)).zoom;
      await showAndGrow(5);
      await expect.poll(async () => Math.abs(((await boardTwoTop()) ?? Number.NaN) - before)).toBeLessThan(1.5);
      expect((await currentView(page)).zoom).toBe(zoom);
    });

    await test.step('no board the canvas showed before: x, y and zoom hold', async () => {
      const before = await currentView(page);
      await showAndGrow(6);
      await expect.poll(() => currentView(page)).toEqual(before);
    });

    await test.step('a save between two that shows none of the boards, before its boards grow: the next still holds on the board being read', async () => {
      await showAndGrow(7);
      await callViewer(page, 'reset', [true]);
      // On board two, which sits under board one.
      await page.mouse.wheel(0, 1900);
      const before = await boardTwoTop();
      if (before === null) throw new Error('board two is not on the canvas');
      expect(before).toBeLessThan(0);
      // v8 has none of v7's boards, and is drawn at the height a board starts at when v9 comes.
      manifests[8] = manifests[6];
      manifests[9] = manifests[5];
      await showNow(8);
      await drawn();
      await showAndGrow(9);
      await expect.poll(async () => Math.abs(((await boardTwoTop()) ?? Number.NaN) - before)).toBeLessThan(1.5);
    });
  });

  test('Fit width chosen while a kept place waits for the boards to grow holds the fit, and the boards growing does not pull the view back', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const BOARD_TALL = 1400;
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    const framesOf = async (version: number): Promise<Frame[]> => {
      let found: Frame[] = [];
      await expect.poll(() => {
        found = page.frames().filter((frame) => frame.url().includes(`/v${version}/`));
        return found.length;
      }, { timeout: 5000 }).toBeGreaterThan(0);
      return found;
    };
    const growBoards = async (version: number) => {
      for (const frame of await framesOf(version)) await postFromFrame(frame, { kngBoardHeight: BOARD_TALL });
    };
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await growBoards(1);
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');

    // A zoom well away from Fit width's, with the place kept across a version whose boards start short.
    await callViewer(page, 'reset', [true]);
    await callViewer(page, 'zoomBy', [1.43]);
    const canvas = await page.locator('#canvas').boundingBox();
    if (!canvas) throw new Error('the canvas has no box');
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => (await currentView(page)).y).toBeLessThan(-200);
    const kept = await currentView(page);
    expect(kept.zoom).toBeCloseTo(1.43, 2);

    expect((await showVersion(page, { version: 2, kind: 'canvas' })).ok).toBe(true);
    await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    // The new boards are still short, so the kept place is still waiting for them.
    const fitted = await callViewer(page, 'fitWidth', [true]) as ViewerViewState;
    expect(fitted.fit).toBe('width');
    expect(Math.abs(fitted.zoom - kept.zoom)).toBeGreaterThan(0.1);

    await growBoards(2);
    await expect.poll(async () => (await currentView(page)).fit).toBe('width');
    // Fit width's own zoom and place hold: the kept place at its old zoom does not come back.
    // The boards grow, and Fit width holds what was at the middle of the screen when it was chosen,
    // as the kept place does, and not what was at its top at the zoom before.
    const canvasHeight = await page.evaluate(() => (document.getElementById('canvas') as HTMLElement).clientHeight);
    const middleCanvasPoint = (canvasHeight / 2 - kept.y) / kept.zoom;
    const expectedY = canvasHeight / 2 - middleCanvasPoint * fitted.zoom;
    const topCanvasPoint = -kept.y / kept.zoom;
    expect(Math.abs(expectedY - -topCanvasPoint * fitted.zoom)).toBeGreaterThan(60);
    await expect.poll(async () => {
      const settled = await currentView(page);
      return Math.abs(settled.zoom - fitted.zoom) < 0.01 && Math.abs(settled.y - expectedY) < 25;
    }).toBe(true);
  });

  test('a place the renderer sends in pixels is held as sent, and never shifted by the board a kept place followed', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const BOARD_TALL = 1400;
    const manifests: Record<number, string> = {
      // Board one is gone, so board two moves up the canvas: a kept anchor on board two would move y.
      5: JSON.stringify({ boards: [{ file: 'board-two.html', title: 'Board two', width: BOARD_WIDTH }, { file: 'board-three.html', title: 'Board three', width: BOARD_WIDTH }] }),
    };
    await serveViewer(page, (version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: manifests[version] ?? MANIFEST }));
    await gotoViewer(page, `?a=${TOKEN}`);
    const canvas = await page.locator('#canvas').boundingBox();
    if (!canvas) throw new Error('the canvas has no box');
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    const growBoards = async (version: number) => {
      let frames: Frame[] = [];
      await expect.poll(() => {
        frames = page.frames().filter((frame) => frame.url().includes(`/v${version}/`));
        return frames.length;
      }, { timeout: 5000 }).toBeGreaterThan(0);
      for (const frame of frames) await postFromFrame(frame, { kngBoardHeight: BOARD_TALL });
    };
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await growBoards(1);
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
    // On board two, which sits under board one.
    await callViewer(page, 'reset', [true]);
    await page.mouse.wheel(0, 1900);
    await expect.poll(async () => (await currentView(page)).y).toBeLessThan(-1500);
    const placed = await currentView(page);

    // v5 keeps the place on board two, and its boards are still short, so the kept place waits on that board.
    expect((await showVersion(page, { version: 5, kind: 'canvas' })).ok).toBe(true);
    await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    // A place in pixels comes before they grow, as the renderer's place does: it names no board.
    expect(await callViewer(page, 'setView', [{ x: placed.x, y: placed.y, zoom: placed.zoom }])).toBe(true);
    await growBoards(5);
    await expect.poll(() => currentView(page)).toEqual(placed);
  });

  test('a fit that is on picks up where the screen is, not where the version before left the user', async ({ page }) => {
    test.setTimeout(30_000);
    // Twelve boards: Fit view shows every one of them at a small zoom.
    const tallManifest = JSON.stringify({
      boards: Array.from({ length: 12 }, (_, index) => ({ file: `board-${index}.html`, title: `Board ${index}`, width: BOARD_WIDTH })),
    });
    await serveViewer(page, (version, route) => version === 2
      ? route.fulfill({ status: 200, contentType: 'application/json', body: tallManifest })
      : fulfillManifest(route));
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    for (const index of [0, 1]) await postFromFrame(await boardFrame(page, index), { kngBoardHeight: 120 });
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
    expect((await currentView(page)).fit).toBe('view');

    expect((await showVersion(page, { version: 2, kind: 'canvas' })).ok).toBe(true);
    await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    let frames: Frame[] = [];
    await expect.poll(() => {
      frames = page.frames().filter((frame) => frame.url().includes('/v2/'));
      return frames.length;
    }, { timeout: 5000 }).toBe(12);
    for (const frame of frames) await postFromFrame(frame, { kngBoardHeight: 600 });
    // Fit view takes the grown boards in: every one shows, at a far smaller zoom.
    await expect.poll(async () => (await currentView(page)).zoom).toBeLessThan(0.2);
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
    const settled = await currentView(page);
    expect(settled.fit).toBe('view');

    const canvasSize = await page.evaluate(() => {
      const element = document.getElementById('canvas') as HTMLElement;
      return { width: element.clientWidth, height: element.clientHeight };
    });
    /** The point of the canvas at the middle of the screen, in canvas units. */
    const middleOf = (view: ViewerViewState) => (canvasSize.height / 2 - view.y) / view.zoom;
    const before = middleOf(settled);
    const fitted = await callViewer(page, 'fitWidth', [true]) as ViewerViewState;
    expect(fitted.fit).toBe('width');
    expect(fitted.zoom).toBeGreaterThan(settled.zoom * 2);
    // What was at the middle of the screen stays there, not the top boards the version before left it on.
    expect(Math.abs(middleOf(fitted) - before)).toBeLessThan(100);
    await expect.poll(async () => Math.abs(middleOf(await currentView(page)) - before)).toBeLessThan(100);
  });

  test('putting the canvas back after a picture holds it to boards that shrank while the picture was taken', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await openViewer(page);
    const grow = async (height: number) => {
      for (const index of [0, 1]) await postFromFrame(await boardFrame(page, index), { kngBoardHeight: height });
    };
    await grow(1400);
    await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
    await callViewer(page, 'setMarks', [[{ number: 1, board: 0, strokes: [[{ x: 10, y: 60 }, { x: 40, y: 60 }]] }]]);
    // Far down the boards, so the mark is out of the view and the picture moves the canvas to it.
    await callViewer(page, 'setView', [{ x: 0, y: -2000, zoom: 1 }]);
    const left = await currentView(page);
    expect(left.y).toBeLessThan(-1500);
    expect(await callViewer(page, 'showMarks')).toBe(true);
    // The boards shrink while the picture is taken, so where the user left the canvas is past their end.
    await grow(300);
    await expect.poll(async () => (await page.locator('section.board').first().locator('.board-frame').boundingBox())?.height ?? 0).toBeLessThan(400);
    const returned = await callViewer(page, 'returnFromMarks') as ViewerViewState;
    expect(returned.y).toBeGreaterThan(left.y + 500);
    // The put-back is where the view stops for these boards, and the view is there.
    expect(await currentView(page)).toEqual(returned);
    await callViewer(page, 'setView', [{ x: 0, y: -2000, zoom: 1 }]);
    expect((await currentView(page)).y).toBe(returned.y);
  });

  test('the end of v1\'s build, which drops the Original beside it, keeps the place', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1600, height: 700 });
    await openViewer(page);
    /** Grow both boards of the newest show, which start short. */
    const growBoth = async () => {
      for (const file of ['board-one.html', 'board-two.html']) {
        const frame = page.frames().filter((candidate) => candidate.url().endsWith(file)).pop();
        if (!frame) throw new Error('a board has no frame');
        await postFromFrame(frame, { kngBoardHeight: 1200 });
      }
    };
    expect((await showVersion(page, { version: 1, kind: 'canvas', beside: 'original' })).ok).toBe(true);
    await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    await growBoth();
    await callViewer(page, 'reset', [true]);
    await callViewer(page, 'zoomBy', [1.2]);
    await page.mouse.move(800, 350);
    await page.mouse.wheel(0, 700);
    await expect.poll(async () => (await currentView(page)).y).toBeLessThan(-400);
    const before = await currentView(page);
    // The same version, without the Original: the renderer sends no view.
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await expect(page.locator('section.board-beside')).toHaveCount(0);
    await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    await growBoth();
    await expect.poll(async () => (await currentView(page)).y).toBe(before.y);
    expect((await currentView(page)).zoom).toBe(before.zoom);
  });

  test('a note shows its number on each element it picked and on its drawing', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    await callViewer(page, 'setMarks', [[{
      number: 1,
      board: 0,
      rects: [{ x: 10, y: 10, width: 80, height: 20 }, { x: 10, y: 110, width: 80, height: 20 }],
      strokes: [[{ x: 150, y: 60 }, { x: 190, y: 80 }]],
    }]]);
    const badges = page.locator('.mark-badge[data-number="1"]');
    await expect(badges).toHaveCount(3);
    const centers = await badges.evaluateAll((elements) => elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    }));
    // The two picks share a left edge and sit one above the other; the drawing starts to their right.
    const [first, second, drawing] = centers;
    expect(Math.abs(second.x - first.x)).toBeLessThan(1);
    expect(second.y).toBeGreaterThan(first.y + 20);
    expect(drawing.x).toBeGreaterThan(first.x + 20);
    expect(drawing.y).toBeGreaterThan(first.y);
    expect(drawing.y).toBeLessThan(second.y);
  });

  test('a mark past its board\'s edge is drawn whole, numbered on the board, and shown whole before a capture', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 900, height: 500 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    // A line drawn in from 60 px left of the board, and one wholly past its bottom, over the next board
    // (the first board is 250 tall and the next starts 36 under the gap, so y 360 is on the second).
    await callViewer(page, 'setMarks', [[{ number: 1, board: 0, strokes: [[{ x: -60, y: 60 }, { x: 40, y: 60 }]] }, { number: 2, board: 0, strokes: [[{ x: 200, y: 400 }, { x: 240, y: 420 }]] }]]);
    const board = await page.locator('section.board').first().locator('.board-frame').boundingBox();
    const ink = await page.locator('section.board').first().locator('.mark-stroke').first().boundingBox();
    const box = await page.locator('.mark-badge[data-number="1"]').boundingBox();
    if (!board || !ink || !box) throw new Error('the badge, its line or its board has no box');

    await test.step('the line shows past the edge, and its number sits where it meets the board', async () => {
      expect(ink.x).toBeLessThan(board.x - 40);
      expect(Math.abs(box.x + box.width / 2 - board.x)).toBeLessThan(2);
    });

    await test.step('nothing cuts or covers a badge, on the board edge or in the gap', async () => {
      // What is under each badge's middle is the badge.
      const badgeOnTop = (number: number) => page.evaluate((badgeNumber) => {
        const element = document.querySelector(`.mark-badge[data-number="${badgeNumber}"]`) as HTMLElement;
        const bounds = element.getBoundingClientRect();
        return document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2) === element;
      }, number);
      expect(await badgeOnTop(1)).toBe(true);
      const secondBox = await page.locator('.mark-badge[data-number="2"]').boundingBox();
      if (!secondBox) throw new Error('the second badge has no box');
      expect(Math.abs(secondBox.y + secondBox.height / 2 - (board.y + board.height))).toBeLessThan(2);
      expect(await badgeOnTop(2)).toBe(true);
    });

    await test.step('before a capture the canvas moves at once to show every mark whole, stays put when they show, and goes back once the picture is taken', async () => {
      // Scrolled so the first line is above the view.
      await callViewer(page, 'setView', [{ x: 0, y: -260, zoom: 1 }]);
      const lineShows = async () => {
        const line = await page.locator('section.board').first().locator('.mark-stroke').first().boundingBox();
        const viewport = page.viewportSize();
        return line !== null && viewport !== null && line.y >= 0 && line.x >= 0 && line.y + line.height <= viewport.height;
      };
      expect(await lineShows()).toBe(false);
      const scrolled = await currentView(page);
      expect(await callViewer(page, 'showMarks')).toBe(true);
      expect(await lineShows()).toBe(true);
      const second = await page.locator('section.board').first().locator('.mark-stroke').nth(1).boundingBox();
      expect(second !== null && second.y + second.height <= 500).toBe(true);
      expect(await callViewer(page, 'showMarks')).toBe(false);
      // The picture is taken: the canvas goes back to where the user left it.
      expect(await callViewer(page, 'returnFromMarks')).toEqual(scrolled);
      expect(await currentView(page)).toEqual(scrolled);
      expect(await callViewer(page, 'returnFromMarks')).toBeNull();
    });

    await test.step('a fit that was on comes back on, and a move the user made meanwhile is never undone', async () => {
      await callViewer(page, 'setView', [{ x: 0, y: -260, zoom: 1 }]);
      await callViewer(page, 'fitWidth', [true]);
      const fitted = await currentView(page);
      expect(fitted.fit).toBe('width');
      expect(await callViewer(page, 'showMarks')).toBe(true);
      expect((await currentView(page)).fit).toBeUndefined();
      expect(await callViewer(page, 'returnFromMarks')).toEqual(fitted);

      expect(await callViewer(page, 'showMarks')).toBe(true);
      await callViewer(page, 'zoomBy', [1.5]);
      const moved = await currentView(page);
      expect(await callViewer(page, 'returnFromMarks')).toBeNull();
      expect(await currentView(page)).toEqual(moved);

      // A button glides the view on a path of its own, not the one a zoom or a pan takes.
      for (const command of ['fitWidth', 'reset']) {
        await callViewer(page, 'setView', [{ x: 0, y: -260, zoom: 1 }]);
        expect(await callViewer(page, 'showMarks'), command).toBe(true);
        await callViewer(page, command, [true]);
        const chosen = await currentView(page);
        expect(await callViewer(page, 'returnFromMarks'), command).toBeNull();
        expect(await currentView(page), command).toEqual(chosen);
      }
    });

    await test.step('a save that lands while the picture is taken keeps the place from before the marks moved it', async () => {
      await callViewer(page, 'setView', [{ x: 0, y: -260, zoom: 1 }]);
      const scrolled = await currentView(page);
      expect(await callViewer(page, 'showMarks')).toBe(true);
      expect(await currentView(page)).not.toEqual(scrolled);
      expect((await showVersion(page, { version: 2, kind: 'canvas' })).ok).toBe(true);
      await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
      await expect.poll(() => currentView(page)).toEqual(scrolled);
      // The new version took the canvas back already, so the picture's put-back has nothing to do.
      expect(await callViewer(page, 'returnFromMarks')).toBeNull();
      expect(await currentView(page)).toEqual(scrolled);
    });
  });

  // A page used to fill the view in a frame of its own, which scrolled. Every
  // artifact is a canvas: a page is one board, at the view's width, that never scrolls.
  test('a page is one board on the canvas, laid out at the view\'s width, that never scrolls', async ({ page }) => {
    test.setTimeout(30_000);
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    expect(await showVersion(page, { version: 1, kind: 'page' })).toEqual({ ok: true, kind: 'page', boards: 1 });

    const layout = await page.evaluate(() => {
      const frames = [...document.querySelectorAll<HTMLIFrameElement>('.board-frame iframe')];
      const canvas = document.getElementById('canvas') as HTMLElement;
      return {
        frames: frames.map((frame) => ({ file: new URL(frame.src).pathname.split('/').slice(-2).join('/'), scrolling: frame.getAttribute('scrolling'), width: frame.getBoundingClientRect().width })),
        canvasWidth: canvas.clientWidth,
        canvasHidden: canvas.hidden,
        pageFrame: document.getElementById('page') !== null,
      };
    });
    expect(layout.canvasHidden).toBe(false);
    expect(layout.pageFrame).toBe(false);
    expect(layout.frames).toHaveLength(1);
    expect(layout.frames[0]).toMatchObject({ file: 'v1/index.html', scrolling: 'no' });
    expect(layout.frames[0].width).toBeLessThanOrEqual(layout.canvasWidth);
    // A page is no decision, so it carries no title over it.
    await expect(page.locator('section.board .board-title')).toHaveCount(0);
  });

  test('show() names why it failed, in its result and in the event the renderer reads', async ({ page }) => {
    test.setTimeout(30_000);
    // Version 2 has no canvas.json, 3 holds a manifest with no boards, 4 answers 500, 5 loses the network.
    await serveViewer(page, async (version, route) => {
      if (version === 2) return route.fulfill({ status: 404, body: '' });
      if (version === 3) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"boards":[]}' });
      if (version === 4) return route.fulfill({ status: 500, body: 'broken' });
      if (version === 5) return route.abort();
      return fulfillManifest(route);
    });
    await gotoViewer(page, `?a=${TOKEN}`);

    const expectFailure = async (request: unknown, version: number | null, reason: string) => {
      const result = await showVersion(page, request);
      expect(result.ok).toBe(false);
      expect(result.ok === false ? result.reason : null).toBe(reason);
      const failed = (await takeEvents(page)).filter((event) => event.type === 'failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ type: 'failed', version, reason });
      return result;
    };

    await test.step('a canvas with no canvas.json is not found', async () => {
      const result = await expectFailure({ version: 2, kind: 'canvas' }, 2, 'not_found');
      expect(result.ok === false ? result.detail : 'x').toBeNull();
    });

    await test.step('a manifest with no boards is a bad manifest that says what to fix', async () => {
      const result = await expectFailure({ version: 3, kind: 'canvas' }, 3, 'bad_manifest');
      expect(result.ok === false ? result.detail : null).toContain('canvas.json');
    });

    await test.step('a server error and a lost network are load failures', async () => {
      await expectFailure({ version: 4, kind: 'canvas' }, 4, 'load_failed');
      await expectFailure({ version: 5, kind: 'canvas' }, 5, 'load_failed');
    });

    await test.step('a request that names no version is not found, with no version on the event', async () => {
      await expectFailure({ version: 0 }, null, 'not_found');
    });

    await test.step('a failed show leaves the last good canvas alone, and a good one still loads', async () => {
      const shown = await showVersion(page, { version: 1, kind: 'canvas' });
      expect(shown).toEqual({ ok: true, kind: 'canvas', boards: 2 });
      await expect(page.locator('section.board')).toHaveCount(2);
      const loaded = (await takeEvents(page)).filter((event) => event.type === 'loaded');
      expect(loaded).toEqual([{ type: 'loaded', version: 1, kind: 'canvas', boards: 2 }]);
      await expectFailure({ version: 4, kind: 'canvas' }, 4, 'load_failed');
      await expect(page.locator('section.board')).toHaveCount(2);
    });

    await test.step('without an a token, or with one that is not 48 hex digits, nothing can load', async () => {
      for (const query of ['', '?a=short', `?a=${'G'.repeat(48)}`]) {
        await gotoViewer(page, query);
        await expectFailure({ version: 1, kind: 'canvas' }, 1, 'no_token');
      }
    });
  });

  test('a show a newer one replaced never lands', async ({ page }) => {
    test.setTimeout(30_000);
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let markFirstRequested: () => void = () => undefined;
    const firstRequested = new Promise<void>((resolve) => { markFirstRequested = resolve; });
    // Version 1 (two boards) answers only once released; version 2 (one board) answers at once.
    await serveViewer(page, async (version, route) => {
      if (version === 1) {
        markFirstRequested();
        await firstHeld;
        return fulfillManifest(route);
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: ONE_BOARD_MANIFEST });
    });
    await gotoViewer(page, `?a=${TOKEN}`);

    const first = showVersion(page, { version: 1, kind: 'canvas' });
    await firstRequested;
    const second = await showVersion(page, { version: 2, kind: 'canvas' });
    expect(second).toEqual({ ok: true, kind: 'canvas', boards: 1 });
    await expect(page.locator('section.board')).toHaveCount(1);

    releaseFirst();
    const firstResult = await first;
    expect(firstResult.ok).toBe(false);

    // The slower, older show answered after the newer one drew, and drew nothing.
    await expect(page.locator('section.board')).toHaveCount(1);
    // The newer show's one board, named over it by its title like any canvas board.
    await expect(page.locator('section.board iframe')).toHaveAttribute('title', 'Only board');
    await expect(page.locator('section.board .board-title')).toHaveText('Only board');
    const events = await takeEvents(page);
    expect(events.filter((event) => event.type === 'loaded')).toEqual([
      { type: 'loaded', version: 2, kind: 'canvas', boards: 1 },
    ]);
    expect(events.filter((event) => event.type === 'failed')).toEqual([]);
  });

  test('setView and zoomBy refuse what is not finite and clamp the zoom', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    const home = await callViewer(page, 'reset', [true]) as ViewerViewState;
    expect(home.zoom).toBe(1);

    await test.step('a view that is not a finite x, y and zoom is refused and changes nothing', async () => {
      const refused: unknown[] = [
        { x: Number.NaN, y: 0, zoom: 1 },
        { x: 0, y: Number.POSITIVE_INFINITY, zoom: 1 },
        { x: 0, y: 0, zoom: Number.NaN },
        { x: 5, y: 5 },
        { x: '5', y: 5, zoom: 1 },
        null,
        'view',
      ];
      for (const candidate of refused) {
        expect(await callViewer(page, 'setView', [candidate]), JSON.stringify(candidate)).toBe(false);
      }
      expect(await currentView(page)).toEqual(home);
    });

    await test.step('a finite view is taken, with the zoom held inside its bounds', async () => {
      expect(await callViewer(page, 'setView', [{ x: -10, y: -20, zoom: MAX_ZOOM * 25 }])).toBe(true);
      expect(await currentView(page)).toEqual({ x: -10, y: -20, zoom: MAX_ZOOM });
      expect(await callViewer(page, 'setView', [{ x: 5, y: 7, zoom: MIN_ZOOM / 100 }])).toBe(true);
      // At the smallest zoom the boards fit, so they sit where the canvas opens them.
      const smallest = await currentView(page);
      expect(smallest.zoom).toBe(MIN_ZOOM);
      // At the top, with the first board's header still on screen.
      const header = await page.locator('.board-header').first().boundingBox();
      expect(header?.y ?? -1).toBeGreaterThanOrEqual(0);
      expect(smallest.y).toBeLessThan(60);
    });

    await test.step('zoomBy ignores a factor that is not a positive finite number', async () => {
      await callViewer(page, 'reset', [true]);
      expect(await currentView(page)).toEqual(home);
      for (const factor of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
        await callViewer(page, 'zoomBy', [factor]);
        expect(await currentView(page), String(factor)).toEqual(home);
      }
    });

    await test.step('zoomBy clamps to the zoom bounds, and reset returns to 100%', async () => {
      await callViewer(page, 'zoomBy', [1000]);
      expect((await currentView(page)).zoom).toBe(MAX_ZOOM);
      await callViewer(page, 'zoomBy', [1 / 1_000_000]);
      expect((await currentView(page)).zoom).toBe(MIN_ZOOM);
      await callViewer(page, 'reset', [true]);
      expect(await currentView(page)).toEqual(home);
    });

    await test.step('a page artifact is a board on the canvas, so setView and zoomBy move it too', async () => {
      const shown = await showVersion(page, { version: 2, kind: 'page' });
      expect(shown).toEqual({ ok: true, kind: 'page', boards: 1 });
      expect(await callViewer(page, 'setView', [{ x: -1, y: -2, zoom: 2 }])).toBe(true);
      expect(await currentView(page)).toEqual({ x: -1, y: -2, zoom: 2 });
      await callViewer(page, 'zoomBy', [1000]);
      expect((await currentView(page)).zoom).toBe(MAX_ZOOM);
    });
  });

  test('Fit view shows every board and stays fitted until a drag or a zoom', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 700 });
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    const insets = { top: 28, bottom: 56 };
    expect((await showVersion(page, { version: 1, kind: 'canvas', insets })).ok).toBe(true);
    /** How far the boards are from each edge of the view. */
    const gaps = () => page.evaluate(() => {
      const boards = [...document.querySelectorAll('section.board')].map((board) => board.getBoundingClientRect());
      return {
        left: Math.min(...boards.map((board) => board.left)),
        right: window.innerWidth - Math.max(...boards.map((board) => board.right)),
        top: boards[0].top,
        bottom: window.innerHeight - boards[boards.length - 1].bottom,
      };
    });
    const expectFitted = async () => {
      expect((await currentView(page)).fit).toBe('view');
      const around = await gaps();
      expect(Math.abs(around.left - around.right)).toBeLessThan(3);
      expect(around.top).toBeGreaterThan(44);
      expect(around.bottom).toBeGreaterThan(56);
    };

    await test.step('fit answers with the fitted view, centered clear of the controls', async () => {
      await callViewer(page, 'reset', [true]);
      expect((await currentView(page)).fit).toBeUndefined();
      const fitted = await callViewer(page, 'fitView', [true]) as ViewerViewState;
      expect(fitted.zoom).not.toBe(1);
      expect(await currentView(page)).toEqual(fitted);
      await expectFitted();
    });

    await test.step('it fits again when the view, a board, the controls or the version changes', async () => {
      const zooms: number[] = [(await currentView(page)).zoom];
      const changed = async () => {
        await expect.poll(async () => (await currentView(page)).zoom).not.toBe(zooms[zooms.length - 1]);
        zooms.push((await currentView(page)).zoom);
        await expectFitted();
      };
      await page.setViewportSize({ width: 1100, height: 900 });
      await changed();
      await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 400 });
      await changed();
      await callViewer(page, 'setInsets', [{ top: 28, bottom: 240 }]);
      await changed();
      await callViewer(page, 'setInsets', [insets]);
      await changed();
      expect((await showVersion(page, { version: 2, kind: 'canvas', insets })).ok).toBe(true);
      // The taller version before holds the canvas's height until this one has painted, and the view fits again then.
      await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
      await expectFitted();
    });

    await test.step('a drag and a zoom turn it off and leave the canvas in place', async () => {
      // In Draw a drag on empty canvas draws, so the drag that moves the canvas is with neither tool on.
      await callViewer(page, 'setTool', ['none']);
      const before = await currentView(page);
      await page.mouse.move(20, 500);
      await page.mouse.down();
      await page.mouse.move(60, 540);
      await page.mouse.up();
      expect(await currentView(page)).toEqual({ x: before.x, y: before.y, zoom: before.zoom });

      await callViewer(page, 'fitView', [true]);
      await page.mouse.move(500, 400);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, 60);
      await page.keyboard.up('Control');
      await expect.poll(async () => (await currentView(page)).fit).toBeUndefined();
      // Still about centered: a smaller canvas is not thrown to the top.
      const around = await gaps();
      expect(Math.abs((around.top - 52) - (around.bottom - 64))).toBeLessThan(20);
    });

    await test.step('a reset goes to 100%, and a kept view comes back fitted', async () => {
      await page.setViewportSize({ width: 1000, height: 700 });
      await callViewer(page, 'fitView', [true]);
      expect(await callViewer(page, 'reset', [true])).toEqual(await currentView(page));
      expect((await currentView(page)).zoom).toBe(1);
      expect((await currentView(page)).fit).toBeUndefined();
      expect((await showVersion(page, { version: 1, kind: 'canvas', insets, view: { x: 0, y: 0, zoom: 1, fit: 'view' } })).ok).toBe(true);
      await expectFitted();
    });
  });

  test('Fit width fills the view with the boards, Fit view shows them all under 10%, and every board starts at one left edge', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 700 });
    const mixedManifest = JSON.stringify({
      boards: [
        { file: 'board-one.html', title: 'Wide', width: 1600 },
        { file: 'board-two.html', title: 'Narrow', width: BOARD_WIDTH },
      ],
    });
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: mixedManifest }));
    await gotoViewer(page, `?a=${TOKEN}`);
    const insets = { top: 28, bottom: 56 };
    expect((await showVersion(page, { version: 1, kind: 'canvas', insets })).ok).toBe(true);
    await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 5000 });
    await postFromFrame(await boardFrame(page, 1), { kngBoardHeight: 5000 });
    const boxes = () => page.evaluate(() => [...document.querySelectorAll('section.board')].map((board) => {
      const { left, right, top, bottom } = board.getBoundingClientRect();
      return { left, right, top, bottom };
    }));

    await test.step('Fit width keeps 64px beside the widest board, and the narrow one starts at its left edge', async () => {
      const fitted = await callViewer(page, 'fitWidth', [true]) as ViewerViewState;
      expect(fitted.fit).toBe('width');
      const [wide, narrow] = await boxes();
      expect(Math.abs(wide.left - 64)).toBeLessThan(2);
      expect(Math.abs(1000 - wide.right - 64)).toBeLessThan(2);
      expect(Math.abs(narrow.left - wide.left)).toBeLessThan(1);
      // A wider window draws the boards larger, and what was at the top of the view stays there.
      await page.setViewportSize({ width: 1600, height: 900 });
      await expect.poll(async () => (await currentView(page)).zoom).toBeGreaterThan(fitted.zoom * 1.5);
      expect(Math.abs((await boxes())[0].top - wide.top)).toBeLessThan(30);
      await page.setViewportSize({ width: 1000, height: 700 });
      await expect.poll(async () => (await currentView(page)).zoom).toBeCloseTo(fitted.zoom, 5);
      expect(Math.abs((await boxes())[0].top - wide.top)).toBeLessThan(2);
      // Another version opens in the fit that is on.
      expect((await showVersion(page, { version: 2, kind: 'canvas', insets })).ok).toBe(true);
      expect((await currentView(page)).fit).toBe('width');
    });

    await test.step('Fit view goes under the zoom the wheel stops at, and the wheel goes on from there', async () => {
      // Version 1 stays on screen, holding the canvas's height, until version 2's own boards report
      // theirs. So the heights go to version 2's frames, and the zooms wait for version 1 to leave.
      for (const boardName of ['board-one.html', 'board-two.html']) {
        const suffix = `/v2/${boardName}`;
        await expect.poll(() => page.frames().some((frame) => frame.url().endsWith(suffix))).toBe(true);
        await postFromFrame(page.frames().find((frame) => frame.url().endsWith(suffix)) as Frame, { kngBoardHeight: 5000 });
      }
      await expect.poll(() => page.frames().filter((frame) => frame.url().includes('/v1/')).length).toBe(0);
      await expect.poll(async () => (await callViewer(page, 'fitView', [true]) as ViewerViewState).zoom).toBeLessThan(MIN_ZOOM);
      const { zoom } = await currentView(page);
      const [wide, narrow] = await boxes();
      expect(wide.top).toBeGreaterThan(0);
      expect(narrow.bottom).toBeLessThan(700 - 56);
      await callViewer(page, 'zoomBy', [0.5]);
      expect((await currentView(page)).zoom).toBe(zoom);
      await callViewer(page, 'zoomBy', [1.1]);
      expect((await currentView(page)).zoom).toBeCloseTo(zoom * 1.1, 5);
    });
  });

  test('a canvas opens in a fit, whatever its height, until the user moves it', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 900 });
    await serveViewer(page);
    const open = async (version: number, view?: ViewerViewState) => {
      expect((await showVersion(page, { version, kind: 'canvas', ...(view ? { view } : {}) })).ok).toBe(true);
    };
    const layerOpacity = () => page.locator('#layer').evaluate((element) => getComputedStyle(element).opacity);
    const drawn = () => expect.poll(layerOpacity).toBe('1');
    const growBoard = async () => postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 2400 });
    /** Boards whose pages say how tall they are as they load, as the server's height reporter does. */
    const boardsOf = (height: number) => page.route(/\/v\d+\/board-.*\.html$/, (route) => route.fulfill({
      status: 200,
      contentType: CONTENT_TYPES['.html'],
      body: `${BOARD_HTML}<script>window.parent.postMessage({ kngBoardHeight: ${height} }, '*')</script>`,
    }));
    const edges = () => page.evaluate(() => {
      const boards = [...document.querySelectorAll('section.board')].map((board) => board.getBoundingClientRect());
      return { top: boards[0].top, bottom: boards[boards.length - 1].bottom, left: boards[0].left, right: boards[0].right };
    });

    await test.step('it opens fitted, and one that grows once it is open stays fitted', async () => {
      await gotoViewer(page, `?a=${TOKEN}`);
      await open(1);
      expect((await currentView(page)).fit).toBe('view');
      await drawn();
      const opened = (await currentView(page)).zoom;
      // Past the wait for its pages, so this is a page that grew later.
      await page.waitForFunction(() => new Promise((resolve) => { setTimeout(() => resolve(true), 1600); }));
      await growBoard();
      await expect.poll(async () => (await currentView(page)).zoom).not.toBe(opened);
      expect((await currentView(page)).fit).toBe('view');
    });

    await test.step('one that fits only well under 100% still opens whole', async () => {
      await boardsOf(600);
      await gotoViewer(page, `?a=${TOKEN}`);
      await open(1);
      await drawn();
      const view = await currentView(page);
      expect(view.fit).toBe('view');
      expect(view.zoom).toBeGreaterThan(0.5);
      expect(view.zoom).toBeLessThan(0.75);
      const shown = await edges();
      expect(shown.top).toBeGreaterThan(0);
      expect(shown.bottom).toBeLessThan(900);
      await page.unroute(/\/v\d+\/board-.*\.html$/);
    });

    await test.step('one too tall to read whole opens fitted to its width, from the top, and so does its next version', async () => {
      await boardsOf(2400);
      await gotoViewer(page, `?a=${TOKEN}`);
      for (const version of [1, 2]) {
        await open(version);
        await drawn();
        const view = await currentView(page);
        expect(view.fit).toBe('width');
        expect(view.zoom).toBeLessThanOrEqual(1);
        const shown = await edges();
        expect(shown.top).toBeGreaterThan(0);
        expect(shown.top).toBeLessThan(120);
        expect(shown.left).toBeGreaterThan(0);
        expect(shown.right).toBeLessThan(1000);
        expect(shown.bottom).toBeGreaterThan(900);
      }
    });

    await test.step('a canvas the user moved, or whose place was kept, is left where it is', async () => {
      await page.unroute(/\/v\d+\/board-.*\.html$/);
      await gotoViewer(page, `?a=${TOKEN}`);
      await open(1, { x: 300, y: -40, zoom: 1.5 });
      expect((await currentView(page)).zoom).toBe(1.5);
      await gotoViewer(page, `?a=${TOKEN}`);
      await open(1);
      await callViewer(page, 'zoomBy', [2]);
      const moved = (await currentView(page)).zoom;
      await growBoard();
      await expect.poll(() => page.locator('section.board').first().evaluate((element) => element.offsetHeight)).toBeGreaterThan(2400);
      expect((await currentView(page)).zoom).toBe(moved);
    });
  });

  test('a canvas is seen once its pages are drawn, and says where it opened only then', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 900 });
    await serveViewer(page);
    /** Held until the test lets the boards load: a page says it is tall as it does. */
    let letGo: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    const tall = `${BOARD_HTML}<script>window.parent.postMessage({ kngBoardHeight: 2400 }, '*')</script>`;
    let hold: Promise<void> | null = held;
    await page.route(/\/v\d+\/board-.*\.html$/, async (route) => {
      await hold;
      await route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: tall });
    });
    /** What is seen on each frame, and every view told, from before the show. */
    const watch = () => page.evaluate(() => {
      const viewer = (window as unknown as { __kngViewer: { next: () => Promise<Array<{ type: string; zoom?: number }>> } }).__kngViewer;
      const layer = document.getElementById('layer') as HTMLElement;
      const canvas = document.getElementById('canvas') as HTMLElement;
      const seen = { zooms: [] as number[], told: [] as number[], dots: [] as string[] };
      (window as unknown as { __seen: typeof seen }).__seen = seen;
      const step = () => {
        const style = getComputedStyle(layer);
        seen.dots.push(getComputedStyle(canvas).backgroundPosition.split(' ').map(Number.parseFloat).join(' '));
        // The boards wait at a faint opacity, not 0, so they are seen only at full opacity.
        if (layer.childElementCount > 0 && style.opacity === '1') seen.zooms.push(new DOMMatrix(style.transform).a);
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      void (async () => {
        for (;;) for (const event of await viewer.next()) if (event.type === 'view') seen.told.push(event.zoom ?? 0);
      })();
    });
    const seen = () => page.evaluate(() => (window as unknown as { __seen: { zooms: number[]; told: number[]; dots: string[] } }).__seen);

    await test.step('one that says it is tall as it loads is never seen, or told, at its first size', async () => {
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      const waited = (await seen()).dots.length;
      await expect.poll(async () => (await seen()).dots.length).toBeGreaterThan(waited + 5);
      expect((await seen()).zooms).toEqual([]);
      expect((await seen()).told).toEqual([]);
      letGo();
      hold = null;
      await expect.poll(async () => (await seen()).zooms.length).toBeGreaterThan(5);
      const { zoom, fit } = await currentView(page);
      expect(fit).toBe('width');
      expect((await seen()).told).toEqual([zoom]);
      const drawnAt = [...new Set((await seen()).zooms)];
      expect(drawnAt).toHaveLength(1);
      expect(drawnAt[0]).toBeCloseTo(zoom, 4);
      // The dots are the window's own until the canvas moves.
      expect([...new Set((await seen()).dots)]).toEqual(['0 0']);
    });

    await test.step('one put back where the user left it waits too', async () => {
      hold = new Promise<void>((resolve) => { letGo = resolve; });
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas', view: { x: 0, y: -40, zoom: 1.5 } })).ok).toBe(true);
      const waited = (await seen()).dots.length;
      await expect.poll(async () => (await seen()).dots.length).toBeGreaterThan(waited + 5);
      expect((await seen()).zooms).toEqual([]);
      letGo();
      await expect.poll(async () => (await seen()).told).toEqual([1.5]);
      await expect.poll(async () => (await seen()).zooms.length).toBeGreaterThan(0);
      expect([...new Set((await seen()).zooms)]).toEqual([1.5]);
    });
  });

  test('boards wait at a faint opacity, never 0, and are seen once the boards in view say they drew (#1507)', async ({ page }) => {
    test.setTimeout(30_000);
    await page.setViewportSize({ width: 1000, height: 900 });
    await serveViewer(page);
    /** Held until the test lets the boards load. `mode` picks the page each board is served. */
    const waiting: Array<() => void> = [];
    /**
     * `plain` never says it drew. `reporter` is the page the artifact server serves. `delayed` says it
     * drew a known 40 ms after its load. `first-only` is `delayed` for board one and `plain` for board two.
     */
    let mode: 'plain' | 'reporter' | 'delayed' | 'first-only' = 'plain';
    const PAINT_DELAY_MS = 40;
    const delayedPainter = `<script>window.addEventListener('load', () => setTimeout(() => window.parent.postMessage({ kngBoardPainted: true }, '*'), ${PAINT_DELAY_MS}))</script>`;
    await page.route(/\/v\d+\/board-.*\.html$/, async (route) => {
      await new Promise<void>((resolve) => { waiting.push(resolve); });
      const isFirstBoard = route.request().url().includes('board-one');
      let body = BOARD_HTML;
      if (mode === 'reporter') body = `<!doctype html><html><body><p>A board</p>${boardHeightReporter('*')}</body></html>`;
      if (mode === 'delayed' || (mode === 'first-only' && isFirstBoard)) body = `<!doctype html><html><body><p>A board</p>${delayedPainter}</body></html>`;
      await route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body });
    });
    /** When each board loaded, each said it drew, and the boards were seen, on the page's clock. */
    const watch = () => page.evaluate(() => {
      const times = { loads: [] as number[], painted: [] as number[], seen: null as number | null };
      (window as unknown as { __times: typeof times }).__times = times;
      const layer = document.getElementById('layer') as HTMLElement;
      new MutationObserver(() => {
        for (const frame of layer.querySelectorAll('iframe')) {
          if (frame.dataset.watched !== undefined) continue;
          frame.dataset.watched = '';
          frame.addEventListener('load', () => times.loads.push(performance.now()));
        }
        if (times.seen === null && layer.childElementCount > 0 && layer.style.opacity === '') times.seen = performance.now();
      }).observe(layer, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
      window.addEventListener('message', (event) => {
        if ((event.data as { kngBoardPainted?: unknown } | null)?.kngBoardPainted === true) times.painted.push(performance.now());
      });
    });
    const times = () => page.evaluate(() => (window as unknown as { __times: { loads: number[]; painted: number[]; seen: number | null } }).__times);
    const heldOpacity = () => page.locator('#layer').evaluate((element) => Number(getComputedStyle(element).opacity));
    /** Whether each board's frame touches the window, which is what the viewer decides on. */
    const framesInView = () => page.locator('#layer iframe').evaluateAll((frames) => frames.map((frame) => {
      const box = frame.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < window.innerWidth && box.top < window.innerHeight;
    }));
    const loadBoards = async () => {
      await expect.poll(() => waiting.length).toBe(2);
      for (const release of waiting.splice(0)) release();
      await expect.poll(async () => (await times()).loads.length).toBe(2);
    };

    await test.step('while they load, the boards are held faint but not at 0, where their frames were not drawn', async () => {
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await expect.poll(() => page.locator('#layer section.board').count()).toBe(2);
      const held = await heldOpacity();
      expect(held).toBeGreaterThan(0);
      expect(held).toBeLessThan(0.01);
      // Both boards are in the window, so each one's word is waited on in the steps below.
      expect(await framesInView()).toEqual([true, true]);
      await loadBoards();
      // A message that says a board drew, from a window that is not a board's frame, is ignored.
      await page.evaluate(() => { window.postMessage({ kngBoardPainted: true }, '*'); });
      // A page with no reporter never says it drew: it is seen anyway, once the wait for it runs out
      // (`LEAVING_PAINT_MAX_MS`, 300 ms after the last load; 250 leaves room for timer rounding).
      await expect.poll(async () => (await times()).seen).not.toBeNull();
      const { loads, seen } = await times();
      expect(seen as number).toBeGreaterThanOrEqual(Math.max(...loads) + 250);
      expect(await heldOpacity()).toBe(1);
    });

    await test.step('boards that say they drew are seen a settle after the last one does, not at a fixed time after load', async () => {
      mode = 'delayed';
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await expect.poll(() => page.locator('#layer section.board').count()).toBe(2);
      expect(await framesInView()).toEqual([true, true]);
      await loadBoards();
      await expect.poll(async () => (await times()).seen).not.toBeNull();
      const { loads, painted, seen } = await times();
      expect(painted).toHaveLength(2);
      // Each page says it drew `PAINT_DELAY_MS` (40) after its load, so the reveal is about 160 ms after
      // the last load: past a fixed 120 ms (`BOARDS_SETTLE_MS`) from load, and short of the 300 ms
      // fallback (`LEAVING_PAINT_MAX_MS`). Lower bound: the 120 ms settle less 20 ms of rounding, from
      // the last word, which only holds if the reveal waited for it. Upper bound: 50 ms under the
      // fallback, so a slow runner that delays the reveal 90 ms still passes while the fallback fails.
      expect(seen as number).toBeGreaterThanOrEqual(Math.max(...painted) + 100);
      expect(seen as number).toBeLessThan(Math.max(...loads) + 250);
    });

    await test.step('a page with the real reporter says it drew too, and is seen a settle after', async () => {
      mode = 'reporter';
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await loadBoards();
      await expect.poll(async () => (await times()).seen).not.toBeNull();
      const { painted, seen } = await times();
      expect(painted).toHaveLength(2);
      // A board's word comes before its frame is on screen, so the boards wait a moment past it.
      expect(seen as number).toBeGreaterThanOrEqual(Math.max(...painted) + 100);
    });

    await test.step('a board out of view is not waited on', async () => {
      mode = 'first-only';
      // Board two stacks under board one, so a window as tall as board one alone puts it below the fold.
      await page.setViewportSize({ width: 1000, height: 200 });
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await expect.poll(() => page.locator('#layer section.board').count()).toBe(2);
      expect(await framesInView()).toEqual([true, false]);
      await loadBoards();
      await expect.poll(async () => (await times()).seen).not.toBeNull();
      const { loads, painted, seen } = await times();
      // Only board one says it drew. Waiting on board two would run to the 300 ms fallback
      // (`LEAVING_PAINT_MAX_MS`), so the reveal must come under 250 ms after the last load, where
      // the in-view word plus the 120 ms settle (`BOARDS_SETTLE_MS`) puts it near 160.
      expect(painted).toHaveLength(1);
      expect(seen as number).toBeGreaterThanOrEqual(painted[0] + 100);
      expect(seen as number).toBeLessThan(Math.max(...loads) + 250);
    });

    await test.step('every board in view is waited on, not the first to say it drew', async () => {
      // Both boards are in the window and only board one says it drew. Board two has not, so board
      // one's word does not show them. Only the fallback does.
      mode = 'first-only';
      await page.setViewportSize({ width: 1000, height: 900 });
      await gotoViewer(page, `?a=${TOKEN}`);
      await watch();
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await expect.poll(() => page.locator('#layer section.board').count()).toBe(2);
      expect(await framesInView()).toEqual([true, true]);
      await loadBoards();
      await expect.poll(async () => (await times()).seen).not.toBeNull();
      const { loads, painted, seen } = await times();
      expect(painted).toHaveLength(1);
      expect(seen as number).toBeGreaterThanOrEqual(Math.max(...loads) + 250);
    });
  });

  test('a fit and a reset glide there, unless motion is off or the user moves first', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}`);
    expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
    await callViewer(page, 'reset', [true]);
    const layerZoom = () => page.evaluate(() => new DOMMatrix(getComputedStyle(document.getElementById('layer') as HTMLElement).transform).a);
    /** Run a command and read the zoom on each frame until it stops changing, so a glide shows as many steps. */
    const zoomsAfter = (command: 'fitView' | 'fitWidth' | 'reset', motionOff: boolean) => page.evaluate(async ([name, off]) => {
      const viewer = (window as unknown as { __kngViewer: Record<string, (motionOff: boolean) => { zoom: number; fit?: string }> }).__kngViewer;
      const layer = document.getElementById('layer') as HTMLElement;
      const zoom = () => new DOMMatrix(getComputedStyle(layer).transform).a;
      const zooms = [zoom()];
      const end = viewer[name as string](off as boolean);
      const giveUp = performance.now() + 5000;
      do {
        zooms.push(zoom());
        await new Promise((resolve) => requestAnimationFrame(resolve));
      } while (Math.abs(zoom() - end.zoom) > 0.0001 && performance.now() < giveUp);
      return { zooms, end };
    }, [command, motionOff] as const);

    await test.step('a command answers with the view it ends at, and the canvas glides there', async () => {
      for (const command of ['fitView', 'fitWidth', 'reset'] as const) {
        const { zooms, end } = await zoomsAfter(command, false);
        // The first frame is where it started: nothing jumps.
        expect(zooms[1]).toBe(zooms[0]);
        expect(end.fit).toBe({ fitView: 'view', fitWidth: 'width', reset: undefined }[command]);
        await expect.poll(() => currentView(page)).toEqual(end);
        expect(await layerZoom()).toBeCloseTo(end.zoom, 4);
      }
    });

    await test.step('with motion off it is there at once', async () => {
      const { zooms, end } = await zoomsAfter('fitView', true);
      expect(zooms[1]).toBeCloseTo(end.zoom, 4);
    });

    await test.step('a zoom of the user\'s own ends the glide', async () => {
      await callViewer(page, 'reset', [true]);
      await page.evaluate(() => {
        const viewer = (window as unknown as { __kngViewer: { fitView: (motionOff: boolean) => void; zoomBy: (factor: number) => void } }).__kngViewer;
        viewer.fitView(false);
        viewer.zoomBy(2);
      });
      await page.waitForFunction(() => new Promise((resolve) => { setTimeout(() => resolve(true), 400); }));
      expect((await currentView(page)).zoom).toBe(2);
      expect((await currentView(page)).fit).toBeUndefined();
    });
  });

  test('the view stops where the boards end, and a restored view waits for the boards to grow', async ({ page }) => {
    test.setTimeout(30_000);
    // Shorter than the two starting boards, so the canvas has somewhere to pan to.
    await page.setViewportSize({ width: 800, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    const canvasBox = async () => {
      const box = await page.locator('#canvas').boundingBox();
      if (!box) throw new Error('the canvas has no box');
      return box;
    };
    const layerEdges = () => page.locator('#layer').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });

    await test.step('wheeling past the last board stops with its bottom at the view bottom', async () => {
      const canvas = await canvasBox();
      await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
      for (let turn = 0; turn < 20; turn += 1) await page.mouse.wheel(0, 600);
      await expect.poll(async () => Math.abs((await layerEdges()).bottom - (canvas.y + canvas.height))).toBeLessThan(1.5);
    });

    await test.step('wheeling back past the first board stops with its top at the view top', async () => {
      const canvas = await canvasBox();
      for (let turn = 0; turn < 20; turn += 1) await page.mouse.wheel(0, -600);
      await expect.poll(async () => Math.abs((await layerEdges()).top - canvas.y)).toBeLessThan(1.5);
    });

    await test.step('boards that fit the view do not move under the wheel', async () => {
      await callViewer(page, 'zoomBy', [0.25]);
      const fitted = await currentView(page);
      expect(fitted.y).toBeGreaterThanOrEqual(0);
      expect(fitted.y).toBeLessThan(60);
      for (let turn = 0; turn < 5; turn += 1) await page.mouse.wheel(120, 600);
      for (let turn = 0; turn < 5; turn += 1) await page.mouse.wheel(-120, -600);
      expect(await currentView(page)).toEqual(fitted);
      await callViewer(page, 'reset', [true]);
    });

    await test.step('a restored view below the boards is held until a board grows into it', async () => {
      const restoredY = -1500;
      expect(await callViewer(page, 'setView', [{ x: 0, y: restoredY, zoom: 1 }])).toBe(true);
      // The boards are still their starting height, so the view stops at their end.
      expect((await currentView(page)).y).toBeGreaterThan(restoredY);
      await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 2400 });
      await expect.poll(async () => (await currentView(page)).y).toBe(restoredY);
    });
  });

  test('Copy asks for its own board, and a right-click on a note\'s mark asks for its menu until the next press', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    await callViewer(page, 'setMarks', [[{ number: 1, board: 0, rects: [{ x: 10, y: 10, width: 80, height: 20 }] }]]);
    const seen: ViewerEvent[] = [];
    const gestures = async () => {
      seen.push(...(await takeEvents(page)).filter((event) => event.type === 'copyBoard' || event.type === 'boardMenu' || event.type === 'boardMenuDismiss'));
      return seen;
    };
    await takeEvents(page);

    await test.step('Copy on the second board names that board', async () => {
      await page.locator('section.board').nth(1).locator('.board-copy').click();
      await expect.poll(gestures).toEqual([{ type: 'copyBoard', board: 1 }]);
    });

    await test.step('a right-click off every mark has no menu', async () => {
      seen.length = 0;
      const frame = await page.locator('section.board').first().locator('.board-frame').boundingBox();
      if (!frame) throw new Error('no board');
      await page.mouse.click(frame.x + frame.width - 20, frame.y + frame.height - 20, { button: 'right' });
      // Messages and events arrive in order, so a later Copy proves the right-click was read.
      await page.locator('section.board').first().locator('.board-copy').click();
      await expect.poll(gestures).toEqual([{ type: 'copyBoard', board: 0 }]);
    });

    await test.step('a right-click on a mark asks for its menu, and the next press takes it back', async () => {
      seen.length = 0;
      const badge = await page.locator('.mark-badge[data-number="1"]').first().boundingBox();
      if (!badge) throw new Error('the mark has no box');
      const point = { x: badge.x + badge.width / 2, y: badge.y + badge.height / 2 };
      await page.mouse.click(point.x, point.y, { button: 'right' });
      await expect.poll(gestures).toEqual([expect.objectContaining({ type: 'boardMenu', board: 0, mark: 1 })]);
      const menu = seen[0];
      if (menu.type !== 'boardMenu') throw new Error('not a menu ask');
      expect(Math.abs(menu.x - point.x)).toBeLessThan(2);
      expect(Math.abs(menu.y - point.y)).toBeLessThan(2);
      seen.length = 0;
      await page.mouse.move(point.x + 150, point.y + 150);
      await page.mouse.down();
      await page.mouse.up();
      await expect.poll(gestures).toEqual([{ type: 'boardMenuDismiss' }]);
      // Closed once: another press says nothing more.
      await page.mouse.click(point.x + 150, point.y + 150);
      await page.locator('section.board').nth(1).locator('.board-copy').click();
      await expect.poll(gestures).toEqual([{ type: 'boardMenuDismiss' }, { type: 'copyBoard', board: 1 }]);
    });
  });

  test('a live board\'s pan and zoom messages move and zoom the canvas, and a still board\'s do not', async ({ page }) => {
    test.setTimeout(30_000);
    // Shorter than the boards, so there is room to pan down.
    await page.setViewportSize({ width: 800, height: 400 });
    await openViewer(page);
    await callViewer(page, 'reset', [true]);
    const firstBoard = await boardFrame(page, 0);
    const secondBoard = await boardFrame(page, 1);
    await callViewer(page, 'setLive', [0]);

    await test.step('pan moves the view by its delta, and only from the live board', async () => {
      const before = await currentView(page);
      await postFromFrame(secondBoard, { kngGesture: { kind: 'pan', dx: 0, dy: -150 } });
      await postFromFrame(firstBoard, { kngGesture: { kind: 'pan', dx: 0, dy: -40 } });
      await expect.poll(async () => Math.round(before.y - (await currentView(page)).y)).toBe(40);
    });

    await test.step('zoom changes the zoom, and only from the live board', async () => {
      const before = await currentView(page);
      await postFromFrame(secondBoard, { kngGesture: { kind: 'zoom', deltaY: 400, x: 20, y: 20 } });
      await postFromFrame(firstBoard, { kngGesture: { kind: 'zoom', deltaY: -100, x: 20, y: 20 } });
      await expect.poll(async () => (await currentView(page)).zoom).toBeGreaterThan(before.zoom);
    });
  });

  test('a tool key sent by setToolKeys emits the tool, once per press, and not while view only', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    await page.locator('#canvas').focus();
    const tools = async () => (await takeEvents(page)).filter((event) => event.type === 'tool');
    await takeEvents(page);

    await test.step('no hotkeys are bound until the renderer sends them', async () => {
      await page.keyboard.press('s');
      await page.keyboard.press('Control+Enter');
      // Enter sends: arriving after the key proves the earlier one was read and ignored.
      await expect.poll(async () => (await takeEvents(page)).map((event) => event.type).filter((type) => type === 'tool' || type === 'send')).toEqual(['send']);
    });

    await callViewer(page, 'setToolKeys', [{ combos: { draw: 'd', select: 's' }, isMac: false }]);

    await test.step('each bound key emits its tool, and a held one only once', async () => {
      await page.keyboard.press('s');
      await page.keyboard.down('d');
      await page.keyboard.down('d');
      await page.keyboard.up('d');
      const seen: ViewerEvent[] = [];
      await expect.poll(async () => {
        seen.push(...await tools());
        return seen;
      }).toEqual([{ type: 'tool', tool: 'select' }, { type: 'tool', tool: 'draw' }]);
    });

    await test.step('view only takes the keys back', async () => {
      await callViewer(page, 'setViewOnly', [true]);
      await takeEvents(page);
      await page.keyboard.press('s');
      await page.keyboard.press('ArrowLeft');
      // The arrow key's own event arrives after the tool key's, so reading it proves the key was ignored.
      await expect.poll(async () => (await takeEvents(page)).map((event) => event.type).filter((type) => type === 'tool' || type === 'viewKey')).toEqual(['viewKey']);
    });

    await test.step('a zoom key is passed on once per press, view only or not (#1523)', async () => {
      const zoomKeys = { combos: {}, zoom: { reset: '3', width: '4', view: '5' }, isMac: false };
      await callViewer(page, 'setToolKeys', [zoomKeys]);
      await page.keyboard.down('5');
      await page.keyboard.down('5');
      await page.keyboard.up('5');
      await callViewer(page, 'setViewOnly', [false]);
      await page.keyboard.press('4');
      await page.keyboard.press('3');
      await callViewer(page, 'setViewOnly', [true]);
      const seen: ViewerEvent[] = [];
      await expect.poll(async () => {
        seen.push(...(await takeEvents(page)).filter((event) => event.type === 'zoomKey'));
        return seen;
      }).toEqual([{ type: 'zoomKey', zoom: 'view' }, { type: 'zoomKey', zoom: 'width' }, { type: 'zoomKey', zoom: 'reset' }]);

      // A PDF has nothing to zoom, so the same keys are left alone while one shows.
      expect((await showVersion(page, { version: 'original', kind: 'page', pdf: 'Brief.pdf' })).ok).toBe(true);
      await page.keyboard.press('5');
      await page.keyboard.press('4');
      await page.keyboard.press('3');
      await page.keyboard.press('ArrowLeft');
      // The arrow key's event arrives after the zoom keys', so reading it proves they were ignored.
      const onPdf: string[] = [];
      await expect.poll(async () => {
        onPdf.push(...(await takeEvents(page)).map((event) => event.type).filter((type) => type === 'zoomKey' || type === 'viewKey'));
        return onPdf;
      }).toEqual(['viewKey']);

      // Back on the canvas, the same key is passed on again.
      expect((await showVersion(page, { version: 1, kind: 'canvas' })).ok).toBe(true);
      await page.keyboard.press('5');
      const onCanvas: ViewerEvent[] = [];
      await expect.poll(async () => {
        onCanvas.push(...(await takeEvents(page)).filter((event) => event.type === 'zoomKey'));
        return onCanvas;
      }).toEqual([{ type: 'zoomKey', zoom: 'view' }]);
    });

    await test.step('the view\'s own toggle is passed on once per press, view only or not (#1489)', async () => {
      await callViewer(page, 'setToolKeys', [{ combos: {}, toggleView: 'Mod+Shift+O', isMac: false }]);
      // No drain here: `next` waits when nothing is queued, and the poll above already took everything.
      await page.keyboard.down('Control');
      await page.keyboard.down('Shift');
      await page.keyboard.down('o');
      await page.keyboard.down('o');
      await page.keyboard.up('o');
      await page.keyboard.up('Shift');
      await page.keyboard.up('Control');
      await page.keyboard.press('ArrowLeft');
      // The arrow key's event arrives after the toggle's, so reading it proves the held key sent one toggle.
      const seen: string[] = [];
      await expect.poll(async () => {
        seen.push(...(await takeEvents(page)).map((event) => event.type).filter((type) => type === 'toggleView' || type === 'viewKey'));
        return seen;
      }).toEqual(['toggleView', 'viewKey']);
    });
  });

  test('a card\'s picture page reports the board\'s drawn size and width on the root', async ({ page }) => {
    test.setTimeout(30_000);
    await serveViewer(page);
    await gotoViewer(page, `?a=${TOKEN}&v=1&still=1`);
    const root = page.locator('html');
    await expect(root).toHaveAttribute('data-still', 'ready', { timeout: 10_000 });
    // A canvas board is copied at its own width.
    await expect(root).toHaveAttribute('data-still-width', String(BOARD_WIDTH));
    const drawnHeight = Number(await root.getAttribute('data-still-height'));
    const viewWidth = await page.locator('#canvas').evaluate((element) => element.clientWidth);
    // The board's starting height, scaled from the board's width to the view's.
    expect(Math.abs(drawnHeight - (STARTING_HEIGHT * viewWidth) / BOARD_WIDTH)).toBeLessThan(2);
  });

  test('a picture of a dark board ends on the board, with no white row under it', async ({ page }) => {
    test.setTimeout(45_000);
    const width = 1440;
    // 905 rows at 1440 wide are 804.4 at the page's 1280, which rounded up twice to 906.
    // Chromium ends a 905.4px element at row 905, which the board reported as 906.
    const boards = {
      'a dark page': '<body style="margin:0;background:#111827"><div style="height:905px"></div>',
      'a dark element with a part pixel': '<body style="margin:0"><div style="height:905.4px;background:#111827"></div>',
    };
    let body = '';
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ boards: [{ file: 'dark.html', title: 'Dark', width }] }) }));
    await page.route(`${ORIGIN}/a/${TOKEN}/v1/dark.html`, (route) => route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: `<!doctype html><html>${body}${boardHeightReporter('*')}</body></html>` }));
    for (const [name, purpose] of Object.keys(boards).flatMap((board) => [[board, 'copy'], [board, 'board']] as [keyof typeof boards, 'copy' | 'board'][])) {
      body = boards[name];
      await page.setViewportSize({ width: PAGE_WIDTH, height: PAGE_HEIGHT });
      await gotoViewer(page, `?a=${TOKEN}&v=1&still=1`);
      const root = page.locator('html');
      await expect(root).toHaveAttribute('data-still', 'ready', { timeout: 10_000 });
      const size = pictureSize(purpose, Number(await root.getAttribute('data-still-height')), Number(await root.getAttribute('data-still-width')));
      if (purpose === 'copy') expect(size).toEqual({ width, height: 905 });
      await page.setViewportSize(size);
      // The bottom row, read once the page is drawn at its new size.
      await expect.poll(async () => {
        const image = PNG.sync.read(await page.screenshot({ clip: { x: 0, y: size.height - 1, width: size.width, height: 1 } }));
        return [...image.data.subarray(0, 3)];
      }, { message: `${name}, ${purpose}`, timeout: 10_000 }).toEqual([0x11, 0x18, 0x27]);
    }
  });

  test('a card\'s picture of a short board shows that board alone, on its own color', async ({ page }) => {
    test.setTimeout(45_000);
    const colors: Record<string, string> = { 'first.html': 'rgb(17, 24, 39)', 'second.html': 'rgb(200, 30, 30)' };
    const boards = Object.keys(colors).map((file) => ({ file, title: 'A title over the board', width: BOARD_WIDTH }));
    await serveViewer(page, (_version, route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ boards }) }));
    await page.route((url) => isArtifactHost(url) && path.basename(url.pathname) in colors, (route) => route.fulfill({
      status: 200,
      contentType: CONTENT_TYPES['.html'],
      body: `<!doctype html><html><body style="margin:0;background:${colors[path.basename(new URL(route.request().url()).pathname)]}"><div style="height:80px"></div>${boardHeightReporter('*')}</body></html>`,
    }));
    await page.setViewportSize({ width: PAGE_WIDTH, height: PAGE_HEIGHT });
    for (const [index, file] of Object.keys(colors).entries()) {
      await gotoViewer(page, `?a=${TOKEN}&v=1&still=1&b=${index}`);
      await expect(page.locator('html')).toHaveAttribute('data-still', 'ready', { timeout: 10_000 });
      // No other board is loaded for it: a long canvas made each picture wait for all of them.
      await expect(page.locator('section.board iframe')).toHaveCount(1);
      // Every pixel is the board's color: no title row, no board above or below, no white. Two steps
      // of 255 is what blending the board's edge with the same color rounds to.
      const wanted = (colors[file].match(/\d+/g) ?? []).map(Number);
      await expect.poll(async () => {
        const { data } = PNG.sync.read(await page.screenshot());
        const others = new Set<string>();
        for (let offset = 0; offset < data.length; offset += 4) {
          const pixel = [data[offset], data[offset + 1], data[offset + 2]];
          if (pixel.some((channel, index) => Math.abs(channel - wanted[index]) > 2)) others.add(pixel.join(', '));
        }
        return [...others];
      }, { message: file, timeout: 10_000 }).toEqual([]);
    }
  });

  test('a picture page that names no board loads every one for a Publish, and one past the last board fails', async ({ page }) => {
    test.setTimeout(30_000);
    // What the manifest request answers, changed between the page loads below.
    let manifestAnswer: (route: Route) => Promise<void> = (route) => fulfillManifest(route);
    await serveViewer(page, (_version, route) => manifestAnswer(route));
    await gotoViewer(page, `?a=${TOKEN}&v=1&still=1`);
    await expect(page.locator('section.board iframe')).toHaveCount(2);
    // The show itself fails for a board past the last one, and its own reason is what the page gives.
    await gotoViewer(page, `?a=${TOKEN}&v=1&still=1&b=99`);
    await expect(page.locator('html')).toHaveAttribute('data-still', 'failed', { timeout: 10_000 });
    await expect(page.locator('html')).toHaveAttribute('data-still-reason', 'not_found');
    // A show that fails for another cause gives that cause, not one fixed reason.
    manifestAnswer = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: 'not json' });
    await gotoViewer(page, `?a=${TOKEN}&v=1&still=1`);
    await expect(page.locator('html')).toHaveAttribute('data-still', 'failed', { timeout: 10_000 });
    await expect(page.locator('html')).toHaveAttribute('data-still-reason', 'bad_manifest');
    manifestAnswer = (route) => route.fulfill({ status: 500, body: '' });
    await gotoViewer(page, `?a=${TOKEN}&v=1&still=1`);
    await expect(page.locator('html')).toHaveAttribute('data-still', 'failed', { timeout: 10_000 });
    await expect(page.locator('html')).toHaveAttribute('data-still-reason', 'load_failed');
    // A PDF shows and mounts no board, so the page gives a reason of its own.
    await gotoViewer(page, `?a=${TOKEN}&v=original&still=1&pdf=Brief.pdf`);
    await expect(page.locator('html')).toHaveAttribute('data-still', 'failed', { timeout: 10_000 });
    await expect(page.locator('html')).toHaveAttribute('data-still-reason', 'no_board');
  });

  test('beside the Original: a version shows it as a still next to its own boards, and the next show drops it', async ({ page }) => {
    test.setTimeout(30_000);
    await openViewer(page);
    await expect(page.locator('section.board-beside')).toHaveCount(0);
    expect((await showVersion(page, { version: 1, kind: 'canvas', beside: 'original' })).ok).toBe(true);
    const beside = page.locator('section.board-beside');
    await expect(beside).toHaveCount(1);
    await expect(beside.locator('iframe')).toHaveAttribute('src', new RegExp(`/a/${TOKEN}/original/`));
    // It is no board of the canvas: two boards are marked and made live, the Original is not.
    await expect(page.locator('section.board:not(.board-beside)')).toHaveCount(2);
    // The Original beside itself is not offered.
    expect((await showVersion(page, { version: 'original', kind: 'page', beside: 'original' })).ok).toBe(true);
    await expect(page.locator('section.board-beside')).toHaveCount(0);
  });

  // While a board scrolls into view, Chromium shows the box behind its page until the page has
  // painted there, so a white box flashed behind a dark board (#1467). No tier sees that paint;
  // this pins the color of the box.
  test('the box behind a board has the color that fills the board\'s page, and is white when none does', async ({ page }) => {
    test.setTimeout(60_000);
    const WHITE = 'rgb(255, 255, 255)';
    const DARK = 'rgb(24, 24, 27)';
    const fill = (style: string, inside = '') => `<div style="height:900px;${style}">${inside}</div>`;
    let pageHtml = '';
    await serveViewer(page);
    // Every board and the Original carry the script the server adds, as the app serves them.
    await page.route((url) => isArtifactHost(url) && url.pathname.startsWith(`/a/${TOKEN}/`) && url.pathname.endsWith('.html'), (route) => route.fulfill({
      status: 200,
      contentType: CONTENT_TYPES['.html'],
      body: `<!doctype html><html>${pageHtml}${boardHeightReporter('*')}</html>`,
    }));
    await gotoViewer(page, `?a=${TOKEN}`);
    const box = page.locator('section.board:not([data-leaving]):not(.board-beside) .board-frame').first();
    const showPage = async (html: string, request: Record<string, unknown> = {}) => {
      pageHtml = html;
      expect((await showVersion(page, { version: 1, kind: 'canvas', ...request })).ok).toBe(true);
      // Laid out, so every page has said its height, and its color comes right after it.
      await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
      await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
    };

    const filled: [string, string, string][] = [
      ['a dark element that fills a page with no color of its own', `<body style="margin:0"><div><div>${fill(`background:${DARK}`)}</div></div>`, DARK],
      ['a dark element over a light page color', `<body style="margin:0;background:#ededeb">${fill(`background:${DARK}`)}`, DARK],
      ['the page\'s own color, around content with margins', `<body style="margin:40px;background:${DARK}">${fill('')}`, DARK],
      ['a dark element with a dot grid drawn over its color', `<body style="margin:0">${fill(`background:radial-gradient(circle, #3f3f46 1px, transparent 1px) 0 0 / 22px 22px ${DARK}`)}`, DARK],
      ['a light element that fills a dark page', `<body style="margin:0;background:${DARK}">${fill('background:rgb(250, 249, 245)')}`, 'rgb(250, 249, 245)'],
      ['the root\'s color, around a clear body with margins', `<style>html{background:${DARK}}</style><body style="margin:40px">${fill('')}`, DARK],
      ['the root\'s color over a body of another color that leaves the page uncovered', `<style>html{background:${DARK}}</style><body style="margin:40px;background:rgb(250, 249, 245)">${fill('')}`, DARK],
    ];
    for (const [name, html, color] of filled) {
      await test.step(name, async () => {
        await showPage(html);
        await expect(box).toHaveCSS('background-color', color);
      });
    }

    const unfilled: [string, string][] = [
      ['a page with no color', `<body style="margin:0">${fill('')}`],
      ['a gradient with no color under it', `<body style="margin:0">${fill('background:linear-gradient(#18181b, #27272a)')}`],
      ['a dark card with a white margin around it', `<body style="margin:24px">${fill(`background:${DARK}`)}`],
      ['a dark band over the top of a taller page', `<body style="margin:0"><div style="height:200px;background:${DARK}"></div>${fill('')}`],
      ['a dark element the page shows through', `<body style="margin:0">${fill('background:rgba(24, 24, 27, 0.5)')}`],
      ['a hidden dark overlay', `<body style="margin:0">${fill('')}<div style="position:absolute;inset:0;height:900px;opacity:0;background:${DARK}"></div>`],
      ['a dark overlay that is not visible', `<body style="margin:0">${fill('')}<div style="position:absolute;inset:0;height:900px;visibility:hidden;background:${DARK}"></div>`],
      ['a dark element over the left half only', `<body style="margin:0">${fill('')}<div style="position:absolute;top:0;left:0;width:50%;height:900px;background:${DARK}"></div>`],
      ['a dark element over the right half only', `<body style="margin:0">${fill('')}<div style="position:absolute;top:0;right:0;width:50%;height:900px;background:${DARK}"></div>`],
      ['a dark element that starts below the top and reaches the bottom', `<body style="margin:0"><div style="height:40px"></div><div style="height:860px;background:${DARK}"></div>`],
      ['a dark element with a slash in its color (oklch)', `<body style="margin:0">${fill('background:oklch(0.2 0.01 280 / 0.5)')}`],
      ['a dark element with a slash in its color (color function)', `<body style="margin:0">${fill('background:color(srgb 0.1 0.1 0.1 / 0.5)')}`],
    ];
    for (const [name, html] of unfilled) {
      await test.step(name, async () => {
        await showPage(html);
        // A later message from the same frame is read after the page's own, so nothing is still on its way.
        await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 950 });
        await expect(page.locator('section.board iframe').first()).toHaveCSS('height', '950px');
        await expect(box).toHaveCSS('background-color', WHITE);
      });
    }

    await test.step('only the board\'s own frame colors its box, and only with a color', async () => {
      await showPage(`<body style="margin:0">${fill(`background:${DARK}`)}`);
      await expect(box).toHaveCSS('background-color', DARK);
      await page.evaluate(() => { window.postMessage({ kngBoardColor: 'rgb(1, 2, 3)' }, '*'); });
      const first = await boardFrame(page, 0);
      for (const color of ['url(http://example.invalid/x.png)', 'no color', 7, `rgb(1, 2, 3)${' '.repeat(80)}`]) await postFromFrame(first, { kngBoardColor: color });
      await postFromFrame(await boardFrame(page, 1), { kngBoardColor: 'rgb(1, 2, 3)' });
      await expect(page.locator('section.board .board-frame').nth(1)).toHaveCSS('background-color', 'rgb(1, 2, 3)');
      // A later message from the same first frame is read after its invalid colors, so none is still on its way.
      await postFromFrame(first, { kngBoardHeight: 950 });
      await expect(page.locator('section.board iframe').first()).toHaveCSS('height', '950px');
      await expect(box).toHaveCSS('background-color', DARK);
      // The page has no fill any more.
      await postFromFrame(first, { kngBoardColor: null });
      await expect(box).toHaveCSS('background-color', WHITE);
    });

    await test.step('a page that changes its own fill and height says so again, with nothing posted for it', async () => {
      await showPage(`<body style="margin:0">${fill('')}`);
      await expect(box).toHaveCSS('background-color', WHITE);
      const frame = await boardFrame(page, 0);
      await frame.evaluate((color) => { (document.body.firstElementChild as HTMLElement).style.cssText = `height:1200px;background:${color}`; }, DARK);
      await expect(box).toHaveCSS('background-color', DARK);
      await frame.evaluate(() => { (document.body.firstElementChild as HTMLElement).style.cssText = 'height:1000px'; });
      await expect(box).toHaveCSS('background-color', WHITE);
    });

    await test.step('a frame that goes to a page with no fill loses the color it had', async () => {
      await showPage(`<body style="margin:0">${fill(`background:${DARK}`)}`);
      await expect(box).toHaveCSS('background-color', DARK);
      pageHtml = `<body style="margin:0">${fill('')}`;
      await (await boardFrame(page, 0)).evaluate(() => { location.href = 'board-one.html?again=1'; });
      await expect(box).toHaveCSS('background-color', WHITE);
    });

    await test.step('the Original beside a version has its own color too', async () => {
      await page.route((url) => url.pathname.startsWith(`/a/${TOKEN}/original/`), (route) => route.fulfill({
        status: 200,
        contentType: CONTENT_TYPES['.html'],
        body: `<!doctype html><html><body style="margin:0">${fill('background:rgb(40, 0, 60)')}${boardHeightReporter('*')}</html>`,
      }));
      await showPage(`<body style="margin:0">${fill(`background:${DARK}`)}`, { beside: 'original' });
      await expect(page.locator('section.board-beside .board-frame')).toHaveCSS('background-color', 'rgb(40, 0, 60)');
      await expect(box).toHaveCSS('background-color', DARK);
    });

    await test.step('a picture of a page with no color is white, as a browser shows it', async () => {
      pageHtml = `<body style="margin:0">${fill('')}`;
      await gotoViewer(page, `?a=${TOKEN}&v=1&still=1`);
      await expect(page.locator('html')).toHaveAttribute('data-still', 'ready', { timeout: 10_000 });
      // The page's color is posted right after its height; a later message from the same frame is read after both.
      await postFromFrame(await boardFrame(page, 0), { kngBoardHeight: 950 });
      await expect(page.locator('section.board iframe').first()).toHaveCSS('height', '950px');
      await expect(box).toHaveCSS('background-color', WHITE);
      await expect(page.locator('#canvas')).toHaveCSS('background-color', WHITE);
    });
  });
});
