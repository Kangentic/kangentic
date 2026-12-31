/**
 * What a frame lays out, measured in the page, and how two such measures differ.
 *
 * kangentic.com shows a poster of each demo scene until the live frame is ready, and the owner's bar
 * (kangentic.com #137) is that nothing about the text moves at the lift: the same face, the same
 * wrapping, the same layout. A pixel diff alone cannot say that across operating systems, since
 * each rasterizes text its own way, so the poster rig records this measure beside every poster
 * (tests/captures/features/scenes.capture.ts, hero.capture.ts) and the release gate
 * (tests/captures/features/poster-gate.capture.ts) measures the live frame the same way and
 * compares.
 *
 *   textNodes  every visible text node in document order, its text, the character offsets where it
 *              wraps, and one box per line (Range.getClientRects, merged per line). A node whose
 *              every line lies outside the region its clipping ancestors leave it (an overscan row
 *              a scroller hides) paints nothing and is left out.
 *   terminals  every xterm a visitor can see: its grid, its cell as the frame shows it, and the
 *              rect it draws in. xterm paints into a canvas, so no text node of it exists, and this
 *              is what holds its layout to the poster's. A terminal that an opaque element covers
 *              at every point of a 5 by 5 grid over it is left out. Its rect goes to the pixel
 *              mask with the other unmeasured text. No visitor reads its grid, and a held one's
 *              rows still differ by OS (demo/README.md, The poster gate).
 *
 * A same-origin iframe's text (the Browser pane's guest page, demo/webview-shim.js) is kept as
 * boxes for the poster gate's pixel mask, in the page's coordinates. A sandboxed page inside it (a
 * board in the Artifacts viewer) cannot be read, so the part of it on screen is one box. Monaco places its line
 * elements absolutely and reuses them, so their DOM order is not the order on screen; the lines of
 * its editor and its gutter are taken top to bottom, or two boots of one frame list the same lines
 * in two orders.
 *
 * `compareFrameMeasures` is the bar. A different text, line count or wrap offset always fails; a
 * line's box may move by at most the tolerances, because each OS's text scaler rounds advances
 * differently (DirectWrite, CoreText, FreeType) and Chromium snaps a border to whole device pixels,
 * so at 125 percent the bottom panel sits 0.2 CSS px higher than at 100 (measured, task #1079).
 */
import type { Page } from '@playwright/test';

export interface MeasuredBox { x: number; y: number; width: number; height: number }

export interface MeasuredTextNode {
  /** The node's element path from <body>, for a readable report. */
  path: string;
  text: string;
  /** Character offsets where a new line starts; empty for a node on one line. */
  breaks: number[];
  lines: MeasuredBox[];
  /**
   * The node is cut by a clipping ancestor's edge: part of it paints, part does not. At a scale
   * whose line boxes drift (compareFrameMeasures, comparePositions false) a node at an edge can be
   * partly in view on one side and wholly out on the other, so such a node may be missing on
   * either side there. Absent when the node paints whole.
   */
  clipped?: boolean;
}

export interface MeasuredTerminal {
  session: string | null;
  cols: number;
  rows: number;
  /** The cell as drawn on screen, in CSS px (after the demo's cell scale, if any). */
  cell: { width: number; height: number };
  rect: MeasuredBox;
}

export interface FrameMeasure {
  viewport: { width: number; height: number };
  textNodes: MeasuredTextNode[];
  terminals: MeasuredTerminal[];
  /**
   * Text whose layout is not compared, kept as boxes for the poster gate's pixel mask
   * (poster-gate.ts, textMaskBoxes): a field's value or placeholder (its content box) and an
   * icon-font glyph (Monaco's codicons), neither of which is a text node, each line of a
   * same-origin iframe's text, a sandboxed page inside that iframe, and a terminal covered from
   * view. Absent from a sidecar written before it existed.
   */
  unmeasuredText?: MeasuredBox[];
}

/**
 * Measure the frame on `page`. The function passed to evaluate is self-contained: Playwright
 * serializes its source, so it may reach nothing outside itself.
 */
export async function measureFrame(page: Page): Promise<FrameMeasure> {
  return page.evaluate((): FrameMeasure => {
    const round = (value: number): number => Math.round(value * 100) / 100;
    // Where a document's viewport sits on the page: the page's own, or a same-origin iframe's
    // content box, scaled when the pane zooms its guest. `prefix` names the iframe in a node's path.
    interface DocumentOrigin { x: number; y: number; scale: number; prefix: string }
    const PAGE_ORIGIN: DocumentOrigin = { x: 0, y: 0, scale: 1, prefix: '' };
    // The exported types are erased before Playwright serializes this function, so naming them
    // here reaches nothing outside it.
    const box = (rect: { left: number; top: number; width: number; height: number }, origin: DocumentOrigin): MeasuredBox => ({
      x: round(origin.x + rect.left * origin.scale),
      y: round(origin.y + rect.top * origin.scale),
      width: round(rect.width * origin.scale),
      height: round(rect.height * origin.scale),
    });
    const styleOf = (element: Element): CSSStyleDeclaration => (element.ownerDocument.defaultView ?? window).getComputedStyle(element);
    const pathCache = new Map<Element, string>();
    const pathOf = (element: Element): string => {
      const cached = pathCache.get(element);
      if (cached !== undefined) return cached;
      const parent = element.parentElement;
      if (!parent || element === element.ownerDocument.body) return 'body';
      const sameTag = Array.from(parent.children).filter((child) => child.tagName === element.tagName);
      const step = `${element.tagName.toLowerCase()}${sameTag.length > 1 ? `:${sameTag.indexOf(element) + 1}` : ''}`;
      const testId = element.getAttribute('data-testid');
      const path = `${pathOf(parent)} > ${step}${testId ? `[${testId}]` : ''}`;
      pathCache.set(element, path);
      return path;
    };
    const isShown = (element: Element): boolean => {
      const style = styleOf(element);
      return style.visibility !== 'hidden' && style.display !== 'none';
    };
    // Monaco's editor lines and gutter rows are absolutely placed children of these, reused as it
    // scrolls, so their order on screen is their top, not their place in the DOM.
    const rowOf = (element: Element): { container: Element; top: number } | null => {
      const container = element.closest('.view-lines, .margin-view-overlays');
      if (!container) return null;
      let row: Element = element;
      while (row.parentElement && row.parentElement !== container) row = row.parentElement;
      return { container, top: row.getBoundingClientRect().top };
    };

    // The region of the page an element's content can paint in: its document's viewport, cut by
    // every ancestor whose overflow clips (a scroller, an overflow-hidden panel). A virtualized list
    // renders overscan rows its scroller hides, and how many it renders changes with the display
    // scale, so text that paints nowhere is not measured (the Activity tab rendered one row more at
    // 150 percent, out of sight). An ancestor's overflow clips only what its box contains, as CSS
    // does: a fixed element escapes every ancestor (a transformed ancestor that would contain it is
    // not followed), and an absolute element escapes each static ancestor below its containing
    // block. Clipping a popover by a static wrapper it escapes would drop its text from the measure
    // and, on Windows and macOS, leave its glyphs out of the pixel mask.
    interface ClipRect { left: number; top: number; right: number; bottom: number }
    const clipCache = new Map<Element, ClipRect>();
    const containsAbsolute = (style: CSSStyleDeclaration): boolean =>
      style.position !== 'static' || style.transform !== 'none' || style.filter !== 'none' || style.contain.includes('paint') || style.contain.includes('layout');
    const clipOf = (element: Element): ClipRect => {
      const cached = clipCache.get(element);
      if (cached) return cached;
      const style = styleOf(element);
      const view = element.ownerDocument.defaultView ?? window;
      let clip: ClipRect;
      if (style.position === 'fixed' || !element.parentElement) {
        clip = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
      } else if (style.position === 'absolute') {
        let containingBlock: Element = element.parentElement;
        while (containingBlock.parentElement && !containsAbsolute(styleOf(containingBlock))) containingBlock = containingBlock.parentElement;
        clip = clipOf(containingBlock);
      } else {
        clip = clipOf(element.parentElement);
      }
      if (style.overflowX !== 'visible' || style.overflowY !== 'visible') {
        const rect = element.getBoundingClientRect();
        clip = { left: Math.max(clip.left, rect.left), top: Math.max(clip.top, rect.top), right: Math.min(clip.right, rect.right), bottom: Math.min(clip.bottom, rect.bottom) };
      }
      clipCache.set(element, clip);
      return clip;
    };
    const paintsInside = (rect: DOMRect, clip: ClipRect): boolean =>
      Math.min(rect.right, clip.right) - Math.max(rect.left, clip.left) > 0.5
      && Math.min(rect.bottom, clip.bottom) - Math.max(rect.top, clip.top) > 0.5;

    const textNodes: MeasuredTextNode[] = [];
    const unmeasuredText: MeasuredBox[] = [];
    // `holdText` false keeps a document's text as boxes only (unmeasuredText), for the pixel mask.
    const measureDocument = (root: Document, origin: DocumentOrigin, holdText: boolean): void => {
      const measured: Array<{ entry: MeasuredTextNode; row: { container: Element; top: number } | null }> = [];
      const ordered: MeasuredTextNode[] = [];
      const walker = root.createTreeWalker(root.body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement;
          if (!node.nodeValue || !node.nodeValue.trim() || !parent) return NodeFilter.FILTER_REJECT;
          // xterm's own DOM (its helper textarea, its accessibility tree) is measured as a terminal
          // below; an extension's node is hidden by demo/boot.js and never the page's.
          if (parent.closest('.xterm, [data-demo-foreign], script, style, noscript, template')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      const range = root.createRange();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement as Element;
        if (!isShown(parent)) continue;
        range.selectNodeContents(node);
        const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
        if (rects.length === 0) continue;
        const clip = clipOf(parent);
        if (!rects.some((rect) => paintsInside(rect, clip))) continue;
        const clipped = rects.some((rect) => rect.left < clip.left - 0.5 || rect.top < clip.top - 0.5 || rect.right > clip.right + 0.5 || rect.bottom > clip.bottom + 0.5);
        // One box per line: a line can come back as several rects (a bidi run), joined here.
        const lines: Array<{ left: number; top: number; right: number; bottom: number }> = [];
        for (const rect of rects) {
          const line = lines.find((candidate) => Math.abs(candidate.top - rect.top) < 1);
          if (line) {
            line.left = Math.min(line.left, rect.left);
            line.right = Math.max(line.right, rect.right);
            line.bottom = Math.max(line.bottom, rect.bottom);
          } else {
            lines.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
          }
        }
        lines.sort((first, second) => first.top - second.top);
        // Where each line after the first starts, by character: the first character whose box sits
        // on that line. Read only for a node that wraps, so a one-line node costs one rect read.
        const breaks: number[] = [];
        const text = node.nodeValue ?? '';
        if (lines.length > 1) {
          let lineIndex = 1;
          for (let offset = 0; offset < text.length && lineIndex < lines.length; offset++) {
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            const characterRect = Array.from(range.getClientRects()).find((rect) => rect.width > 0 || rect.height > 0);
            if (characterRect && characterRect.top >= lines[lineIndex].top - 0.5) {
              breaks.push(offset);
              lineIndex += 1;
            }
          }
        }
        measured.push({
          row: rowOf(parent),
          entry: {
            path: `${origin.prefix}${pathOf(parent)}`,
            text,
            breaks,
            lines: lines.map((line) => box({ left: line.left, top: line.top, width: line.right - line.left, height: line.bottom - line.top }, origin)),
            ...(clipped ? { clipped: true } : {}),
          },
        });
      }
      // A container's text nodes are one contiguous run in document order, so each Monaco run is
      // sorted in place, top to bottom, keeping document order within a row.
      let index = 0;
      while (index < measured.length) {
        const first = measured[index].row;
        if (!first) {
          ordered.push(measured[index].entry);
          index += 1;
          continue;
        }
        const run: Array<{ entry: MeasuredTextNode; top: number; order: number }> = [];
        while (index < measured.length) {
          const row = measured[index].row;
          if (!row || row.container !== first.container) break;
          run.push({ entry: measured[index].entry, top: row.top, order: run.length });
          index += 1;
        }
        run.sort((left, right) => left.top - right.top || left.order - right.order);
        for (const item of run) ordered.push(item.entry);
      }
      if (holdText) textNodes.push(...ordered);
      else for (const entry of ordered) unmeasuredText.push(...entry.lines);
      // A field's text, its value or its placeholder, is drawn by the browser and is no text node:
      // its content box. Only the fields that draw text; a checkbox or a range draws none.
      const textFields = 'input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], input[type="number"], input[type="password"], textarea, select';
      for (const field of Array.from(root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(textFields))) {
        const drawsText = field.value !== '' || ('placeholder' in field && field.placeholder.trim() !== '');
        if (!drawsText || !isShown(field)) continue;
        const rect = field.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = styleOf(field);
        const left = parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
        const right = parseFloat(style.borderRightWidth) + parseFloat(style.paddingRight);
        const top = parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop);
        const bottom = parseFloat(style.borderBottomWidth) + parseFloat(style.paddingBottom);
        unmeasuredText.push(box({ left: rect.left + left, top: rect.top + top, width: rect.width - left - right, height: rect.height - top - bottom }, origin));
      }
      // An icon-font glyph is text the OS rasterizes, drawn by a ::before with no text node:
      // Monaco's codicons (the diff gutter's + and -, its widgets). Its element's box.
      for (const icon of Array.from(root.querySelectorAll('.codicon'))) {
        if (!isShown(icon)) continue;
        const rect = icon.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) unmeasuredText.push(box(rect, origin));
      }
    };

    measureDocument(document, PAGE_ORIGIN, true);
    // A same-origin iframe's text (the Browser pane's guest) is kept as boxes only: the guest loads
    // on its own clock, after the frame's own ready (a scene that waits on it says so in its
    // `ready`), so holding its text by index would race the load. A cross-origin iframe reads as a
    // null document and is left out.
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      const inner = frame.contentDocument;
      if (!inner || !inner.body || !isShown(frame) || frame.offsetWidth === 0) continue;
      const rect = frame.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const scale = rect.width / frame.offsetWidth;
      const style = styleOf(frame);
      const origin: DocumentOrigin = {
        x: rect.left + (parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)) * scale,
        y: rect.top + (parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)) * scale,
        scale,
        prefix: `${pathOf(frame)} >> `,
      };
      measureDocument(inner, origin, false);
      // A page in it with no origin of its own (an Artifacts board, sandboxed in the viewer page):
      // no script here can reach its text, so the part of it on screen goes to the mask whole.
      // Linux still compares every pixel of it. A board the viewer pans past its own edge is cut
      // there, or the mask would hide the app around the viewer.
      for (const sealed of Array.from(inner.querySelectorAll('iframe'))) {
        if (sealed.contentDocument || !isShown(sealed)) continue;
        const sealedRect = sealed.getBoundingClientRect();
        const clip = clipOf(sealed.parentElement ?? sealed);
        if (!paintsInside(sealedRect, clip)) continue;
        const left = Math.max(sealedRect.left, clip.left);
        const top = Math.max(sealedRect.top, clip.top);
        unmeasuredText.push(box({
          left,
          top,
          width: Math.min(sealedRect.right, clip.right) - left,
          height: Math.min(sealedRect.bottom, clip.bottom) - top,
        }, origin));
      }
    }

    // Whether anything of a terminal shows. At each point of a grid over its rect, take the topmost
    // element there (the hit) and walk from it up to the first ancestor that holds the terminal.
    // The hit covers the terminal only if some element on that walk paints an opaque background
    // and no element above that one has opacity under 1. Translucency below the opaque layer hides
    // nothing more. A disabled Save button (opacity under 1) on the Column Manager's opaque dialog
    // still covers the board, and reading it as see-through measured the bottom panel at 1x and
    // not at 2x (run 46474638949). A dimmed backdrop (the Command Terminal's, a dialog's) is no
    // cover, since the terminal shows through it. A hit inside the terminal, or on one of its
    // ancestors (pointer events passed through to its pane), shows it. An element drawn over it
    // with pointer-events: none is not a hit, so it keeps the terminal measured.
    // Known limit: the walk does not check paint order. A transparent positioned overlay inside a
    // static opaque container reads as a cover even where the container's background paints under
    // the terminal. That leaves a terminal out rather than failing a frame, and no scene has one.
    const COVER_SAMPLES = 5;
    // A computed color's alpha, in any of the forms Chromium serializes: `rgba(r, g, b, a)`, or a
    // space-separated function with `/ a` (`oklab(0 0 0 / 0.6)`, the Command Terminal's backdrop).
    // A form it cannot read counts as translucent, which keeps the terminal measured.
    const backgroundAlpha = (color: string): number => {
      if (color === 'transparent') return 0;
      const inner = /^[a-z-]+\(([^()]*)\)$/.exec(color.trim())?.[1];
      if (inner === undefined) return 0;
      let alpha: string;
      if (inner.includes('/')) alpha = inner.split('/')[1].trim();
      else {
        const commaParts = inner.split(',');
        if (commaParts.length !== 4) return 1;
        alpha = commaParts[3].trim();
      }
      const value = alpha.endsWith('%') ? parseFloat(alpha) / 100 : parseFloat(alpha);
      return Number.isFinite(value) ? value : 0;
    };
    const coversAt = (xterm: HTMLElement, hit: Element): boolean => {
      // Walked upward: an opaque layer counts until a translucent element above it, which shows
      // everything under it, opaque layer included.
      let opaque = false;
      for (let element: Element | null = hit; element && !element.contains(xterm); element = element.parentElement) {
        const style = styleOf(element);
        if (parseFloat(style.opacity) < 1) opaque = false;
        else if (backgroundAlpha(style.backgroundColor) >= 1) opaque = true;
      }
      return opaque;
    };
    const showsAnywhere = (xterm: HTMLElement, rect: DOMRect): boolean => {
      for (let row = 0; row < COVER_SAMPLES; row++) {
        for (let column = 0; column < COVER_SAMPLES; column++) {
          const x = rect.left + (rect.width * (column + 0.5)) / COVER_SAMPLES;
          const y = rect.top + (rect.height * (row + 0.5)) / COVER_SAMPLES;
          const hit = document.elementFromPoint(x, y);
          if (!hit || xterm.contains(hit) || hit.contains(xterm) || !coversAt(xterm, hit)) return true;
        }
      }
      return false;
    };

    const terminals: MeasuredTerminal[] = [];
    for (const xterm of Array.from(document.querySelectorAll<HTMLElement>('.xterm'))) {
      const canvas = xterm.querySelector<HTMLCanvasElement>('.xterm-screen canvas');
      const textarea = xterm.querySelector<HTMLElement>('.xterm-helper-textarea');
      if (!canvas || !textarea) continue;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || !isShown(xterm)) continue;
      // A covered terminal's grid is not held, but its rect stays in the pixel mask, as a measured
      // one's would: an edge of it can still show past what covers it.
      if (!showsAnywhere(xterm, rect)) {
        unmeasuredText.push(box(rect, PAGE_ORIGIN));
        continue;
      }
      // The textarea's style carries xterm's own CSS cell, before any transform the frame applies.
      const cellWidth = parseFloat(textarea.style.width);
      const cellHeight = parseFloat(textarea.style.height);
      const cssWidth = parseFloat(canvas.style.width);
      const cssHeight = parseFloat(canvas.style.height);
      if (!(cellWidth > 0 && cellHeight > 0 && cssWidth > 0 && cssHeight > 0)) continue;
      const cols = Math.round(cssWidth / cellWidth);
      const rows = Math.round(cssHeight / cellHeight);
      terminals.push({
        session: xterm.closest('[data-session-id]')?.getAttribute('data-session-id') ?? null,
        cols,
        rows,
        cell: { width: round(rect.width / cols), height: round(rect.height / rows) },
        rect: box(rect, PAGE_ORIGIN),
      });
    }

    return { viewport: { width: window.innerWidth, height: window.innerHeight }, textNodes, terminals, unmeasuredText };
  });
}

/** How far a line box or a terminal may move, in CSS px, before the gate calls it a layout change. */
export interface FrameTolerances { x: number; y: number }

/** The bar the owner signed off on (task #1079): wraps exact, a line's box within half a pixel across and one pixel down. */
export const FRAME_TOLERANCES: FrameTolerances = { x: 0.5, y: 1 };

/**
 * How far a terminal's rect may move or resize, in CSS px, on both axes. Looser across than a
 * line of text: the terminal's width is a whole number of cells, each floored to device pixels,
 * so it rounds as a line's height does, not as a line's advance does.
 */
const TERMINAL_TOLERANCE_PX = 1;

export interface CompareOptions {
  /**
   * Whether line boxes are held to the poster's positions. True at the scale the poster was shot
   * at. At any other scale Chromium snaps each line box and border to whole device pixels, so text
   * drifts down a page (measured on Windows on 2026-11-12: up to 8 px at 125 percent and 13 px at
   * 150 deep in a list, with every wrap the same), and only wraps, text, and each terminal's grid
   * and size are held.
   */
  comparePositions?: boolean;
}

/** A text that differs from the poster's only in its digits: a clock or a counter that moved on. */
export function differsOnlyInDigits(expected: string, found: string): boolean {
  return expected !== found && expected.replace(/[0-9]/g, '0') === found.replace(/[0-9]/g, '0');
}

/**
 * The text nodes on the frame that are the poster's with other digits (clocks and counters), each
 * beside the poster's node, paired by index. At a poster's scale that is the pairing
 * compareFrameMeasures makes, and it is the only scale a pixel mask is built at; off it the
 * comparison passes over a clipped node, so a count there may pair a node or two apart.
 */
export function clockTextPairs(reference: FrameMeasure, actual: FrameMeasure): Array<{ expected: MeasuredTextNode; found: MeasuredTextNode }> {
  const pairs: Array<{ expected: MeasuredTextNode; found: MeasuredTextNode }> = [];
  const nodeCount = Math.min(reference.textNodes.length, actual.textNodes.length);
  for (let index = 0; index < nodeCount; index++) {
    const expected = reference.textNodes[index];
    const found = actual.textNodes[index];
    if (differsOnlyInDigits(expected.text, found.text)) pairs.push({ expected, found });
  }
  return pairs;
}

/** How many text nodes on the frame are the poster's with other digits: clocks and counters. */
export function countClockTexts(reference: FrameMeasure, actual: FrameMeasure): number {
  return clockTextPairs(reference, actual).length;
}

const MAX_PROBLEMS = 20;

function describeBox(measured: MeasuredBox): string {
  return `(${measured.x}, ${measured.y}) ${measured.width}x${measured.height}`;
}

function boxMoved(reference: MeasuredBox, actual: MeasuredBox, tolerances: FrameTolerances): boolean {
  return Math.abs(reference.x - actual.x) > tolerances.x
    || Math.abs(reference.width - actual.width) > tolerances.x
    || Math.abs(reference.y - actual.y) > tolerances.y
    || Math.abs(reference.height - actual.height) > tolerances.y;
}

/**
 * Every way `actual` lays out differently from `reference`, one line each, at most MAX_PROBLEMS
 * (and a last line saying how many more). Empty means the frame matches its poster. A text that
 * differs only in its digits (differsOnlyInDigits) is a clock or a counter, not a different frame:
 * its line count is held and its width is not, since digits are not all one width.
 */
export function compareFrameMeasures(reference: FrameMeasure, actual: FrameMeasure, options: CompareOptions = {}): string[] {
  const comparePositions = options.comparePositions ?? true;
  const problems: string[] = [];
  let more = 0;
  const report = (problem: string): void => {
    if (problems.length < MAX_PROBLEMS) problems.push(problem);
    else more += 1;
  };

  if (reference.viewport.width !== actual.viewport.width || reference.viewport.height !== actual.viewport.height) {
    report(`viewport is ${actual.viewport.width}x${actual.viewport.height}, the poster's is ${reference.viewport.width}x${reference.viewport.height}`);
  }

  // Two cursors, one per measure. Off a poster's scale, where line boxes drift, a node cut by its
  // clip edge on one side may be wholly out of view on the other: it is passed over rather than
  // read as a different frame. At a poster's scale nothing drifts, and every node is held.
  const edgeMayDiffer = !comparePositions;
  let referenceIndex = 0;
  let actualIndex = 0;
  while (referenceIndex < reference.textNodes.length || actualIndex < actual.textNodes.length) {
    const expected = reference.textNodes[referenceIndex];
    const found = actual.textNodes[actualIndex];
    const foundIndex = actualIndex;
    if (expected && found && expected.text !== found.text && !differsOnlyInDigits(expected.text, found.text) && edgeMayDiffer) {
      if (expected.clipped) { referenceIndex += 1; continue; }
      if (found.clipped) { actualIndex += 1; continue; }
    }
    if (!expected || !found) {
      const unmatched = expected ?? found;
      if (edgeMayDiffer && unmatched.clipped) {
        if (expected) referenceIndex += 1; else actualIndex += 1;
        continue;
      }
      report(`${reference.textNodes.length} text nodes on the poster, ${actual.textNodes.length} on the frame; the first unmatched is ${JSON.stringify(unmatched.text)} at ${unmatched.path}`);
      break;
    }
    referenceIndex += 1;
    actualIndex += 1;
    const clock = differsOnlyInDigits(expected.text, found.text);
    if (expected.text !== found.text && !clock) {
      report(`text node ${foundIndex} reads ${JSON.stringify(found.text)} where the poster reads ${JSON.stringify(expected.text)} (${expected.path})`);
      break;
    }
    const label = `${JSON.stringify(expected.text.length > 60 ? `${expected.text.slice(0, 57)}...` : expected.text)} (${expected.path})`;
    if (expected.lines.length !== found.lines.length || (!clock && expected.breaks.join(',') !== found.breaks.join(','))) {
      report(`${label} wraps at [${found.breaks.join(', ')}] on ${found.lines.length} line(s), the poster at [${expected.breaks.join(', ')}] on ${expected.lines.length}`);
      continue;
    }
    if (!comparePositions) continue;
    const lineTolerances = clock ? { x: Number.POSITIVE_INFINITY, y: FRAME_TOLERANCES.y } : FRAME_TOLERANCES;
    expected.lines.forEach((line, lineIndex) => {
      if (boxMoved(line, found.lines[lineIndex], lineTolerances)) {
        report(`${label} line ${lineIndex + 1} is at ${describeBox(found.lines[lineIndex])}, the poster's at ${describeBox(line)}`);
      }
    });
  }

  if (reference.terminals.length !== actual.terminals.length) {
    report(`${actual.terminals.length} terminal(s) on the frame, ${reference.terminals.length} on the poster`);
  } else {
    reference.terminals.forEach((expected, index) => {
      const found = actual.terminals[index];
      const label = `terminal ${expected.session ?? index}`;
      if (expected.cols !== found.cols || expected.rows !== found.rows) {
        report(`${label} is ${found.cols} by ${found.rows}, the poster's ${expected.cols} by ${expected.rows}`);
        return;
      }
      // The rect's place on the page drifts with the same device-pixel snapping as the text above
      // it, so off the poster's scale only its size is held, as only a line's wrap is.
      const position = comparePositions ? TERMINAL_TOLERANCE_PX : Number.POSITIVE_INFINITY;
      const rectMoved = Math.abs(expected.rect.x - found.rect.x) > position
        || Math.abs(expected.rect.y - found.rect.y) > position
        || Math.abs(expected.rect.width - found.rect.width) > TERMINAL_TOLERANCE_PX
        || Math.abs(expected.rect.height - found.rect.height) > TERMINAL_TOLERANCE_PX;
      if (rectMoved) {
        report(`${label} draws at ${describeBox(found.rect)}, the poster's at ${describeBox(expected.rect)}`);
      }
    });
  }

  if (more > 0) problems.push(`... and ${more} more`);
  return problems;
}
