/**
 * Unit tests for `captureScreenshotWithBudget` in
 * src/devtools/main/screenshot.ts.
 *
 * The function is a retry orchestrator that wraps the bare CDP capture with:
 *   1. A maxBytes / inlineCeiling budget gate
 *   2. A progressive quality/scale retry loop
 *      (png -> jpeg q70 -> step-down quality -> step-down scale)
 *   3. A file-persistence fallback when the budget cannot be met or the
 *      inline ceiling is exceeded
 *
 * Strategy: mock the CDP helpers listed in the `vi.mock` block below, from
 * `../../src/main/browser/cdp/cdp`, at the top of the file (Vitest hoists it
 * regardless of where it appears, so we declare it first for clarity). Each test
 * configures `captureScreenshot` to return base64-encoded buffers of a
 * controlled byte size so the budget arithmetic is deterministic.
 *
 * `configureScreenshotProjectRoot` is called in `beforeEach` to point
 * screenshot file persistence at a temp directory so the file-mode path
 * can be exercised without touching production storage.
 *
 * Mocks `electron` because screenshot.ts / cdp.ts import BrowserWindow
 * types from there. The module body for captureScreenshotWithBudget does
 * not call Electron APIs directly.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { windowOf } = vi.hoisted(() => ({ windowOf: vi.fn<(contents: unknown) => unknown>(() => null) }));

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0') },
  BrowserWindow: { fromWebContents: windowOf },
}));

// ---------------------------------------------------------------------------
// CDP mock - hoisted. Every helper screenshot.ts calls is replaced with
// vi.fn() so each test can configure it independently via
// .mockResolvedValue / .mockReturnValue.
// ---------------------------------------------------------------------------
vi.mock('../../src/main/browser/cdp/cdp', () => ({
  captureScreenshot: vi.fn(),
  getLayoutMetrics: vi.fn(),
  decodeImageDimensions: vi.fn(),
  getBoundingBox: vi.fn(),
  getDeviceMetrics: vi.fn(() => null),
  isDebuggerAttached: vi.fn(() => true),
  runtimeEvaluate: vi.fn(),
}));

import {
  captureElementClip,
  captureScreenshotWithBudget,
  CaptureExceedsSurface,
  configureScreenshotProjectRoot,
  DEFAULT_INLINE_BYTE_CEILING,
  describeViewportCapture,
  readPageCaptureState,
} from '../../src/main/browser/cdp/screenshot';
import { PAGE_READ_TIMEOUT_MS, PageNotAnsweringError } from '../../src/main/browser/cdp/page-read';
import {
  captureScreenshot as mockCaptureScreenshot,
  getLayoutMetrics as mockGetLayoutMetrics,
  decodeImageDimensions as mockDecodeImageDimensions,
  getBoundingBox as mockGetBoundingBox,
  getDeviceMetrics as mockGetDeviceMetrics,
  isDebuggerAttached as mockIsDebuggerAttached,
  runtimeEvaluate as mockRuntimeEvaluate,
} from '../../src/main/browser/cdp/cdp';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a Buffer of an exact decoded byte size and return its base64
 * encoding. `captureOnce` decodes the base64 to measure `byteLength`.
 */
function base64OfSize(byteLength: number): string {
  return Buffer.alloc(byteLength).toString('base64');
}

// Fake layout metrics returned by our getLayoutMetrics mock.
const FAKE_LAYOUT = {
  viewportWidth: 1280,
  viewportHeight: 720,
  deviceScaleFactor: 2,
  contentWidth: 1280,
  contentHeight: 2000,
};

// Fake image dimensions returned by our decodeImageDimensions mock.
const FAKE_DIMS = { width: 1280, height: 720 };

// What the page reports about itself, read before every capture so the
// capture can be planned. Ratio 1, so a clip scale reads directly as the
// density a retry asked for.
const FAKE_PAGE = {
  width: 1280,
  height: 720,
  devicePixelRatio: 1,
  scrollX: 0,
  scrollY: 0,
  contentWidth: 1280,
  contentHeight: 2000,
};

// A fake WebContents - captureScreenshotWithBudget passes it through to
// the mocked CDP functions and reads the zoom from it.
const fakeWebContents = { getZoomFactor: () => 1 } as unknown as import('electron').WebContents;

/** Kangentic's own window under the dev bridge: not a guest, so unbounded. */
const NOT_A_GUEST = { surface: null } as const;

let tempDirectory: string;

beforeEach(() => {
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'devtools-budget-test-'));

  // Reset all mocks between tests so call counts / values don't bleed over.
  vi.mocked(mockCaptureScreenshot).mockReset();
  vi.mocked(mockGetLayoutMetrics).mockReset();
  vi.mocked(mockDecodeImageDimensions).mockReset();
  vi.mocked(mockGetBoundingBox).mockReset();
  vi.mocked(mockRuntimeEvaluate).mockReset();
  vi.mocked(mockGetDeviceMetrics).mockReset();
  vi.mocked(mockIsDebuggerAttached).mockReset();
  windowOf.mockReset();
  windowOf.mockReturnValue(null);

  // Establish sensible defaults. Individual tests override as needed.
  vi.mocked(mockGetLayoutMetrics).mockResolvedValue(FAKE_LAYOUT);
  vi.mocked(mockDecodeImageDimensions).mockReturnValue(FAKE_DIMS);
  vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: FAKE_PAGE, error: null });
  // A CDP session is attached and holds no viewport override.
  vi.mocked(mockGetDeviceMetrics).mockReturnValue(null);
  vi.mocked(mockIsDebuggerAttached).mockReturnValue(true);

  configureScreenshotProjectRoot(() => tempDirectory);
});

afterEach(() => {
  try {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

// ---------------------------------------------------------------------------
// (a) Under-budget first attempt -> inline, retries: 0
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - under-budget first attempt', () => {
  it('returns mode:inline with retries:0 when first attempt is under budget', async () => {
    const budget = 1_000_000;
    const captureSize = 500_000; // well under budget
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(captureSize));

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST, maxBytes: budget });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('inline');
    expect(result!.retries).toBe(0);
    expect(result!.byteLength).toBe(captureSize);
    expect(result!.viewportWidth).toBe(FAKE_LAYOUT.viewportWidth);
    expect(result!.deviceScaleFactor).toBe(FAKE_LAYOUT.deviceScaleFactor);
    expect(result!.width).toBe(FAKE_DIMS.width);
    expect(result!.height).toBe(FAKE_DIMS.height);
    // captureScreenshot called exactly once (no retries)
    expect(vi.mocked(mockCaptureScreenshot)).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// (b) Over-budget PNG-first attempt switches to jpeg q70 on retry 1
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - PNG -> jpeg q70 on first retry', () => {
  it('switches to jpeg q70 on retry 1 and returns inline when that fits', async () => {
    const budget = 600_000;
    // First attempt (PNG) is over budget; second attempt (jpeg q70) fits.
    vi.mocked(mockCaptureScreenshot)
      .mockResolvedValueOnce(base64OfSize(800_000))
      .mockResolvedValueOnce(base64OfSize(400_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: budget,
    });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('inline');
    expect(result!.retries).toBe(1);
    expect(result!.format).toBe('jpeg');
    expect(vi.mocked(mockCaptureScreenshot)).toHaveBeenCalledTimes(2);

    // The second call must have used format:jpeg and quality:70
    const secondCallOptions = vi.mocked(mockCaptureScreenshot).mock.calls[1][1] as {
      format: string;
      quality: number;
    };
    expect(secondCallOptions.format).toBe('jpeg');
    expect(secondCallOptions.quality).toBe(70);
  });
});

// ---------------------------------------------------------------------------
// (c) Quality step-down by 15 per retry, clamped at 35
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - quality step-down', () => {
  it('steps quality from 70 -> 55 -> 40 -> 35 across retries', async () => {
    const budget = 200_000;
    const overSize = 500_000;
    const underSize = 150_000;

    // Calls in order:
    //   1: png (initial) -> over budget -> switch to jpeg q70 (retry 1)
    //   2: jpeg q70      -> over budget -> step to q55 (retry 2)
    //   3: jpeg q55      -> over budget -> step to q40 (retry 3)
    //   4: jpeg q40      -> over budget -> step to q35 (retry 4)
    //   5: jpeg q35      -> under budget -> return inline
    vi.mocked(mockCaptureScreenshot)
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(underSize));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: budget,
    });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('inline');
    expect(result!.retries).toBe(4);
    expect(result!.format).toBe('jpeg');

    // Verify quality values on retry calls (indices 1..4, skip initial call)
    const retryCalls = vi.mocked(mockCaptureScreenshot).mock.calls.slice(1);
    const qualityValues = retryCalls.map(
      (callArgs) => (callArgs[1] as { quality?: number }).quality,
    );
    expect(qualityValues).toEqual([70, 55, 40, 35]);
  });

  it('clamps quality at MIN_RETRY_QUALITY (35), never goes below', async () => {
    const budget = 200_000;
    const overSize = 500_000;
    const underSize = 150_000;

    vi.mocked(mockCaptureScreenshot)
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(overSize))
      .mockResolvedValueOnce(base64OfSize(underSize));

    await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST, format: 'png', maxBytes: budget });

    const retryCalls = vi.mocked(mockCaptureScreenshot).mock.calls.slice(1);
    const qualityValues = retryCalls.map(
      (callArgs) => (callArgs[1] as { quality?: number }).quality,
    );
    // No quality value produced in the retry ladder should be below 35
    for (const qualityValue of qualityValues) {
      if (qualityValue !== undefined) {
        expect(qualityValue).toBeGreaterThanOrEqual(35);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// (d) Scale step-down by 0.2 per retry, clamped at 0.5
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - scale step-down', () => {
  it('steps scale down after quality is exhausted, clamped at 0.5, then falls to file mode', async () => {
    // All attempts are over budget so we exhaust the entire retry tree:
    //   initial (png) -> jpeg q70 -> q55 -> q40 -> q35 -> scale 0.8 -> scale 0.6 -> scale 0.5 -> break
    // After the break, the attempt is still over budget -> file mode.
    const budget = 200_000;
    const overSize = 500_000;
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(overSize));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: budget,
    });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('file');
    expect(result!.scale).toBeCloseTo(0.5, 5);

    // Calls 0..4 are: initial + q70 + q55 + q40 + q35. Scale retries start at
    // call index 5: 0.8, 0.6, 0.5. Total calls: 1 initial + 4 quality + 3 scale = 8
    const allCalls = vi.mocked(mockCaptureScreenshot).mock.calls;
    expect(allCalls.length).toBe(8);

    // The quality retries ask for the viewport as it is, with no clip.
    for (const callArgs of allCalls.slice(0, 5)) {
      expect((callArgs[1] as { clip?: unknown }).clip).toBeUndefined();
    }

    // A viewport capture has no clip of its own, so a scale retry has to make
    // one: before planning existed the retry reported a scale it never
    // applied. The page ratio is 1, so the clip scale IS the density asked for.
    const scaleCalls = allCalls.slice(5);
    const clips = scaleCalls.map(
      (callArgs) => (callArgs[1] as { clip?: { width: number; scale?: number } }).clip,
    );
    expect(clips[0]?.width).toBe(FAKE_PAGE.width);
    expect(clips[0]?.scale).toBeCloseTo(0.8, 5);
    expect(clips[1]?.scale).toBeCloseTo(0.6, 5);
    expect(clips[2]?.scale).toBeCloseTo(0.5, 5);
  });

  it('keeps the old no-clip request when the page cannot describe itself', async () => {
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: null, error: 'renderer blocked' });
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(500_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: 200_000,
    });

    expect(result).not.toBeNull();
    for (const callArgs of vi.mocked(mockCaptureScreenshot).mock.calls) {
      expect((callArgs[1] as { clip?: unknown }).clip).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// (e) Over-budget after exhausting all retries -> file mode, reason: 'over-max-bytes'
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - exhausted retries -> file mode', () => {
  it('falls back to file mode with reason:over-max-bytes when all retries are over budget', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(500_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: 200_000,
    });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('file');
    if (result!.mode === 'file') {
      expect(result!.reason).toBe('over-max-bytes');
      expect(typeof result!.filePath).toBe('string');
      expect(typeof result!.fileUri).toBe('string');
      expect(result!.fileUri).toMatch(/^file:\/\//);
    }
  });

  it('writes the screenshot file to the configured project shots directory', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(500_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: 200_000,
    });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('file');
    if (result!.mode === 'file') {
      expect(fs.existsSync(result!.filePath)).toBe(true);
      // The shots dir must be inside the configured project root.
      // Normalize slashes for cross-platform comparison.
      const normalizedFilePath = result!.filePath.replace(/\\/g, '/');
      const normalizedTempDir = tempDirectory.replace(/\\/g, '/');
      expect(normalizedFilePath.startsWith(normalizedTempDir)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// (f) Over-inlineCeiling goes straight to file mode, reason: 'over-inline-ceiling'
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - over inline ceiling', () => {
  it('persists to file with reason:over-inline-ceiling when image exceeds the default ceiling', async () => {
    const overCeilingSize = DEFAULT_INLINE_BYTE_CEILING + 100_000;
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(overCeilingSize));

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('file');
    if (result!.mode === 'file') {
      expect(result!.reason).toBe('over-inline-ceiling');
    }
  });

  it('uses the inlineCeiling override when provided', async () => {
    const customCeiling = 100_000;
    // Over the custom ceiling but under the default ceiling.
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(200_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      inlineCeiling: customCeiling,
    });

    expect(result).not.toBeNull();
    expect(result!.mode).toBe('file');
    if (result!.mode === 'file') {
      expect(result!.reason).toBe('over-inline-ceiling');
    }
  });
});

// ---------------------------------------------------------------------------
// (g) captureScreenshot returning null propagates null
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - null propagation', () => {
  it('returns null when captureScreenshot returns null on the first attempt', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(null);

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST, maxBytes: 1_000_000 });
    expect(result).toBeNull();
  });

  it('stops retrying and falls to file mode when captureScreenshot returns null mid-retry', async () => {
    const budget = 200_000;
    // Initial PNG attempt is over budget; first retry (jpeg) returns null.
    // The function breaks out of the retry loop and uses the last successful
    // attempt (the PNG one, which is over budget) -> file mode.
    vi.mocked(mockCaptureScreenshot)
      .mockResolvedValueOnce(base64OfSize(500_000)) // initial: over budget
      .mockResolvedValueOnce(null); // retry 1: null -> break

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: budget,
    });

    // Must not throw. Falls through with the last successful attempt.
    expect(result).not.toBeNull();
    // Last successful attempt was 500_000 bytes, over budget -> file mode.
    expect(result!.mode).toBe('file');
  });
});

// ---------------------------------------------------------------------------
// Metadata fields
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - metadata fields', () => {
  it('sets metricsAvailable:true when getLayoutMetrics succeeds', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST });
    expect(result).not.toBeNull();
    expect(result!.metricsAvailable).toBe(true);
  });

  it('sets metricsAvailable:false and falls back to zero viewport when getLayoutMetrics returns null', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockGetLayoutMetrics).mockResolvedValue(null);

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST });
    expect(result).not.toBeNull();
    expect(result!.metricsAvailable).toBe(false);
    expect(result!.viewportWidth).toBe(0);
    expect(result!.viewportHeight).toBe(0);
    expect(result!.deviceScaleFactor).toBe(1);
  });

  it('passes fullPage flag through to the response', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST, fullPage: true });
    expect(result).not.toBeNull();
    expect(result!.fullPage).toBe(true);
  });

  it('sets elementClip from the element an element capture was taken of', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockGetBoundingBox).mockResolvedValue({
      content: [10, 20, 90, 20, 90, 60, 10, 60],
    } as never);

    const result = await captureElementClip(fakeWebContents, 'button.primary', { ...NOT_A_GUEST });
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('error');
    expect((result as { elementClip: unknown }).elementClip).toEqual({
      selector: 'button.primary',
      box: { x: 10, y: 20, width: 80, height: 40 },
    });
  });

  it('sets elementClip to null for a viewport capture', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST });
    expect(result).not.toBeNull();
    expect(result!.elementClip).toBeNull();
  });

  it('reports pixelsPerCssPixel, the density to map image coordinates with', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: { ...FAKE_PAGE, devicePixelRatio: 1.5 }, error: null });

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST });
    expect(result!.pixelsPerCssPixel).toBeCloseTo(1.5, 6);
  });
});

// ---------------------------------------------------------------------------
// A <webview> guest: the capture is bounded by the pane
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - a pane capture', () => {
  // A 740x749 pane at display scale 1, holding a 1600x1001 layout fitted at
  // zoom 0.4625: the reported repro.
  const PANE = { surface: { widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 } } as const;
  const FITTED_PAGE = {
    width: 1600,
    height: 1001,
    devicePixelRatio: 0.4625,
    scrollX: 0,
    scrollY: 0,
    contentWidth: 3894,
    contentHeight: 3001,
  };
  const OVERRIDE = { width: 740, height: 463, deviceScaleFactor: 0 };
  /** Larger than the pane on both axes. */
  const PAST_THE_PANE = { width: 1600, height: 1001 };

  function firstCaptureClip(): unknown {
    return (vi.mocked(mockCaptureScreenshot).mock.calls[0][1] as { clip?: unknown }).clip;
  }

  it('returns a capture nothing sized, even past the recorded pane, since nothing can have tiled it', async () => {
    // Sentry DESKTOP-48. A viewport shot with no clip and no override asks
    // Chromium for no size, so the surface comes back as it is. An image past
    // the bound there means the recorded pane size trailed the real one, and
    // refusing it threw away a good screenshot.
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue(PAST_THE_PANE);

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...PANE });

    expect(firstCaptureClip()).toBeUndefined();
    expect(result).toMatchObject({ mode: 'inline', ...PAST_THE_PANE });
  });

  it('refuses a clipped capture that came back larger than the pane, instead of returning the tiles', async () => {
    // A clip carries a size, and the planner sized this one from the bound. An
    // image past the pane was filled in by Chromium repeating the pane.
    // Returning it would hand the agent a grid.
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue(PAST_THE_PANE);

    const capture = captureScreenshotWithBudget(fakeWebContents, { ...PANE, fullPage: true });

    await expect(capture).rejects.toBeInstanceOf(CaptureExceedsSurface);
    expect(firstCaptureClip()).toBeDefined();
    await expect(capture).rejects.toMatchObject({
      target: 'full_page',
      clipped: true,
      emulation: 'off',
      widgetSource: 'reported',
    });
  });

  it('refuses an element capture that came back larger than the pane', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue(PAST_THE_PANE);
    vi.mocked(mockGetBoundingBox).mockResolvedValue({
      content: [0, 0, 2000, 0, 2000, 3000, 0, 3000],
    } as never);

    await expect(captureElementClip(fakeWebContents, '.huge-panel', { ...PANE })).rejects.toMatchObject({
      name: 'CaptureExceedsSurface',
      target: 'element',
      clipped: true,
    });
  });

  it('refuses a clip-free capture under a viewport override, which asks Chromium for a size', async () => {
    // No clip, but an override: Chromium asks for the emulated view times the
    // page ratio, and that request can tile.
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue(PAST_THE_PANE);
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: FITTED_PAGE, error: null });
    vi.mocked(mockGetDeviceMetrics).mockReturnValue(OVERRIDE);

    const capture = captureScreenshotWithBudget(fakeWebContents, { ...PANE });

    await expect(capture).rejects.toMatchObject({ target: 'viewport', clipped: false, emulation: 'on' });
    expect(firstCaptureClip()).toBeUndefined();
  });

  it('checks the refusal against the recorded widget, not the pane read at capture time', async () => {
    const surface = {
      widget: { width: 2000, height: 2000 },
      widgetSource: 'reported',
      displayScale: 1,
      current: { width: 740, height: 749 },
    } as const;
    vi.mocked(mockGetDeviceMetrics).mockReturnValue(OVERRIDE);
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: FITTED_PAGE, error: null });
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));

    // Past the current pixel bound (740x749), within the recorded one (2000x2000).
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 1000, height: 1500 });
    await expect(captureScreenshotWithBudget(fakeWebContents, { surface })).resolves.toMatchObject({ width: 1000, height: 1500 });

    // Past the recorded bound too.
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 2100, height: 2100 });
    await expect(captureScreenshotWithBudget(fakeWebContents, { surface })).rejects.toBeInstanceOf(CaptureExceedsSurface);
  });

  it('names the pane size in the refusal, so the agent knows what it hit', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue(PAST_THE_PANE);

    await expect(captureScreenshotWithBudget(fakeWebContents, { ...PANE, fullPage: true })).rejects.toThrow(/740x749 pixels this pane can render/);
  });

  describe('when the page cannot describe itself', () => {
    // No page state means no `emulated` reading from the page, so whether the
    // request carried a size has to come from the CDP session's own record.
    beforeEach(() => {
      vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: null, error: 'renderer blocked' });
      vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
      vi.mocked(mockDecodeImageDimensions).mockReturnValue(PAST_THE_PANE);
    });

    it('returns the image when a session is attached and holds no override', async () => {
      const result = await captureScreenshotWithBudget(fakeWebContents, { ...PANE });

      expect(result).toMatchObject(PAST_THE_PANE);
    });

    it('refuses a full page that went out with no clip, since Chromium builds a clip of the whole page for it', async () => {
      const capture = captureScreenshotWithBudget(fakeWebContents, { ...PANE, fullPage: true });

      await expect(capture).rejects.toBeInstanceOf(CaptureExceedsSurface);
      await expect(capture).rejects.toMatchObject({ target: 'full_page', clipped: false, emulation: 'off' });
      // The request really carried no clip and asked to go past the viewport, so
      // this cannot pass through a clipped plan.
      expect(firstCaptureClip()).toBeUndefined();
      expect(vi.mocked(mockCaptureScreenshot).mock.calls[0][1]).toMatchObject({ captureBeyondViewport: true });
    });

    it('reads the override before the capture, so one cleared mid-capture still counts as on', async () => {
      // The pane's own clear button can turn an override off while the capture
      // is in flight. A read taken afterwards would call this sized request
      // unsized and return the image.
      vi.mocked(mockGetDeviceMetrics).mockReturnValue(OVERRIDE);
      vi.mocked(mockCaptureScreenshot).mockImplementation(async () => {
        vi.mocked(mockGetDeviceMetrics).mockReturnValue(null);
        return base64OfSize(100);
      });

      const capture = captureScreenshotWithBudget(fakeWebContents, { ...PANE });

      await expect(capture).rejects.toMatchObject({ name: 'CaptureExceedsSurface', clipped: false, emulation: 'on' });
      expect(firstCaptureClip()).toBeUndefined();
    });

    it('refuses when the session holds an override', async () => {
      vi.mocked(mockGetDeviceMetrics).mockReturnValue(OVERRIDE);

      await expect(captureScreenshotWithBudget(fakeWebContents, { ...PANE })).rejects.toMatchObject({
        name: 'CaptureExceedsSurface',
        clipped: false,
        emulation: 'on',
      });
    });

    it('refuses when no session is attached to say there is no override', async () => {
      vi.mocked(mockIsDebuggerAttached).mockReturnValue(false);

      await expect(captureScreenshotWithBudget(fakeWebContents, { ...PANE })).rejects.toMatchObject({
        name: 'CaptureExceedsSurface',
        clipped: false,
        emulation: 'unknown',
      });
    });
  });

  it('accepts an image within a couple of pixels of the pane, since the pane edge can land between pixels', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 742, height: 463 });

    await expect(captureScreenshotWithBudget(fakeWebContents, { ...PANE })).resolves.not.toBeNull();
  });

  it('never bounds a surface that is not a guest', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 5000, height: 4000 });

    await expect(captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST })).resolves.not.toBeNull();
  });

  it('reads a caller that left the surface out as not a guest, rather than crashing', async () => {
    // tests/ and anything outside the type system can omit the required field.
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 5000, height: 4000 });

    const options = {} as Parameters<typeof captureScreenshotWithBudget>[1];
    await expect(captureScreenshotWithBudget(fakeWebContents, options)).resolves.not.toBeNull();
  });

  it('says why a fitted viewport comes back small, and where to go for detail', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 740, height: 463 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: FITTED_PAGE, error: null });
    vi.mocked(mockGetDeviceMetrics).mockReturnValue(OVERRIDE);

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...PANE });
    expect(result!.pixelsPerCssPixel).toBeCloseTo(0.4625, 4);
    expect(result!.note).toMatch(/1600x1001 viewport came back at 740x463/);
    expect(result!.note).toMatch(/kangentic_browser_screenshot_element/);
    // The fitted default is safe as it stands, so Chromium is asked for the
    // viewport with no clip and never re-renders the user's pane for it.
    expect((vi.mocked(mockCaptureScreenshot).mock.calls[0][1] as { clip?: unknown }).clip).toBeUndefined();
  });

  it('stays quiet about a page the user zoomed out themselves', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 740, height: 749 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: { ...FAKE_PAGE, width: 925, height: 936, devicePixelRatio: 0.8 },
      error: null,
    });

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...PANE });
    expect(result!.note).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A page busy in its own code answers no read, so the call must end on its own
// ---------------------------------------------------------------------------
describe('a page that does not answer the reads before a capture', () => {
  const unanswered = (): Promise<never> => new Promise(() => undefined);
  const PANE = { surface: { widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 } } as const;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockGetBoundingBox).mockResolvedValue({ content: [0, 0, 10, 0, 10, 10, 0, 10] } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** What the capture ended with once the limit passed, or 'pending'. */
  async function outcomeAtLimit(capture: Promise<unknown>): Promise<unknown> {
    let outcome: unknown = 'pending';
    capture.then(() => { outcome = 'captured'; }, (error: unknown) => { outcome = error; });
    await vi.advanceTimersByTimeAsync(PAGE_READ_TIMEOUT_MS - 1);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    return outcome;
  }

  it.each([
    ['the page state', () => vi.mocked(mockRuntimeEvaluate).mockImplementation(unanswered)],
    ['the layout', () => vi.mocked(mockGetLayoutMetrics).mockImplementation(unanswered)],
  ])('ends a viewport capture at the limit when %s never comes, and sends no capture', async (_read, silence) => {
    silence();

    const outcome = await outcomeAtLimit(captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST }));

    expect(outcome).toBeInstanceOf(PageNotAnsweringError);
    expect(mockCaptureScreenshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the page state', () => vi.mocked(mockRuntimeEvaluate).mockImplementation(unanswered)],
    ['the element box', () => vi.mocked(mockGetBoundingBox).mockImplementation(unanswered)],
    ['the layout', () => vi.mocked(mockGetLayoutMetrics).mockImplementation(unanswered)],
  ])('ends an element capture at the limit when %s never comes, and sends no capture', async (_read, silence) => {
    silence();

    const outcome = await outcomeAtLimit(captureElementClip(fakeWebContents, '#target', { ...NOT_A_GUEST }));

    expect(outcome).toBeInstanceOf(PageNotAnsweringError);
    expect(mockCaptureScreenshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  /** A page state that answers 4 s in, leaving 1 s of the round for the reads after it. */
  function answerPageStateLate(): void {
    vi.mocked(mockRuntimeEvaluate).mockImplementation(
      () => new Promise((resolve) => { setTimeout(() => resolve({ value: FAKE_PAGE, error: null } as never), 4000); }),
    );
  }

  it('gives a viewport capture one limit for all its reads, not one for each', async () => {
    answerPageStateLate();
    vi.mocked(mockGetLayoutMetrics).mockImplementation(unanswered);

    const outcome = await outcomeAtLimit(captureScreenshotWithBudget(fakeWebContents, { ...NOT_A_GUEST }));

    expect(outcome).toBeInstanceOf(PageNotAnsweringError);
    expect(mockCaptureScreenshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the element box', () => vi.mocked(mockGetBoundingBox).mockImplementation(unanswered)],
    ['the layout', () => vi.mocked(mockGetLayoutMetrics).mockImplementation(unanswered)],
  ])('gives an element capture one limit for all its reads, when %s never comes after a slow page state', async (_read, silence) => {
    answerPageStateLate();
    silence();

    const outcome = await outcomeAtLimit(captureElementClip(fakeWebContents, '#target', { ...NOT_A_GUEST }));

    expect(outcome).toBeInstanceOf(PageNotAnsweringError);
    expect(mockCaptureScreenshot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops drawing the pane when the page goes silent while its zoom settles', async () => {
    // The wait holds the guest drawing. Limiting the whole read from outside
    // would leave that hold running until the page answered.
    vi.mocked(mockGetDeviceMetrics).mockReturnValue({ width: 1500, height: 1050, deviceScaleFactor: 0 });
    vi.mocked(mockRuntimeEvaluate)
      .mockResolvedValueOnce({ value: { ...FAKE_PAGE, devicePixelRatio: 0.74 }, error: null } as never)
      .mockImplementation(unanswered);
    windowOf.mockReturnValue({ isMinimized: () => false, isVisible: () => true });
    const draw = vi.fn(async () => ({}));
    const guest = {
      getZoomFactor: () => 1.5,
      isDestroyed: () => false,
      hostWebContents: { capturePage: async () => ({}), isDestroyed: () => false },
      capturePage: draw,
    } as unknown as import('electron').WebContents;

    const outcome = await outcomeAtLimit(captureScreenshotWithBudget(guest, { ...PANE }));

    expect(outcome).toBeInstanceOf(PageNotAnsweringError);
    // The hold did run, so its end below is a real one.
    const drawsAtLimit = draw.mock.calls.length;
    expect(drawsAtLimit).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(draw.mock.calls.length).toBe(drawsAtLimit);
  });

  it('gives describeViewportCapture no limit, since it takes no screenshot', async () => {
    vi.mocked(mockRuntimeEvaluate).mockImplementation(
      () => new Promise((resolve) => { setTimeout(() => resolve({ value: FAKE_PAGE, error: null } as never), 20_000); }),
    );

    const described = describeViewportCapture(fakeWebContents, null);
    await vi.advanceTimersByTimeAsync(20_000);

    expect((await described)!.image).toEqual({ width: 1280, height: 720 });
  });
});

// ---------------------------------------------------------------------------
// A page whose zoom trails main's: Sentry DESKTOP-48 on 0.72.0
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - a page still at the zoom before the last change', () => {
  // Measured: a pane resized and then set to zoom 1.5 while nothing drew it.
  // Main's zoom and the override moved at once. The page stayed at 0.74, so it
  // laid the 1500x1050 override out at 2027x1419.
  const PANE = { surface: { widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 } } as const;
  const OVERRIDE = { width: 1500, height: 1050, deviceScaleFactor: 0 };
  const STALE_PAGE = { width: 2027, height: 1419, devicePixelRatio: 0.74, scrollX: 0, scrollY: 0, contentWidth: 2027, contentHeight: 1419 };
  const SETTLED_PAGE = { width: 1000, height: 700, devicePixelRatio: 1.5, scrollX: 0, scrollY: 0, contentWidth: 1000, contentHeight: 700 };
  const SETTLED_DENSITY = 0.74;

  let page: typeof STALE_PAGE;
  let requests: { clip?: { width: number; height: number; scale: number }; format?: string; quality?: number }[];

  /** No host window, so nothing can draw the page before the capture does. */
  const undrawnGuest = { getZoomFactor: () => 1.5, isDestroyed: () => false } as unknown as import('electron').WebContents;

  /** A guest in a covered window: the hold's own `capturePage` is what draws it. */
  function coveredGuest(mainZoom: number, onDraw: () => void): import('electron').WebContents {
    windowOf.mockReturnValue({ isMinimized: () => false, isVisible: () => true });
    return {
      getZoomFactor: () => mainZoom,
      isDestroyed: () => false,
      hostWebContents: { capturePage: async () => ({}), isDestroyed: () => false },
      capturePage: async () => {
        onDraw();
        return {};
      },
    } as unknown as import('electron').WebContents;
  }

  /** Sized by Chromium's own rule for a clip at display scale 1. */
  function imageOfLastRequest(): { width: number; height: number } {
    const clip = requests[requests.length - 1].clip;
    if (!clip) return { width: OVERRIDE.width, height: OVERRIDE.height };
    return { width: Math.round(clip.width * clip.scale), height: Math.round(clip.height * clip.scale) };
  }

  function quad(x: number, y: number, width: number, height: number): never {
    return { content: [x, y, x + width, y, x + width, y + height, x, y + height] } as never;
  }

  beforeEach(() => {
    page = STALE_PAGE;
    requests = [];
    readsAtFirstCapture = -1;
    vi.mocked(mockGetDeviceMetrics).mockReturnValue(OVERRIDE);
    vi.mocked(mockRuntimeEvaluate).mockImplementation(async () => ({ value: page, error: null }) as never);
    vi.mocked(mockGetLayoutMetrics).mockImplementation(async () => ({
      viewportWidth: page.width,
      viewportHeight: page.height,
      deviceScaleFactor: page.devicePixelRatio,
      contentWidth: page.contentWidth,
      contentHeight: page.contentHeight,
    }));
    vi.mocked(mockDecodeImageDimensions).mockImplementation(imageOfLastRequest);
    // The capture draws the page, which is when it takes the new zoom.
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      record(options);
      page = SETTLED_PAGE;
      return base64OfSize(100);
    });
  });

  /** Counts the page reads made before the first capture went out, so a wait shows as polls. */
  let readsAtFirstCapture = -1;
  function record(options: unknown): void {
    requests.push(options as (typeof requests)[number]);
    if (requests.length === 1) readsAtFirstCapture = vi.mocked(mockRuntimeEvaluate).mock.calls.length;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops waiting for a page that never takes the zoom, takes the capture, and ends after two', async () => {
    vi.useFakeTimers();
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      record(options);
      return base64OfSize(100);
    });
    const guest = coveredGuest(1.5, () => undefined);

    const capture = captureScreenshotWithBudget(guest, { ...PANE });
    const outcome = capture.then(() => null, (error: unknown) => error);
    // Each of the two readings waits out its own 800 ms.
    await vi.advanceTimersByTimeAsync(2000);

    // Two captures in 2 s of fake time: each wait ended at its deadline.
    expect(requests).toHaveLength(2);
    expect(await outcome).toBeInstanceOf(CaptureExceedsSurface);
    // Polled every 16 ms for 800 ms, not once and not without end.
    expect(readsAtFirstCapture).toBeGreaterThan(10);
    expect(readsAtFirstCapture).toBeLessThan(60);
  });

  it('reads a page once when the hold cannot arm, since nothing will draw it', async () => {
    await captureScreenshotWithBudget(undrawnGuest, { ...PANE });

    expect(readsAtFirstCapture).toBe(1);
  });

  it('reads a guest page that already has the zoom once, and draws nothing before the capture', async () => {
    page = SETTLED_PAGE;
    const onDraw = vi.fn();
    const guest = coveredGuest(1.5, onDraw);

    await captureScreenshotWithBudget(guest, { ...PANE });

    expect(readsAtFirstCapture).toBe(1);
    // `captureScreenshot` is mocked, so any draw here is the wait's own hold.
    expect(onDraw).not.toHaveBeenCalled();
  });

  it('reads a surface that is not a guest once and draws nothing, whatever its ratio says', async () => {
    const onDraw = vi.fn();
    const guest = coveredGuest(1.5, onDraw);

    await captureScreenshotWithBudget(guest, { ...NOT_A_GUEST });

    expect(readsAtFirstCapture).toBe(1);
    expect(onDraw).not.toHaveBeenCalled();
  });

  it('keeps waiting through a reading that fails, and plans from the settled page', async () => {
    let reads = 0;
    vi.mocked(mockRuntimeEvaluate).mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return { value: STALE_PAGE, error: null } as never;
      if (reads === 2) return { value: null, error: 'renderer blocked' } as never;
      return { value: SETTLED_PAGE, error: null } as never;
    });
    const guest = coveredGuest(1.5, () => { page = SETTLED_PAGE; });

    const result = await captureScreenshotWithBudget(guest, { ...PANE });

    expect(requests).toHaveLength(1);
    expect(requests[0].clip).toBeDefined();
    expect(result).toMatchObject({ width: 740, height: 518, viewportWidth: 1000 });
  });

  it('refuses on the first image when the second capture returns no image', async () => {
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      record(options);
      if (requests.length > 1) return null;
      page = SETTLED_PAGE;
      return base64OfSize(100);
    });

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE })).rejects.toMatchObject({
      name: 'CaptureExceedsSurface', overshoot: '1.6-3', replan: 'none',
    });
    expect(requests).toHaveLength(2);
  });

  it('reports the second plan, and plans no third, when a byte-budget retry comes back past the pane', async () => {
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      record(options);
      page = SETTLED_PAGE;
      return base64OfSize(requests.length < 3 ? 500_000 : 100);
    });
    vi.mocked(mockDecodeImageDimensions).mockImplementation(() =>
      requests.length === 3 ? { width: 1600, height: 1000 } : imageOfLastRequest());

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE, maxBytes: 200_000 })).rejects.toMatchObject({
      name: 'CaptureExceedsSurface', replan: 'changed',
    });
    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({ format: 'jpeg' });
    // One read for the first plan and one for the second. A third plan would read again.
    expect(vi.mocked(mockGetLayoutMetrics)).toHaveBeenCalledTimes(2);
  });

  it('describes the settled page when it is asked to read one itself', async () => {
    const guest = coveredGuest(1.5, () => { page = SETTLED_PAGE; });

    const description = await describeViewportCapture(guest, PANE.surface);

    expect(description!.image).toEqual({ width: 740, height: 518 });
    expect(description!.pixelsPerCssPixel).toBeCloseTo(SETTLED_DENSITY, 6);
  });

  it("plans again from a second reading and returns that image, with that plan's density", async () => {
    const result = await captureScreenshotWithBudget(undrawnGuest, { ...PANE });

    expect(requests).toHaveLength(2);
    // The first request really was past the pane, so this is the refused shape.
    expect(requests[0].clip!.width * requests[0].clip!.scale).toBeGreaterThan(1400);
    expect(result).toMatchObject({
      width: 740, height: 518, viewportWidth: 1000, viewportHeight: 700, deviceScaleFactor: 1.5, retries: 0,
    });
    expect(result!.pixelsPerCssPixel).toBeCloseTo(SETTLED_DENSITY, 6);
    expect(result!.note).toContain('1000x700');
  });

  it('refuses after exactly two captures when the second is past the pane too', async () => {
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      requests.push(options as (typeof requests)[number]);
      return base64OfSize(100);
    });

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE })).rejects.toMatchObject({
      name: 'CaptureExceedsSurface', target: 'viewport', clipped: true, emulation: 'on', overshoot: '1.6-3', replan: 'same',
    });
    expect(requests).toHaveLength(2);
  });

  it('says the plan stayed the same when only the scroll moved between the two readings', async () => {
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      record(options);
      page = { ...STALE_PAGE, scrollY: 300, contentHeight: 1719 };
      return base64OfSize(100);
    });

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE })).rejects.toMatchObject({
      name: 'CaptureExceedsSurface', replan: 'same',
    });
    expect(requests).toHaveLength(2);
    // The second clip really did move, or this proves nothing about scroll.
    expect(requests[1].clip).not.toEqual(requests[0].clip);
  });

  it('says the plan changed when the second one differed, and sizes the overshoot from the second image', async () => {
    vi.mocked(mockDecodeImageDimensions).mockImplementation(() =>
      requests.length === 1 ? { width: 3000, height: 2000 } : { width: 800, height: 518 });

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE })).rejects.toMatchObject({
      overshoot: '<1.1', replan: 'changed',
    });
    expect(requests).toHaveLength(2);
  });

  it('refuses on the first image when the page cannot be read again', async () => {
    vi.mocked(mockRuntimeEvaluate).mockImplementation(async () =>
      (requests.length === 0 ? { value: STALE_PAGE, error: null } : { value: null, error: 'renderer blocked' }) as never);

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE })).rejects.toMatchObject({ replan: 'none' });
    expect(requests).toHaveLength(1);
  });

  it('takes one capture for a clip-free refusal, which has no plan to correct', async () => {
    page = { ...SETTLED_PAGE, width: 400, height: 280 };
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 1500, height: 1050 });

    await expect(captureScreenshotWithBudget(undrawnGuest, { ...PANE })).rejects.toMatchObject({
      clipped: false, replan: 'none',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].clip).toBeUndefined();
  });

  it('plans a byte-budget retry from the second reading, never the first', async () => {
    vi.mocked(mockCaptureScreenshot).mockImplementation(async (_guest, options) => {
      requests.push(options as (typeof requests)[number]);
      page = SETTLED_PAGE;
      return base64OfSize(requests.length < 3 ? 500_000 : 100);
    });

    const result = await captureScreenshotWithBudget(undrawnGuest, { ...PANE, maxBytes: 200_000 });

    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({ format: 'jpeg', clip: requests[1].clip });
    expect(result!.pixelsPerCssPixel).toBeCloseTo(SETTLED_DENSITY, 6);
  });

  it('measures an element again before its second capture, since the new zoom moved it', async () => {
    vi.mocked(mockGetBoundingBox).mockImplementation(async () =>
      page === STALE_PAGE ? quad(0, 0, 2000, 1400) : quad(50, 20, 900, 600));

    const result = await captureElementClip(undrawnGuest, '.panel', { ...PANE });

    expect(requests).toHaveLength(2);
    expect(requests[1].clip).toMatchObject({ x: 75, y: 30, width: 1350, height: 900 });
    expect(result).toMatchObject({
      elementClip: { selector: '.panel', box: { x: 50, y: 20, width: 900, height: 600 } },
    });
  });

  it('refuses when the element is gone by the second reading', async () => {
    vi.mocked(mockGetBoundingBox).mockImplementation(async () =>
      page === STALE_PAGE ? quad(0, 0, 2000, 1400) : null);

    await expect(captureElementClip(undrawnGuest, '.panel', { ...PANE })).rejects.toMatchObject({
      target: 'element', replan: 'none',
    });
    expect(requests).toHaveLength(1);
  });

  it('draws a covered page and waits for its zoom, so the first plan is already right', async () => {
    const guest = coveredGuest(1.5, () => { page = SETTLED_PAGE; });

    const result = await captureScreenshotWithBudget(guest, { ...PANE });

    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ width: 740, height: 518, viewportWidth: 1000 });
  });

  it('waits when the page trails the other way, where the image would be a silent crop', async () => {
    // Measured: main at 0.25 with the page still at 0.4625. The clip covered
    // about half of each axis and came back inside the bound, so nothing refused it.
    vi.mocked(mockGetDeviceMetrics).mockReturnValue({ width: 950, height: 500, deviceScaleFactor: 0 });
    page = { ...STALE_PAGE, width: 2054, height: 1081, devicePixelRatio: 0.4625 };
    const guest = coveredGuest(0.25, () => {
      page = { ...SETTLED_PAGE, width: 3800, height: 2000, devicePixelRatio: 0.25 };
    });

    await captureScreenshotWithBudget(guest, { ...PANE });

    expect(requests).toHaveLength(1);
    // The whole 950x500 emulated view.
    expect(requests[0].clip).toMatchObject({ width: 950, height: 500 });
  });

  it('measures an element only once the page has its zoom', async () => {
    const guest = coveredGuest(1.5, () => { page = SETTLED_PAGE; });
    vi.mocked(mockGetBoundingBox).mockImplementation(async () =>
      page === STALE_PAGE ? quad(0, 0, 2000, 1400) : quad(50, 20, 200, 100));

    const result = await captureElementClip(guest, '.panel', { ...PANE });

    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ elementClip: { box: { x: 50, y: 20, width: 200, height: 100 } } });
  });
});

describe('CaptureExceedsSurface - overshoot buckets', () => {
  const diagnostics = { target: 'viewport', clipped: true, emulation: 'on', widgetSource: 'reported', replan: 'none' } as const;
  const BOUND = { width: 1000, height: 1000 };

  it.each([
    [{ width: 1099, height: 1000 }, '<1.1'],
    [{ width: 1100, height: 1000 }, '1.1-1.6'],
    [{ width: 1600, height: 1000 }, '1.6-3'],
    [{ width: 3000, height: 1000 }, '1.6-3'],
    [{ width: 3001, height: 1000 }, '>3'],
    // The worse axis decides, here the height.
    [{ width: 1200, height: 3500 }, '>3'],
  ])('puts %j in %s', (image, bucket) => {
    expect(new CaptureExceedsSurface(image, BOUND, diagnostics).overshoot).toBe(bucket);
  });
});

// ---------------------------------------------------------------------------
// captureNote: the element branch, driven through captureElementClip
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - captureNote for an element capture', () => {
  const PANE = { surface: { widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 } } as const;

  beforeEach(() => {
    // What a 740x749 pane's own page reports with no override: its viewport is
    // the pane. A page claiming another size would have the planner believe
    // the page over the recorded pane.
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: { ...FAKE_PAGE, width: 740, height: 749 }, error: null });
  });

  it('says an oversized element is larger than the pane, naming the pane and the returned image size', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    // A 2000x3000 CSS-pixel element cannot fit a 740x749 pane at 1:1, so the
    // plan scales it down and reports limitedByPane. The decoded size below is
    // picked to land inside the pane's bound (the surface-exceeded check would
    // otherwise throw before the note is ever built).
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 499, height: 749 });
    vi.mocked(mockGetBoundingBox).mockResolvedValue({
      content: [0, 0, 2000, 0, 2000, 3000, 0, 3000],
    } as never);

    const result = await captureElementClip(fakeWebContents, '.huge-panel', { ...PANE });

    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('error');
    const note = (result as { note: string | null }).note;
    expect(note).toContain('This element is larger than');
    expect(note).toContain('740x749');
    expect(note).toContain('499x749');
  });

  it('under an override, plans from the pane read at capture time and names it, not the stale record', async () => {
    // Sentry DESKTOP-48 on 0.64.0. The page's 1600x1000 viewport is the
    // emulated one and says nothing about the pane, the record trails a shrink
    // at 2000x2000, and the host's read of the pane says 740x749.
    vi.mocked(mockGetDeviceMetrics).mockReturnValue({ width: 1600, height: 1000 } as never);
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: { ...FAKE_PAGE, width: 1600, height: 1000 }, error: null });
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 149, height: 749 });
    vi.mocked(mockGetBoundingBox).mockResolvedValue({
      content: [0, 0, 400, 0, 400, 2000, 0, 2000],
    } as never);
    const surface = {
      widget: { width: 2000, height: 2000 },
      widgetSource: 'reported',
      displayScale: 1,
      current: { width: 740, height: 749 },
    } as const;

    const result = await captureElementClip(fakeWebContents, '.tall-panel', { surface });

    expect(result).not.toHaveProperty('error');
    const shot = result as { note: string | null; pixelsPerCssPixel: number };
    expect(shot.pixelsPerCssPixel).toBeCloseTo(749 / 2000, 6);
    expect(shot.note).toContain('this 740x749 pane');
    expect(shot.note).not.toContain('2000x2000');
  });

  it('under an override, names the current width and the recorded height when only the width was lowered', async () => {
    vi.mocked(mockGetDeviceMetrics).mockReturnValue({ width: 1600, height: 1000 } as never);
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({ value: { ...FAKE_PAGE, width: 1600, height: 1000 }, error: null });
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 267, height: 2000 });
    vi.mocked(mockGetBoundingBox).mockResolvedValue({
      content: [0, 0, 400, 0, 400, 3000, 0, 3000],
    } as never);
    // The read lowered the width only. The height read is past the record, so
    // a note that named the read on both axes would say 740x2400.
    const surface = {
      widget: { width: 2000, height: 2000 },
      widgetSource: 'reported',
      displayScale: 1,
      current: { width: 740, height: 2400 },
    } as const;

    const result = await captureElementClip(fakeWebContents, '.tall-panel', { surface });

    expect(result).not.toHaveProperty('error');
    const note = (result as { note: string | null }).note;
    expect(note).toContain('this 740x2000 pane');
    expect(note).not.toContain('2000x2000');
    expect(note).not.toContain('740x2400');
  });

  it('says nothing about an element that already fits inside the pane', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 80, height: 40 });
    vi.mocked(mockGetBoundingBox).mockResolvedValue({
      content: [10, 20, 90, 20, 90, 60, 10, 60],
    } as never);

    const result = await captureElementClip(fakeWebContents, '.small-button', { ...PANE });

    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('error');
    expect((result as { note: string | null }).note).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// captureNote: the fullPage branch
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - captureNote for a full-page capture', () => {
  const PANE = { surface: { widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 } } as const;

  it('says the page came back smaller than its content, naming the content and image size', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    // The 1280x3000 document cannot fit the 740x749 pane, so the fullPage
    // capture is scaled down. The decoded size is picked inside the pane's
    // bound for the same reason as the element case above.
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 320, height: 749 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: {
        width: 740,
        height: 749,
        devicePixelRatio: 1,
        scrollX: 0,
        scrollY: 0,
        contentWidth: 1280,
        contentHeight: 3000,
      },
      error: null,
    });

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...PANE, fullPage: true });

    expect(result).not.toBeNull();
    expect(result!.note).toContain('page came back at');
    expect(result!.note).toContain('1280x3000');
    expect(result!.note).toContain('320x749');
  });

  it('names the pane the page reports when the recorded size is larger than it', async () => {
    // The recorded size trails the pane, and the planner caps its bound at the
    // page's own pixels. The note has to name the pane that plan used: seen
    // live, it told the agent about "this 2000x2000 pane" beside a 172x749
    // image planned for a 740x749 one.
    const STALE_PANE = { surface: { widget: { width: 2000, height: 2000 }, widgetSource: 'reported', displayScale: 1 } } as const;
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 172, height: 749 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: {
        width: 740,
        height: 749,
        devicePixelRatio: 1,
        scrollX: 0,
        scrollY: 0,
        contentWidth: 740,
        contentHeight: 3219,
      },
      error: null,
    });

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...STALE_PANE, fullPage: true });

    expect(result!.note).toContain('this 740x749 pane');
    expect(result!.note).not.toContain('2000x2000');
    // Planned a pixel or two inside the pane the page reports, never past it.
    expect(result!.pixelsPerCssPixel).toBeLessThanOrEqual(749 / 3219);
    expect(result!.pixelsPerCssPixel).toBeGreaterThanOrEqual(746 / 3219);
  });

  it('names the pane in DIP under zoom, not the page viewport in CSS pixels', async () => {
    // A 740x749 DIP pane at zoom 0.5 reports a 1480x1498 viewport at a ratio of
    // 0.5. The recorded size is forced stale and too large, so both axes are
    // lowered and the note names the page's viewport times its zoom.
    const STALE_PANE = { surface: { widget: { width: 2000, height: 2000 }, widgetSource: 'reported', displayScale: 1 } } as const;
    const zoomedWebContents = { getZoomFactor: () => 0.5 } as unknown as import('electron').WebContents;
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 184, height: 747 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: { width: 1480, height: 1498, devicePixelRatio: 0.5, scrollX: 0, scrollY: 0, contentWidth: 1480, contentHeight: 6000 },
      error: null,
    });

    const result = await captureScreenshotWithBudget(zoomedWebContents, { ...STALE_PANE, fullPage: true });

    expect(result!.note).toContain('this 740x749 pane');
    expect(result!.note).not.toContain('1480x1498');
    expect(result!.note).not.toContain('2000x2000');
  });

  it('names a lowered axis from the page and an axis that agrees from the recorded widget', async () => {
    // Width recorded too large (lowered, named 1480 x 0.5 = 740). Height
    // recorded 748 against a page that says 749: inside the margin, so it
    // stands and the note names the recorded 748, not the page's 749.
    const MIXED_PANE = { surface: { widget: { width: 2000, height: 748 }, widgetSource: 'reported', displayScale: 1 } } as const;
    const zoomedWebContents = { getZoomFactor: () => 0.5 } as unknown as import('electron').WebContents;
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 184, height: 748 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: { width: 1480, height: 1498, devicePixelRatio: 0.5, scrollX: 0, scrollY: 0, contentWidth: 1480, contentHeight: 6000 },
      error: null,
    });

    const result = await captureScreenshotWithBudget(zoomedWebContents, { ...MIXED_PANE, fullPage: true });

    expect(result!.note).toContain('this 740x748 pane');
  });

  it('says nothing about a page whose content already fits the pane', async () => {
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(100));
    vi.mocked(mockDecodeImageDimensions).mockReturnValue({ width: 740, height: 749 });
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: {
        width: 740,
        height: 749,
        devicePixelRatio: 1,
        scrollX: 0,
        scrollY: 0,
        contentWidth: 740,
        contentHeight: 749,
      },
      error: null,
    });

    const result = await captureScreenshotWithBudget(fakeWebContents, { ...PANE, fullPage: true });

    expect(result).not.toBeNull();
    expect(result!.note).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// readPageCaptureState: the finite guard. Before the fix, `typeof NaN ===
// 'number'` (and `typeof Infinity === 'number'`) passed the guard, so a page
// reporting a non-finite metric produced a NaN-laden clip instead of falling
// back to the pre-planning request.
// ---------------------------------------------------------------------------
describe('captureScreenshotWithBudget - non-finite page metrics fall back to the old request', () => {
  it('keeps the old no-clip request when the page reports a NaN width', async () => {
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: { ...FAKE_PAGE, width: Number.NaN },
      error: null,
    });
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(500_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: 200_000,
    });

    expect(result).not.toBeNull();
    // The retry ladder must run all the way to the scale-retry calls: the
    // quality retries stay clip-free even with a NaN pageState, because with
    // no bounding surface densityScale >= 1 short-circuits to clip:null on
    // its own. Only the scale-retry calls (index 5+) expose a NaN clip if the
    // finite guard regresses, so pin the call count that reaches them.
    expect(vi.mocked(mockCaptureScreenshot).mock.calls.length).toBe(8);
    for (const callArgs of vi.mocked(mockCaptureScreenshot).mock.calls) {
      expect((callArgs[1] as { clip?: unknown }).clip).toBeUndefined();
    }
  });

  it('keeps the old no-clip request when the page reports an infinite devicePixelRatio', async () => {
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: { ...FAKE_PAGE, devicePixelRatio: Number.POSITIVE_INFINITY },
      error: null,
    });
    vi.mocked(mockCaptureScreenshot).mockResolvedValue(base64OfSize(500_000));

    const result = await captureScreenshotWithBudget(fakeWebContents, {
      ...NOT_A_GUEST,
      format: 'png',
      maxBytes: 200_000,
    });

    expect(result).not.toBeNull();
    // Same reasoning as the NaN-width case above: the scale-retry calls are
    // where an infinite devicePixelRatio would otherwise surface as a clip.
    expect(vi.mocked(mockCaptureScreenshot).mock.calls.length).toBe(8);
    for (const callArgs of vi.mocked(mockCaptureScreenshot).mock.calls) {
      expect((callArgs[1] as { clip?: unknown }).clip).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// readPageCaptureState: scroll and content fallbacks
// ---------------------------------------------------------------------------
describe('readPageCaptureState - fallbacks for scroll and content', () => {
  it('reads a missing or non-finite scroll position as 0', async () => {
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: {
        width: 1280,
        height: 720,
        devicePixelRatio: 1,
        scrollX: Number.NaN,
        scrollY: undefined,
        contentWidth: 1280,
        contentHeight: 720,
      },
      error: null,
    });

    const state = await readPageCaptureState(fakeWebContents);

    expect(state).not.toBeNull();
    expect(state!.scroll).toEqual({ x: 0, y: 0 });
  });

  it('clamps a content size smaller than the viewport up to the viewport', async () => {
    vi.mocked(mockRuntimeEvaluate).mockResolvedValue({
      value: {
        width: 800,
        height: 600,
        devicePixelRatio: 1,
        scrollX: 0,
        scrollY: 0,
        contentWidth: 500,
        contentHeight: 400,
      },
      error: null,
    });

    const state = await readPageCaptureState(fakeWebContents);

    expect(state).not.toBeNull();
    expect(state!.content).toEqual({ width: 800, height: 600 });
  });
});
