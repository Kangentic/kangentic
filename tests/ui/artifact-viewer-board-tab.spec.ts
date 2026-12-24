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
import { test, expect, type Frame, type Locator, type Page } from '@playwright/test';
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
  await page.goto(`${ORIGIN}/viewer/index.html?a=${TOKEN}`);
  await show(page, 1);
  await callViewer(page, 'reset', [true]);
  await takeEvents(page);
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

    await test.step('live, its tip says how to leave, and one Escape closes the tip and leaves', async () => {
      await boardNamed(page, 'Second').locator('.board-copy').focus();
      await page.keyboard.press('Tab');
      const tip = page.locator('.viewer-tip');
      await expect(tip).toContainText('Leave this board');
      await expect(tip.locator('kbd')).toHaveText('Esc');
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
      await expect(second).toHaveAttribute('aria-pressed', 'false');
    });
  });

  test('Fit zooms to its board, follows the window, and a second press goes back', async ({ page }) => {
    test.setTimeout(45_000);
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

    await test.step('a canvas that opens on a fitted board is fitted to it again', async () => {
      await show(page, 1, { x: 0, y: 0, zoom: 1, fitBoard: 'small.html' });
      await expect(fit).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(async () => (await currentView(page)).zoom).toBe(4);
    });

    await test.step('a double click on Fit makes no board live, wherever the boards went under it', async () => {
      await callViewer(page, 'reset', [true]);
      await fit.dblclick();
      await expect(page.locator('section.board[data-live="true"]')).toHaveCount(0);
    });
  });

  test('a narrow header drops the buttons\' words first, then cuts the title, then keeps the chip\'s mark alone', async ({ page }) => {
    test.setTimeout(30_000);
    const options = [{ label: 'Compact' }, { label: 'Roomy' }];
    const title = 'Order total on the cart';
    await openCanvas(page, {
      1: [
        { file: 'roomy.html', title, width: 640, options },
        { file: 'narrow.html', title, width: 390, options },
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
  });
});
