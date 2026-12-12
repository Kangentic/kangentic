/**
 * A click on a still board picks the element under it (#1370 [17]). The board
 * is a sandboxed frame with an opaque origin, so neither the viewer page nor
 * the renderer can read it. Main can: it finds the board's frame in the
 * viewer guest and runs one script there that names the element at the point.
 */

import { webContents, type WebContents, type WebFrameMain } from 'electron';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { ArtifactPickedElement } from '../../../shared/artifacts/artifact-viewer-protocol';

/** The element at (x, y) as a selector, the start of its text, and its box. Runs in the board frame. */
function pickScript(x: number, y: number): string {
  return `(function () {
  var element = document.elementFromPoint(${x}, ${y});
  if (!element || element === document.documentElement || element === document.body) return null;
  function escape(value) { return window.CSS && CSS.escape ? CSS.escape(value) : value; }
  function count(selector) { try { return document.querySelectorAll(selector).length; } catch (error) { return -1; } }
  function nthOfType(node) {
    var index = 1;
    for (var sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.tagName === node.tagName) index += 1;
    }
    return index;
  }
  function selectorOf(node) {
    if (node.id) {
      var byId = node.tagName.toLowerCase() + '#' + escape(node.id);
      if (count(byId) === 1) return byId;
    }
    var parts = [];
    for (var current = node; current && current !== document.body && parts.length < 5; current = current.parentElement) {
      var segment = current.tagName.toLowerCase();
      var testId = current.getAttribute('data-testid');
      if (current.id) { parts.unshift({ node: current, segment: segment + '#' + escape(current.id) }); break; }
      if (testId) segment += '[data-testid="' + testId.replace(/["\\\\]/g, '') + '"]';
      else if (current.classList && current.classList.length) segment += '.' + Array.prototype.slice.call(current.classList, 0, 2).map(escape).join('.');
      parts.unshift({ node: current, segment: segment });
    }
    function join() { return parts.map(function (part) { return part.segment; }).join(' > '); }
    for (var index = parts.length - 1; index >= 0 && count(join()) !== 1; index -= 1) {
      if (parts[index].node.parentElement) parts[index].segment += ':nth-of-type(' + nthOfType(parts[index].node) + ')';
    }
    return join();
  }
  var label = element.getAttribute('aria-label') || element.getAttribute('alt') || element.getAttribute('placeholder') || element.textContent || '';
  label = label.replace(/\\s+/g, ' ').trim();
  var bounds = element.getBoundingClientRect();
  return {
    selector: selectorOf(element),
    text: label.length > 120 ? label.slice(0, 120) : label,
    rect: { x: bounds.left + window.scrollX, y: bounds.top + window.scrollY, width: bounds.width, height: bounds.height }
  };
})()`;
}

function isPicked(value: unknown): value is ArtifactPickedElement {
  if (typeof value !== 'object' || value === null) return false;
  const picked = value as Record<string, unknown>;
  const rect = picked.rect as Record<string, unknown> | undefined;
  return typeof picked.selector === 'string'
    && picked.selector.length > 0
    && picked.selector.length <= 500
    && typeof picked.text === 'string'
    && typeof rect === 'object' && rect !== null
    && [rect.x, rect.y, rect.width, rect.height].every((part) => typeof part === 'number' && Number.isFinite(part));
}

/** The board frame whose address is `frameUrl`, never the viewer page itself. */
function boardFrame(root: WebFrameMain, frameUrl: string): WebFrameMain | null {
  return root.framesInSubtree.find((frame) => frame !== root && frame.url === frameUrl) ?? null;
}

/**
 * The element under (x, y) on the board `frameUrl` names, in the viewer guest
 * `webContentsId`. Only a viewer this window hosts is asked. Null when the
 * point holds no element or the board has gone.
 */
export async function pickBoardElement(
  sender: WebContents,
  webContentsId: unknown,
  frameUrl: unknown,
  x: unknown,
  y: unknown,
): Promise<ArtifactPickedElement | null> {
  if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId)) throw new RefusalError('That is not a page.');
  if (typeof frameUrl !== 'string' || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RefusalError('That is not a point on a board.');
  }
  const guest = webContents.fromId(webContentsId);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== sender) {
    throw new RefusalError('That page is not in this window.');
  }
  const frame = boardFrame(guest.mainFrame, frameUrl);
  if (!frame) return null;
  const picked: unknown = await frame.executeJavaScript(pickScript(x, y));
  return isPicked(picked) ? picked : null;
}
