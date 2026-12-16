/**
 * A claude.ai Design canvas saved as a canvas. Without it a person who opens a canvas link
 * gets claude.ai's toolbar over blank boxes, and a board that went missing would look like
 * one that was never there. The scripts themselves run in a real browser in
 * tests/ui/claude-canvas-original.spec.ts; here the frames are stand-ins.
 */
import { readFileSync } from 'node:fs';
import type { WebContents, WebFrameMain } from 'electron';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reports = vi.hoisted(() => ({ reportHandledMessage: vi.fn((..._args: unknown[]) => true) }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledMessage: reports.reportHandledMessage }));

import { reportClaudeLayout, resetClaudeLayoutReports } from '../../src/main/artifacts/local/claude-layout-report';
import { boardSlug, canvasBoardList, canvasOriginalFiles, originalFromClaudeCanvas, type ClaudeBoard } from '../../src/main/artifacts/local/claude-canvas-original';
import type { ArtifactFileInput } from '../../src/main/artifacts/local/local-artifact-store';
import { MAX_CANVAS_BOARDS, parseCanvasManifest, type CanvasBoard } from '../../src/shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_VERSION_BYTES } from '../../src/shared/artifacts/local-artifacts';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

function textOf(files: readonly ArtifactFileInput[], path: string): string {
  const file = files.find((entry) => entry.path === path);
  if (!file || !('bytes' in file)) throw new Error(`${path} was not written`);
  return file.bytes.toString('utf8');
}

function boardsIn(files: readonly ArtifactFileInput[]): CanvasBoard[] {
  const parsed = parseCanvasManifest(textOf(files, 'canvas.json'));
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.manifest.boards;
}

function board(file: string, overrides: Partial<ClaudeBoard> = {}): ClaudeBoard {
  return { file, title: file, width: 800, height: 600, ...overrides };
}

describe('reportClaudeLayout', () => {
  beforeEach(() => {
    reports.reportHandledMessage.mockClear();
    resetClaudeLayoutReports();
  });

  it('counts a part as sent only once a report went, so one made while reporting was off is made again', () => {
    reports.reportHandledMessage.mockReturnValueOnce(false);
    reportClaudeLayout('no_board_read');
    reportClaudeLayout('no_board_read');
    reportClaudeLayout('no_board_read');
    expect(reports.reportHandledMessage).toHaveBeenCalledTimes(2);
  });
});

describe('canvasBoardList', () => {
  it('follows the canvas\'s order page by page, then adds boards it does not order', () => {
    const boards = canvasBoardList({
      pages: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
      order: ['Later.dc.html', 'Main.dc.html', 'Gone.dc.html', 'Card.dc.html'],
      boards: {
        'Main.dc.html': { w: 1440, h: 935, title: 'How it works' },
        'Card.dc.html': { w: 100, h: 50 },
        'Later.dc.html': { w: 9000, h: 700, page: 'two' },
        'Loose.dc.html': { w: 640.4, h: 480 },
      },
    }, [{ file: 'Unlisted.dc.html', title: 'Only on the page', width: 700, height: 300 }]);
    expect(boards.map((entry) => [entry.title, entry.width, entry.height])).toEqual([
      ['How it works', 1440, 935],
      ['Card', 240, 50],
      ['Loose', 640, 480],
      ['Only on the page', 700, 300],
      ['Later', 3840, 700],
    ]);
  });

  it('puts a board with no page on the first even when a page without an id sits after it', () => {
    const boards = canvasBoardList({
      pages: [{ id: 'one' }, { name: 'No id' }, { id: 'three' }],
      order: ['Loose.dc.html', 'First.dc.html', 'Third.dc.html'],
      boards: { 'Loose.dc.html': {}, 'First.dc.html': { page: 'one' }, 'Third.dc.html': { page: 'three' } },
    }, []);
    expect(boards.map((entry) => entry.file)).toEqual(['Loose.dc.html', 'First.dc.html', 'Third.dc.html']);
  });

  it('replays a real claude.ai project file: its order, titles and sizes, with no pages', () => {
    const project: unknown = JSON.parse(readFileSync(new URL('../fixtures/claude-canvas-project.json', import.meta.url), 'utf8'));
    expect(canvasBoardList(project, []).map((entry) => [entry.title, entry.width, entry.height])).toEqual([
      ['Overview', 1700, 560],
      ['First option', 1700, 3410],
      ['Second option', 1700, 3500],
      ['Third option', 1700, 2000],
    ]);
  });

  it('keeps a hostile or odd list from naming, sizing or shaping a board past what a canvas may hold', () => {
    const boards = canvasBoardList({
      boards: {
        'Tall.dc.html': { w: 800, h: 90_000, title: '  Line\none\t two\u0007  ' },
        'Long.dc.html': { title: 'a'.repeat(300) },
        // A size that is not a positive number, and a title that is not text, fall back to what the page shows.
        'Odd.dc.html': { w: 0, h: -4, title: 7 },
        'Plain.dc.html': 'not an entry',
      },
    }, [
      { file: 'Odd.dc.html', title: 'From the page', width: 700, height: 350 },
      // A name an object already has is a board of the page like any other.
      { file: 'constructor', title: '', width: 500, height: null },
    ]);
    expect(boards.map((entry) => [entry.file, entry.title, entry.width, entry.height])).toEqual([
      ['Tall.dc.html', 'Line one two', 800, 20_000],
      ['Long.dc.html', 'a'.repeat(120), 1280, null],
      ['Odd.dc.html', 'From the page', 700, 350],
      ['Plain.dc.html', 'Plain', 1280, null],
      ['constructor', 'constructor', 500, null],
    ]);
  });

  it('lists the boards the page shows when the canvas\'s list could not be read', () => {
    expect(canvasBoardList(null, [{ file: 'Main.dc.html', title: '', width: null, height: null }]))
      .toEqual([{ file: 'Main.dc.html', title: 'Main', width: 1280, height: null }]);
  });
});

it('names a board\'s address the way claude.ai does', () => {
  expect(boardSlug('Pricing Page (v2).dc.html')).toBe('pricing-page-v2');
});

describe('canvasOriginalFiles', () => {
  it('writes a file per board, the first as the page every reader opens, and says which could not be read', () => {
    const files = canvasOriginalFiles([board('Main'), board('Card', { width: 500 })], new Map([['Main', '<h1>Main</h1>']]), true);
    expect(files.map((file) => file.path)).toEqual(['index.html', 'board-02.html', 'canvas.json']);
    expect(textOf(files, 'index.html')).toBe('<h1>Main</h1>');
    expect(textOf(files, 'board-02.html')).toContain('This board could not be copied');
    expect(boardsIn(files).map((entry) => [entry.file, entry.title, entry.width])).toEqual([['index.html', 'Main', 800], ['board-02.html', 'Card', 500]]);
  });

  it('says so in place of a board too large for a file, and keeps the copy under a version\'s limit', () => {
    const large = 'a'.repeat(MAX_ARTIFACT_FILE_BYTES);
    const files = canvasOriginalFiles(
      [board('Over'), board('One'), board('Two'), board('Three'), board('Four'), board('Small')],
      new Map([['Over', `${large}a`], ['One', large], ['Two', large], ['Three', large], ['Four', large], ['Small', '<p>small</p>']]),
      true,
    );
    expect(textOf(files, 'index.html')).toContain('larger than 25 MB');
    expect(textOf(files, 'board-05.html')).toContain('fill the 80 MB');
    // One that does not fit never takes the place of a later one that does.
    expect(textOf(files, 'board-06.html')).toBe('<p>small</p>');
    const total = files.reduce((sum, file) => sum + ('bytes' in file ? file.bytes.length : 0), 0);
    expect(total).toBeLessThanOrEqual(MAX_ARTIFACT_VERSION_BYTES);
  });

  it('holds the most boards a canvas may, the last one saying how many were left out', () => {
    const many = Array.from({ length: MAX_CANVAS_BOARDS + 5 }, (_unused, index) => board(`Board ${index}`));
    const boards = boardsIn(canvasOriginalFiles(many, new Map(), true));
    expect(boards).toHaveLength(MAX_CANVAS_BOARDS);
    expect(boards.at(-1)?.title).toBe('6 more boards');
  });

  it('says other pages may be missing when the canvas\'s list could not be read', () => {
    const files = canvasOriginalFiles([board('Main')], new Map([['Main', '<h1>Main</h1>']]), false);
    expect(textOf(files, 'board-02.html')).toContain('could not be read');
  });

  describe('in another language', () => {
    afterEach(restoreEnglishLocale);

    it('writes each notice in it, and names the Play button as the button reads', async () => {
      await activatePseudoLocale();
      const playLine = `${PSEUDO_MARKER}${PSEUDO_MARKER}Play opens the canvas on claude.ai.`;
      const unread = canvasOriginalFiles([board('Main'), board('Large')], new Map([['Large', null]]), false);
      for (const [file, reason] of [['index.html', 'This board could not be copied.'], ['board-02.html', 'This board could not be copied.'], ['board-03.html', 'The list of this canvas']]) {
        expect(textOf(unread, file)).toContain(`${PSEUDO_MARKER}${reason}`);
        expect(textOf(unread, file)).toContain(playLine);
      }
      // A title claude.ai gave stays as it is. Only Kangentic's own is translated.
      expect(boardsIn(unread).map((entry) => entry.title)).toEqual(['Main', 'Large', `${PSEUDO_MARKER}Other pages`]);

      const large = 'a'.repeat(MAX_ARTIFACT_FILE_BYTES);
      const names = ['One', 'Two', 'Three', 'Four'];
      const full = canvasOriginalFiles(names.map((name) => board(name)), new Map(names.map((name) => [name, large])), true);
      expect(textOf(full, 'board-04.html')).toContain(`${PSEUDO_MARKER}This board could not be copied. The boards before it`);

      const many = canvasOriginalFiles(Array.from({ length: MAX_CANVAS_BOARDS + 5 }, (_unused, index) => board(`Board ${index}`)), new Map(), true);
      expect(boardsIn(many).at(-1)?.title).toBe(`${PSEUDO_MARKER}6 more boards`);
      expect(textOf(many, `board-${MAX_CANVAS_BOARDS}.html`)).toContain(`${PSEUDO_MARKER}This canvas has 6 more boards`);
    });

    it('keeps the copy when a translated title is longer than a board may have, and its markup out of the page', () => {
      i18n.loadAndActivate({ locale: 'de', messages: { [msg`Other pages`.id]: `<b>Andere</b> ${'x'.repeat(200)}`, [msg`Play`.id]: '<i>Los</i>' } });
      const files = canvasOriginalFiles([board('Main')], new Map([['Main', '<h1>Main</h1>']]), false);
      expect(boardsIn(files).at(-1)?.title).toHaveLength(120);
      expect(textOf(files, 'board-02.html')).toContain('&lt;b&gt;Andere&lt;/b&gt;');
      expect(textOf(files, 'board-02.html')).toContain('&lt;i&gt;Los&lt;/i&gt; opens the canvas');
    });
  });
});

describe('originalFromClaudeCanvas', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    reports.reportHandledMessage.mockClear();
    resetClaudeLayoutReports();
  });

  /** The parts of the page reported as not laid out as expected, after checking nothing else left. */
  function layoutReports(): string[] {
    return reports.reportHandledMessage.mock.calls.map(([message, tags, fingerprint]) => {
      const { layout_assumption: assumption } = tags as { layout_assumption: string };
      expect([message, tags, fingerprint]).toEqual([
        'claude.ai artifact page was not laid out as expected', { layout_assumption: assumption }, ['claude-artifact-layout', assumption],
      ]);
      return assumption;
    });
  }

  afterEach(() => { vi.useRealTimers(); });

  interface FakeCanvas {
    list: unknown;
    marked: unknown;
    /** Board frames up when the page opens, and ones an address brings up. */
    mounted: WebFrameMain[];
    byAddress?: Record<string, WebFrameMain>;
  }

  function boardFrame(file: string | null, read: () => Promise<unknown> = async () => ({ html: `<body><h1>${file}</h1></body>`, images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: '', width: 800 })): WebFrameMain {
    return {
      executeJavaScript: (script: string) => (script.includes('importNode') ? read() : Promise.resolve(file === null ? null : { file, drawn: true })),
    } as unknown as WebFrameMain;
  }

  function canvasPage(canvas: FakeCanvas): { guest: WebContents; content: WebFrameMain; addresses: string[] } {
    const addresses: string[] = [];
    const frames = [...canvas.mounted];
    const content = {
      get framesInSubtree() { return [content, ...frames]; },
      executeJavaScript: async (script: string) => (script.includes('project/canvas.json') ? canvas.list : canvas.marked),
    } as unknown as WebFrameMain;
    const mainFrame = {
      executeJavaScript: async (script: string) => {
        const address = /#artboard-[a-z0-9-]+/.exec(script)?.[0] ?? '';
        addresses.push(address);
        const frame = canvas.byAddress?.[address];
        if (frame) frames.push(frame);
      },
    };
    return { guest: { mainFrame, session: {}, isDestroyed: () => false } as unknown as WebContents, content, addresses };
  }

  async function run(canvas: FakeCanvas): Promise<{ result: Awaited<ReturnType<typeof originalFromClaudeCanvas>>; addresses: string[] }> {
    const { guest, content, addresses } = canvasPage(canvas);
    const reading = originalFromClaudeCanvas(guest, content, reportClaudeLayout);
    await vi.advanceTimersByTimeAsync(200_000);
    return { result: await reading, addresses };
  }

  const mark = (file: string): Record<string, unknown> => ({ file, title: '', width: 800, height: 600 });

  it('copies every board, asking by its address for one that is not up', async () => {
    const { result, addresses } = await run({
      list: { title: 'Checkout', pages: [{ id: 'one' }, { id: 'two' }], order: ['Main.dc.html', 'Other Page.dc.html'], boards: { 'Main.dc.html': { w: 800, h: 600 }, 'Other Page.dc.html': { w: 500, h: 400, page: 'two' } } },
      marked: [mark('Main.dc.html')],
      mounted: [boardFrame(null), boardFrame('Main.dc.html')],
      byAddress: { '#artboard-other-page': boardFrame('Other Page.dc.html') },
    });
    expect(result?.title).toBe('Checkout');
    expect(addresses).toEqual(['#artboard-other-page']);
    const files = result?.files ?? [];
    expect(textOf(files, 'index.html')).toContain('<h1>Main.dc.html</h1>');
    // A board may fill its frame, so its copy is held to the height claude.ai gives it.
    expect(textOf(files, 'index.html')).toContain('html{height:600px!important}');
    expect(textOf(files, 'board-02.html')).toContain('<h1>Other Page.dc.html</h1>');
    expect(boardsIn(files).map((entry) => entry.title)).toEqual(['Main', 'Other Page']);
    expect(layoutReports()).toEqual([]);
  });

  it('keeps the other boards when one fails, never answers, or never comes up, and says so in its place', async () => {
    const { result } = await run({
      list: null,
      marked: ['Good.dc.html', 'Fails.dc.html', 'Hangs.dc.html', 'Absent.dc.html'].map(mark),
      mounted: [
        boardFrame('Fails.dc.html', () => Promise.reject(new Error('frame gone'))),
        boardFrame('Hangs.dc.html', () => new Promise(() => {})),
        boardFrame('Good.dc.html'),
      ],
    });
    const files = result?.files ?? [];
    expect(textOf(files, 'index.html')).toContain('<h1>Good.dc.html</h1>');
    for (const path of ['board-02.html', 'board-03.html', 'board-04.html']) expect(textOf(files, path)).toContain('This board could not be copied');
    expect(layoutReports()).toEqual(['boards_missing']);
  });

  it('sends nothing for a board that shares its address with another, which claude.ai would not bring up', async () => {
    const { result } = await run({
      list: null,
      marked: ['Good.dc.html', 'Dup A.dc.html', 'Dup-A.dc.html'].map(mark),
      mounted: [boardFrame('Good.dc.html')],
    });
    expect(textOf(result?.files ?? [], 'board-02.html')).toContain('This board could not be copied');
    expect(layoutReports()).toEqual([]);
  });

  /** Runs a read to its end, whether it returns or rejects, and says when the fake clock ended it. */
  async function settle(canvas: FakeCanvas, adjust?: (guest: WebContents) => void): Promise<{ result: Awaited<ReturnType<typeof originalFromClaudeCanvas>>; error: unknown; addresses: string[]; elapsed: number }> {
    const { guest, content, addresses } = canvasPage(canvas);
    adjust?.(guest);
    const startedAt = Date.now();
    const outcome = originalFromClaudeCanvas(guest, content, reportClaudeLayout).then(
      (result) => ({ result, error: undefined as unknown, elapsed: Date.now() - startedAt }),
      (error: unknown) => ({ result: null, error, elapsed: Date.now() - startedAt }),
    );
    await vi.advanceTimersByTimeAsync(200_000);
    return { ...(await outcome), addresses };
  }

  /** A guest that goes away when `destroy` is called, and whose `mainFrame` then throws as Electron's does. */
  function destroyable(): { destroy: () => void; adjust: (guest: WebContents) => void } {
    let destroyed = false;
    return {
      destroy: () => { destroyed = true; },
      adjust: (guest) => {
        const mainFrame = guest.mainFrame;
        guest.isDestroyed = () => destroyed;
        Object.defineProperty(guest, 'mainFrame', { get: () => { if (destroyed) throw new Error('Object has been destroyed'); return mainFrame; } });
      },
    };
  }

  /** A frame that counts what it is asked: its looks (is it drawn) and its reads. */
  function watched(frame: WebFrameMain): { frame: WebFrameMain; counts: { looks: number; reads: number } } {
    const counts = { looks: 0, reads: 0 };
    const original = frame.executeJavaScript.bind(frame);
    frame.executeJavaScript = (script: string) => {
      if (script.includes('importNode')) counts.reads += 1; else counts.looks += 1;
      return original(script);
    };
    return { frame, counts };
  }

  const savedPage = (html: string) => ({ html, images: [], styles: [], attributeStyles: [], base: 'https://example.com/', loaded: [], fontRanges: [], title: '', width: 800 });

  it('refuses a canvas with no board read, and never asks for an address two boards share or one with no name', async () => {
    const { result, error, addresses } = await settle({
      list: null,
      // The first two differ only in punctuation, so they share a slug. The third has no Latin letter or digit.
      marked: ['Dup A.dc.html', 'Dup-A.dc.html', '日本.dc.html', 'Unique.dc.html'].map(mark),
      mounted: [],
    });
    expect(result).toBeNull();
    expect(error).toBeInstanceOf(RefusalError);
    expect(addresses).toEqual(['#artboard-unique']);
    expect(layoutReports()).toEqual(['no_board_read']);
  });

  it('refuses when the guest is destroyed, whether before the boards are read or while one is', async () => {
    const before = destroyable();
    // Gone with nothing marked, a page that is no canvas must not be taken for one a person can save as a page.
    const early = await settle({ list: null, get marked() { before.destroy(); return []; }, mounted: [] }, before.adjust);
    const during = destroyable();
    const late = await settle({
      list: null,
      marked: [mark('A.dc.html')],
      mounted: [boardFrame('A.dc.html', async () => { during.destroy(); return savedPage('<body>A</body>'); })],
    }, during.adjust);
    for (const outcome of [early, late]) {
      expect(outcome.result).toBeNull();
      expect(outcome.error).toBeInstanceOf(RefusalError);
      expect((outcome.error as Error).message).toBe('Kangentic is closing its windows. Try again.');
    }
    expect(layoutReports()).toEqual([]);
  });

  it('holds the read deadline when every board hangs: no read runs past it, and none outlasts a board\'s own limit', async () => {
    let started = 0;
    const hang = (): Promise<unknown> => { started += 1; return new Promise(() => {}); };
    const { error, elapsed } = await settle({
      list: null,
      marked: [mark('A.dc.html'), mark('B.dc.html')],
      mounted: [boardFrame('A.dc.html', hang), boardFrame('B.dc.html', hang)],
    });
    expect(error).toBeInstanceOf(RefusalError);
    expect(started).toBe(1);
    // The deadline for two boards is under one board's own limit (30 s), so a read not capped to the time left ends later.
    expect(elapsed).toBeLessThan(30_000);
  });

  it('says a page over 25 MB is too large, not slow, and keeps a smaller board read after it', async () => {
    const { result } = await settle({
      list: null,
      marked: [mark('Big.dc.html'), mark('Small.dc.html')],
      mounted: [
        boardFrame('Big.dc.html', async () => savedPage(`<body>${'a'.repeat(MAX_ARTIFACT_FILE_BYTES)}</body>`)),
        boardFrame('Small.dc.html'),
      ],
    });
    const files = result?.files ?? [];
    expect(textOf(files, 'index.html')).toContain('larger than 25 MB');
    expect(textOf(files, 'index.html')).not.toContain('did not show it in time');
    expect(textOf(files, 'board-02.html')).toContain('<h1>Small.dc.html</h1>');
    expect(layoutReports()).toEqual([]);
  });

  it('does not ask a frame again once its board is read, and reads a board on its second look', async () => {
    const done = watched(boardFrame('Done.dc.html'));
    // A board that draws a little more between its first look and its second.
    const drawing = watched(boardFrame('Drawing.dc.html', async () => savedPage(`<body>looks-${drawing.counts.looks}</body>`)));
    const { result } = await settle({
      list: null,
      // The third never mounts, so the read keeps waiting for it until the deadline.
      marked: [mark('Done.dc.html'), mark('Drawing.dc.html'), mark('Absent.dc.html')],
      mounted: [done.frame, drawing.frame],
    });
    // A look, the second look it is read on, and the read: never a fourth.
    expect(done.counts).toEqual({ looks: 2, reads: 1 });
    expect(textOf(result?.files ?? [], 'board-02.html')).toContain('looks-2');
  });

  it('answers null for a page that is no canvas, so it is saved as one page', async () => {
    expect((await run({ list: null, marked: [], mounted: [] })).result).toBeNull();
    // A canvas with nothing on it yet marks nothing either.
    expect((await run({ list: { boards: {} }, marked: [], mounted: [] })).result).toBeNull();
    expect(layoutReports()).toEqual([]);
    // claude.ai's list is there and its markup is not what this knows.
    expect((await run({ list: { boards: { 'Main.dc.html': {} } }, marked: [], mounted: [] })).result).toBeNull();
    expect(layoutReports()).toEqual(['canvas_without_boards']);
  });
});
