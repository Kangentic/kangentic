/**
 * An artifact's picture (#1370). The Timeline lays it over the board while its
 * slider moves, so a picture shorter than its board left a white strip below it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import type { LocalArtifact } from '../../src/shared/types';
import { END_ENTRANCES_SCRIPT, HOLD_LOOPS_SCRIPT } from '../../src/main/artifacts/local/board-frames';
import { cropOnPage } from '../../src/main/artifacts/local/picture-size';
import { clickScript, MotionStepMiss } from '../../src/main/artifacts/local/motion-steps';

// motionStrip joins Electron images through nativeImage; here it hands back the pixels it was given.
const electronStub = vi.hoisted(() => ({
  createFromBitmap: vi.fn((bitmap: Buffer, size: { width: number; height: number }) => ({ bitmap, ...size })),
}));
vi.mock('electron', () => ({ nativeImage: { createFromBitmap: electronStub.createFromBitmap } }));

const reports = vi.hoisted(() => ({ reportHandledError: vi.fn((..._args: unknown[]) => true) }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: reports.reportHandledError }));

const page = vi.hoisted(() => ({
  height: 0,
  width: 0,
  /** What the viewer page says its board is tall, or undefined for a page with no board. */
  stillHeight: undefined as string | undefined,
  /** What the viewer page says its canvas board is wide, or undefined for a page with none. */
  stillWidth: undefined as string | undefined,
  resizes: [] as Array<[number, number]>,
  capturedAt: [] as number[],
  /** The box each capture was cut to, or undefined for the whole page. */
  capturedRects: [] as Array<{ x: number; y: number; width: number; height: number } | undefined>,
  /** Widths a picture was shrunk to. */
  shrunkTo: [] as number[],
  /** What the page says about its iframes, as the JSON text the page script returns. */
  framesJson: '[]',
  /** The frame the page's board is shown in, as the guest lists it. */
  boardFrameUrl: 'http://127.0.0.1/board',
  /** What the board frame answers a selector query with. */
  selectorAnswer: null as unknown,
  /** What the board frame answers when asked whether it is drawn: false for a page with scripts of its own. */
  drawn: (async () => true) as () => Promise<boolean>,
  videosLoaded: (async () => true) as (script: string) => Promise<unknown>,
  /** What the board frame was asked, in order: to end its entrance animations, and whether it is drawn. */
  settling: [] as string[],
  /** The script text the board frame was asked to run. */
  selectorScripts: [] as string[],
  /** Hidden pages held right now, and the most held at once. */
  openPages: 0,
  /** What the page says of itself: `ready`, `failed`, or `pending` for good. */
  still: 'ready',
  /** Why a page that failed says it did. */
  stillReason: '',
  imageEmpty: false,
  mostOpenPages: 0,
  /** The viewer URLs pages were opened on, in the order they opened. */
  openedUrls: [] as string[],
  /** How many of the next capturePage calls throw, as Chromium does under load. */
  captureThrows: 0,
  /** What those calls throw: Chromium's own words. */
  captureError: 'UnknownVizError',
  /** How many capturePage calls were made, whatever came of them. */
  captureAsks: 0,
  /** How many capturePage calls answer before the throws start. */
  captureSucceedsFirst: 0,
  /** When each capturePage call was made, in `Date.now()` time. */
  captureAskedAt: [] as number[],
  /** How long a capturePage call that throws takes to do so. */
  captureDelayMs: 0,
  /** What the guest answers to `isDestroyed`, as after Kangentic closed its windows. */
  guestDestroyed: false,
  /** How many of the next capturePage calls never settle, as one that Chromium never answers. */
  captureHangs: 0,
  /** A viewer URL whose page throws before it draws anything. */
  brokenUrl: null as string | null,
  /** The addresses of the frames on the page that did not load. */
  failedFrames: [] as string[],
  /** What the board frame answers a given step script with ('ok' for any script not listed). */
  stepAnswers: new Map<string, unknown>(),
  /** True once the board's iframe is gone from the still page, as after a click that followed a link. */
  boardFrameGone: false,
  /** Every picture a capture handed back, in order. */
  takenImages: [] as unknown[],
}));

vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  withArtifactStillPage: async (
    input: { height: number; url: string },
    work: (guest: unknown, resize: (width: number, height: number) => void, failedFrames: () => string[]) => Promise<unknown>,
  ) => {
    page.openPages += 1;
    page.mostOpenPages = Math.max(page.mostOpenPages, page.openPages);
    page.openedUrls.push(input.url);
    try {
      // A real page takes a moment to open, which is when a second one would start beside it.
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (input.url === page.brokenUrl) throw new Error('the page is gone');
      return await drawOn(input, work);
    } finally {
      page.openPages -= 1;
    }
  },
}));

const drawOn = vi.hoisted(() => async (
    input: { height: number },
    work: (guest: unknown, resize: (width: number, height: number) => void, failedFrames: () => string[]) => Promise<unknown>,
  ): Promise<unknown> => {
    page.height = input.height;
    page.width = (input as { width?: number }).width ?? 1280;
    const image = { isEmpty: () => page.imageEmpty, resize: ({ width }: { width: number }) => { page.shrunkTo.push(width); return image; }, toJPEG: () => Buffer.from('picture') };
    const boardFrame = {
      url: page.boardFrameUrl,
      executeJavaScript: async (script: string) => {
        if (script === END_ENTRANCES_SCRIPT) return void page.settling.push('ended');
        if (script === HOLD_LOOPS_SCRIPT) return void page.settling.push('held');
        if (script.includes('document.fonts.ready')) {
          page.settling.push('drawn');
          return page.drawn();
        }
        if (script.includes("querySelectorAll('video')")) return page.videosLoaded(script);
        if (page.stepAnswers.has(script)) {
          // A function stands for a step that changes the board as it answers.
          const answer = page.stepAnswers.get(script);
          return typeof answer === 'function' ? answer() : answer;
        }
        page.selectorScripts.push(script);
        return page.selectorAnswer;
      },
    };
    const mainFrame = { url: 'http://127.0.0.1/viewer', framesInSubtree: [] as unknown[] };
    mainFrame.framesInSubtree.push(mainFrame, boardFrame);
    const guest = {
      mainFrame,
      isDestroyed: () => page.guestDestroyed,
      executeJavaScript: async (script: string) => {
        if (script.includes('[data-still-board] iframe')) return page.boardFrameGone ? null : page.boardFrameUrl;
        if (script.includes('dataset.stillHeight')) return Number(page.stillHeight);
        if (script.includes('dataset.stillWidth')) return Number(page.stillWidth);
        if (script.includes('dataset.stillReason')) return page.stillReason;
        if (script.includes('dataset.still')) return page.still;
        if (script.includes("querySelectorAll('iframe')")) return page.framesJson;
        if (script === '[window.innerWidth, window.innerHeight]') return [page.width, page.height];
        if (script.includes('innerHeight')) return page.height;
        return true;
      },
      capturePage: async (rect?: { x: number; y: number; width: number; height: number }) => {
        page.captureAsks += 1;
        page.captureAskedAt.push(Date.now());
        if (page.captureHangs > 0) {
          page.captureHangs -= 1;
          return new Promise(() => undefined);
        }
        if (page.captureSucceedsFirst > 0) {
          page.captureSucceedsFirst -= 1;
        } else if (page.captureThrows > 0) {
          page.captureThrows -= 1;
          if (page.captureDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, page.captureDelayMs));
          throw new Error(page.captureError);
        }
        page.capturedAt.push(page.height);
        page.capturedRects.push(rect);
        // A picture of its own each time, so a test can tell which capture a frame holds.
        const taken = { ...image };
        page.takenImages.push(taken);
        return taken;
      },
    };
    return work(guest, (width, height) => {
      page.resizes.push([width, height]);
      page.width = width;
      page.height = height;
    }, () => page.failedFrames);
  });

const { artifactPicture, artifactStill, CAPTURE_QUEUE_RELEASE_MS, CAPTURE_RETRY_BOUND_MS, CAPTURE_RETRY_WAITS_MS, draftPicture, inCaptureOrder, keptStillCache, motionStrip, PictureCaptureFailed, PictureSelectorMiss } = await import('../../src/main/artifacts/local/artifact-still');

const { resetPictureReports } = await import('../../src/main/artifacts/local/artifact-picture-report');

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

  // Every picture waited 700 ms after its board loaded, so a card drew that much later than it could.
  it('takes a board as soon as it says it is drawn, and gives one that cannot say the longest wait', async () => {
    vi.useFakeTimers();
    try {
      const takenAfter = async (drawn: () => Promise<boolean>): Promise<number> => {
        page.drawn = drawn;
        page.capturedAt = [];
        const asked = Date.now();
        const taking = takePicture('800');
        while (page.capturedAt.length === 0 && Date.now() - asked < 5_000) await vi.advanceTimersByTimeAsync(10);
        await taking;
        return Date.now() - asked;
      };
      expect(await takenAfter(async () => true)).toBeLessThan(100);
      // A page with scripts, a frame that throws, and one that never answers.
      for (const slow of [async () => false, async () => { throw new Error('the frame is gone'); }, () => new Promise<boolean>(() => undefined)]) {
        const waited = await takenAfter(slow);
        expect(waited).toBeGreaterThanOrEqual(700);
        expect(waited).toBeLessThan(900);
      }
    } finally {
      page.drawn = async () => true;
      vi.useRealTimers();
    }
  });

  it('starts that wait once a video has a frame, and takes one that never loads anyway', async () => {
    vi.useFakeTimers();
    try {
      page.drawn = async () => false;
      const takenAfter = async (videosLoaded: () => Promise<unknown>): Promise<number> => {
        page.videosLoaded = videosLoaded;
        page.capturedAt = [];
        const asked = Date.now();
        const taking = takePicture('800');
        while (page.capturedAt.length === 0 && Date.now() - asked < 8_000) await vi.advanceTimersByTimeAsync(10);
        await taking;
        return Date.now() - asked;
      };
      const loadedLate = await takenAfter(() => new Promise((resolve) => setTimeout(() => resolve(true), 1_500)));
      expect(loadedLate).toBeGreaterThanOrEqual(2_200);
      expect(loadedLate).toBeLessThan(2_400);
      const neverLoaded = await takenAfter(() => new Promise(() => undefined));
      expect(neverLoaded).toBeGreaterThanOrEqual(3_700);
      expect(neverLoaded).toBeLessThan(3_900);
    } finally {
      page.drawn = async () => true;
      page.videosLoaded = async () => true;
      vi.useRealTimers();
    }
  });

  // A board that slid in for longer than a picture waits was pictured on its way, and cut short. A
  // board with a loop was pictured wherever the loop was, so the same board drew a different picture.
  // What the hold does in a page is pinned in tests/ui/artifact-viewer-page.spec.ts.
  it('ends a board\'s entrance animations and holds its loops before it asks whether the board is drawn', async () => {
    page.settling = [];
    await takePicture('800');
    expect(page.settling).toEqual(['ended', 'held', 'drawn']);
  });

  // The loading circle belongs to a video's controls and turns on after the video has loaded, so it was in every picture of one.
  it('takes a video without its controls', async () => {
    const videos = [{ controls: true, readyState: 4 }, { controls: true, readyState: 0, preload: 'none' }];
    page.videosLoaded = (script) => new Function('document', `return ${script}`)({ querySelectorAll: () => videos }) as Promise<unknown>;
    try {
      await takePicture('800');
    } finally {
      page.videosLoaded = async () => true;
    }
    expect(videos.map((video) => video.controls)).toEqual([false, false]);
  });

  it('names the one board a card shows, so the viewer loads no other', async () => {
    const asked: Array<Record<string, string>> = [];
    await artifactStill('first-board', artifact, async () => (query) => { asked.push(query); return 'http://127.0.0.1/viewer'; });
    expect(asked).toEqual([expect.objectContaining({ still: '1', b: '0' })]);
  });

  // Chromium's PDF viewer draws its own chrome, so a PDF version has no picture and its card keeps an icon.
  it('answers null, and opens no page, for a version that is a PDF', async () => {
    const pdfArtifact = {
      ...artifact,
      versions: [{ number: 1, savedAt: '2026-12-10T10:00:00.000Z', bytes: 10, pdf: 'report.pdf' }],
    } as unknown as LocalArtifact;
    const opened = page.openedUrls.length;
    const viewerUrl = async () => () => 'http://127.0.0.1/viewer';
    expect(await artifactStill('pdf-artifact', pdfArtifact, viewerUrl)).toBeNull();
    expect(await artifactStill('pdf-artifact', pdfArtifact, viewerUrl, 1)).toBeNull();
    expect(page.openedUrls).toHaveLength(opened);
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

describe('artifactPicture', () => {
  const viewerUrl = async () => () => 'http://127.0.0.1/viewer';

  beforeEach(() => {
    page.resizes = [];
    page.capturedAt = [];
    page.capturedRects = [];
    page.selectorScripts = [];
    page.stillHeight = '900';
    page.stillWidth = undefined;
    page.framesJson = '[]';
    page.selectorAnswer = null;
  });

  it('draws a copy at its board own width, scaling the height with it', async () => {
    page.stillWidth = '800';
    page.stillHeight = '1000';
    await artifactPicture(artifact, viewerUrl, 1, 0, 'copy');
    expect(page.resizes).toEqual([[800, 625]]);
  });

  it('holds a copy to the widest a capture takes, and keeps the page width for a board that reports none', async () => {
    page.stillWidth = '9000';
    page.stillHeight = '1000';
    await artifactPicture(artifact, viewerUrl, 1, 0, 'copy');
    expect(page.resizes).toEqual([[3840, 3000]]);
    page.resizes = [];
    page.stillWidth = undefined;
    await artifactPicture(artifact, viewerUrl, 1, 0, 'copy');
    expect(page.resizes).toEqual([[1280, 1000]]);
  });

  it('cuts a copy to a box with room around it', async () => {
    const picture = await artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { x: 100, y: 50, width: 200, height: 80 });
    expect(picture).not.toBeNull();
    expect(page.capturedRects).toEqual([{ x: 84, y: 34, width: 232, height: 112 }]);
  });

  it('names a frame that did not load by its file in the artifact, and one elsewhere by its address', async () => {
    page.failedFrames = ['http://127.0.0.1:53245/a/token/v1.rmk2x9f0a/frames/plan%20card.html', 'https://example.com/a'];
    expect((await artifactPicture(artifact, viewerUrl, 1, 0, 'copy'))?.failedFrames).toEqual(['frames/plan card.html', 'https://example.com/a']);
    page.failedFrames = [];
    expect((await artifactPicture(artifact, viewerUrl, 1, 0, 'copy'))?.failedFrames).toEqual([]);
  });

  it('draws nothing for a box off the page', async () => {
    expect(await artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { x: 5000, y: 50, width: 40, height: 40 })).toBeNull();
    expect(page.capturedRects).toEqual([]);
  });

  it('cuts a copy to the element a selector finds, placed where its frame is drawn and scaled to its zoom', async () => {
    page.framesJson = JSON.stringify([
      { src: 'http://127.0.0.1/elsewhere', x: 0, y: 0, zoom: 1, shown: 10 },
      { src: 'http://127.0.0.1/board', x: 10, y: 20, zoom: 0.5, shown: 5000 },
    ]);
    page.selectorAnswer = [100, 40, 200, 80];
    await artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { selector: '.price"; alert(1)' });
    // The element is at (60, 40), 100 by 40 on the page, with room around it.
    expect(page.capturedRects).toEqual([{ x: 44, y: 24, width: 132, height: 72 }]);
    // The selector reaches the frame as one quoted string, never as code.
    expect(page.selectorScripts[0]).toContain(JSON.stringify('.price"; alert(1)'));
  });

  it('says the selector is not one, or finds nothing, or that no board is shown', async () => {
    page.framesJson = JSON.stringify([{ src: 'http://127.0.0.1/board', x: 0, y: 0, zoom: 1, shown: 5000 }]);
    page.selectorAnswer = 'invalid';
    await expect(artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { selector: '((' })).rejects.toMatchObject({ name: 'PictureSelectorMiss', reason: 'invalid' });
    page.selectorAnswer = null;
    await expect(artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { selector: '.none' })).rejects.toBeInstanceOf(PictureSelectorMiss);
    page.selectorAnswer = [0, 0, 0, 10];
    await expect(artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { selector: '.empty' })).rejects.toMatchObject({ reason: 'missing' });
    // A frame with none of it on the page is not the board.
    page.framesJson = JSON.stringify([{ src: 'http://127.0.0.1/board', x: 0, y: 0, zoom: 1, shown: 0 }]);
    page.selectorAnswer = [0, 0, 10, 10];
    await expect(artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { selector: '.x' })).rejects.toMatchObject({ reason: 'missing' });
    expect(page.capturedRects).toEqual([]);
  });
});

// A motion check (#1508): steps run on the drawn board and each picture step takes a frame.
describe('a motion check', () => {
  const viewerUrl = async () => () => 'http://127.0.0.1/viewer';

  beforeEach(() => {
    page.settling = [];
    page.takenImages = [];
    page.selectorScripts = [];
    page.capturedRects = [];
    page.stepAnswers = new Map();
    page.boardFrameGone = false;
    page.stillHeight = '900';
    page.stillWidth = undefined;
    page.framesJson = '[]';
    page.selectorAnswer = null;
  });

  afterEach(() => {
    page.stepAnswers = new Map();
    page.boardFrameGone = false;
    page.selectorAnswer = null;
    page.framesJson = '[]';
    page.captureThrows = 0;
    page.captureSucceedsFirst = 0;
  });

  it('keeps the board\'s loops running, since the loop is what it came to see, and holds them for a plain picture', async () => {
    await artifactPicture(artifact, viewerUrl, 1, 0, 'agent', undefined, [{ picture: 'rest' }]);
    expect(page.settling).toEqual(['ended', 'drawn']);
    page.settling = [];
    await artifactPicture(artifact, viewerUrl, 1, 0, 'agent');
    expect(page.settling).toEqual(['ended', 'held', 'drawn']);
  });

  it.each(['missing', 'invalid'] as const)('rejects a click the board answers %s, naming that step', async (answer) => {
    page.stepAnswers.set(clickScript('#go'), answer);
    const failure: unknown = await draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ picture: 'rest' }, { wait: 0 }, { click: '#go' }, { picture: 'after' }]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MotionStepMiss);
    expect(failure).toMatchObject({ stepIndex: 2, reason: answer });
    // Nothing after the failed step was pictured.
    expect(page.takenImages).toHaveLength(1);
  });

  it('rejects a picture step whose selector finds nothing, naming the picture step and not the selector alone', async () => {
    page.framesJson = JSON.stringify([{ src: 'http://127.0.0.1/board', x: 0, y: 0, zoom: 1, shown: 5000 }]);
    page.selectorAnswer = null;
    const failure: unknown = await draftPicture(() => 'http://127.0.0.1/draft', 0, { selector: '.none' }, [{ wait: 0 }, { picture: 'after' }]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MotionStepMiss);
    expect(failure).not.toBeInstanceOf(PictureSelectorMiss);
    expect(failure).toMatchObject({ stepIndex: 1, reason: 'missing' });
  });

  it('rejects a click or a wheel as left_board when the board\'s frame is gone', async () => {
    page.boardFrameGone = true;
    const clicked: unknown = await draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ click: '#go' }, { picture: 'x' }]).catch((error: unknown) => error);
    expect(clicked).toMatchObject({ name: 'MotionStepMiss', stepIndex: 0, reason: 'left_board' });
    const wheeled: unknown = await draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ picture: 'a' }, { wheel: { deltaX: 0, deltaY: 100, shiftKey: false } }, { picture: 'b' }]).catch((error: unknown) => error);
    expect(wheeled).toMatchObject({ name: 'MotionStepMiss', stepIndex: 1, reason: 'left_board' });
  });

  it('holds the next picture for as long as a wait step says', async () => {
    vi.useFakeTimers();
    try {
      page.drawn = async () => true;
      const drawing = draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ wait: 2_000 }, { picture: 'after' }]);
      await vi.advanceTimersByTimeAsync(1_900);
      expect(page.takenImages).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(page.takenImages).toHaveLength(1);
      await drawing;
    } finally {
      vi.useRealTimers();
    }
  });

  it('finds the selector again for each picture, so a cut follows an element a step moved', async () => {
    page.framesJson = JSON.stringify([{ src: 'http://127.0.0.1/board', x: 0, y: 0, zoom: 1, shown: 5000 }]);
    page.selectorAnswer = [100, 100, 200, 100];
    page.stepAnswers.set(clickScript('#go'), () => {
      page.selectorAnswer = [100, 400, 200, 100];
      return 'ok';
    });
    await draftPicture(() => 'http://127.0.0.1/draft', 0, { selector: '#card' }, [{ picture: 'rest' }, { click: '#go' }, { picture: 'moved' }]);
    const pageSize = { width: 1280, height: 900 };
    expect(page.capturedRects).toEqual([
      cropOnPage({ x: 100, y: 100, width: 200, height: 100 }, pageSize),
      cropOnPage({ x: 100, y: 400, width: 200, height: 100 }, pageSize),
    ]);
  });

  it('names the frames that did not load beside a motion check\'s pictures', async () => {
    page.failedFrames = ['http://127.0.0.1/a/token/v1/frames/one.html'];
    try {
      const drawn = await draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ picture: 'rest' }]);
      expect(drawn?.failedFrames).toEqual(['frames/one.html']);
    } finally {
      page.failedFrames = [];
    }
  });

  it('returns the pictures in step order under their labels, and the first one as the image', async () => {
    const drawn = await draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ picture: 'rest' }, { click: '#go' }, { wait: 0 }, { picture: 'opened' }, { picture: 'closed' }]);
    expect(drawn?.frames?.map((frame) => frame.label)).toEqual(['rest', 'opened', 'closed']);
    expect(page.takenImages).toHaveLength(3);
    expect(drawn?.frames?.map((frame) => frame.image)).toEqual(page.takenImages);
    expect(drawn?.image).toBe(page.takenImages[0]);
  });

  // A picture taken after a retry shows a later moment than its step, so the frame says by how much.
  it.each([
    { throws: 1, lateMs: CAPTURE_RETRY_WAITS_MS[0] },
    { throws: 2, lateMs: CAPTURE_RETRY_WAITS_MS[0] + CAPTURE_RETRY_WAITS_MS[1] },
  ])('marks only the frame Chromium failed $throws time(s) as taken late, by the time it waited', async ({ throws, lateMs }) => {
    vi.useFakeTimers();
    try {
      page.captureSucceedsFirst = 1;
      page.captureThrows = throws;
      const drawing = draftPicture(() => 'http://127.0.0.1/draft', 0, undefined, [{ picture: 'rest' }, { picture: 'mid' }]);
      await vi.advanceTimersByTimeAsync(5_000);
      const frames = (await drawing)?.frames ?? [];
      expect(frames.map((frame) => frame.label)).toEqual(['rest', 'mid']);
      expect(frames[0]).not.toHaveProperty('lateMs');
      expect(frames[1].lateMs).toBe(lateMs);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('motionStrip', () => {
  /** A frame of the given size whose resize hands back one scaled to the width asked for. */
  function frameOf(width: number, height: number, resizedTo: number[]): { label: string; image: never } {
    const imageOf = (imageWidth: number, imageHeight: number): unknown => ({
      getSize: () => ({ width: imageWidth, height: imageHeight }),
      toBitmap: () => Buffer.alloc(imageWidth * imageHeight * 4),
      resize: ({ width: asked }: { width: number }) => {
        resizedTo.push(asked);
        return imageOf(asked, Math.round(imageHeight * (asked / imageWidth)));
      },
    });
    return { label: 'frame', image: imageOf(width, height) as never };
  }

  it('scales by the long side including the height, so one tall frame is fit by its height', () => {
    const resizedTo: number[] = [];
    const strip = motionStrip([frameOf(1312, 4000, resizedTo)]);
    // 2000 / 4000 of 1312 wide.
    expect(resizedTo).toEqual([656]);
    expect(strip).not.toBeNull();
  });

  it('leaves a frame that already fits at its own size', () => {
    const resizedTo: number[] = [];
    expect(motionStrip([frameOf(800, 600, resizedTo)])).not.toBeNull();
    expect(resizedTo).toEqual([]);
  });

  it('scales frames by the width they add up to when that is the long side', () => {
    const resizedTo: number[] = [];
    motionStrip([frameOf(1000, 500, resizedTo), frameOf(1000, 500, resizedTo), frameOf(1000, 500, resizedTo)]);
    // 2000 / 3000 of 1000 wide each.
    expect(resizedTo).toEqual([667, 667, 667]);
  });

  it('answers null for no frames, and for a frame whose pixels do not match its size', () => {
    expect(motionStrip([])).toBeNull();
    const broken = { label: 'broken', image: { getSize: () => ({ width: 10, height: 10 }), toBitmap: () => Buffer.alloc(3) } as never };
    expect(motionStrip([broken])).toBeNull();
  });
});

// Ten pictures asked for at once each held a hidden page, and Chromium failed one with a bare
// compositor error (#1449).
describe('pictures drawn one at a time', () => {
  const viewerUrlFor = (name: string) => async () => () => `http://127.0.0.1/${name}`;

  beforeEach(() => {
    page.mostOpenPages = 0;
    page.openedUrls = [];
    page.capturedAt = [];
    page.captureThrows = 0;
    page.captureError = 'UnknownVizError';
    page.captureAsks = 0;
    page.captureAskedAt = [];
    page.captureDelayMs = 0;
    page.guestDestroyed = false;
    page.brokenUrl = null;
    page.stillHeight = '900';
    page.stillWidth = undefined;
  });

  it('holds one hidden page at a time, in the order the pictures were asked for', async () => {
    const names = Array.from({ length: 10 }, (_unused, index) => `board-${index}`);
    const pictures = await Promise.all(names.map((name) => artifactPicture(artifact, viewerUrlFor(name), 1, 0, 'copy')));
    expect(pictures.every((picture) => picture !== null)).toBe(true);
    expect(page.mostOpenPages).toBe(1);
    expect(page.openedUrls).toEqual(names.map((name) => `http://127.0.0.1/${name}`));
  });

  it('draws the next picture after one whose page threw', async () => {
    page.brokenUrl = 'http://127.0.0.1/broken';
    const [broken, next] = await Promise.allSettled([
      artifactPicture(artifact, viewerUrlFor('broken'), 1, 0, 'copy'),
      artifactPicture(artifact, viewerUrlFor('next'), 1, 0, 'copy'),
    ]);
    expect(broken.status).toBe('rejected');
    expect(next).toMatchObject({ status: 'fulfilled' });
    expect(page.capturedAt).toHaveLength(1);
  });

  it('draws files no version holds on the still page of the board asked for, in the same line as every other picture', async () => {
    const urlFor = (query: Record<string, string>): string => `http://127.0.0.1/draft?${new URLSearchParams(query).toString()}`;
    const [saved, draft] = await Promise.all([
      artifactPicture(artifact, viewerUrlFor('saved'), 1, 0, 'copy'),
      draftPicture(urlFor, 2, { x: 0, y: 0, width: 100, height: 50 }),
    ]);
    expect(saved).not.toBeNull();
    expect(draft).not.toBeNull();
    expect(page.mostOpenPages).toBe(1);
    // A saved version asks for its address first, so the draft may open ahead of it.
    expect([...page.openedUrls].sort()).toEqual(['http://127.0.0.1/draft?v=1&still=1&b=2', 'http://127.0.0.1/saved']);
  });

  describe('a capture Chromium failed, asked for again', () => {
    /** Past every wait, and past five slow asks, so a try the bound should stop would be seen. */
    const PAST_EVERY_TRY_MS = 20_000;
    const gapsBetweenAsks = (): number[] => page.captureAskedAt.slice(1).map((askedAt, index) => askedAt - page.captureAskedAt[index]);

    /** How the picture ended, its error included. The handler is on before the clock moves. */
    async function pictureAfterEveryTry(name: string): Promise<unknown> {
      const ended = artifactPicture(artifact, viewerUrlFor(name), 1, 0, 'copy').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(PAST_EVERY_TRY_MS);
      return ended;
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      page.captureThrows = 0;
      page.captureDelayMs = 0;
      page.guestDestroyed = false;
    });

    // DESKTOP-8E: two asks with nothing between them both landed in one short stall.
    it('waits out a short stall: the picture comes back when the first two captures throw', async () => {
      page.captureThrows = 2;
      const picture = await pictureAfterEveryTry('retried');
      expect(picture).toMatchObject({ failedFrames: [] });
      expect(gapsBetweenAsks()).toEqual(CAPTURE_RETRY_WAITS_MS.slice(0, 2));
      expect(page.capturedAt).toHaveLength(1);
    });

    it('waits longer before each try, gives up when every one throws, and says why in a fixed word', async () => {
      page.captureThrows = Number.POSITIVE_INFINITY;
      const failure = await pictureAfterEveryTry('failed');
      expect(failure).toBeInstanceOf(PictureCaptureFailed);
      expect((failure as InstanceType<typeof PictureCaptureFailed>).reason).toBe('unknown_viz_error');
      // Chromium's own error rides along for the report's `cause_name`, never for the agent.
      expect((failure as Error).cause).toMatchObject({ message: 'UnknownVizError' });
      expect(page.captureAsks).toBe(CAPTURE_RETRY_WAITS_MS.length + 1);
      expect(gapsBetweenAsks()).toEqual(CAPTURE_RETRY_WAITS_MS);
      // The next picture waits behind this one, so the tries are bounded together.
      expect(CAPTURE_RETRY_WAITS_MS.reduce((total, wait) => total + wait, 0)).toBeLessThanOrEqual(CAPTURE_RETRY_BOUND_MS);
    });

    // The next picture waits behind this one, but one slow failure still gets its retry.
    it('tries once more after a failure slower than the bound, and no further', async () => {
      page.captureThrows = Number.POSITIVE_INFINITY;
      page.captureDelayMs = CAPTURE_RETRY_BOUND_MS + 1_000;
      const failure = await pictureAfterEveryTry('slow');
      expect(failure).toBeInstanceOf(PictureCaptureFailed);
      expect(page.captureAsks).toBe(2);
    });

    // Failures slow enough that the next wait would carry a try past the bound, though not yet past it now.
    it('starts no further try later than the bound after the first ask', async () => {
      page.captureThrows = Number.POSITIVE_INFINITY;
      page.captureDelayMs = 450;
      const failure = await pictureAfterEveryTry('near-bound');
      expect(failure).toBeInstanceOf(PictureCaptureFailed);
      expect(page.captureAsks).toBe(3);
      expect(page.captureAskedAt[page.captureAskedAt.length - 1] - page.captureAskedAt[0]).toBeLessThanOrEqual(CAPTURE_RETRY_BOUND_MS);
    });

    // Only a quit destroys the hidden page, so there is nothing to ask again and nothing to report.
    it('answers a page destroyed under it with a refusal, and asks nothing further', async () => {
      page.captureThrows = Number.POSITIVE_INFINITY;
      page.guestDestroyed = true;
      const failure = await pictureAfterEveryTry('destroyed');
      expect(failure).toBeInstanceOf(RefusalError);
      expect(failure).not.toBeInstanceOf(PictureCaptureFailed);
      expect(page.captureAsks).toBe(1);
    });
  });

  it.each([
    ['Unknown', 'unknown'],
    ['Not implemented', 'not_implemented'],
    ['Frame Gone', 'frame_gone'],
    ['Timeout', 'timeout'],
    ['EmbeddingTokenChanged', 'embedding_token_changed'],
    ['VizSentEmptyBitmap', 'viz_sent_empty_bitmap'],
    ['UnknownVizError', 'unknown_viz_error'],
    ['Current display surface not available for capture', 'surface_not_available'],
    ['C:\\Users\\dev\\Acme billing is gone', 'other'],
  ])('names Chromium\'s %j as %s', (message, reason) => {
    expect(new PictureCaptureFailed(new Error(message)).reason).toBe(reason);
  });

  it('names a failure that is not an error as other', () => {
    expect(new PictureCaptureFailed('UnknownVizError').reason).toBe('other');
  });
});

// Nothing throws when a picture does not draw, so a viewer that stopped drawing every card reached nobody.
describe('a picture that did not draw', () => {
  const SECRET_URL = 'http://127.0.0.1/Fix-Acme-billing';
  const viewerUrl = async () => () => SECRET_URL;
  let key = 0;
  const askers = {
    card: () => artifactStill(`undrawn-${key += 1}`, artifact, viewerUrl),
    board: () => artifactStill(`undrawn-${key += 1}`, artifact, viewerUrl, 1),
    copy: () => artifactPicture(artifact, viewerUrl, 1, 0, 'copy'),
    agent: () => artifactPicture(artifact, viewerUrl, 1, 0, 'agent'),
    draft: () => draftPicture(() => SECRET_URL, 0),
  };
  const sent = () => reports.reportHandledError.mock.calls.map(([, tags, , fingerprint, level]) => ({ tags, fingerprint, level }));

  beforeEach(() => {
    reports.reportHandledError.mockClear();
    resetPictureReports();
    page.stillHeight = '900';
    page.stillWidth = undefined;
  });
  afterEach(() => {
    page.still = 'ready';
    page.stillReason = '';
    page.imageEmpty = false;
    vi.useRealTimers();
  });

  it('reports what it was for and the viewer own reason, an error only for the copy a person asked for', async () => {
    page.still = 'failed';
    page.stillReason = 'bad_manifest';
    for (const [pictureFor, level] of [['card', 'warning'], ['board', 'warning'], ['copy', 'error'], ['agent', 'warning']] as const) {
      reports.reportHandledError.mockClear();
      expect(await askers[pictureFor]()).toBeNull();
      expect(sent()).toEqual([{
        tags: { source: 'artifact_picture', error_name: 'Error', picture_for: pictureFor, picture_outcome: 'failed', picture_reason: 'bad_manifest' },
        fingerprint: ['artifact-picture', pictureFor, 'failed'],
        level,
      }]);
      const [error, ...rest] = reports.reportHandledError.mock.calls[0];
      expect((error as Error).message).toBe('Handled artifact_picture failure: Error');
      expect(JSON.stringify(rest) + (error as Error).stack).not.toMatch(/acme|Pricing/i);
      // Once per kind per run.
      await askers[pictureFor]();
      expect(reports.reportHandledError).toHaveBeenCalledTimes(1);
    }
    // A draft is the agent's picture too, so its repeat is the one already sent.
    reports.reportHandledError.mockClear();
    expect(await askers.draft()).toBeNull();
    expect(reports.reportHandledError).not.toHaveBeenCalled();
  });

  it('sends nothing the page wrote as its reason', async () => {
    page.still = 'failed';
    page.stillReason = 'Fix Acme billing';
    await askers.card();
    expect(sent()).toMatchObject([{ tags: { picture_outcome: 'failed', picture_reason: 'unknown' } }]);
  });

  it('tells a page that never said it was ready from one that drew an empty image', async () => {
    page.imageEmpty = true;
    expect(await askers.copy()).toBeNull();
    page.imageEmpty = false;
    page.still = 'pending';
    vi.useFakeTimers();
    const late = askers.card();
    await vi.advanceTimersByTimeAsync(13_000);
    expect(await late).toBeNull();
    expect(sent()).toMatchObject([
      { tags: { picture_for: 'copy', picture_outcome: 'empty' }, level: 'error' },
      { tags: { picture_for: 'card', picture_outcome: 'timed_out' }, level: 'warning' },
    ]);
  });

  it('sends nothing for a picture that drew, a kind with no picture, a crop off the board, or a version deleted under it', async () => {
    expect(await askers.copy()).not.toBeNull();
    expect(await artifactPicture(artifact, viewerUrl, 1, 0, 'copy', { x: 5000, y: 50, width: 40, height: 40 })).toBeNull();
    for (const kind of ['pdf', 'audio', 'file']) {
      const original = { ...artifact, versions: [], original: { kind, file: 'a', savedAt: '2026-12-10T10:00:00.000Z', bytes: 10 } } as unknown as LocalArtifact;
      expect(await artifactPicture(original, viewerUrl, 'original', 0, 'copy')).toBeNull();
      expect(await artifactStill(`undrawn-${kind}`, original, viewerUrl)).toBeNull();
    }
    page.still = 'failed';
    page.stillReason = 'not_found';
    expect(await askers.card()).toBeNull();
    expect(reports.reportHandledError).not.toHaveBeenCalled();
  });
});

// One capturePage that never answered held the queue, so no card still, board still, Copy image
// or picture drew again until restart. The queue waits on a capture for CAPTURE_QUEUE_RELEASE_MS.
// Ordering while captures end normally is pinned above ('holds one hidden page at a time').
// This runs last among the capture tests: the hung capture stays pending for the rest of the
// file (its hidden page is never released), which no later capture test depends on.
describe('a capture that never ends', () => {
  const viewerUrlFor = (name: string) => async () => () => `http://127.0.0.1/${name}`;

  beforeEach(() => {
    page.openedUrls = [];
    page.capturedAt = [];
    page.captureHangs = 0;
    page.brokenUrl = null;
    page.stillHeight = '900';
    page.stillWidth = undefined;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    page.captureHangs = 0;
  });

  it('holds the next capture until the release, then lets it draw', async () => {
    page.captureHangs = 1;
    // Not awaited: it never settles.
    void artifactPicture(artifact, viewerUrlFor('hung'), 1, 0, 'copy');
    await vi.advanceTimersByTimeAsync(100);
    expect(page.openedUrls).toEqual(['http://127.0.0.1/hung']);
    expect(page.captureHangs).toBe(0);

    const second = artifactPicture(artifact, viewerUrlFor('second'), 1, 0, 'copy');
    let secondDone = false;
    void second.then(() => { secondDone = true; });

    // Just short of the release, the second capture has not opened a page.
    await vi.advanceTimersByTimeAsync(CAPTURE_QUEUE_RELEASE_MS - 1_000);
    expect(page.openedUrls).toEqual(['http://127.0.0.1/hung']);
    expect(secondDone).toBe(false);

    // Past it, the second draws and finishes.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await second).not.toBeNull();
    expect(page.openedUrls).toEqual(['http://127.0.0.1/hung', 'http://127.0.0.1/second']);
    expect(page.capturedAt).toHaveLength(1);
  });

  // Counted from the ask, a line of slow captures ran out of time while it waited and drew all at once.
  it('counts the release from when a capture starts, so a line of slow ones still draws one at a time', async () => {
    // Under the release on its own, and past it when two are added up.
    const workMs = CAPTURE_QUEUE_RELEASE_MS - 20_000;
    const askedAt = Date.now();
    const startedAfter: number[] = [];
    let running = 0;
    let mostRunning = 0;
    const work = async (): Promise<void> => {
      startedAfter.push(Date.now() - askedAt);
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      await new Promise((resolve) => setTimeout(resolve, workMs));
      running -= 1;
    };
    const line = Promise.all([inCaptureOrder(work), inCaptureOrder(work), inCaptureOrder(work)]);
    await vi.advanceTimersByTimeAsync(workMs * 3);
    await line;
    expect(startedAfter).toEqual([0, workMs, workMs * 2]);
    expect(mostRunning).toBe(1);
  });
});

describe('keptStillCache', () => {
  it('drops the oldest once the count passes its limit', () => {
    const cache = keptStillCache(2, 1000);
    cache.keep('a', '1');
    cache.keep('b', '2');
    cache.keep('c', '3');
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([undefined, '2', '3']);
  });

  it('drops the oldest until the total length is within its limit', () => {
    const cache = keptStillCache(10, 10);
    cache.keep('a', 'xxxx');
    cache.keep('b', 'xxxx');
    cache.keep('c', 'xxxxxxxx');
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([undefined, undefined, 'xxxxxxxx']);
  });

  it('keeps the one just kept even when it alone is past the length', () => {
    const cache = keptStillCache(10, 5);
    cache.keep('a', 'xx');
    cache.keep('big', 'x'.repeat(50));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('big')).toBe('x'.repeat(50));
  });

  it('counts a key kept again once, at its new length, and makes it the newest', () => {
    const cache = keptStillCache(10, 10);
    cache.keep('a', 'xxxxxx');
    cache.keep('b', 'xx');
    // Counted twice, 6 + 2 + 3 would pass the limit and drop b; counted once it is 2 + 3.
    cache.keep('a', 'xxx');
    expect(cache.get('a')).toBe('xxx');
    expect(cache.get('b')).toBe('xx');
    // a is now the newest, so the overflow (3 + 2 + 6 = 11) takes b and stops.
    cache.keep('c', 'xxxxxx');
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual(['xxx', undefined, 'xxxxxx']);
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
