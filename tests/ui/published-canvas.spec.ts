/**
 * A canvas turned into claude.ai's Design canvas, drawn by a browser at both ends: each
 * board is read out of the real viewer page by the real script, made flat, and set beside the
 * board itself, pixel for pixel.
 *
 * Only a browser proves it. A board's `<html>` and `<body>` become plain elements inside someone
 * else's page, so a selector, a margin, a `rem` or a background that is off by one rule shows only
 * once it is drawn. The calls and the limits are in tests/unit/artifact-publish-build.test.ts.
 *
 * What a user loses if this goes: a published canvas that no longer looks like the one in the
 * Artifacts view, which is the one thing a Publish promises.
 *
 * claude.ai's own page is not run here. A small stand-in does what it was seen to do with a board
 * (2026-12-15): put the board's markup in its document, under styles of its own, in a sandbox with
 * no origin, where a font file beside the board is refused.
 */
import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { readBoards, type ReadBoard } from '../../src/main/artifacts/local/drawn-boards';
import { flatBoard } from '../../src/main/artifacts/local/flat-board';
import { designCanvasFiles } from '../../src/main/agent/adapters/claude/design-canvas';
import { stackedPage } from '../../src/main/artifacts/local/stacked-page';
import { beforeBodyEnd, boardHeightReporter } from '../../src/artifact-viewer/board-height-reporter';
import type { FlatBoard } from '../../src/main/agent/shared/artifact-publishing';

const { buildArtifactViewer } = require('../../scripts/build-artifact-viewer.js') as {
  buildArtifactViewer: (projectDir: string, options?: { outDir?: string }) => Promise<string>;
};

const REPOSITORY = path.join(__dirname, '..', '..');
const ORIGIN = 'http://artifact-host.invalid';
const PUBLISHED = 'http://published.invalid';
const TOKEN = 'b'.repeat(48);
const NONCE = 'abc123';
const MEDIA_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

const SAMPLES = path.join(REPOSITORY, 'tests', 'fixtures', 'artifact-samples');
const FONT = fs.readFileSync(require.resolve('@fontsource/inconsolata/files/inconsolata-latin-400-normal.woff2')).toString('base64');
/** An 8 by 8 checker, so a lost or stretched picture is never mistaken for a plain box. */
const CHECKER = (() => {
  const image = new PNG({ width: 8, height: 8 });
  for (let pixel = 0; pixel < 64; pixel += 1) image.data.set((pixel + (pixel >> 3)) % 2 === 0 ? [220, 60, 40, 255] : [30, 90, 200, 255], pixel * 4);
  return PNG.sync.write(image);
})();

interface SampleBoard { title: string; width: number; html: string }

const BOARDS: SampleBoard[] = [
  {
    title: 'Dark theme on the page itself',
    width: 900,
    html: `<!doctype html><html lang="en" data-theme="dark" style="--gap: 24px"><head><meta charset="utf-8"><style>
      /* body { color: red } */
      *, *::before { box-sizing: border-box }
      :root { --ink: #e4e4e7; --panel: #27272a; font-size: 18px }
      :root[data-theme="dark"] { --page: #101014 }
      html, body { margin: 0 }
      body { background: radial-gradient(#33333c 1px, transparent 1px) 0 0 / 18px 18px, var(--page); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; padding: 2rem }
      body > main { display: grid; grid-template-columns: 1fr 1fr; gap: var(--gap) }
      html[data-theme="dark"] body h1 { color: #fbbf24; margin: 0 0 1rem }
      .card { background: var(--panel); border-radius: .5rem; padding: 1rem }
      .card::after { content: "{ body } \\201C ok"; opacity: .6 }
      @media (min-width: 800px) { body main .card:first-child { outline: 2px solid #22d3ee } }
      @media (max-width: 500px) { body { display: none } }
    </style></head><body class="sheet"><h1>Orders {{total}}</h1><main><div class="card">One &amp; "two"</div><div class="card">Three<br>four</div></main></body></html>`,
  },
  {
    title: 'No styles of its own',
    width: 520,
    // The browser's own margins, headings, lists, controls and table, on white.
    html: `<!doctype html><html><body><h1>Plain</h1><p>First <a href="https://example.com/">link</a>, <code>code</code>.</p><ul><li>One<li>Two</ul>
      <table border="1"><tr><td>Cell<td>Cell</table><p><input value="Typed"> <select><option>A<option selected>B</select> <button>Go</button></p>
      <textarea rows=2>Text {{ with braces }}</textarea><details open><summary>More</summary>Inside</details></body></html>`,
  },
  {
    title: 'Pictures, a font and an import',
    width: 640,
    html: `<!doctype html><html><head><link rel="stylesheet" href="../styles/page.css"><style>
      @font-face { font-family: Board; src: url("data:font/woff2;base64,${FONT}") format("woff2") }
      body { font-family: Board, serif; background: #fff7ed }
      .tile { width: 160px; height: 64px; background-image: url(data:image/png;base64,${CHECKER.toString('base64')}); background-size: 16px }
    </style></head><body><h2 class="from-link">Illustrated 0123</h2><div class="tile"></div>
      <img alt="" width="64" height="64" src="data:image/png;base64,${CHECKER.toString('base64')}">
      <img alt="" width="48" height="48" src="../pictures/checker.png">
      <div style="width:80px;height:40px;background:url('../pictures/checker.png')"></div>
      <svg width="120" height="40"><defs><linearGradient id="fade"><stop stop-color="#0ea5e9"/><stop offset="1" stop-color="#a21caf"/></linearGradient></defs><rect width="120" height="40" fill="url(#fade)"/></svg>
      <img alt="" src="https://elsewhere.invalid/never.png" width="20" height="20"></body></html>`,
  },
  {
    title: 'Built by its script',
    width: 480,
    html: `<!doctype html><html><head><style>body{margin:0;background:#052e16;color:#bbf7d0;font:14px sans-serif}li{padding:6px}</style></head><body><ul id="list"></ul>
      <script>document.getElementById('list').innerHTML = ['Alpha', 'Beta', 'Gamma'].map((name) => '<li>' + name + '</li>').join('');</script></body></html>`,
  },
  {
    title: 'Sized by the window',
    width: 700,
    html: `<!doctype html><html><head><style>body{margin:0}.hero{height:300px;width:50vw;background:#1d4ed8}.fixed{position:absolute;right:0;top:0;width:100px;height:40px;background:#f97316}
      @layer base { .hero { background: red } }</style></head><body><div class="hero"></div><div class="fixed"></div></body></html>`,
  },
];

const FILES: Record<string, Buffer> = {
  'canvas.json': Buffer.from(JSON.stringify({ boards: BOARDS.map((board, index) => ({ file: `boards/${index}.html`, title: board.title, width: board.width })) })),
  'styles/page.css': Buffer.from('@charset "utf-8"; @import "more.css" screen; body{margin:24px} .from-link{color:#9a3412;background:url(../pictures/checker.png) right / 24px no-repeat}'),
  'styles/more.css': Buffer.from('h2{letter-spacing:2px} html{border-top:6px solid #7c3aed}'),
  'pictures/checker.png': CHECKER,
};
BOARDS.forEach((board, index) => { FILES[`boards/${index}.html`] = Buffer.from(board.html); });

/** What claude.ai's page does with a board, as it was seen: its markup inside the page, its styles in the head, under a look of its own. */
const STAND_IN = `addEventListener('DOMContentLoaded', () => {
  const board = document.querySelector('x-dc');
  const helmet = board.querySelector('helmet');
  document.head.append(...helmet.childNodes);
  helmet.remove();
  const page = document.createElement('div');
  page.id = 'dc-root';
  const host = document.createElement('div');
  host.className = 'sc-host';
  host.append(...board.childNodes);
  page.append(host);
  board.replaceWith(page);
  document.body.style.cssText = 'font: italic 30px cursive; color: red; text-align: right; letter-spacing: 3px';
});`;

let viewerDir = '';

test.beforeAll(async () => {
  viewerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-published-canvas-'));
  await buildArtifactViewer(REPOSITORY, { outDir: viewerDir });
});

test.afterAll(() => {
  fs.rmSync(viewerDir, { recursive: true, force: true });
});

/** The viewer and one version's files, as the app's own server answers them. */
async function serveVersion(page: Page, files: Record<string, Buffer>): Promise<void> {
  await page.route((url) => url.origin === ORIGIN, (route) => {
    const { pathname } = new URL(route.request().url());
    const contentType = MEDIA_TYPES[path.extname(pathname)] ?? 'application/octet-stream';
    if (pathname.startsWith('/viewer/')) return route.fulfill({ contentType, body: fs.readFileSync(path.join(viewerDir, path.basename(pathname))) });
    const bytes = files[decodeURIComponent(pathname.replace(`/a/${TOKEN}/v1/`, ''))];
    if (!bytes) return route.fulfill({ status: 404, body: '' });
    const body = pathname.endsWith('.html') ? beforeBodyEnd(bytes.toString('utf8'), boardHeightReporter(ORIGIN)) : bytes;
    return route.fulfill({
      contentType,
      headers: { 'Content-Security-Policy': `default-src ${ORIGIN} 'unsafe-inline' data: blob:; sandbox allow-scripts` },
      body,
    });
  });
}

/** Every board, read through the page the app opens out of sight. Playwright stands in for Electron's `WebContents`. */
async function readThroughViewer(page: Page, boardCount: number): Promise<ReadBoard[]> {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.goto(`${ORIGIN}/viewer/index.html?a=${TOKEN}&v=1&still=1`);
  const guest = {
    executeJavaScript: (script: string) => page.evaluate(script),
    get mainFrame() {
      return { framesInSubtree: page.frames().map((frame) => ({ url: frame.url(), executeJavaScript: (script: string) => frame.evaluate(script) })) };
    },
  };
  const boards = await readBoards(guest as never, boardCount, NONCE);
  expect(boards).not.toBeNull();
  return boards as ReadBoard[];
}

function flatten(files: Record<string, Buffer>, board: { title: string; width: number }, read: ReadBoard): Promise<FlatBoard | null> {
  return flatBoard({ title: board.title, width: board.width, read, nonce: NONCE, readFile: async (file) => files[file] ?? null });
}

/** How many pixels two pictures of one size differ by, past what antialiasing moves. Both were drawn by this browser. */
function differingPixels(first: Buffer, second: Buffer, diffPath: string): number {
  const before = PNG.sync.read(first);
  const after = PNG.sync.read(second);
  expect([after.width, after.height]).toEqual([before.width, before.height]);
  const diff = new PNG({ width: before.width, height: before.height });
  const count = pixelmatch(before.data, after.data, diff.data, before.width, before.height, { includeAA: false, threshold: 0.05 });
  if (count > 0) fs.writeFileSync(diffPath, PNG.sync.write(diff));
  return count;
}

test.describe('A published canvas', () => {
  test('draws each board as the Artifacts view does, in order, with its title', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const samples = ['v1/cart', 'v1/payment', 'v3/receipt'].map((name) => ({
      title: name,
      width: 880,
      html: fs.readFileSync(path.join(SAMPLES, 'Checkout canvas', `${name}.html`), 'utf8'),
    }));
    const boards = [...BOARDS, ...samples];
    const files = { ...FILES, 'canvas.json': Buffer.from(JSON.stringify({ boards: boards.map((board, index) => ({ file: `boards/${index}.html`, title: board.title, width: board.width })) })) };
    samples.forEach((board, index) => { files[`boards/${BOARDS.length + index}.html`] = Buffer.from(board.html); });
    await serveVersion(page, files);
    const reads = await readThroughViewer(page, boards.length);

    const flat: FlatBoard[] = [];
    for (const [index, board] of boards.entries()) {
      const made = await flatten(files, board, reads[index]);
      expect(made, board.title).not.toBeNull();
      flat.push(made as FlatBoard);
    }
    const published = new Map((designCanvasFiles('Sample', flat) ?? []).map((file) => [file.path, file.bytes]));
    const index = JSON.parse(String(published.get('project/canvas.json')));
    expect(index.order.map((name: string) => index.boards[name].title)).toEqual(boards.map((board) => board.title));
    for (const [name, bytes] of published) if (name.endsWith('.dc.html')) expect(bytes.toString('utf8'), name).not.toMatch(/\{\{|data:image/);

    const asked: string[] = [];
    await page.route((url) => url.origin === PUBLISHED, (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      asked.push(name);
      if (name === 'project/support.js') return route.fulfill({ contentType: MEDIA_TYPES['.js'], body: STAND_IN });
      const bytes = published.get(name);
      const headers = { 'Content-Security-Policy': 'sandbox allow-scripts' };
      return bytes ? route.fulfill({ contentType: MEDIA_TYPES[path.extname(name)], headers, body: bytes }) : route.fulfill({ status: 404, body: '' });
    });
    for (const [position, name] of (index.order as string[]).entries()) {
      await test.step(boards[position].title, async () => {
        const { w: width, h: height } = index.boards[name] as { w: number; h: number };
        await page.setViewportSize({ width, height });
        await page.goto(`${ORIGIN}/a/${TOKEN}/v1/boards/${position}.html`);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const own = await page.screenshot();
        await page.goto(`${PUBLISHED}/project/${name}`);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const copy = await page.screenshot();
        fs.writeFileSync(testInfo.outputPath(`${position}-own.png`), own);
        fs.writeFileSync(testInfo.outputPath(`${position}-copy.png`), copy);
        expect.soft(differingPixels(own, copy, testInfo.outputPath(`${position}-diff.png`)), boards[position].title).toBe(0);
      });
    }
    // Every picture the boards name went with them.
    expect(asked.filter((name) => name.startsWith('project/files/') && name !== 'project/files/none' && !published.has(name))).toEqual([]);
  });

  test('keeps a board that reacts, moves or plays on its own page', async ({ page }) => {
    test.setTimeout(60_000);
    const held = [
      '<button id="b">Go</button><script>document.getElementById("b").addEventListener("click", () => {})</script>',
      '<button onclick="this.textContent = 1">Go</button>',
      '<p id="t">0</p><script>setInterval(() => {}, 1000)</script>',
      '<iframe srcdoc="<p>Inside</p>"></iframe>',
      '<canvas width="40" height="40"></canvas>',
      // A form runs a script through its address, with no handler or script element to show it.
      '<form action="javascript:void 0"><button>Go</button></form>',
      '<form><button formaction="  JavaScript:void 0">Go</button></form>',
      '<form action="https://example.invalid/submit"><button>Go</button></form>',
      '<p>Plain</p>',
    ].map((body, index) => ({ title: `Board ${index}`, width: 400, html: `<!doctype html><html><body>${body}</body></html>` }));
    const files: Record<string, Buffer> = { 'canvas.json': Buffer.from(JSON.stringify({ boards: held.map((board, index) => ({ file: `${index}.html`, title: board.title, width: board.width })) })) };
    held.forEach((board, index) => { files[`${index}.html`] = Buffer.from(board.html); });
    await serveVersion(page, files);
    const reads = await readThroughViewer(page, held.length);
    const flat = await Promise.all(held.map((board, index) => flatten(files, board, reads[index])));
    expect(flat.map((board) => board !== null)).toEqual([false, false, false, false, false, false, false, true, true]);
  });

  test('takes a board that slides into place at rest, however long it takes to arrive', async ({ page }) => {
    const files = {
      'canvas.json': Buffer.from(JSON.stringify({ boards: [{ file: 'slides.html', title: 'Slides', width: 400 }, { file: 'scripted.html', title: 'Scripted', width: 400 }] })),
      // An infinite spinner and an animation held at a playback rate of 0 come first in the page's order.
      // Neither can end, so the slide must still be ended after them. Neither adds to the 900.
      'slides.html': Buffer.from(`<!doctype html><html><head><style>@keyframes slide { from { transform: translateY(-400px) } }
        @keyframes spin { to { transform: rotate(360deg) } }
        body { margin: 0 } .spin { position: absolute; width: 10px; height: 10px; animation: spin 1s linear infinite }
        .held { height: 0 } .slide { height: 900px; animation: slide 60s }</style></head>
        <body><div class="spin"></div><div class="held"></div>
        <script>document.querySelector('.held').animate([{ transform: 'translateY(-400px)' }, {}], 60000).playbackRate = 0</script>
        <div class="slide">Arrives</div></body></html>`),
      // Moved by a script, whose animation ends with no event on the page.
      'scripted.html': Buffer.from(`<!doctype html><html><body style="margin:0"><div id="spin" style="position:absolute;width:10px;height:10px"></div>
        <div id="held" style="height:0"></div><div id="slide" style="height:900px">Arrives</div><script>
          const byId = (id) => document.getElementById(id);
          byId('spin').animate([{ transform: 'rotate(360deg)' }], { duration: 1000, iterations: Infinity });
          byId('held').animate([{ transform: 'translateY(-400px)' }, {}], 60000).playbackRate = 0;
          byId('slide').animate([{ transform: 'translateY(-400px)' }, {}], 60000);
        </script></body></html>`),
    };
    await serveVersion(page, files);
    expect((await readThroughViewer(page, 2)).map((read) => read.height)).toEqual([900, 900]);
  });

  test('as one page shows every board under its title, and fits a narrow window', async ({ page }) => {
    test.setTimeout(30_000);
    const boards = [{ file: 'a b.html', title: 'First <one>', width: 900, height: 300 }, { file: 'c.html', title: 'Second', width: 400, height: 200.4 }];
    await page.route((url) => url.origin === PUBLISHED, (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: MEDIA_TYPES['.html'], body: stackedPage('Sample', boards) });
      return route.fulfill({ contentType: MEDIA_TYPES['.html'], body: `<!doctype html><body style="margin:0;background:#101014;color:#fff">${decodeURIComponent(pathname)}` });
    });
    for (const width of [1200, 390]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto(`${PUBLISHED}/`);
      await expect(page.locator('h2')).toHaveText(['First <one>', 'Second']);
      await expect(page.frameLocator('iframe').first().locator('body')).toHaveText('/boards/a b.html');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      const boxes = await page.locator('iframe').evaluateAll((frames) => frames.map((frame) => frame.getBoundingClientRect().toJSON() as DOMRect));
      expect(boxes[0].width / boxes[0].height).toBeCloseTo(3, 1);
      expect(boxes[0].width).toBeLessThanOrEqual(width);
      expect(boxes[1].top).toBeGreaterThan(boxes[0].bottom);
    }
  });

  // Seen on claude.ai: a scrollbar in every frame, since a height leaves out the space under the last line.
  test('as one page shows no scrollbar, follows a board that grows, and holds one sized by its window', async ({ page }) => {
    test.setTimeout(30_000);
    const pages: Record<string, string> = {
      '/boards/grows.html': '<body style="margin:0"><button onclick="more.hidden = false">More</button><div id="more" hidden style="height:400px">Opened</div><p>End</p>',
      '/boards/window.html': '<body style="margin:0"><div style="height:60px"></div><div style="height:50vh"></div>',
      '/boards/taller.html': '<body style="margin:0"><div style="height:250px"></div>',
    };
    const boards = Object.keys(pages).map((name) => ({ file: name.slice('/boards/'.length), title: name, width: 500, height: 200 }));
    await page.route((url) => url.origin === PUBLISHED, (route) => {
      const { pathname } = new URL(route.request().url());
      const body = pathname === '/' ? stackedPage('Sample', boards) : beforeBodyEnd(`<!doctype html><html>${pages[pathname]}</body></html>`, boardHeightReporter('*', { gestures: false }));
      return route.fulfill({ contentType: MEDIA_TYPES['.html'], body });
    });
    await page.setViewportSize({ width: 900, height: 2000 });
    await page.goto(`${PUBLISHED}/`);
    const heights = () => page.locator('.frame').evaluateAll((frames) => frames.map((frame) => Math.round(frame.getBoundingClientRect().height)));
    await expect.poll(heights).toEqual([200, 200, 250]);
    const board = page.frameLocator('iframe').first();
    // As wide as the frame, so no scrollbar takes room from it, though the page under it is taller.
    expect(await board.locator('body').evaluate(() => document.documentElement.clientWidth)).toBe(500);
    await board.getByRole('button').click();
    await expect.poll(async () => (await heights())[0]).toBeGreaterThan(400);
    await expect(board.getByText('Opened')).toBeVisible();
    expect((await heights()).slice(1)).toEqual([200, 250]);
  });
});
