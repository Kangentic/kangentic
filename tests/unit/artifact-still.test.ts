/**
 * An artifact's picture (#1370). The Timeline lays it over the board while its
 * slider moves, so a picture shorter than its board left a white strip below it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalArtifact } from '../../src/shared/types';

const page = vi.hoisted(() => ({
  height: 0,
  /** What the viewer page says its board is tall, or undefined for a page with no board. */
  stillHeight: undefined as string | undefined,
  resizes: [] as Array<[number, number]>,
  capturedAt: [] as number[],
  /** Widths a picture was shrunk to. */
  shrunkTo: [] as number[],
}));

vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  withArtifactStillPage: async (
    input: { height: number },
    work: (guest: unknown, resize: (width: number, height: number) => void) => Promise<unknown>,
  ) => {
    page.height = input.height;
    const image = { isEmpty: () => false, resize: ({ width }: { width: number }) => { page.shrunkTo.push(width); return image; }, toJPEG: () => Buffer.from('picture') };
    const guest = {
      executeJavaScript: async (script: string) => {
        if (script.includes('dataset.stillHeight')) return Number(page.stillHeight);
        if (script.includes('dataset.still')) return 'ready';
        if (script.includes('innerHeight')) return page.height;
        return true;
      },
      capturePage: async () => {
        page.capturedAt.push(page.height);
        return image;
      },
    };
    return work(guest, (width, height) => {
      page.resizes.push([width, height]);
      page.height = height;
    });
  },
}));

const { artifactStill, cropOnPage } = await import('../../src/main/artifacts/local/artifact-still');

const artifact = {
  id: 'aaaaaaaaaaaa',
  name: 'Pricing',
  kind: 'canvas',
  original: null,
  versions: [{ number: 1, savedAt: '2026-12-10T10:00:00.000Z', bytes: 10 }],
} as unknown as LocalArtifact;

let picture = 0;
async function takePicture(stillHeight: string | undefined): Promise<void> {
  page.stillHeight = stillHeight;
  picture += 1;
  // A key of its own, so no picture comes from memory.
  await artifactStill(`artifact-${picture}`, artifact, async () => () => 'http://127.0.0.1/viewer');
}

describe('artifactStill', () => {
  beforeEach(() => {
    page.resizes = [];
    page.capturedAt = [];
    page.shrunkTo = [];
  });

  it('takes all of a board taller than the page', async () => {
    await takePicture('800');
    expect(page.resizes).toEqual([[1280, 800]]);
    expect(page.capturedAt).toEqual([800]);
  });

  it('stops at a limit for a very long board', async () => {
    await takePicture('30000');
    expect(page.capturedAt).toEqual([4000]);
  });

  it('keeps the page as it is for a short board, so its card is not cropped, and for a page with no board', async () => {
    await takePicture('400');
    await takePicture(undefined);
    expect(page.resizes).toEqual([]);
    expect(page.capturedAt).toEqual([700, 700]);
  });

  // Stretched over its board, a card's small picture was blurry until the version loaded.
  it('shrinks a picture for a card and never for the Timeline, though both are of one version', async () => {
    const viewerUrl = async () => () => 'http://127.0.0.1/viewer';
    await artifactStill('one-artifact', artifact, viewerUrl);
    expect(page.shrunkTo).toEqual([524]);
    await artifactStill('one-artifact', artifact, viewerUrl, 1);
    expect(page.shrunkTo).toEqual([524]);
    expect(page.capturedAt).toHaveLength(2);
  });
});

describe('cropOnPage', () => {
  it('cuts a copy to the selection with room around it, inside the page', () => {
    expect(cropOnPage({ x: 100, y: 50, width: 200, height: 80 }, { width: 1280, height: 900 })).toEqual({ x: 84, y: 34, width: 232, height: 112 });
    // At the page's edge the room stops there.
    expect(cropOnPage({ x: 4, y: 870, width: 50, height: 40 }, { width: 1280, height: 900 })).toEqual({ x: 0, y: 854, width: 70, height: 46 });
  });

  it('copies nothing for a selection off the page', () => {
    expect(cropOnPage({ x: 2000, y: 50, width: 40, height: 40 }, { width: 1280, height: 900 })).toBeNull();
  });
});
