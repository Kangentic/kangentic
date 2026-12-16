/**
 * Asking each board's own frame for its read. What a user loses if this goes: a canvas that cannot
 * be published because one board's frame went away or never answered, or boards published in the
 * wrong order.
 */
import { describe, expect, it } from 'vitest';
import { frameAt, within } from '../../src/main/artifacts/local/board-frames';
import { readBoards, type DrawnBoard } from '../../src/main/artifacts/local/drawn-boards';

const board = (html: string): DrawnBoard => ({
  rootAttributes: [], bodyAttributes: [], rootFontSize: '16px', bodyBackground: null, plainWhite: true,
  styles: [], html, references: [], inlineStyles: [], scripts: [], needsItsPage: false,
});

type FrameAsk = (script: string) => unknown;

/** A viewer page that is laid out, with the boards' frames under its main frame. */
function viewer(frames: { url: string; ask?: FrameAsk }[]) {
  const mainFrame = { url: 'http://127.0.0.1:4000/viewer/index.html', framesInSubtree: [] as unknown[] };
  mainFrame.framesInSubtree.push(mainFrame, ...frames.map((frame) => ({ url: frame.url, executeJavaScript: frame.ask })));
  return {
    executeJavaScript: async (script: string) => (script.includes('viewerState') ? 'laid-out' : frames.map((frame) => ({ address: frame.url, height: 300 }))),
    mainFrame,
  } as never;
}

const address = (number: number) => `http://127.0.0.1:4000/a/token/v1/boards/${number}.html`;

describe('readBoards', () => {
  it('gives null for the board whose frame throws at once, rejects or is gone, and the others as read, in order', async () => {
    const guest = viewer([
      // Answers last, though it is first.
      { url: address(1), ask: () => new Promise((resolve) => { setTimeout(() => resolve(board('slow')), 60); }) },
      // Electron throws at once, with no promise, for a frame that is already gone.
      { url: address(2), ask: () => { throw new Error('Render frame was disposed'); } },
      { url: address(3), ask: () => Promise.reject(new Error('Script failed to execute')) },
      { url: address(4), ask: async () => board('fast') },
      // No frame of this address in the page at all.
      { url: address(5), ask: undefined },
      // Answers with what is not a read.
      { url: address(6), ask: async () => ({ html: 'not a board' }) },
    ]);
    // The page lists a frame it then has no way to ask, as one that has gone.
    (guest as { mainFrame: { framesInSubtree: unknown[] } }).mainFrame.framesInSubtree.splice(5, 1);
    const boards = await readBoards(guest, 6, 'abc123');
    expect(boards?.map((read) => read.address)).toEqual([1, 2, 3, 4, 5, 6].map(address));
    expect(boards?.map((read) => read.board?.html ?? null)).toEqual(['slow', null, null, 'fast', null, null]);
    expect(boards?.every((read) => read.height === 300)).toBe(true);
  });

  it('gives null when the page laid out another number of boards than the canvas has', async () => {
    expect(await readBoards(viewer([{ url: address(1), ask: async () => board('a') }]), 2, 'abc123')).toBeNull();
  });
});

describe('asking a frame', () => {
  it('gives null for an ask that never answers once its time is up, and the answer for one that does', async () => {
    expect(await within(20, () => new Promise(() => undefined))).toBeNull();
    expect(await within(1000, async () => 'answer')).toBe('answer');
  });

  it('gives null for an ask that throws at once or rejects', async () => {
    expect(await within(1000, () => { throw new Error('gone'); })).toBeNull();
    expect(await within(1000, () => Promise.reject(new Error('failed')))).toBeNull();
  });

  it('finds the frame of an address, and never the main frame', () => {
    const mainFrame = { url: address(1), framesInSubtree: [] as unknown[] };
    const inner = { url: address(1) };
    mainFrame.framesInSubtree.push(mainFrame, inner);
    const guest = { mainFrame } as never;
    expect(frameAt(guest, address(1))).toBe(inner);
    expect(frameAt(guest, address(2))).toBeUndefined();
  });
});
