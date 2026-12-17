/**
 * The script a board pick runs in a board's frame (#1370 [17], [79]), and the check its answer
 * passes. Kept apart from the IPC side, with no Electron import, so a browser test can run it
 * against real layout and the web demo picks with it too (demo/board-pick.ts).
 */
import type { ArtifactPickedElement } from '../../../shared/artifacts/artifact-viewer-protocol';

/** How much of an element a box must hold for Box to pick it: all of it, give or take an edge. */
export const BOX_HOLDS_SHARE = 0.9;
/** The most elements one box names. */
export const MAX_BOX_ELEMENTS = 12;
/** The longest selector one element may come back with. A box names up to `MAX_BOX_ELEMENTS` of them in one. */
const MAX_SELECTOR_CHARACTERS = 500;

/** A pick's arguments once checked: a point, or a box's top left corner and its size. */
export interface PickRequest {
  webContentsId: number;
  frameUrl: string;
  x: number;
  y: number;
  box: { width: number; height: number } | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The renderer's pick arguments checked, or the reason they are refused, which main throws as a
 * refusal and the web demo as an error. A width and height come together or not at all.
 */
export function checkedPickRequest(
  webContentsId: unknown,
  frameUrl: unknown,
  x: unknown,
  y: unknown,
  width?: unknown,
  height?: unknown,
): { request: PickRequest } | { refused: string } {
  if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId)) return { refused: 'That is not a page.' };
  if (typeof frameUrl !== 'string' || !isFiniteNumber(x) || !isFiniteNumber(y)) return { refused: 'That is not a point on a board.' };
  const sized = (value: unknown): value is number => isFiniteNumber(value) && value > 0;
  const absent = (value: unknown) => value === undefined || value === null;
  if (!(absent(width) && absent(height)) && !(sized(width) && sized(height))) return { refused: 'That is not a box on a board.' };
  const box = sized(width) && sized(height) ? { width, height } : null;
  return { request: { webContentsId, frameUrl, x, y, box } };
}

/** What the board's frame answered, when it is an element the pick can mark. */
export function isPicked(value: unknown): value is ArtifactPickedElement {
  if (typeof value !== 'object' || value === null) return false;
  const picked = value as Record<string, unknown>;
  const rect = picked.rect as Record<string, unknown> | undefined;
  return typeof picked.selector === 'string'
    && picked.selector.length > 0
    && picked.selector.length <= MAX_SELECTOR_CHARACTERS * MAX_BOX_ELEMENTS
    && typeof picked.text === 'string'
    && typeof rect === 'object' && rect !== null
    && [rect.x, rect.y, rect.width, rect.height].every((part) => typeof part === 'number' && Number.isFinite(part));
}

/**
 * Runs in the board frame. A point names the element at it. A box names the outermost elements
 * it holds whole, as one selector list, their texts joined, and the box fitted around them.
 */
export function pickScript(x: number, y: number, box: { width: number; height: number } | null): string {
  return `(function () {
  var box = ${box ? `{ left: ${x}, top: ${y}, right: ${x + box.width}, bottom: ${y + box.height} }` : 'null'};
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
  function labelOf(node) {
    var label = node.getAttribute('aria-label') || node.getAttribute('alt') || node.getAttribute('placeholder') || node.textContent || '';
    label = label.replace(/\\s+/g, ' ').trim();
    return label.length > 120 ? label.slice(0, 120) : label;
  }
  if (!box) {
    var element = document.elementFromPoint(${x}, ${y});
    if (!element || element === document.documentElement || element === document.body) return null;
    var bounds = element.getBoundingClientRect();
    return {
      selector: selectorOf(element),
      text: labelOf(element),
      rect: { x: bounds.left + window.scrollX, y: bounds.top + window.scrollY, width: bounds.width, height: bounds.height }
    };
  }
  // The box is in page pixels; an element's box is in the frame's, which a board never scrolls.
  var left = box.left - window.scrollX, top = box.top - window.scrollY, right = box.right - window.scrollX, bottom = box.bottom - window.scrollY;
  function held(node) {
    var rect = node.getBoundingClientRect();
    var area = rect.width * rect.height;
    if (area <= 0) return false;
    var style = window.getComputedStyle(node);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    var inside = Math.max(0, Math.min(rect.right, right) - Math.max(rect.left, left)) * Math.max(0, Math.min(rect.bottom, bottom) - Math.max(rect.top, top));
    return inside / area >= ${BOX_HOLDS_SHARE};
  }
  var picked = [];
  // Outermost first: an element held whole stands for everything inside it, so its children are not walked.
  (function walk(parent) {
    for (var index = 0; index < parent.children.length; index++) {
      var child = parent.children[index];
      if (held(child)) picked.push(child);
      else walk(child);
    }
  })(document.body);
  if (picked.length === 0) return null;
  var fitLeft = Infinity, fitTop = Infinity, fitRight = -Infinity, fitBottom = -Infinity;
  picked.forEach(function (node) {
    var rect = node.getBoundingClientRect();
    fitLeft = Math.min(fitLeft, rect.left); fitTop = Math.min(fitTop, rect.top);
    fitRight = Math.max(fitRight, rect.right); fitBottom = Math.max(fitBottom, rect.bottom);
  });
  var named = picked.slice(0, ${MAX_BOX_ELEMENTS});
  var text = named.map(labelOf).filter(function (label) { return label !== ''; }).join('; ');
  return {
    selector: named.map(selectorOf).join(', '),
    text: text.length > 400 ? text.slice(0, 400) : text,
    rect: { x: fitLeft + window.scrollX, y: fitTop + window.scrollY, width: fitRight - fitLeft, height: fitBottom - fitTop }
  };
})()`;
}
