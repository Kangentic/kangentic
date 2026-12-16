/**
 * Each board of a canvas version read as it is drawn, for a host that draws boards in a
 * format of its own: after its scripts have run, out of sight, in the same page the Artifacts view
 * uses. Nothing here knows what the boards become; `flat-board.ts` turns a read into files.
 *
 * Only types load Electron here, so a browser test runs the real script.
 */

import type { WebContents } from 'electron';
import { isRecord } from '../../../shared/artifacts/canvas-manifest';
import { END_ENTRANCES_SCRIPT, frameAt, within } from './board-frames';

/** A stylesheet of the board, in the page's order: one written on the page, or one it links. */
export interface DrawnStyle {
  css: string | null;
  href: string | null;
  media: string;
}

/** What `READ_BOARD_SCRIPT` answers. */
export interface DrawnBoard {
  rootAttributes: [string, string][];
  bodyAttributes: [string, string][];
  rootFontSize: string;
  bodyBackground: string | null;
  plainWhite: boolean;
  styles: DrawnStyle[];
  /** The body's markup, with a token for each address in `references` and each `style` attribute in `inlineStyles`. */
  html: string;
  references: string[];
  inlineStyles: string[];
  /** Its scripts, to say whether the board does more than draw itself once. */
  scripts: { source: string | null; text: string }[];
  /** An element a flat copy cannot hold (a frame, a video, a `<canvas>`), an inline handler, or a form that runs a script. */
  needsItsPage: boolean;
}

/**
 * Each token a read leaves where main writes an address or a `style`, its kind and its index as
 * groups. Letters and digits, so no escape touches one.
 */
export function boardTokenPattern(nonce: string): RegExp {
  return new RegExp(`kng(reference|style)${nonce}n(\\d+)e`, 'g');
}

/**
 * Runs in the board's own frame.The live page is only read: every change is on a copy. `nonce` is
 * Kangentic's own random word of letters and digits.
 */
export function readBoardScript(nonce: string): string {
  return `(() => {
  const root = document.documentElement;
  const body = document.body;
  if (!body) return null;
  const token = (kind, index) => 'kng' + kind + '${nonce}n' + index + 'e';
  const references = [];
  const inlineStyles = [];
  const asStyle = (element, value) => { inlineStyles.push(value); element.setAttribute('style', token('style', inlineStyles.length - 1)); };
  const rootStyle = getComputedStyle(root);
  const bodyStyle = getComputedStyle(body);
  const painted = (style) => style.backgroundImage !== 'none' || !/^(transparent|rgba\\(.*, 0\\))$/.test(style.backgroundColor);
  const rulesOf = (sheet) => { try { return Array.from(sheet.cssRules).map((rule) => rule.cssText).join('\\n'); } catch { return ''; } };

  const styles = [];
  for (const element of document.querySelectorAll('style, link[rel~="stylesheet" i]')) {
    if (element.sheet && element.sheet.disabled) continue;
    const media = element.getAttribute('media') || '';
    if (element.localName === 'link') { styles.push({ css: null, href: element.getAttribute('href') || '', media }); continue; }
    const type = (element.getAttribute('type') || '').trim().toLowerCase();
    if (type !== '' && type !== 'text/css') continue;
    // A script can fill an empty sheet through its rules, which its text never shows.
    const written = element.textContent || '';
    styles.push({ css: written.trim() === '' && element.sheet ? rulesOf(element.sheet) : written, href: null, media });
  }
  for (const sheet of document.adoptedStyleSheets || []) styles.push({ css: rulesOf(sheet), href: null, media: '' });

  const scripts = Array.from(document.querySelectorAll('script'))
    .filter((script) => /^(|module|(text|application)\\/(java|ecma)script)$/i.test((script.getAttribute('type') || '').trim()))
    .map((script) => ({ source: script.getAttribute('src'), text: script.textContent || '' }));
  const handled = [root, body, ...body.querySelectorAll('*')].some((element) => Array.from(element.attributes)
    .some((attribute) => /^on/i.test(attribute.name) && !/^on(load|error)$/i.test(attribute.name)));
  // A form can run a script too, through its address.
  const submitsScript = Array.from(body.querySelectorAll('[action], [formaction]')).some((element) => ['action', 'formaction']
    .some((name) => /^javascript:/i.test((element.getAttribute(name) || '').replace(/[\\u0000-\\u0020]/g, ''))));
  const needsItsPage = handled || submitsScript || body.localName !== 'body'
    || document.querySelector('iframe, frame, object, embed, canvas, video, audio, portal') !== null
    || Array.from(body.querySelectorAll('*')).some((element) => element.shadowRoot !== null);

  const copy = body.cloneNode(true);
  // Paired before anything is removed, since both lists are in the page's order.
  const live = Array.from(body.querySelectorAll('input, textarea, select, img'));
  Array.from(copy.querySelectorAll('input, textarea, select, img')).forEach((element, index) => {
    const shown = live[index];
    if (element.localName === 'img') {
      if (element.hasAttribute('srcset') || (element.parentElement && element.parentElement.localName === 'picture')) {
        if (shown.currentSrc) element.setAttribute('src', shown.currentSrc);
        element.removeAttribute('srcset');
        element.removeAttribute('sizes');
      }
      element.removeAttribute('loading');
    } else if (element.localName === 'textarea') element.textContent = shown.value;
    else if (element.localName === 'select') Array.from(element.options).forEach((option, optionIndex) => option.toggleAttribute('selected', shown.options[optionIndex].selected));
    else if (element.type === 'checkbox' || element.type === 'radio') element.toggleAttribute('checked', shown.checked);
    else if (element.type !== 'file') element.setAttribute('value', shown.value);
  });
  for (const element of copy.querySelectorAll('script, noscript, style, link, template, meta, base, title, picture > source')) element.remove();
  const comments = document.createTreeWalker(copy, NodeFilter.SHOW_COMMENT);
  const found = [];
  while (comments.nextNode()) found.push(comments.currentNode);
  for (const comment of found) comment.remove();

  for (const element of copy.querySelectorAll('*')) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name.startsWith('on') || name === 'autofocus') element.removeAttribute(attribute.name);
      else if (name === 'style') asStyle(element, value);
      else if (['src', 'href', 'xlink:href', 'background', 'srcset'].includes(name) && value.trim() !== '' && !value.trim().startsWith('#')) {
        // A link goes nowhere beside the board, and one to the web stays a link.
        if (element.localName === 'a' || element.localName === 'area') {
          if (!/^(https?|mailto|tel):/i.test(value.trim())) element.setAttribute(attribute.name, '#');
          continue;
        }
        references.push(value.trim());
        element.setAttribute(attribute.name, token('reference', references.length - 1));
      }
    }
  }
  const own = (element) => Array.from(element.attributes).filter((attribute) => !/^on/i.test(attribute.name)).map((attribute) => [attribute.name, attribute.value]);
  return {
    rootAttributes: own(root),
    bodyAttributes: own(body),
    rootFontSize: rootStyle.fontSize,
    bodyBackground: !painted(rootStyle) && painted(bodyStyle) ? bodyStyle.background : null,
    plainWhite: !painted(rootStyle) && !painted(bodyStyle),
    styles,
    html: copy.innerHTML,
    references,
    inlineStyles,
    scripts,
    needsItsPage,
  };
})()`;
}

/** Runs in the viewer page: where each board's frame is loaded from and the height it settled at, in the canvas's order. */
export const READ_FRAMES_SCRIPT = `Array.from(document.querySelectorAll('#layer > .board:not(.board-beside) iframe')).map((frame) => ({
  address: frame.src,
  height: parseFloat(frame.style.height) || 0,
}))`;

const isText = (value: unknown): value is string => typeof value === 'string';

/** A size as `getComputedStyle` writes it. It goes into a sheet, so no other text passes. */
const PIXELS = /^\d+(\.\d+)?px$/;

/** The board came back from its own frame, where its own script ran first, so every field is checked. */
export function isDrawnBoard(value: unknown): value is DrawnBoard {
  if (!isRecord(value)) return false;
  const pairs = (candidate: unknown): boolean => Array.isArray(candidate) && candidate.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(isText));
  return pairs(value.rootAttributes) && pairs(value.bodyAttributes)
    && isText(value.rootFontSize) && PIXELS.test(value.rootFontSize) && isText(value.html)
    && (value.bodyBackground === null || isText(value.bodyBackground))
    && typeof value.plainWhite === 'boolean' && typeof value.needsItsPage === 'boolean'
    && Array.isArray(value.references) && value.references.every(isText)
    && Array.isArray(value.inlineStyles) && value.inlineStyles.every(isText)
    && Array.isArray(value.styles) && value.styles.every((style) => isRecord(style) && isText(style.media)
      && (style.css === null || isText(style.css)) && (style.href === null || isText(style.href)))
    && Array.isArray(value.scripts) && value.scripts.every((script) => isRecord(script) && isText(script.text) && (script.source === null || isText(script.source)));
}

/** One board of the hidden page: where it was served from, its height, and what its frame answered, or null when it could not be read. */
export interface ReadBoard {
  address: string;
  height: number;
  board: DrawnBoard | null;
}

/** How long the page may take to load its boards: a base, and more for each. */
const LAYOUT_BASE_MS = 15_000;
const LAYOUT_PER_BOARD_MS = 500;
const LAYOUT_POLL_MS = 150;
/** Room for what a board draws just after it loads, as a picture of a board with scripts waits (`BOARD_DRAWN_MAX_MS`). */
const SETTLE_MS = 700;
const FRAME_ANSWER_MS = 15_000;

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, milliseconds); });

/**
 * Every board of the canvas the viewer page in `guest` shows, or null when the page did not lay
 * out `expected` boards in time. `nonce` marks the tokens each read leaves in its markup.
 */
export async function readBoards(guest: WebContents, expected: number, nonce: string): Promise<ReadBoard[] | null> {
  const deadline = Date.now() + LAYOUT_BASE_MS + expected * LAYOUT_PER_BOARD_MS;
  while (await guest.executeJavaScript('document.documentElement.dataset.viewerState ?? ""') !== 'laid-out') {
    if (Date.now() > deadline) return null;
    await delay(LAYOUT_POLL_MS);
  }
  const boardFrames = guest.mainFrame.framesInSubtree.filter((frame) => frame !== guest.mainFrame);
  await Promise.all(boardFrames.map((frame) => within(SETTLE_MS, () => frame.executeJavaScript(END_ENTRANCES_SCRIPT))));
  await delay(SETTLE_MS);
  const frames: unknown = await guest.executeJavaScript(READ_FRAMES_SCRIPT);
  if (!Array.isArray(frames) || frames.length !== expected) return null;
  const laidOut: { address: string; height: number }[] = [];
  for (const entry of frames as unknown[]) {
    if (!isRecord(entry) || !isText(entry.address) || typeof entry.height !== 'number' || entry.height <= 0) return null;
    laidOut.push({ address: entry.address, height: entry.height });
  }
  // Asked together, so boards that never answer cost one wait between them.
  return Promise.all(laidOut.map(async ({ address, height }): Promise<ReadBoard> => {
    const answer = await within(FRAME_ANSWER_MS, () => frameAt(guest, address)?.executeJavaScript(readBoardScript(nonce)));
    return { address, height, board: isDrawnBoard(answer) ? answer : null };
  }));
}
