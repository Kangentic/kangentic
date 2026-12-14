/**
 * A click on a board runs a script in that board's frame (#1370 [17]). Main runs it for the
 * renderer, so the check that the page is a viewer this window hosts is what keeps one window,
 * or a page that is not a viewer at all, from running it anywhere else.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

const guests = vi.hoisted(() => new Map<number, unknown>());

vi.mock('electron', () => ({
  webContents: { fromId: (id: number) => guests.get(id) ?? undefined },
}));

import { pickBoardElement } from '../../src/main/artifacts/local/board-pick';
import { MAX_BOX_ELEMENTS } from '../../src/main/artifacts/local/board-pick-script';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

const BOARD_URL = 'http://127.0.0.1:4321/a/board.html';
const PICKED = { selector: 'button.buy', text: 'Buy now', rect: { x: 10, y: 20, width: 80, height: 32 } };

interface FakeFrame { url: string; executeJavaScript: ReturnType<typeof vi.fn> }

function frame(url: string, answer: unknown = PICKED): FakeFrame {
  return { url, executeJavaScript: vi.fn(async () => answer) };
}

function guest(options: { host: unknown; type?: string; destroyed?: boolean; board?: FakeFrame }) {
  const root = { url: 'http://127.0.0.1:4321/viewer', framesInSubtree: [] as unknown[], executeJavaScript: vi.fn() };
  root.framesInSubtree = [root, ...(options.board ? [options.board] : [])];
  return {
    hostWebContents: options.host,
    getType: () => options.type ?? 'webview',
    isDestroyed: () => options.destroyed ?? false,
    mainFrame: root,
  };
}

const thisWindow = { id: 1 } as unknown as WebContents;
const otherWindow = { id: 2 } as unknown as WebContents;

beforeEach(() => {
  guests.clear();
});

describe('pickBoardElement', () => {
  it('names the element under the point on a board in a viewer this window hosts', async () => {
    const board = frame(BOARD_URL);
    guests.set(7, guest({ host: thisWindow, board }));
    await expect(pickBoardElement(thisWindow, 7, BOARD_URL, 15, 25)).resolves.toEqual(PICKED);
    expect(board.executeJavaScript).toHaveBeenCalledTimes(1);
  });

  it('runs nothing in a page another window hosts, a page that is not a viewer, or one that is gone', async () => {
    const board = frame(BOARD_URL);
    guests.set(7, guest({ host: otherWindow, board }));
    guests.set(8, guest({ host: thisWindow, type: 'window', board }));
    guests.set(9, guest({ host: thisWindow, destroyed: true, board }));
    for (const id of [7, 8, 9, 10]) {
      await expect(pickBoardElement(thisWindow, id, BOARD_URL, 15, 25)).rejects.toThrow(RefusalError);
    }
    expect(board.executeJavaScript).not.toHaveBeenCalled();
  });

  it('never runs the script in the viewer page itself, and drops an answer that is not an element', async () => {
    const viewer = guest({ host: thisWindow });
    guests.set(7, viewer);
    await expect(pickBoardElement(thisWindow, 7, viewer.mainFrame.url, 15, 25)).resolves.toBeNull();
    expect(viewer.mainFrame.executeJavaScript).not.toHaveBeenCalled();

    guests.set(8, guest({ host: thisWindow, board: frame(BOARD_URL, { selector: '', text: 'x', rect: { x: 0, y: 0, width: 1, height: 1 } }) }));
    await expect(pickBoardElement(thisWindow, 8, BOARD_URL, 15, 25)).resolves.toBeNull();
  });

  it('takes a box\'s selector up to 500 characters for each element it can name, and drops a longer one', async () => {
    const longest = 500 * MAX_BOX_ELEMENTS;
    const rect = { x: 0, y: 0, width: 5, height: 5 };
    guests.set(7, guest({ host: thisWindow, board: frame(BOARD_URL, { selector: 'a'.repeat(longest), text: 'x', rect }) }));
    guests.set(8, guest({ host: thisWindow, board: frame(BOARD_URL, { selector: 'a'.repeat(longest + 1), text: 'x', rect }) }));
    await expect(pickBoardElement(thisWindow, 7, BOARD_URL, 10, 10, 200, 100)).resolves.toMatchObject({ text: 'x' });
    await expect(pickBoardElement(thisWindow, 8, BOARD_URL, 10, 10, 200, 100)).resolves.toBeNull();
  });

  it('refuses arguments that are not a page and a point', async () => {
    guests.set(7, guest({ host: thisWindow, board: frame(BOARD_URL) }));
    await expect(pickBoardElement(thisWindow, '7', BOARD_URL, 1, 1)).rejects.toThrow('That is not a page.');
    await expect(pickBoardElement(thisWindow, 7, BOARD_URL, Number.NaN, 1)).rejects.toThrow('That is not a point on a board.');
    await expect(pickBoardElement(thisWindow, 7, null, 1, 1)).rejects.toThrow('That is not a point on a board.');
  });

  it('takes a box as a width and height together, and refuses half of one or an empty one', async () => {
    const board = frame(BOARD_URL);
    guests.set(7, guest({ host: thisWindow, board }));
    await expect(pickBoardElement(thisWindow, 7, BOARD_URL, 10, 10, 200, 100)).resolves.toEqual(PICKED);
    // A point pick may arrive with the absent size as null.
    await expect(pickBoardElement(thisWindow, 7, BOARD_URL, 10, 10, null, null)).resolves.toEqual(PICKED);
    for (const [width, height] of [[200, undefined], [0, 100], [200, -1], [Number.NaN, 100]]) {
      await expect(pickBoardElement(thisWindow, 7, BOARD_URL, 10, 10, width, height)).rejects.toThrow('That is not a box on a board.');
    }
    expect(board.executeJavaScript).toHaveBeenCalledTimes(2);
  });
});
