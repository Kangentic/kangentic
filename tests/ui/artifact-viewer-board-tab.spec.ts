/**
 * A canvas board's own tab, Fit, Copy and Play, and the clicks a live board takes while Draw or
 * Select is on (#1538). The viewer is built and served as artifact-viewer-page.spec.ts serves it.
 *
 * The geometry is in tests/unit/artifact-viewer-math.test.ts. This pins what only a page proves: the
 * tab's width and light, a fit that follows the window and goes back, a header with no room, and
 * focus and typing inside a sandboxed board.
 *
 * What a user loses if this goes: a button that jumps as it lights, a fit that cannot be undone, a
 * mark drawn by a press on Fit, a live form that cannot be filled in without turning the tool off, or
 * the board they were reading sent to the end of the canvas with the view following it.
 */
import { test, expect, chromium, type Frame, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ViewerEvent, ViewerShowResult, ViewerViewState } from '../../src/shared/artifacts/artifact-viewer-protocol';
import { boardHeightReporter } from '../../src/artifact-viewer/board-height-reporter';

const { buildArtifactViewer } = require('../../scripts/build-artifact-viewer.js') as {
  buildArtifactViewer: (projectDir: string, options?: { outDir?: string }) => Promise<string>;
};

const ORIGIN = 'http://artifact-host.invalid';
const TOKEN = 'b'.repeat(48);
const INSETS = { top: 38, bottom: 52 };
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

interface Board {
  file: string;
  title: string;
  width: number;
  /** What its page shows, for a board that is more than a block `height` tall. */
  body?: string;
  height?: number;
  options?: { label: string; picked?: boolean }[];
}

let viewerDir = '';

test.beforeAll(async () => {
  viewerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-viewer-tab-'));
  await buildArtifactViewer(path.join(__dirname, '..', '..'), { outDir: viewerDir });
});

test.afterAll(() => {
  fs.rmSync(viewerDir, { recursive: true, force: true });
});

async function callViewer(page: Page, method: string, args: unknown[] = []): Promise<unknown> {
  return page.evaluate(({ methodName, methodArgs }) => {
    const viewer = (window as unknown as { __kngViewer: Record<string, (...values: unknown[]) => unknown> }).__kngViewer;
    return viewer[methodName](...methodArgs);
  }, { methodName: method, methodArgs: args });
}

async function takeEvents(page: Page): Promise<ViewerEvent[]> {
  return await callViewer(page, 'next') as ViewerEvent[];
}

async function currentView(page: Page): Promise<ViewerViewState> {
  return await callViewer(page, 'getView') as ViewerViewState;
}

/** Show a version and wait until its boards are the only ones drawn, at the heights they report. */
async function show(page: Page, version: number, view?: ViewerViewState): Promise<void> {
  const shown = await callViewer(page, 'show', [{ version, kind: 'canvas', insets: INSETS, view }]) as ViewerShowResult;
  expect(shown.ok).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
  await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
}

/** Open version 1 of a canvas at 100%, in a view 1000 by 700. */
async function openCanvas(page: Page, versions: Record<number, Board[]>): Promise<void> {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.route((url) => url.origin === ORIGIN, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/viewer/')) {
      const file = path.join(viewerDir, path.basename(pathname));
      return route.fulfill({ status: 200, contentType: CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream', body: fs.readFileSync(file) });
    }
    const asked = new RegExp(`^/a/${TOKEN}/v(\\d+)/(.+)$`).exec(pathname);
    const boards = asked ? versions[Number(asked[1])] : undefined;
    if (!asked || !boards) return route.fulfill({ status: 404, body: '' });
    if (asked[2] === 'canvas.json') {
      const listed = boards.map(({ file, title, width, options }) => ({ file, title, width, options }));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ boards: listed }) });
    }
    const board = boards.find((candidate) => candidate.file === asked[2]);
    const body = board?.body ?? `<div style="height:${board?.height ?? 100}px">${board?.title ?? ''}</div>`;
    return route.fulfill({ status: 200, contentType: CONTENT_TYPES['.html'], body: `<!doctype html><html><body style="margin:0">${body}${boardHeightReporter('*')}</body></html>` });
  });
  await loadViewer(page);
  await show(page, 1);
  await callViewer(page, 'reset', [true]);
  await takeEvents(page);
}

/** A viewer page that has shown nothing yet, as a canvas that is opened again gets. */
async function loadViewer(page: Page): Promise<void> {
  await page.goto(`${ORIGIN}/viewer/index.html?a=${TOKEN}`);
}

function boardNamed(page: Page, title: string): Locator {
  return page.locator('section.board').filter({ has: page.locator('.board-title', { hasText: title }) });
}

async function boxOf(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('nothing drawn there');
  return box;
}

/** Pan until the board's frame starts `top` pixels down the view. */
async function bringTo(page: Page, board: Locator, top: number): Promise<void> {
  const view = await currentView(page);
  const frame = await boxOf(board.locator('.board-frame'));
  await callViewer(page, 'setView', [{ x: view.x, y: view.y + top - frame.y, zoom: view.zoom }]);
  await expect.poll(async () => Math.abs((await boxOf(board.locator('.board-frame'))).y - top)).toBeLessThan(2);
}

const MARK_EVENTS = ['stroke', 'pick', 'pickMissed', 'box'];
function marksIn(events: ViewerEvent[]): string[] {
  return events.map((event) => event.type).filter((type) => MARK_EVENTS.includes(type));
}

test.describe('A canvas board\'s tab', () => {
  test('Play keeps its word and its width, and lights on the live board alone', async ({ page }) => {
    test.setTimeout(30_000);
    await openCanvas(page, { 1: [{ file: 'one.html', title: 'First', width: 600 }, { file: 'two.html', title: 'Second', width: 600 }] });
    const first = boardNamed(page, 'First').locator('.board-play');
    const second = boardNamed(page, 'Second').locator('.board-play');
    await expect(boardNamed(page, 'First').locator('.board-action')).toHaveText(['Fit', 'Copy', 'Play']);
    const still = await boxOf(first);

    await first.click();
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await expect(first).toHaveText('Play');
    const live = await boxOf(first);
    expect(Math.abs(live.width - still.width)).toBeLessThan(0.5);
    expect(Math.abs(live.x - still.x)).toBeLessThan(0.5);

    await test.step('pressing Play on another board moves the light there', async () => {
      await second.click();
      await expect(second).toHaveAttribute('aria-pressed', 'true');
      await expect(first).toHaveAttribute('aria-pressed', 'false');
    });

    const tip = page.locator('.viewer-tip');
    await test.step('live with a tool lit, its tip names no key, and Escape closes the tip alone (#1539)', async () => {
      await callViewer(page, 'setTool', ['draw']);
      await boardNamed(page, 'Second').locator('.board-copy').focus();
      await page.keyboard.press('Tab');
      await expect(tip).toHaveText('Leave this board');
      await expect(tip.locator('kbd')).toHaveCount(0);
      // The chip comes and goes with the tool while the tip shows.
      await callViewer(page, 'setTool', ['none']);
      await expect(tip.locator('kbd')).toHaveText('Esc');
      await callViewer(page, 'setTool', ['select']);
      await expect(tip).toHaveText('Leave this board');
      await expect(tip.locator('kbd')).toHaveCount(0);

      await takeEvents(page);
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
      await expect(second).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Escape');
      // One event for two presses, because the first closed the tip and went no further.
      expect((await takeEvents(page)).map((event) => event.type)).toEqual(['escape']);
      await expect(second).toHaveAttribute('aria-pressed', 'true');
    });

    await test.step('live under the Timeline, its tip names no key either, and Escape closes the tip before the Timeline (#1539)', async () => {
      await callViewer(page, 'setTool', ['none']);
      await callViewer(page, 'setViewOnly', [true]);
      await boardNamed(page, 'Second').locator('.board-copy').focus();
      await page.keyboard.press('Tab');
      await expect(tip).toHaveText('Leave this board');
      await expect(tip.locator('kbd')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
      await page.keyboard.press('Escape');
      expect(await takeEvents(page)).toEqual([{ type: 'viewKey', key: 'escape' }]);
      await expect(second).toHaveAttribute('aria-pressed', 'true');
      await callViewer(page, 'setViewOnly', [false]);
    });

    await test.step('live, its tip says how to leave, and one Escape closes the tip and leaves', async () => {
      await boardNamed(page, 'Second').locator('.board-copy').focus();
      await page.keyboard.press('Tab');
      await expect(tip).toContainText('Leave this board');
      await expect(tip.locator('kbd')).toHaveText('Esc');
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
      await expect(second).toHaveAttribute('aria-pressed', 'false');
    });
  });

  test('Fit zooms to its board, follows the window, and a second press goes back', async ({ page }) => {
    test.setTimeout(60_000);
    await openCanvas(page, {
      1: [
        { file: 'small.html', title: 'Small', width: 240, height: 80 },
        { file: 'wide.html', title: 'Wide', width: 900, height: 300 },
        { file: 'tall.html', title: 'Tall', width: 400, height: 3000 },
      ],
    });
    // Room for 240 at 400%.
    await page.setViewportSize({ width: 1400, height: 900 });
    await callViewer(page, 'reset', [true]);
    const small = boardNamed(page, 'Small');
    const fit = small.locator('.board-fit');
    const before = await currentView(page);

    await test.step('a small board grows to 400%, centered, and lights its own Fit and no other', async () => {
      await fit.click();
      await expect.poll(async () => (await currentView(page)).zoom).toBe(4);
      await expect(fit).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.board-fit[aria-pressed="true"]')).toHaveCount(1);
      await expect.poll(async () => {
        const frame = await boxOf(small.locator('.board-frame'));
        return Math.abs(frame.x + frame.width / 2 - 700);
      }).toBeLessThan(3);
      expect(await currentView(page)).toMatchObject({ fitBoard: 'small.html' });
      expect((await currentView(page)).fit).toBeUndefined();
    });

    await test.step('a smaller window fits it again, still lit', async () => {
      await page.setViewportSize({ width: 600, height: 500 });
      await expect.poll(async () => (await currentView(page)).zoom).toBeLessThan(4);
      await expect.poll(async () => {
        const frame = await boxOf(small.locator('.board-frame'));
        return frame.x >= 0 && frame.x + frame.width <= 600;
      }).toBe(true);
      await expect(fit).toHaveAttribute('aria-pressed', 'true');
      await page.setViewportSize({ width: 1400, height: 900 });
      await expect.poll(async () => (await currentView(page)).zoom).toBe(4);
    });

    await test.step('pressed again, the zoom and the place come back and nothing is lit', async () => {
      await fit.click();
      await expect.poll(() => currentView(page)).toEqual(before);
      await expect(page.locator('.board-fit[aria-pressed="true"]')).toHaveCount(0);
    });

    await test.step('a tall board fits its width from the top with room for its side tab, and a scroll ends the fit with no jump', async () => {
      const tall = boardNamed(page, 'Tall');
      await bringTo(page, tall, 120);
      await tall.locator('.board-fit').click();
      await expect.poll(async () => (await currentView(page)).fitBoard).toBe('tall.html');
      await expect.poll(async () => (await boxOf(tall.locator('.board-header'))).y).toBeGreaterThanOrEqual(INSETS.top - 1);
      await expect(tall.locator('.board-side-tab')).toHaveAttribute('data-hidden', 'false');
      const fitted = await currentView(page);
      expect(fitted.zoom).toBe(1);
      await page.mouse.move(500, 400);
      await page.mouse.wheel(0, 200);
      await expect(tall.locator('.board-fit')).toHaveAttribute('aria-pressed', 'false');
      const scrolled = await currentView(page);
      expect(scrolled).toMatchObject({ x: fitted.x, zoom: 1 });
      expect(Math.abs(fitted.y - scrolled.y - 200)).toBeLessThan(2);
    });

    await test.step('a canvas that opens on a fitted board is fitted to it again, and a press there goes to 100%', async () => {
      await show(page, 1, { x: 0, y: 0, zoom: 1, fitBoard: 'small.html' });
      await expect(fit).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(async () => (await currentView(page)).zoom).toBe(4);
      // It has no place before the fit to go back to.
      await fit.click();
      await expect.poll(async () => (await currentView(page)).zoom).toBe(1);
      expect((await currentView(page)).fitBoard).toBeUndefined();
      await expect(page.locator('.board-fit[aria-pressed="true"]')).toHaveCount(0);
    });

    await test.step('a picture of a mark off screen puts the board\'s Fit back with the view', async () => {
      await callViewer(page, 'reset', [true]);
      await fit.click();
      await expect.poll(async () => (await currentView(page)).fitBoard).toBe('small.html');
      const fitted = await currentView(page);
      // Far down the tall board, so the picture has to move the canvas.
      await callViewer(page, 'setMarks', [[{ number: 1, board: 2, strokes: [[{ x: 10, y: 2000 }, { x: 60, y: 2000 }]] }]]);
      expect(await callViewer(page, 'showMarks')).toBe(true);
      expect(await callViewer(page, 'returnFromMarks')).toEqual(fitted);
      expect(await currentView(page)).toEqual(fitted);
      await expect(fit).toHaveAttribute('aria-pressed', 'true');
      await page.setViewportSize({ width: 600, height: 500 });
      await expect.poll(async () => (await currentView(page)).zoom).toBeLessThan(4);
      await page.setViewportSize({ width: 1400, height: 900 });
      await expect.poll(() => currentView(page)).toEqual(fitted);
      await callViewer(page, 'setMarks', [[]]);
    });

    await test.step('Fit view ends a board\'s Fit, and the window then keeps Fit view', async () => {
      await callViewer(page, 'fitView', [true]);
      await expect(page.locator('.board-fit[aria-pressed="true"]')).toHaveCount(0);
      expect((await currentView(page)).fitBoard).toBeUndefined();
      const whole = await currentView(page);
      expect(whole.fit).toBe('view');
      await page.setViewportSize({ width: 1000, height: 700 });
      await expect.poll(async () => (await currentView(page)).zoom).toBeLessThan(whole.zoom);
      const smaller = await currentView(page);
      expect(smaller.fit).toBe('view');
      expect(smaller.fitBoard).toBeUndefined();
      await page.setViewportSize({ width: 1400, height: 900 });
      await expect.poll(() => currentView(page)).toEqual(whole);
    });

    await test.step('a double click on Fit makes no board live, wherever the boards went under it', async () => {
      await callViewer(page, 'reset', [true]);
      // The wide board's frame grows over the place its own Fit button was, so the second press is on a page.
      const wideFit = boardNamed(page, 'Wide').locator('.board-fit');
      const button = await boxOf(wideFit);
      const point = { x: button.x + button.width / 2, y: button.y + button.height / 2 };
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.up();
      await expect(wideFit).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(() => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.board-frame') !== null, point)).toBe(true);
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
      await expect(page.locator('section.board[data-live="true"]')).toHaveCount(0);
    });

    await test.step('a Fit pressed while another still glides goes back to where that one was headed', async () => {
      const wideFit = boardNamed(page, 'Wide').locator('.board-fit');
      await callViewer(page, 'reset', [true]);
      await wideFit.click();
      const wideView = await currentView(page);
      expect(wideView.fitBoard).toBe('wide.html');
      // Home again with motion on. The view is already there, so nothing glides yet.
      await wideFit.click();
      await callViewer(page, 'reset', [false]);
      // Both presses in one task, so the first glide cannot end between them.
      await page.evaluate(() => {
        const press = (title: string) => {
          const board = [...document.querySelectorAll('section.board')].find((section) => section.querySelector('.board-title')?.textContent === title);
          board?.querySelector<HTMLElement>('.board-fit')?.click();
        };
        press('Wide');
        press('Small');
      });
      await expect.poll(async () => (await currentView(page)).zoom).toBe(4);
      await fit.click();
      await expect.poll(async () => {
        const back = await currentView(page);
        return Math.abs(back.x - wideView.x) + Math.abs(back.y - wideView.y) + Math.abs(back.zoom - wideView.zoom);
      }).toBeLessThan(1);
    });
  });

  test('a board\'s Fit holds across new versions, and a second press still returns to the board that was being read', async ({ page }) => {
    test.setTimeout(45_000);
    const board = (name: string, height: number): Board => ({ file: `${name.toLowerCase()}.html`, title: name, width: 600, height });
    await openCanvas(page, {
      1: [board('Above', 300), board('Read', 300), board('Below', 1200)],
      2: [board('New', 200), board('Above', 700), board('Read', 500), board('Below', 1200)],
      3: [board('New', 200), board('Above', 1100), board('Read', 500), board('Below', 1200)],
    });
    const read = () => page.locator('section.board:not([data-leaving])').filter({ has: page.locator('.board-title', { hasText: 'Read' }) });
    const readTop = async () => (await boxOf(read().locator('.board-frame'))).y;
    const heightOf = (title: string) => boardNamed(page, title).locator('iframe').evaluate((frame) => (frame as HTMLElement).style.height);

    await test.step('a version that resizes the board and adds one above it fits it again, still lit', async () => {
      await bringTo(page, read(), 160);
      await read().locator('.board-fit').click();
      await expect.poll(async () => (await currentView(page)).fitBoard).toBe('read.html');
      const zoom = (await currentView(page)).zoom;
      await show(page, 2);
      await expect.poll(() => heightOf('Read')).toBe('500px');
      await expect.poll(() => heightOf('Above')).toBe('700px');
      await expect(read().locator('.board-fit')).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(async () => (await currentView(page)).zoom).toBeLessThan(zoom);
      expect((await currentView(page)).fitBoard).toBe('read.html');
      // Header and page, centered between the floating controls.
      await expect.poll(async () => {
        const header = await boxOf(read().locator('.board-header'));
        const frame = await boxOf(read().locator('.board-frame'));
        const rows = { top: INSETS.top + 24, bottom: 700 - INSETS.bottom - 8 };
        return Math.abs((header.y + frame.y + frame.height) / 2 - (rows.top + rows.bottom) / 2);
      }).toBeLessThan(4);
    });

    await test.step('the second press puts the board back where it was on screen', async () => {
      await read().locator('.board-fit').click();
      await expect.poll(async () => Math.abs(await readTop() - 160)).toBeLessThan(2);
      expect((await currentView(page)).zoom).toBe(1);
    });

    await test.step('a Fit pressed while the next version is still loading returns there too', async () => {
      let release = () => {};
      const released = new Promise<void>((resolve) => { release = resolve; });
      await page.route((url) => url.pathname.includes('/v3/') && url.pathname.endsWith('.html'), async (route) => {
        await released;
        await route.fallback();
      });
      const shown = await callViewer(page, 'show', [{ version: 3, kind: 'canvas', insets: INSETS }]) as ViewerShowResult;
      expect(shown.ok).toBe(true);
      // The version before stays drawn over the next one, which is what is being pressed.
      const stillLoading = await read().locator('.board-fit').evaluate((button) => {
        const leaving = document.querySelectorAll('section.board[data-leaving]').length;
        (button as HTMLElement).click();
        return leaving;
      });
      expect(stillLoading).toBe(4);
      release();
      await expect(page.locator('section.board[data-leaving]')).toHaveCount(0);
      await expect.poll(() => heightOf('Above')).toBe('1100px');
      await expect.poll(() => heightOf('Read')).toBe('500px');
      await expect(read().locator('.board-fit')).toHaveAttribute('aria-pressed', 'true');
      await read().locator('.board-fit').click();
      await expect.poll(async () => Math.abs(await readTop() - 160)).toBeLessThan(2);
    });
  });

  test('a fit past the canvas\'s edge stays there: under a wheel that moves nothing, and when the canvas is opened again', async ({ page }) => {
    test.setTimeout(45_000);
    await openCanvas(page, {
      1: [{ file: 'panorama.html', title: 'Panorama', width: 3000, height: 600 }, { file: 'chip.html', title: 'Chip', width: 240, height: 200 }],
    });
    const chip = boardNamed(page, 'Chip');
    await chip.locator('.board-fit').click();
    await expect.poll(async () => (await currentView(page)).fitBoard).toBe('chip.html');
    const fitted = await currentView(page);
    // Centering the narrow board puts the canvas right of its own left edge, which no pan reaches.
    expect(fitted.x).toBeGreaterThan(20);
    await page.evaluate(() => {
      const heard = window as unknown as { wheels: number };
      heard.wheels = 0;
      document.getElementById('canvas')?.addEventListener('wheel', () => { heard.wheels += 1; });
    });
    const wheels = () => page.evaluate(() => (window as unknown as { wheels: number }).wheels);
    await page.mouse.move(500, 400);

    await test.step('a wheel further past the edge moves nothing and leaves the fit lit', async () => {
      await page.mouse.wheel(-200, 0);
      await expect.poll(wheels).toBe(1);
      await expect(chip.locator('.board-fit')).toHaveAttribute('aria-pressed', 'true');
      expect(await currentView(page)).toEqual(fitted);
    });

    let kept = fitted;
    await test.step('a scroll ends the fit and names the board the view was put by', async () => {
      await page.mouse.wheel(0, -40);
      await expect(chip.locator('.board-fit')).toHaveAttribute('aria-pressed', 'false');
      kept = await currentView(page);
      expect(kept).toMatchObject({ x: fitted.x, restBoard: 'chip.html' });
      expect(kept.fitBoard).toBeUndefined();
    });

    await test.step('opened again it comes back there, and without the board\'s name it would be pulled to the edge', async () => {
      const reopened = async (view: ViewerViewState) => {
        await loadViewer(page);
        await show(page, 1, view);
        await expect.poll(async () => (await boardNamed(page, 'Chip').locator('iframe').evaluate((frame) => (frame as HTMLElement).style.height))).toBe('200px');
        return (await currentView(page)).x;
      };
      expect(Math.abs(await reopened(kept) - kept.x)).toBeLessThan(1);
      expect(await reopened({ x: kept.x, y: kept.y, zoom: kept.zoom })).toBeLessThanOrEqual(0);
    });
  });

  test('a tall board\'s side tab keeps its words, and a board mostly panned away keeps only its icons', async ({ page }) => {
    test.setTimeout(30_000);
    await openCanvas(page, {
      1: [
        { file: 'receipt.html', title: 'Order total and delivery summary on the cart page', width: 240, height: 900, options: [{ label: 'Compact' }, { label: 'Roomy' }] },
        { file: 'dashboard.html', title: 'Dashboard', width: 1600, height: 300 },
        { file: 'panorama.html', title: 'Panorama', width: 3000, height: 300 },
      ],
    });

    await test.step('the tab on the side is not in the header, so a header out of room takes nothing from it', async () => {
      const receipt = boardNamed(page, 'Order total');
      await expect(receipt).toHaveAttribute('data-tab', 'side');
      await expect.poll(() => receipt.locator('.board-title').evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
      await expect(receipt.locator('.board-actions[data-icons]')).toHaveCount(0);
    });

    await test.step('a board wider than the view, panned until little of it shows, drops the words', async () => {
      const dashboard = boardNamed(page, 'Dashboard');
      await expect(dashboard.locator('.board-actions[data-icons]')).toHaveCount(0);
      const view = await currentView(page);
      const frame = await boxOf(dashboard.locator('.board-frame'));
      // 200 of its 1600 pixels left at the view's left edge.
      await callViewer(page, 'setView', [{ x: view.x + 200 - (frame.x + frame.width), y: view.y - frame.y + 160, zoom: 1 }]);
      await expect.poll(async () => {
        const box = await boxOf(dashboard.locator('.board-frame'));
        return Math.round(box.x + box.width);
      }).toBeLessThan(202);
      await expect(dashboard.locator('.board-actions[data-icons]')).toHaveCount(1);
    });
  });

  test('a narrow header drops the buttons\' words first, then cuts the title, then keeps the chip\'s mark alone', async ({ page }) => {
    test.setTimeout(30_000);
    const options = [{ label: 'Compact' }, { label: 'Roomy' }];
    const title = 'Order total on the cart';
    await openCanvas(page, {
      1: [
        { file: 'roomy.html', title, width: 640, options },
        // Between where the words go and where the title is cut, for a wider or narrower system font.
        { file: 'narrow.html', title, width: 360, options },
        { file: 'least.html', title, width: 240, options },
      ],
    });
    const boards = page.locator('section.board');
    const titleIsCut = (index: number) => boards.nth(index).locator('.board-title').evaluate((element) => element.scrollWidth > element.clientWidth);
    const steps = [
      { icons: false, cut: false, mark: false },
      { icons: true, cut: false, mark: false },
      { icons: true, cut: true, mark: true },
    ];
    for (const [index, expected] of steps.entries()) {
      const board = boards.nth(index);
      await expect(board.locator('.board-actions[data-icons]')).toHaveCount(expected.icons ? 1 : 0);
      await expect(board.locator('.board-status[data-icon-only]')).toHaveCount(expected.mark ? 1 : 0);
      expect(await titleIsCut(index)).toBe(expected.cut);
      // Out of sight or not, each button still has its name, and nothing runs under the tab.
      await expect(board.getByRole('button', { name: 'Fit' })).toBeVisible();
      const chip = await boxOf(board.locator('.board-status'));
      expect(chip.x + chip.width).toBeLessThanOrEqual((await boxOf(board.locator('.board-actions'))).x);
    }

    await test.step('Copy has a tip only once its word is gone', async () => {
      const tip = page.locator('.viewer-tip');
      for (const [index, expected] of [[0, null], [1, 'Copy']] as const) {
        const board = boards.nth(index);
        await board.locator('.board-fit').focus();
        await page.keyboard.press('Tab');
        await expect(board.locator('.board-copy')).toBeFocused();
        if (expected === null) await expect(tip).toHaveCount(0);
        else await expect(tip).toHaveText(expected);
        // The next button's tip shows, so tips were working.
        await page.keyboard.press('Tab');
        await expect(tip).toHaveText('Click and type in this board');
      }
    });
  });

  test('with Draw or Select on, Fit, Copy and Play each work on the first press and mark nothing', async ({ page }) => {
    test.setTimeout(30_000);
    await openCanvas(page, { 1: [{ file: 'one.html', title: 'First', width: 600, height: 200 }] });
    const board = boardNamed(page, 'First');
    for (const tool of ['draw', 'select']) {
      await test.step(tool, async () => {
        await callViewer(page, 'setTool', [tool]);
        await takeEvents(page);
        await board.locator('.board-copy').click();
        await board.locator('.board-fit').click();
        await expect(board.locator('.board-fit')).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('#canvas')).toHaveAttribute('data-tool', tool);
        await board.locator('.board-play').click();
        const seen: ViewerEvent[] = [];
        await expect.poll(async () => {
          seen.push(...await takeEvents(page));
          return seen.map((event) => event.type);
        }).toEqual(expect.arrayContaining(['copyBoard', 'live']));
        expect(marksIn(seen)).toEqual([]);
        await callViewer(page, 'setLive', [null]);
        await callViewer(page, 'reset', [true]);
      });
    }
  });
});

test.describe('A live board while a tool is on', () => {
  const PAGE_BODY = `<style>body > * { position: absolute; margin: 0; box-sizing: border-box; }</style>
    <button id="add" style="left:20px;top:20px;width:120px;height:40px">Add</button>
    <button id="off" disabled style="left:20px;top:80px;width:120px;height:40px">Off</button>
    <input id="field" value="ab" style="left:200px;top:20px;width:200px;height:40px">
    <p id="words" style="left:200px;top:80px;width:200px;height:40px">Some words</p>
    <div style="left:0;top:0;width:1px;height:240px"></div>
    <script>window.added = 0; document.getElementById('add').addEventListener('click', () => { window.added += 1; });</script>`;

  test('a click works its buttons and fields and typing goes to the page, while a drag still marks', async ({ page }) => {
    test.setTimeout(45_000);
    await openCanvas(page, { 1: [{ file: 'form.html', title: 'Form', width: 600, body: PAGE_BODY }] });
    const board = boardNamed(page, 'Form');
    const form = page.frames().find((frame) => frame.url().endsWith('/form.html')) as Frame;
    const added = () => form.evaluate(() => (window as unknown as { added: number }).added);
    const value = () => form.evaluate(() => (document.getElementById('field') as HTMLInputElement).value);
    const spot = async (left: number, top: number) => {
      const frame = await boxOf(board.locator('iframe'));
      return { x: frame.x + left, y: frame.y + top };
    };
    const click = async (left: number, top: number) => {
      const { x, y } = await spot(left, top);
      await page.mouse.click(x, y);
    };
    await callViewer(page, 'setToolKeys', [{ combos: { draw: '1', select: '2' }, isMac: false }]);
    await callViewer(page, 'setLive', [0]);
    await callViewer(page, 'setTool', ['select']);
    await expect(board.locator('.board-shield')).toBeVisible();
    await takeEvents(page);
    const seen: ViewerEvent[] = [];
    const seenTypes = async () => {
      seen.push(...await takeEvents(page));
      return seen.map((event) => event.type).filter((type) => MARK_EVENTS.includes(type) || type === 'tool');
    };

    await test.step('Select: a button is pressed once per click, and nothing is picked', async () => {
      await click(80, 40);
      await expect.poll(added).toBe(1);
      const { x, y } = await spot(80, 40);
      await page.mouse.click(x, y, { clickCount: 3 });
      await expect.poll(added).toBe(4);
    });

    await test.step('a field takes the click, then what is typed, and 1 and 2 are not hotkeys there', async () => {
      await click(380, 40);
      await expect.poll(() => form.evaluate(() => document.hasFocus() && document.activeElement?.id)).toBe('field');
      await page.keyboard.type('12');
      await expect.poll(value).toBe('ab12');
      // What an IME or the emoji panel commits comes with no key, and only to a frame the browser holds as focused.
      await page.keyboard.insertText('\u65e5\u672c');
      await expect.poll(value).toBe('ab12\u65e5\u672c');
    });

    await test.step('words and a button that is off are picked, and the keyboard is the canvas\'s again', async () => {
      await click(300, 100);
      // The button and the field above picked nothing, or theirs would be here first.
      await expect.poll(seenTypes).toEqual(['pick']);
      await click(80, 100);
      await expect.poll(seenTypes).toEqual(['pick', 'pick']);
      await page.keyboard.press('1');
      await expect.poll(seenTypes).toEqual(['pick', 'pick', 'tool']);
      expect(await value()).toBe('ab12\u65e5\u672c');
    });

    await test.step('Draw: a click on the button presses it, one on words does nothing, and a drag from the button is a stroke', async () => {
      await callViewer(page, 'setTool', ['draw']);
      seen.length = 0;
      await click(80, 40);
      await expect.poll(added).toBe(5);
      await click(300, 100);
      const from = await spot(80, 40);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 60, from.y + 50, { steps: 6 });
      await page.mouse.up();
      await expect.poll(seenTypes).toEqual(['stroke']);
      expect(await added()).toBe(5);
      await expect(board).toHaveAttribute('data-live', 'true');
    });

    await test.step('still again, a click picks the button and does not press it', async () => {
      await callViewer(page, 'setLive', [null]);
      await callViewer(page, 'setTool', ['select']);
      seen.length = 0;
      await click(80, 40);
      await expect.poll(seenTypes).toEqual(['pick']);
      expect(await added()).toBe(5);
    });
  });

  /** A canvas of one live board with Select on, and clicks in the board's own pixels. */
  async function openLive(page: Page, body: string) {
    await openCanvas(page, { 1: [{ file: 'live.html', title: 'Live', width: 600, body }] });
    const board = boardNamed(page, 'Live');
    await callViewer(page, 'setLive', [0]);
    await callViewer(page, 'setTool', ['select']);
    await expect(board.locator('.board-shield')).toBeVisible();
    await takeEvents(page);
    const spot = async (left: number, top: number) => {
      const frame = await boxOf(board.locator('iframe'));
      return { x: frame.x + left, y: frame.y + top };
    };
    const click = async (left: number, top: number) => {
      const { x, y } = await spot(left, top);
      await page.mouse.click(x, y);
    };
    const seen: ViewerEvent[] = [];
    /** Waits for the next events when none are queued, so call it only when one is due. */
    const picks = async () => {
      seen.push(...await takeEvents(page));
      // Without the picks a double click took back.
      const withdrawn = seen.flatMap((event) => (event.type === 'pickWithdrawn' ? [event.pickId] : []));
      return seen.flatMap((event) => (event.type === 'pick' && !withdrawn.includes(event.pickId) ? [{ x: Math.round(event.x), y: Math.round(event.y) }] : []));
    };
    return { board, spot, click, picks, seen };
  }

  const CONTROLS_BODY = `<style>body > * { position: absolute; margin: 0; box-sizing: border-box; left: 20px; width: 160px; height: 40px; }</style>
    <div id="card" style="top:20px;cursor:pointer">Card</div>
    <div id="tab" role="tab" style="top:80px">Tab</div>
    <label for="name" style="top:140px">Name</label>
    <input id="name" style="top:140px;left:220px">
    <button id="host" style="top:200px;padding:0"><x-inner style="display:block;height:36px"></x-inner></button>
    <label id="off-label" for="off-box" style="top:260px">Off</label>
    <input id="off-box" type="checkbox" disabled style="top:260px;left:220px;width:20px">
    <p id="words" style="top:380px">Some words</p>
    <script>
      document.querySelector('x-inner').attachShadow({ mode: 'open' }).innerHTML = '<span style="display:block;height:100%">Inside</span>';
      window.hits = { card: 0, tab: 0, host: 0, 'off-label': 0 };
      for (const id of ['card', 'tab', 'host', 'off-label']) document.getElementById(id).addEventListener('click', () => { window.hits[id] += 1; });
    </script>`;

  test('Select works every kind of control once, picks what takes no click, and never both', async ({ page }) => {
    test.setTimeout(45_000);
    const live = await openLive(page, CONTROLS_BODY);
    const form = page.frames().find((frame) => frame.url().endsWith('/live.html')) as Frame;
    const hits = () => form.evaluate(() => (window as unknown as { hits: Record<string, number> }).hits);
    const focusedField = () => form.evaluate(() => document.hasFocus() && document.activeElement?.id);

    await test.step('a box with a pointer cursor and a tab by its role are pressed', async () => {
      await live.click(100, 40);
      await expect.poll(async () => (await hits()).card).toBe(1);
      await live.click(100, 100);
      await expect.poll(async () => (await hits()).tab).toBe(1);
    });

    await test.step('a button whose content draws in a shadow root is pressed from inside it', async () => {
      await live.click(60, 218);
      await expect.poll(async () => (await hits()).host).toBe(1);
    });

    await test.step('a label brings the keyboard to its field', async () => {
      await live.click(40, 160);
      await expect.poll(focusedField).toBe('name');
    });

    await test.step('a double click on a field leaves it focused', async () => {
      await live.click(100, 400);
      // The controls above picked nothing, or theirs would be here before this one.
      await expect.poll(live.picks).toEqual([{ x: 100, y: 400 }]);
      await expect.poll(focusedField).toBe(false);
      const { x, y } = await live.spot(260, 160);
      await page.mouse.dblclick(x, y);
      await expect.poll(focusedField).toBe('name');
    });

    await test.step('a label of a checkbox that is off presses nothing and picks', async () => {
      live.seen.length = 0;
      await live.click(40, 280);
      await expect.poll(live.picks).toEqual([{ x: 40, y: 280 }]);
      expect((await hits())['off-label']).toBe(0);
    });
  });

  test('a button that is slow to answer its click is pressed once and not picked as well', async () => {
    test.setTimeout(45_000);
    // The app keeps a sandboxed board in a process of its own, so a busy board leaves the viewer's
    // clock running. A headless browser keeps both in one unless it is told otherwise.
    const browser = await chromium.launch({ args: ['--site-per-process'] });
    try {
      const page = await browser.newPage();
      const live = await openLive(page, `<button id="slow" style="position:absolute;left:20px;top:20px;width:160px;height:40px">Slow</button>
        <p style="position:absolute;left:20px;top:80px;margin:0">Some words</p>
        <script>window.pressed = 0; document.getElementById('slow').addEventListener('click', () => {
          const until = performance.now() + 1500;
          while (performance.now() < until);
          window.pressed += 1;
        });</script>`);
      const form = page.frames().find((frame) => frame.url().endsWith('/live.html')) as Frame;
      await page.evaluate(() => {
        const clock = window as unknown as { longestStall: number };
        clock.longestStall = 0;
        let last = performance.now();
        window.setInterval(() => {
          clock.longestStall = Math.max(clock.longestStall, performance.now() - last);
          last = performance.now();
        }, 50);
      });
      await live.click(100, 40);
      await expect.poll(() => form.evaluate(() => (window as unknown as { pressed: number }).pressed)).toBe(1);
      // Without this the board and the viewer share a thread, and the case below cannot happen.
      expect(await page.evaluate(() => (window as unknown as { longestStall: number }).longestStall)).toBeLessThan(1000);
      // A wrong pick would have been sent while the button ran, so it would be here before this one.
      await live.click(100, 90);
      await expect.poll(async () => (await live.picks()).some((pick) => pick.y === 90)).toBe(true);
      expect(live.seen.filter((event) => event.type === 'pick')).toHaveLength(1);
    } finally {
      await browser.close();
    }
  });

  test('a board that never answers is picked where it was clicked, and a double click leaves no pick behind', async ({ page }) => {
    test.setTimeout(45_000);
    // Registered before the reporter the server adds, so the viewer's press never reaches it.
    const live = await openLive(page, `<div style="height:1500px">Silent</div>
      <script>addEventListener('message', (event) => { if (event.data?.kngPress) event.stopImmediatePropagation(); }, true);</script>`);

    await test.step('one click gives one pick, at the board point clicked, though the canvas moved since', async () => {
      const before = (await currentView(page)).y;
      await live.click(100, 300);
      await page.mouse.wheel(0, 200);
      await expect.poll(async () => (await currentView(page)).y).toBe(before - 200);
      await expect.poll(live.picks).toEqual([{ x: 100, y: 300 }]);
      // The canvas had moved before the pick was sent.
      const types = live.seen.map((event) => event.type);
      expect(types.indexOf('moving')).toBeGreaterThanOrEqual(0);
      expect(types.indexOf('moving')).toBeLessThan(types.indexOf('pick'));
    });

    await test.step('a double click leaves no pick behind', async () => {
      live.seen.length = 0;
      const { x, y } = await live.spot(100, 350);
      await page.mouse.dblclick(x, y);
      // A later click's pick is sent after any the double click left waiting.
      await live.click(300, 400);
      await expect.poll(async () => (await live.picks()).some((pick) => pick.x === 300)).toBe(true);
      expect(live.seen.filter((event) => event.type === 'pick')).toHaveLength(1);
    });

    await test.step('Escape before the board answers leaves no pick behind (#1539)', async () => {
      live.seen.length = 0;
      await live.click(100, 350);
      await page.keyboard.press('Escape');
      await live.click(300, 400);
      await expect.poll(async () => (await live.picks()).some((pick) => pick.x === 300)).toBe(true);
      expect(live.seen.filter((event) => event.type === 'pick')).toHaveLength(1);
      expect(live.seen.filter((event) => event.type === 'escape')).toHaveLength(1);
    });
  });
});

test.describe('The place across a version', () => {
  test('the board being read holds still, and when it was settled the next one takes its spot', async ({ page }) => {
    test.setTimeout(45_000);
    const board = (name: string, picked = false): Board => ({
      file: `${name.toLowerCase()}.html`, title: name, width: 600, height: 600, options: [{ label: 'Compact', picked }, { label: 'Roomy' }],
    });
    await openCanvas(page, {
      1: [board('Start'), board('One'), board('Two'), board('Three'), board('Four')],
      2: [board('Start'), board('One'), board('Three'), board('Four'), board('Two', true)],
      3: [board('Start'), board('Three'), board('Four'), board('Two', true), board('One', true)],
      4: [board('Start'), board('Four'), board('Two', true), board('One', true), board('Three', true)],
      5: [board('Start'), board('Two', true), board('One', true), board('Three', true), board('Four', true)],
    });
    const topOf = async (name: string) => (await boxOf(boardNamed(page, name).locator('.board-frame'))).y;

    await test.step('Two fills most of the view and is settled: Three starts where Two did', async () => {
      // One still shows above it: the board at the top of the view is not the one being read.
      await bringTo(page, boardNamed(page, 'Two'), 160);
      await show(page, 2);
      await expect.poll(async () => Math.abs(await topOf('Three') - 160)).toBeLessThan(2);
    });

    await test.step('a board above it goes: Three does not move', async () => {
      await show(page, 3);
      await expect.poll(async () => Math.abs(await topOf('Three') - 160)).toBeLessThan(2);
    });

    await test.step('Three had its own Fit on and is settled: the fit ends and the zoom stays', async () => {
      await boardNamed(page, 'Three').locator('.board-fit').click();
      await expect.poll(async () => (await currentView(page)).fitBoard).toBe('three.html');
      await expect(page.locator('html')).toHaveAttribute('data-viewer-state', 'laid-out');
      // Read once the glide is over, when two reads agree.
      let zoom = 0;
      await expect.poll(async () => {
        const previous = zoom;
        zoom = (await currentView(page)).zoom;
        return zoom === previous;
      }, { intervals: [250] }).toBe(true);
      await show(page, 4);
      await expect(page.locator('.board-fit[aria-pressed="true"]')).toHaveCount(0);
      expect((await currentView(page)).zoom).toBe(zoom);
      await expect.poll(async () => {
        const top = await topOf('Four');
        return top > 0 && top < 350;
      }).toBe(true);
    });

    await test.step('Four is settled while scrolled past its top: the board taking its spot shows its title', async () => {
      await callViewer(page, 'reset', [true]);
      await bringTo(page, boardNamed(page, 'Four'), -200);
      await show(page, 5);
      const headerTop = async () => (await boxOf(boardNamed(page, 'Two').locator('.board-header'))).y;
      await expect.poll(headerTop).toBeGreaterThanOrEqual(INSETS.top - 1);
      expect(await headerTop()).toBeLessThan(INSETS.top + 40);
    });
  });
});
