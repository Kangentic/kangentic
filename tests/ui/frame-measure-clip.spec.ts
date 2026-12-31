/**
 * `measureFrame` (tests/captures/helpers/frame-measure.ts) clips an element's text by the overflow
 * of the ancestors whose box CONTAINS it, as CSS does. The poster gate compares what it lists, so
 * the two directions matter: a popover escaping a static overflow-hidden wrapper must still be
 * measured (or its glyphs fall out of the pixel mask), and a row a real scroller hides must not be
 * (or an overscan row that differs by display scale reads as a layout change).
 *
 * It needs real layout and computed style only, so this is a UI-tier spec over `page.setContent`.
 */
import { test, expect } from '@playwright/test';
import { measureFrame } from '../captures/helpers/frame-measure';

const DOCUMENT = `<!doctype html><html><body style="margin:0;font:14px/20px sans-serif">
  <div id="anchor" style="position:relative;left:20px;top:20px;width:300px;height:150px">
    <div id="static-wrapper" style="overflow:hidden;width:40px;height:20px">
      <span>wrapper-text</span>
      <div id="popover" style="position:absolute;left:0;top:60px;width:200px;height:30px"><span>popover-text</span></div>
    </div>
  </div>
  <div id="scroller" style="overflow:auto;position:absolute;left:400px;top:20px;width:200px;height:100px">
    <div style="height:90px">visible-row</div>
    <div style="height:20px">half-row</div>
    <div style="height:400px">far-row</div>
  </div>
</body></html>`;

test('measureFrame follows CSS containing blocks when it clips text', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 400 });
  await page.setContent(DOCUMENT);

  await test.step('an absolute popover escapes the static overflow-hidden wrapper', async () => {
    const measure = await measureFrame(page);
    const popover = measure.textNodes.find((node) => node.text === 'popover-text');
    expect(popover, 'popover text is measured').toBeDefined();
    expect(popover?.clipped).toBeUndefined();
    // It lies below the wrapper's 20px box, which would have clipped it were it followed.
    expect(popover?.lines[0].y).toBeGreaterThan(60);
  });

  await test.step('a scroller drops a row scrolled out of view and marks a half-visible row clipped', async () => {
    // Scroll so visible-row (0-90) is gone, half-row (90-110) shows 10px of 20, far-row is below.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('#scroller');
      if (scroller) scroller.scrollTop = 100;
    });
    const measure = await measureFrame(page);
    expect(measure.textNodes.find((node) => node.text === 'visible-row'), 'scrolled-out row is dropped').toBeUndefined();
    const half = measure.textNodes.find((node) => node.text === 'half-row');
    expect(half, 'half-visible row is present').toBeDefined();
    expect(half?.clipped).toBe(true);
    const far = measure.textNodes.find((node) => node.text === 'far-row');
    expect(far, 'a row inside the scroller stays measured').toBeDefined();
  });
});

// The Artifacts viewer is a same-origin frame (#guest) whose boards are sandboxed frames. No script
// can read a board's text, so without its box the poster gate compared the board's glyphs on Windows
// and macOS, where every OS draws them its own way (red on every release from v0.74.0 to v0.76.0).
test('measureFrame masks the part of a sandboxed board on screen inside a same-origin frame', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 400 });
  await page.setContent('<!doctype html><html><body style="margin:0"><iframe id="guest" style="position:absolute;left:100px;top:50px;width:400px;height:200px;border:0"></iframe></body></html>');
  await page.evaluate(() => {
    const guest = document.querySelector<HTMLIFrameElement>('#guest')?.contentDocument;
    if (!guest) throw new Error('the guest frame has no document');
    const board = (style: string): string => `<iframe sandbox="allow-scripts" srcdoc="<p>board text</p>" style="position:absolute;border:0;${style}"></iframe>`;
    guest.body.style.margin = '0';
    guest.body.innerHTML = [
      board('left:20px;top:30px;width:100px;height:80px'),
      // Panned past the viewer's right and bottom edges.
      board('left:350px;top:150px;width:300px;height:300px'),
      // Wholly out of view.
      board('left:900px;top:0;width:100px;height:100px'),
    ].join('');
  });

  const measure = await measureFrame(page);
  expect(measure.textNodes, 'a board\'s text is never held').toHaveLength(0);
  expect(measure.unmeasuredText).toEqual([
    { x: 120, y: 80, width: 100, height: 80 },
    { x: 450, y: 200, width: 50, height: 50 },
  ]);
});

// A terminal an opaque element hides is left out of `terminals` and kept as a box in
// `unmeasuredText`, so the pixel mask still covers its edge. Whatever shows through is measured.
const TERMINAL_DOCUMENT = `<!doctype html><html><body style="margin:0">
  <div class="xterm" style="position:absolute;left:20px;top:20px">
    <div class="xterm-screen"><canvas style="display:block;width:480px;height:160px"></canvas></div>
    <textarea class="xterm-helper-textarea" style="width:8px;height:16px"></textarea>
  </div>
  <div id="layer"></div>
</body></html>`;

// Same box as the terminal's canvas, drawn above it.
const OVER_TERMINAL = 'position:absolute;z-index:10;left:20px;top:20px;width:480px;height:160px';

test('measureFrame leaves out a terminal an opaque element covers and keeps one that shows', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 400 });
  await page.setContent(TERMINAL_DOCUMENT);

  const measureWithLayer = async (layerHtml: string) => {
    await page.evaluate((html) => {
      const layer = document.querySelector('#layer');
      if (layer) layer.innerHTML = html;
    }, layerHtml);
    return measureFrame(page);
  };
  const terminalRect = { x: 20, y: 20, width: 480, height: 160 };

  await test.step('an uncovered terminal is measured', async () => {
    const measure = await measureWithLayer('');
    expect(measure.terminals).toHaveLength(1);
    expect(measure.terminals[0].rect).toEqual(terminalRect);
    expect(measure.unmeasuredText).not.toContainEqual(terminalRect);
  });

  await test.step('an opaque element over it covers it: unmeasured, but its rect stays in the mask', async () => {
    const measure = await measureWithLayer(`<div style="${OVER_TERMINAL};background:rgb(0, 0, 0)"></div>`);
    expect(measure.terminals).toHaveLength(0);
    expect(measure.unmeasuredText).toContainEqual(terminalRect);
  });

  for (const backdrop of ['rgba(0, 0, 0, 0.6)', 'oklab(0 0 0 / 0.6)', 'transparent']) {
    await test.step(`a ${backdrop} backdrop is no cover`, async () => {
      const measure = await measureWithLayer(`<div style="${OVER_TERMINAL};background:${backdrop}"></div>`);
      expect(measure.terminals).toHaveLength(1);
      expect(measure.unmeasuredText).not.toContainEqual(terminalRect);
    });
  }

  await test.step('translucency below the opaque layer still covers', async () => {
    const measure = await measureWithLayer(
      `<div style="${OVER_TERMINAL};background:rgb(0, 0, 0)"><div style="width:100%;height:100%;opacity:0.5;background:rgb(255, 255, 255)"></div></div>`,
    );
    expect(measure.terminals).toHaveLength(0);
    expect(measure.unmeasuredText).toContainEqual(terminalRect);
  });

  await test.step('opacity on the opaque element itself does not cover', async () => {
    const measure = await measureWithLayer(`<div style="${OVER_TERMINAL};background:rgb(0, 0, 0);opacity:0.5"></div>`);
    expect(measure.terminals).toHaveLength(1);
    expect(measure.unmeasuredText).not.toContainEqual(terminalRect);
  });

  await test.step('opacity on an ancestor above the opaque layer does not cover', async () => {
    const measure = await measureWithLayer(
      `<div style="opacity:0.5"><div style="${OVER_TERMINAL};background:rgb(0, 0, 0)"></div></div>`,
    );
    expect(measure.terminals).toHaveLength(1);
    expect(measure.unmeasuredText).not.toContainEqual(terminalRect);
  });

  await test.step('a cover that leaves part of the terminal showing does not hide it', async () => {
    const measure = await measureWithLayer(
      '<div style="position:absolute;z-index:10;left:20px;top:20px;width:200px;height:160px;background:rgb(0, 0, 0)"></div>',
    );
    expect(measure.terminals).toHaveLength(1);
    expect(measure.unmeasuredText).not.toContainEqual(terminalRect);
  });
});
