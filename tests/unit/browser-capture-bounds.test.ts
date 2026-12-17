/**
 * A screenshot of a `<webview>` guest must never ask Chromium for more pixels
 * than the guest's pane holds, or Chromium fills the difference by repeating
 * the pane and hands back a tiled image.
 *
 * The planner is checked against this file's OWN statement of Chromium's
 * sizing rule, not against its own arithmetic. `planCapture` reasons in the
 * page's `devicePixelRatio`; the model below reasons in what Chromium actually
 * multiplies (the emulated view, the emulated scale factor over the widget's,
 * the clip scale), restated from `PageHandler::CaptureScreenshot` in
 * `content/browser/devtools/protocol/page_handler.cc`. The two agree only if
 * the planner's shortcut is right, which is the point.
 *
 * The model is itself checked: fed the configuration that shipped the bug (a
 * fitted pane sent `deviceScaleFactor = 1 / zoom`), it must predict a request
 * past the pane. A model that could not see the bug would pass every planner.
 *
 * Every scenario is built from physical inputs the way the app builds them
 * (pane size, display scale, requested viewport, zoom, explicit ratio), then
 * the page state the page would report is derived from those, as measured on
 * Electron 41: the page lays out at `override / zoom`, and `devicePixelRatio`
 * is the emulated factor (the display's own when 0) times the zoom.
 */
import { describe, it, expect } from 'vitest';
import {
  pageHasZoom,
  planCapture,
  plannedPixelBound,
  surfacePixelBound,
  type CaptureClip,
  type CaptureTarget,
  type GuestCaptureSurface,
  type PageCaptureState,
  type Size,
} from '../../src/main/browser/cdp/capture-bounds';

const MIN_ZOOM = 0.25;

interface Setup {
  widget: Size;
  displayScale: number;
  /** The device-metrics override sent to Chromium, or null for none. */
  override: { width: number; height: number; deviceScaleFactor: number } | null;
  zoom: number;
  scroll: { x: number; y: number };
  content: Size;
}

/** How `applyViewport` sets up a docked pane for a requested viewport. */
function docked(
  widget: Size,
  displayScale: number,
  request: Size,
  options: { zoom?: number; devicePixelRatio?: number; scrollY?: number } = {},
): Setup {
  const fit = Math.max(MIN_ZOOM, Math.min(1, widget.width / request.width, widget.height / request.height));
  const zoom = options.zoom ?? fit;
  return {
    widget,
    displayScale,
    override: {
      width: Math.max(1, Math.round(request.width * zoom)),
      height: Math.max(1, Math.round(request.height * zoom)),
      deviceScaleFactor: options.devicePixelRatio ? options.devicePixelRatio / zoom : 0,
    },
    zoom,
    scroll: { x: 0, y: options.scrollY ?? 0 },
    content: { width: 3893, height: 3000 },
  };
}

/** A pane with no override at all: the page is the widget. */
function plain(widget: Size, displayScale: number, options: { zoom?: number; scrollY?: number } = {}): Setup {
  return {
    widget,
    displayScale,
    override: null,
    zoom: options.zoom ?? 1,
    scroll: { x: 0, y: options.scrollY ?? 0 },
    content: { width: 3893, height: 3000 },
  };
}

/** What the page reports about itself in that setup. */
function pageState(setup: Setup): PageCaptureState {
  const layoutDip = setup.override ?? setup.widget;
  const emulatedScale = setup.override && setup.override.deviceScaleFactor > 0
    ? setup.override.deviceScaleFactor
    : setup.displayScale;
  return {
    zoom: setup.zoom,
    devicePixelRatio: emulatedScale * setup.zoom,
    viewport: {
      width: Math.round(layoutDip.width / setup.zoom),
      height: Math.round(layoutDip.height / setup.zoom),
    },
    scroll: setup.scroll,
    content: setup.content,
    emulated: setup.override !== null,
  };
}

function surfaceOf(setup: Setup): GuestCaptureSurface {
  return { widget: setup.widget, widgetSource: 'reported', displayScale: setup.displayScale };
}

/**
 * Chromium's `requested_image_size`, restated. Null means Chromium asks for no
 * size and returns the surface exactly as it is, which cannot tile.
 */
function chromiumRequest(setup: Setup, clip: CaptureClip | null): Size | null {
  const widgetScale = setup.displayScale;
  const emulated = setup.override !== null;
  const dpfactor = emulated && setup.override!.deviceScaleFactor > 0
    ? setup.override!.deviceScaleFactor / widgetScale
    : 1;
  if (clip) {
    const scale = widgetScale * dpfactor * clip.scale;
    return {
      width: Math.max(1, Math.round(clip.width * scale)),
      height: Math.max(1, Math.round(clip.height * scale)),
    };
  }
  if (emulated) {
    const scale = widgetScale * dpfactor;
    return { width: Math.round(setup.override!.width * scale), height: Math.round(setup.override!.height * scale) };
  }
  return null;
}

function fitsSurface(request: Size | null, setup: Setup): boolean {
  if (!request) return true;
  const bound = surfacePixelBound(surfaceOf(setup));
  return request.width <= bound.width && request.height <= bound.height;
}

// Boxes as `DOM.getBoxModel` reports them for the probe page: viewport-relative
// CSS pixels, content box. The tall one is taller than every pane below.
const TALL = { x: 54, y: 304, width: 392, height: 1992 };
const WIDE = { x: 22, y: 152, width: 1496, height: 116 };
const CARD = { x: 612, y: 412, width: 296, height: 156 };
const TINY = { x: 10, y: 10, width: 60, height: 14 };

const PANES: Size[] = [
  { width: 740, height: 749 },
  { width: 400, height: 600 },
  { width: 520, height: 900 },
  { width: 1200, height: 800 },
];
const DISPLAY_SCALES = [1, 1.25, 1.5, 1.75, 2];
const REQUESTS: Size[] = [
  { width: 1600, height: 1000 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
  { width: 1280, height: 720 },
  { width: 375, height: 667 },
];

function everySetup(): { label: string; setup: Setup }[] {
  const setups: { label: string; setup: Setup }[] = [];
  for (const pane of PANES) {
    for (const displayScale of DISPLAY_SCALES) {
      const at = `${pane.width}x${pane.height}@${displayScale}`;
      setups.push({ label: `${at} no override`, setup: plain(pane, displayScale) });
      setups.push({ label: `${at} no override, user zoom 0.8, scrolled`, setup: plain(pane, displayScale, { zoom: 0.8, scrollY: 500 }) });
      for (const request of REQUESTS) {
        const wanted = `${request.width}x${request.height}`;
        setups.push({ label: `${at} fit ${wanted}`, setup: docked(pane, displayScale, request) });
        setups.push({ label: `${at} fit ${wanted} scrolled`, setup: docked(pane, displayScale, request, { scrollY: 300 }) });
        setups.push({ label: `${at} zoom 1 ${wanted}`, setup: docked(pane, displayScale, request, { zoom: 1 }) });
        for (const devicePixelRatio of [1, 2, 3]) {
          setups.push({
            label: `${at} fit ${wanted} dpr ${devicePixelRatio}`,
            setup: docked(pane, displayScale, request, { devicePixelRatio }),
          });
        }
      }
    }
  }
  return setups;
}

const TARGETS: { label: string; target: CaptureTarget }[] = [
  { label: 'viewport', target: { kind: 'viewport' } },
  { label: 'full page', target: { kind: 'fullPage' } },
  { label: 'tall element', target: { kind: 'element', box: TALL } },
  { label: 'wide element', target: { kind: 'element', box: WIDE } },
  { label: 'card', target: { kind: 'element', box: CARD } },
  { label: 'tiny element', target: { kind: 'element', box: TINY } },
];

describe('the Chromium model this file checks against', () => {
  it('predicts the reported bug: a fitted pane sent 1/zoom asks for more than the pane holds', () => {
    // The repro: a 740x749 pane at display scale 1, 1600x1000 requested, fit
    // zoom 0.4625, `deviceScaleFactor` sent as 1/zoom = 2.16. Measured: the
    // capture came back 1600x1001, tiled in 740x749 blocks.
    const setup = docked({ width: 740, height: 749 }, 1, { width: 1600, height: 1000 }, { devicePixelRatio: 1 });
    const request = chromiumRequest(setup, null);
    expect(request).toEqual({ width: 1600, height: 1001 });
    expect(fitsSurface(request, setup)).toBe(false);
  });

  it('predicts the no-override tiling too: a clip taller than the pane at scale 1', () => {
    // Measured before this fix, with no viewport override at all: a 392x1992
    // element on a 740x749 pane came back 392x1992, repeating every 749 rows.
    const setup = plain({ width: 740, height: 749 }, 1);
    const request = chromiumRequest(setup, { ...TALL, scale: 1 });
    expect(request).toEqual({ width: 392, height: 1992 });
    expect(fitsSurface(request, setup)).toBe(false);
  });

  it('matches the decoded sizes the Electron 41 probe measured', () => {
    // Pixel-checked captures from the probe, one per mechanism.
    const fitDefault = docked({ width: 740, height: 749 }, 1.25, { width: 1600, height: 1000 });
    expect(chromiumRequest(fitDefault, null)).toEqual({ width: 925, height: 579 });
    const mobile = docked({ width: 740, height: 749 }, 2, { width: 375, height: 667 }, { devicePixelRatio: 3 });
    expect(chromiumRequest(mobile, null)).toEqual({ width: 1125, height: 2001 });
  });
});

describe('a planned capture never asks for more than the pane holds', () => {
  const setups = everySetup();

  it('covers the whole matrix, so a filter bug cannot pass it vacuously', () => {
    expect(setups.length).toBe(PANES.length * DISPLAY_SCALES.length * (2 + REQUESTS.length * 6));
  });

  for (const { label: targetLabel, target } of TARGETS) {
    it(`${targetLabel}: at every pane size, display scale, viewport, zoom and ratio`, () => {
      const failures: string[] = [];
      for (const { label, setup } of setups) {
        const plan = planCapture(pageState(setup), target, surfaceOf(setup));
        const request = chromiumRequest(setup, plan.clip);
        if (!fitsSurface(request, setup)) {
          const bound = surfacePixelBound(surfaceOf(setup));
          failures.push(`${label}: asked ${request!.width}x${request!.height}, pane holds ${bound.width}x${bound.height}`);
        }
      }
      expect(failures).toEqual([]);
    });

    it(`${targetLabel}: pixelsPerCssPixel is the density Chromium actually produces`, () => {
      const failures: string[] = [];
      for (const { label, setup } of setups) {
        const state = pageState(setup);
        const plan = planCapture(state, target, surfaceOf(setup));
        const request = chromiumRequest(setup, plan.clip);
        if (!request) {
          // No size asked: the surface comes back as-is, at the page's ratio.
          if (Math.abs(plan.pixelsPerCssPixel - state.devicePixelRatio) > 1e-9) {
            failures.push(`${label}: surface capture reported ${plan.pixelsPerCssPixel}, page ratio ${state.devicePixelRatio}`);
          }
          continue;
        }
        const cssWidth = plan.clip ? plan.clip.width / state.zoom : state.viewport.width;
        const expectedWidth = cssWidth * plan.pixelsPerCssPixel;
        if (Math.abs(request.width - expectedWidth) > 2) {
          failures.push(`${label}: Chromium makes ${request.width} wide, density says ${expectedWidth.toFixed(1)}`);
        }
      }
      expect(failures).toEqual([]);
    });
  }
});

describe('the default fitted capture needs no clip', () => {
  it('asks for nothing Chromium would re-emulate for, so the user pane never flashes', () => {
    for (const displayScale of DISPLAY_SCALES) {
      for (const pane of PANES) {
        const setup = docked(pane, displayScale, { width: 1600, height: 1000 });
        const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup));
        // A fit above the minimum zoom keeps the view inside the pane; only a
        // clamped fit (a request more than 4x the pane) needs a clip.
        const fit = Math.min(1, pane.width / 1600, pane.height / 1000);
        if (fit >= MIN_ZOOM) expect(plan.clip, `${pane.width}x${pane.height}@${displayScale}`).toBeNull();
      }
    }
  });

  it('reports the fitted density: a 1600 layout in a 740 pane at scale 1 is 0.46', () => {
    const setup = docked({ width: 740, height: 749 }, 1, { width: 1600, height: 1000 });
    const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup));
    expect(plan.pixelsPerCssPixel).toBeCloseTo(0.4625, 4);
    expect(plan.limitedByPane).toBe(false);
  });

  it('leaves a pane with no override alone', () => {
    const setup = plain({ width: 740, height: 749 }, 1.5);
    const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup));
    expect(plan.clip).toBeNull();
    expect(plan.pixelsPerCssPixel).toBeCloseTo(1.5, 6);
  });
});

describe('a viewport the pane cannot show whole is still captured whole', () => {
  it('zoom 1 on a 1600 layout clips the whole viewport and scales it down', () => {
    const setup = docked({ width: 740, height: 749 }, 1, { width: 1600, height: 1000 }, { zoom: 1 });
    const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup));
    // The whole 1600 viewport, never the 740px crop the user sees: a crop
    // drops the half of a desktop layout the agent thinks it is looking at.
    expect(plan.clip).toEqual({ x: 0, y: 0, width: 1600, height: 1000, scale: expect.closeTo(0.4625, 4) });
    expect(plan.limitedByPane).toBe(true);
  });

  it('a scrolled viewport clips from the scroll position, in DIP', () => {
    const setup = docked({ width: 740, height: 749 }, 1, { width: 1600, height: 1000 }, { devicePixelRatio: 2, scrollY: 300 });
    const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup));
    expect(plan.clip?.y).toBeCloseTo(300 * setup.zoom, 6);
    expect(plan.clip?.width).toBeCloseTo(pageState(setup).viewport.width * setup.zoom, 6);
  });
});

describe('an element clip is document-relative DIP', () => {
  it('converts the viewport-relative CSS box, measured on a zoomed and scrolled page', () => {
    // The probe's card: box (612, 412) CSS on a page zoomed to 0.4625. Passing
    // the box straight through as a clip captured the "1400,900" label instead.
    const setup = docked({ width: 740, height: 749 }, 1, { width: 1600, height: 1000 }, { scrollY: 100 });
    const plan = planCapture(pageState(setup), { kind: 'element', box: CARD }, surfaceOf(setup));
    expect(plan.clip?.x).toBeCloseTo(612 * 0.4625, 6);
    expect(plan.clip?.y).toBeCloseTo((412 + 100) * 0.4625, 6);
    expect(plan.clip?.width).toBeCloseTo(296 * 0.4625, 6);
  });

  it('captures an element at 1:1 on a pane zoomed out to fit, since the re-raster is sharp', () => {
    const setup = docked({ width: 740, height: 749 }, 1, { width: 1600, height: 1000 });
    const plan = planCapture(pageState(setup), { kind: 'element', box: CARD }, surfaceOf(setup));
    expect(plan.pixelsPerCssPixel).toBeCloseTo(1, 6);
    expect(plan.limitedByPane).toBe(false);
  });

  it('keeps the page ratio on a hidpi display rather than capping at 1', () => {
    const setup = plain({ width: 740, height: 749 }, 2);
    const plan = planCapture(pageState(setup), { kind: 'element', box: CARD }, surfaceOf(setup));
    expect(plan.pixelsPerCssPixel).toBeCloseTo(2, 6);
  });

  it('scales a tall element to fit and says the pane limited it', () => {
    const setup = plain({ width: 740, height: 749 }, 1);
    const plan = planCapture(pageState(setup), { kind: 'element', box: TALL }, surfaceOf(setup));
    expect(plan.pixelsPerCssPixel).toBeCloseTo(749 / 1992, 6);
    expect(plan.limitedByPane).toBe(true);
  });

  it('paints outside the viewport only when the element leaves it', () => {
    const setup = plain({ width: 740, height: 749 }, 1);
    const inside = planCapture(pageState(setup), { kind: 'element', box: TINY }, surfaceOf(setup));
    const outside = planCapture(pageState(setup), { kind: 'element', box: TALL }, surfaceOf(setup));
    expect(inside.captureBeyondViewport).toBe(false);
    expect(outside.captureBeyondViewport).toBe(true);
  });
});

describe('a surface that is not a guest keeps its old requests', () => {
  it('a real window keeps Chromium\'s own full-page path, which grows its view', () => {
    const setup = plain({ width: 1280, height: 800 }, 1);
    const plan = planCapture(pageState(setup), { kind: 'fullPage' }, null);
    expect(plan.clip).toBeNull();
    expect(plan.captureBeyondViewport).toBe(true);
  });

  it('a real window captures an element at the page ratio, with the coordinates fixed', () => {
    const setup = plain({ width: 1280, height: 800 }, 1, { scrollY: 200 });
    const plan = planCapture(pageState(setup), { kind: 'element', box: CARD }, null);
    expect(plan.clip).toEqual({ x: 612, y: 612, width: 296, height: 156, scale: 1 });
  });
});

describe('a byte-budget retry shrinks the capture it names', () => {
  it('forces a clip on a viewport capture, so the downscale is real rather than reported', () => {
    const setup = plain({ width: 740, height: 749 }, 1);
    const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup), { densityScale: 0.6 });
    expect(plan.clip?.scale).toBeCloseTo(0.6, 6);
    expect(plan.pixelsPerCssPixel).toBeCloseTo(0.6, 6);
  });

  it('never scales up', () => {
    const setup = plain({ width: 740, height: 749 }, 1);
    const plan = planCapture(pageState(setup), { kind: 'viewport' }, surfaceOf(setup), { densityScale: 3 });
    expect(plan.clip).toBeNull();
  });
});

describe('surfacePixelBound floors a fractional widget size', () => {
  it('floors rather than rounds, since a bound one pixel too tall tiles a strip', () => {
    // 740.6 * 1.25 = 925.75 (floor 925, round 926); 500.5 * 1.25 = 625.625
    // (floor 625, round 626). Both axes round up, so a round-based bound would
    // hand Chromium a size the pane cannot actually hold on either axis.
    const bound = surfacePixelBound({ widget: { width: 740.6, height: 500.5 }, widgetSource: 'reported', displayScale: 1.25 });
    expect(bound).toEqual({ width: 925, height: 625 });
  });
});

describe('a recorded pane larger than the real one is capped by the page', () => {
  // The recorded size is the renderer's report, and it trails the pane: after
  // a pane shrinks, and before its first report, when the host window stands
  // in. A clip sized from that record asks for more than the pane holds, and
  // the tiled image fits the stale bound, so nothing refuses it. With no
  // override the page's own viewport times its ratio is the pane's real pixel
  // count, and the planner takes the smaller of the two.
  const REAL_PANE: Size = { width: 740, height: 749 };
  const RECORDED_PANE: Size = { width: 1400, height: 900 };

  function recordedSurface(setup: Setup): GuestCaptureSurface {
    return { widget: RECORDED_PANE, widgetSource: 'reported', displayScale: setup.displayScale };
  }

  // The targets a pane this size cannot hold whole. A small element fits
  // either bound, so it could not fail for the reason this block exists.
  const OVERFLOWING = TARGETS.filter(({ label }) => ['full page', 'tall element', 'wide element'].includes(label));

  it('covers the three targets that overflow, so a filter typo cannot pass it vacuously', () => {
    expect(OVERFLOWING.map(({ label }) => label)).toEqual(['full page', 'tall element', 'wide element']);
  });

  for (const { label: targetLabel, target } of OVERFLOWING) {
    it(`${targetLabel}: stays inside the real pane at every display scale, zoomed or not`, () => {
      const failures: string[] = [];
      for (const displayScale of DISPLAY_SCALES) {
        for (const zoom of [1, 0.8]) {
          const setup = plain(REAL_PANE, displayScale, { zoom });
          const plan = planCapture(pageState(setup), target, recordedSurface(setup));
          const request = chromiumRequest(setup, plan.clip);
          if (!fitsSurface(request, setup)) {
            const bound = surfacePixelBound(surfaceOf(setup));
            failures.push(`@${displayScale} zoom ${zoom}: asked ${request!.width}x${request!.height}, pane holds ${bound.width}x${bound.height}`);
          }
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it('lands a pixel or two inside the real pane, never past it', () => {
    // The page's count is close, not exact, so the capped bound gives up a CSS
    // pixel and a device pixel rather than risk a strip past the surface.
    const setup = plain(REAL_PANE, 1);
    const plan = planCapture(pageState(setup), { kind: 'element', box: TALL }, recordedSurface(setup));
    expect(plan.pixelsPerCssPixel).toBeLessThanOrEqual(749 / 1992);
    expect(plan.pixelsPerCssPixel).toBeGreaterThanOrEqual(746 / 1992);
    expect(plan.limitedByPane).toBe(true);
  });

  it('stays inside the surface where the page counts more rows than it has', () => {
    // Measured on Electron 45 at display scale 1.25: a 740x749 pane's guest
    // reported innerHeight 750 at devicePixelRatio 1.25, which is 937.5 rows,
    // while a clip-free capture of it came back 936 rows tall. A bound taken
    // straight from the page there asks for one row the surface does not have.
    const measuredSurface: Size = { width: 925, height: 936 };
    const state: PageCaptureState = {
      zoom: 1,
      devicePixelRatio: 1.25,
      viewport: { width: 740, height: 750 },
      scroll: { x: 0, y: 0 },
      content: { width: 3893, height: 3000 },
      emulated: false,
    };
    const setup = plain(REAL_PANE, 1.25);
    for (const { label, target } of OVERFLOWING) {
      const plan = planCapture(state, target, recordedSurface(setup));
      const request = chromiumRequest(setup, plan.clip);
      expect(request!.width, label).toBeLessThanOrEqual(measuredSurface.width);
      expect(request!.height, label).toBeLessThanOrEqual(measuredSurface.height);
    }
  });

  it('uses a recorded bound that agrees with the page exactly as recorded', () => {
    // 749 x 1.5 is 1123.5: the recorded bound floors it, and the page's own
    // count lands within a pixel. Inside the tolerance nothing is lowered.
    const setup = plain(REAL_PANE, 1.5, { zoom: 0.8 });
    const plan = planCapture(pageState(setup), { kind: 'element', box: TALL }, surfaceOf(setup));
    expect(plan.pixelsPerCssPixel).toBeCloseTo(surfacePixelBound(surfaceOf(setup)).height / 1992, 6);
  });

  it('never raises a recorded bound that is smaller than the page says', () => {
    // The other direction is not the planner's to fix: a smaller bound costs
    // resolution and cannot tile.
    const setup = plain({ width: 1400, height: 900 }, 1);
    const small: GuestCaptureSurface = { widget: REAL_PANE, widgetSource: 'reported', displayScale: 1 };
    const plan = planCapture(pageState(setup), { kind: 'element', box: TALL }, small);
    expect(plan.pixelsPerCssPixel).toBeCloseTo(749 / 1992, 6);
  });

  describe('plannedPixelBound lowers each axis on its own evidence', () => {
    // Ratio 1, no override: the page's 740x749 viewport is the pane's pixel
    // count. A stale axis drops a CSS pixel and a device pixel below the page's
    // count (740 -> 738, 749 -> 747). An axis that agrees keeps its record.
    const state = pageState(plain(REAL_PANE, 1));
    const surfaceWithRecord = (width: number, height: number): GuestCaptureSurface =>
      ({ widget: { width, height }, widgetSource: 'reported', displayScale: 1 });

    it('lowers only the width when only the width is stale, and keeps the height as recorded', () => {
      expect(plannedPixelBound(surfaceWithRecord(1400, 749), state)).toEqual({ width: 738, height: 749 });
    });

    it('lowers only the height when only the height is stale, and keeps the width as recorded', () => {
      expect(plannedPixelBound(surfaceWithRecord(740, 1400), state)).toEqual({ width: 740, height: 747 });
    });

    it('lowers both when both are stale, each from its own axis of the page', () => {
      expect(plannedPixelBound(surfaceWithRecord(1400, 900), state)).toEqual({ width: 738, height: 747 });
    });
  });

  describe('plannedPixelBound ignores a page axis that says nothing', () => {
    const surface: GuestCaptureSurface = { widget: { width: 1400, height: 900 }, widgetSource: 'reported', displayScale: 1 };
    const healthy = pageState(plain(REAL_PANE, 1));

    // A collapsed guest really reports innerWidth 0. Believing it would plan a
    // one-pixel capture, so the recorded bound stands on that axis.
    it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('keeps the recorded width when the page viewport width is %s', (width) => {
      const bound = plannedPixelBound(surface, { ...healthy, viewport: { width, height: 749 } });
      expect(bound.width).toBe(1400);
      // The other axis is still the page's: 749 -> 747.
      expect(bound.height).toBe(747);
    });

    it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('keeps the recorded height when the page viewport height is %s', (height) => {
      const bound = plannedPixelBound(surface, { ...healthy, viewport: { width: 740, height } });
      expect(bound.height).toBe(900);
      expect(bound.width).toBe(738);
    });
  });

  describe('plannedPixelBound stands by a record at the edge of the margin', () => {
    // Documented rule: a record stands while it is no more than a CSS pixel
    // plus the 2 px tolerance past the page's count. At ratio 1 and a 740 px
    // axis that is 743. One beyond (744) is lowered to 738.
    const state = pageState(plain(REAL_PANE, 1));

    it('keeps a record of 743 on a 740 px page axis', () => {
      expect(plannedPixelBound({ widget: { width: 743, height: 749 }, widgetSource: 'reported', displayScale: 1 }, state).width).toBe(743);
    });

    it('lowers a record of 744 on a 740 px page axis to 738', () => {
      expect(plannedPixelBound({ widget: { width: 744, height: 749 }, widgetSource: 'reported', displayScale: 1 }, state).width).toBe(738);
    });
  });

  it('keeps the recorded bound under an override when the pane could not be read at capture time', () => {
    // The page's cap does not reach here: a fitted 1600x1000 layout reports a
    // 1600-wide viewport whatever the pane is. With no current read of the pane
    // the record is all there is, and the refusal is the backstop.
    const setup = docked(REAL_PANE, 1, { width: 1600, height: 1000 });
    const plan = planCapture(pageState(setup), { kind: 'fullPage' }, recordedSurface(setup));
    expect(plan.pixelsPerCssPixel).toBeCloseTo(RECORDED_PANE.height / setup.content.height, 6);
  });
});

describe('under an override, a recorded pane larger than the real one is capped by the current pane', () => {
  // Sentry DESKTOP-48 on 0.64.0: an element screenshot under a viewport
  // override, with a recorded pane that trailed a shrink. The page's own
  // viewport is the emulated one there, so only a read of the pane taken at
  // capture time can say how many pixels it holds.
  const REAL_PANE: Size = { width: 740, height: 749 };
  const RECORDED_PANE: Size = { width: 1400, height: 900 };
  const OVERFLOWING = TARGETS.filter(({ label }) => ['full page', 'tall element', 'wide element'].includes(label));

  function currentSurface(setup: Setup): GuestCaptureSurface {
    return { widget: RECORDED_PANE, widgetSource: 'reported', displayScale: setup.displayScale, current: REAL_PANE };
  }

  it('covers the three targets that overflow, so a filter typo cannot pass it vacuously', () => {
    expect(OVERFLOWING.map(({ label }) => label)).toEqual(['full page', 'tall element', 'wide element']);
  });

  for (const { label: targetLabel, target } of OVERFLOWING) {
    it(`${targetLabel}: stays inside the real pane at every display scale, fitted or pinned, at any ratio`, () => {
      const failures: string[] = [];
      for (const displayScale of DISPLAY_SCALES) {
        const setups: { label: string; setup: Setup }[] = [
          { label: 'fit 1600x1000', setup: docked(REAL_PANE, displayScale, { width: 1600, height: 1000 }) },
          { label: 'zoom 1 1920x1080', setup: docked(REAL_PANE, displayScale, { width: 1920, height: 1080 }, { zoom: 1 }) },
          { label: 'fit 1600x1000 ratio 2', setup: docked(REAL_PANE, displayScale, { width: 1600, height: 1000 }, { devicePixelRatio: 2 }) },
        ];
        for (const { label, setup } of setups) {
          const plan = planCapture(pageState(setup), target, currentSurface(setup));
          const request = chromiumRequest(setup, plan.clip);
          if (!fitsSurface(request, setup)) {
            const bound = surfacePixelBound(surfaceOf(setup));
            failures.push(`@${displayScale} ${label}: asked ${request!.width}x${request!.height}, pane holds ${bound.width}x${bound.height}`);
          }
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it('never raises the recorded bound when the current pane is larger', () => {
    const setup = docked({ width: 1400, height: 900 }, 1, { width: 1600, height: 1000 });
    const surface: GuestCaptureSurface = { widget: REAL_PANE, widgetSource: 'reported', displayScale: 1, current: { width: 1400, height: 900 } };
    expect(plannedPixelBound(surface, pageState(setup))).toEqual({ width: 740, height: 749 });
  });

  describe('lowers each axis on its own evidence', () => {
    const state = pageState(docked(REAL_PANE, 1, { width: 1600, height: 1000 }));
    const withCurrent = (current: Size): GuestCaptureSurface =>
      ({ widget: RECORDED_PANE, widgetSource: 'reported', displayScale: 1, current });

    it('lowers only the stale axis', () => {
      expect(plannedPixelBound(withCurrent({ width: 740, height: 900 }), state)).toEqual({ width: 740, height: 900 });
      expect(plannedPixelBound(withCurrent({ width: 1400, height: 749 }), state)).toEqual({ width: 1400, height: 749 });
    });

    it('floors a fractional read times the display scale, like the record', () => {
      const surface: GuestCaptureSurface = { ...withCurrent({ width: 740.6, height: 749.5 }), displayScale: 1.25 };
      expect(plannedPixelBound(surface, state)).toEqual({ width: 925, height: 936 });
    });

    it('lowers a positive read below one device pixel to a bound of 1, never 0', () => {
      expect(plannedPixelBound(withCurrent({ width: 0.4, height: 749 }), state)).toEqual({ width: 1, height: 749 });
      expect(plannedPixelBound(withCurrent({ width: 740, height: 0.4 }), state)).toEqual({ width: 740, height: 1 });
    });

    it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('ignores a current axis that reads %s', (value) => {
      expect(plannedPixelBound(withCurrent({ width: value, height: 749 }), state)).toEqual({ width: 1400, height: 749 });
      expect(plannedPixelBound(withCurrent({ width: 740, height: value }), state)).toEqual({ width: 740, height: 900 });
    });
  });
});

describe('pageHasZoom', () => {
  const stateAt = (zoom: number, devicePixelRatio: number, width: number): PageCaptureState => ({
    zoom,
    devicePixelRatio,
    viewport: { width, height: 700 },
    scroll: { x: 0, y: 0 },
    content: { width, height: 700 },
    emulated: true,
  });

  it('agrees through the rounding a fitted override and a fractional display scale bring', () => {
    // Read from a live guest at display scales 1, 1.25 and 1.5.
    expect(pageHasZoom(stateAt(0.4625, 0.4625000059604645, 1600), { width: 740, deviceScaleFactor: 0 }, 1)).toBe(true);
    expect(pageHasZoom(stateAt(0.25, 0.3125, 3801), { width: 950, deviceScaleFactor: 0 }, 1.25)).toBe(true);
    expect(pageHasZoom(stateAt(1.5, 2.25, 493), { width: 740, deviceScaleFactor: 0 }, 1.5)).toBe(true);
  });

  it('sees a page that took neither the new zoom nor the new override, though its width still fits', () => {
    // 1600 at main's 1.5 is the 2400 the override asks for, by chance.
    expect(pageHasZoom(stateAt(1.5, 0.4625, 1600), { width: 2400, deviceScaleFactor: 0 }, 1)).toBe(false);
  });

  it('sees a page at the old zoom whose own scale factor gives the ratio asked for', () => {
    // An explicit ratio of 2 sends 2 / zoom, so old and new zooms both read 2.
    expect(pageHasZoom(stateAt(1.5, 2, 2027), { width: 1500, deviceScaleFactor: 2 / 1.5 }, 1)).toBe(false);
  });

  it('reads a page that took an override with its own scale factor as having the zoom', () => {
    // Ratio 2 = (2 / 1.5) x 1.5, and 1000 wide at zoom 1.5 is the 1500 asked for.
    expect(pageHasZoom(stateAt(1.5, 2, 1000), { width: 1500, deviceScaleFactor: 2 / 1.5 }, 1)).toBe(true);
    // The same ratio, 1002 x 1.5 = 1503 is past the zoom + 1 tolerance of 2.5.
    expect(pageHasZoom(stateAt(1.5, 2, 1002), { width: 1500, deviceScaleFactor: 2 / 1.5 }, 1)).toBe(false);
  });

  it('compares the ratio alone with no override', () => {
    expect(pageHasZoom(stateAt(1, 1.25, 740), null, 1.25)).toBe(true);
    expect(pageHasZoom(stateAt(1, 0.25, 2960), null, 1)).toBe(false);
  });
});
