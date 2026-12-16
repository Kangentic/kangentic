/**
 * A claude.ai Design canvas saved as a canvas. Without it a person who opens a canvas link
 * gets claude.ai's toolbar over blank boxes, and a board that went missing would look like
 * one that was never there. The scripts themselves run in a real browser in
 * tests/ui/claude-canvas-original.spec.ts; here the frames are stand-ins.
 */
import type { WebContents, WebFrameMain } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardSlug, canvasBoardList, canvasOriginalFiles, originalFromClaudeCanvas, type ClaudeBoard } from '../../src/main/artifacts/local/claude-canvas-original';
import type { ArtifactFileInput } from '../../src/main/artifacts/local/local-artifact-store';
import { MAX_CANVAS_BOARDS, parseCanvasManifest, type CanvasBoard } from '../../src/shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_VERSION_BYTES } from '../../src/shared/artifacts/local-artifacts';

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
});

describe('originalFromClaudeCanvas', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  interface FakeCanvas {
    list: unknown;
    marked: unknown;
    /** Board frames up when the page opens, and ones an address brings up. */
    mounted: WebFrameMain[];
    byAddress?: Record<string, WebFrameMain>;
  }

  function boardFrame(file: string | null, read: () => Promise<unknown> = async () => ({ html: `<body><h1>${file}</h1></body>`, images: [], title: '', width: 800 })): WebFrameMain {
    return {
      executeJavaScript: (script: string) => (script.includes('cloneNode') ? read() : Promise.resolve(file === null ? null : { file, drawn: true })),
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
    const reading = originalFromClaudeCanvas(guest, content);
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
  });

  it('answers null for a page that is no canvas, so it is saved as one page', async () => {
    expect((await run({ list: null, marked: [], mounted: [] })).result).toBeNull();
    // claude.ai's list is there and its markup is not what this knows.
    expect((await run({ list: { boards: { 'Main.dc.html': {} } }, marked: [], mounted: [] })).result).toBeNull();
  });
});
