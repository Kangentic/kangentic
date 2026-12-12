// Mark mode's page scripts, run in the webview with `executeJavaScript()`
// (#1370 [17]). Mark mode is one canvas over the page: a drag on it draws, and
// a press that moves less than the click slop picks the page element under
// the pointer. The canvas takes every press, so the page never sees one, and
// the pane asks the page only these questions:
//
//   - `pickAtPointScript` names the element at a point with a structured
//     fingerprint, or null when the point holds nothing of the page.
//   - `hoverAtPointScript` outlines the element a click there would pick.
//   - `MARK_HOVER_CLEAR_SCRIPT` takes the outline away.
//
// Nothing is dispatched into the page. The old Select element mode armed a
// picker in the page and guarded every press there; with the canvas on top
// there is no press to guard.
//
// The fingerprint is what an AI coding agent actually needs to grep the
// codebase: selector, ARIA role + accessible name (Playwright-style),
// data-testid, classes, ancestors, plus a tiny subset of computed styles
// and the element's own outerHTML. Mirrors Chrome DevTools MCP's
// "snapshot over screenshot" guidance: structured grep targets, not raw
// rendered HTML.

import { ANNOTATION_LAYER_HOST_ATTRIBUTE } from './annotations/annotationLayerScript';

export interface PickedElement {
  selector: string;
  tagName: string;
  id?: string;
  classes: string[];
  testId?: string;
  ariaLabel?: string;
  role?: string;
  accessibleName?: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  computedStyles: Record<string, string>;
  outerHTML: string;
  ancestors: Array<{
    tagName: string;
    id?: string;
    classes: string[];
    testId?: string;
    role?: string;
  }>;
}

/** The attribute on the hover outline Mark mode draws in the page. */
export const MARK_OUTLINE_ATTRIBUTE = 'data-kangentic-inspector';

/**
 * The page element at a point in the guest's CSS px. An annotation badge sits
 * over the page in its own shadow root and reads as the layer's host out
 * here, so the element is the one beneath it, never the badge, and never the
 * hover outline.
 */
const ELEMENT_AT_POINT = `
    function isOurs(el) {
      return !!el && !!el.hasAttribute
        && (el.hasAttribute('${MARK_OUTLINE_ATTRIBUTE}') || el.hasAttribute('${ANNOTATION_LAYER_HOST_ATTRIBUTE}'));
    }
    function elementAtPoint(x, y) {
      var stack = document.elementsFromPoint(x, y);
      for (var index = 0; index < stack.length; index += 1) {
        var candidate = stack[index];
        if (isOurs(candidate)) continue;
        if (candidate === document.documentElement) return null;
        return candidate;
      }
      return null;
    }
`;

/** The fingerprint helpers, one copy shared by every script that names an element. */
const FINGERPRINT = `
    const ROLE_MAP = {
      a: 'link', button: 'button', img: 'img',
      h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
      nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo',
      aside: 'complementary', section: 'region', article: 'article',
      ul: 'list', ol: 'list', li: 'listitem',
      table: 'table', tr: 'row', td: 'cell', th: 'columnheader',
      form: 'form', select: 'combobox', textarea: 'textbox',
    };

    function getRole(el) {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'submit' || t === 'button') return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        return 'textbox';
      }
      return ROLE_MAP[tag];
    }

    function getAccessibleName(el) {
      const aria = el.getAttribute('aria-label');
      if (aria) return aria.trim();
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const target = document.getElementById(labelledBy);
        if (target && target.textContent) return target.textContent.trim();
      }
      const alt = el.getAttribute('alt');
      if (alt) return alt.trim();
      const title = el.getAttribute('title');
      if (title) return title.trim();
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) return placeholder.trim();
      const text = (el.textContent || '').trim();
      if (text) return text.length > 100 ? text.slice(0, 100) + '...' : text;
      return '';
    }

    function countMatches(selector) {
      try { return document.querySelectorAll(selector).length; } catch (caught) { return -1; }
    }

    function nthOfType(element) {
      let index = 1;
      let sibling = element.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === element.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      return index;
    }

    // A selector that names exactly this element. Two id-less inputs under the
    // same field wrapper would otherwise share one, and an annotation could
    // neither find its element again after a reload nor tell the agent which
    // one was meant. From the leaf up, :nth-of-type is added to one segment at
    // a time until the page has a single match.
    function buildSelector(el) {
      const escape = (value) => (window.CSS && CSS.escape ? CSS.escape(value) : value);
      if (el.id) {
        const byId = el.tagName.toLowerCase() + '#' + escape(el.id);
        if (countMatches(byId) === 1) return byId;
      }
      const parts = [];
      let current = el;
      while (current && current !== document.body && parts.length < 5) {
        const tag = current.tagName.toLowerCase();
        let segment = tag;
        const testId = current.getAttribute('data-testid') || current.getAttribute('data-test-id');
        if (current.id) {
          parts.unshift({ element: current, segment: tag + '#' + escape(current.id) });
          break;
        } else if (testId) {
          segment += '[data-testid="' + testId.replace(/["\\\\]/g, '\\\\__HELPERS__') + '"]';
        } else if (current.classList && current.classList.length) {
          segment += '.' + Array.from(current.classList).slice(0, 2).map(escape).join('.');
        }
        parts.unshift({ element: current, segment });
        current = current.parentElement;
      }
      const join = () => parts.map((part) => part.segment).join(' > ');
      for (let index = parts.length - 1; index >= 0 && countMatches(join()) !== 1; index -= 1) {
        const part = parts[index];
        if (part.element.parentElement) part.segment += ':nth-of-type(' + nthOfType(part.element) + ')';
      }
      return join();
    }

    function captureFingerprint(el) {
      const computed = window.getComputedStyle(el);
      const STYLE_KEYS = [
        'display', 'position', 'color', 'backgroundColor', 'fontSize',
        'fontFamily', 'fontWeight', 'lineHeight', 'width', 'height',
        'margin', 'padding', 'border', 'borderRadius', 'opacity', 'zIndex',
      ];
      const computedStyles = {};
      for (const key of STYLE_KEYS) {
        computedStyles[key] = computed[key];
      }
      const rect = el.getBoundingClientRect();
      const ancestors = [];
      let parent = el.parentElement;
      while (parent && parent !== document.body && ancestors.length < 4) {
        ancestors.push({
          tagName: parent.tagName,
          id: parent.id || undefined,
          classes: Array.from(parent.classList || []),
          testId: parent.getAttribute('data-testid') || parent.getAttribute('data-test-id') || undefined,
          role: parent.getAttribute('role') || undefined,
        });
        parent = parent.parentElement;
      }
      return {
        selector: buildSelector(el),
        tagName: el.tagName,
        id: el.id || undefined,
        classes: Array.from(el.classList || []),
        testId: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || undefined,
        ariaLabel: el.getAttribute('aria-label') || undefined,
        role: getRole(el),
        accessibleName: getAccessibleName(el),
        text: (el.textContent || '').trim().slice(0, 200),
        // Page coordinates, so the rect still names the element's place
        // after the page scrolls.
        rect: { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height },
        computedStyles,
        outerHTML: (el.outerHTML || '').slice(0, 800),
        ancestors,
      };
    }
`;

function finitePoint(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** The fingerprint of the page element at `(x, y)`, in the guest's CSS px, or null. */
export function pickAtPointScript(x: number, y: number): string {
  return `
(function () {
${ELEMENT_AT_POINT}
${FINGERPRINT}
  var el = elementAtPoint(${finitePoint(x)}, ${finitePoint(y)});
  return el ? captureFingerprint(el) : null;
})();
`;
}

// A capture holds the outline off, so a pick's capture never shows it: the
// pointer is still over the picked element when its capture is taken. A count,
// since two captures can overlap, and a page global, so a new document starts
// with none.
const MARK_CAPTURE_HOLDS = '__kangenticMarkCaptureHolds';

/** Outlines the element a click at `(x, y)` would pick. Answers nothing. */
export function hoverAtPointScript(x: number, y: number): string {
  return `
(function () {
${ELEMENT_AT_POINT}
  var outline = document.querySelector('[${MARK_OUTLINE_ATTRIBUTE}]');
  if (window.${MARK_CAPTURE_HOLDS} > 0) {
    if (outline) outline.remove();
    return;
  }
  var el = elementAtPoint(${finitePoint(x)}, ${finitePoint(y)});
  if (!el) {
    if (outline) outline.remove();
    return;
  }
  if (!outline) {
    outline = document.createElement('div');
    outline.setAttribute('${MARK_OUTLINE_ATTRIBUTE}', '1');
    outline.style.cssText = [
      'position:fixed',
      'pointer-events:none',
      'z-index:2147483647',
      'border:2px solid #ff3b3b',
      'background:rgba(255,59,59,0.12)',
      'box-sizing:border-box',
      'transition:top 30ms ease-out,left 30ms ease-out,width 30ms ease-out,height 30ms ease-out',
    ].join(';');
    document.documentElement.appendChild(outline);
  }
  var rect = el.getBoundingClientRect();
  outline.style.top = rect.top + 'px';
  outline.style.left = rect.left + 'px';
  outline.style.width = rect.width + 'px';
  outline.style.height = rect.height + 'px';
})();
`;
}

/** Takes the hover outline away. */
export const MARK_HOVER_CLEAR_SCRIPT = `
(function () {
  var outline = document.querySelector('[${MARK_OUTLINE_ATTRIBUTE}]');
  if (outline) outline.remove();
})();
`;

/**
 * Holds the outline off for a capture. Answers once a frame without it has
 * painted, at once when there was none to take away.
 */
export const MARK_CAPTURE_HOLD_SCRIPT = `
(function () {
  window.${MARK_CAPTURE_HOLDS} = (window.${MARK_CAPTURE_HOLDS} || 0) + 1;
  var outline = document.querySelector('[${MARK_OUTLINE_ATTRIBUTE}]');
  if (!outline) return true;
  outline.remove();
  return new Promise(function (resolve) {
    var done = false;
    var finish = function () { if (!done) { done = true; resolve(true); } };
    requestAnimationFrame(function () { requestAnimationFrame(finish); });
    setTimeout(finish, 250);
  });
})();
`;

/** Ends one capture's hold. */
export const MARK_CAPTURE_RELEASE_SCRIPT = `
(function () {
  window.${MARK_CAPTURE_HOLDS} = Math.max(0, (window.${MARK_CAPTURE_HOLDS} || 0) - 1);
})();
`;
