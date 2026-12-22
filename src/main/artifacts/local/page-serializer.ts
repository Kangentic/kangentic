/**
 * A page read as it stands and saved as one HTML file: the script that runs in the
 * page, and the images, fonts and stylesheets main fetches for it. Used for a link's page
 * (`artifact-originals.ts`), each board of a claude.ai canvas
 * (`claude-canvas-original.ts`) and the page in an agent's browser (`pane-original.ts`).
 *
 * Nothing here loads Electron, so a browser test can run the real script.
 */

import { createHash } from 'node:crypto';
import type { Session, WebFrameMain } from 'electron';
import { msg } from '@lingui/core/runtime-macro';
import { closedCssText, cssPieces, cssText, withImportsRead, type CssPiece } from '../../agent/shared/css-pieces';
import { KIT_ASSETS_FOLDER, KIT_FOLDER_FROM_BOARD, KIT_STYLES_FILE } from './kit-folders';
import { markupLines } from './markup-lines';
import { translateText } from '../../i18n/main-i18n';
import { escapeHtml } from '../../shared/escape-html';
import { HARNESS_STYLE_ATTRIBUTE } from '../../../shared/artifacts/harness-marker';

const MAX_SNAPSHOT_IMAGES = 80;
/** Of the pictures and fonts its stylesheets load, beside the page's own images. */
const MAX_SNAPSHOT_STYLE_FILES = 80;
/** Of every file main fetches for one page, its stylesheets included. */
const MAX_SNAPSHOT_FILE_BYTES = 30 * 1024 * 1024;
/** How long one file may take, so a page whose image never answers still saves. */
const SNAPSHOT_FILE_TIMEOUT_MS = 10_000;
/** How many of a page's files are asked for at once. */
const SNAPSHOT_FILE_FETCHES = 6;
/** Sheets of another site that import each other are followed this far. */
const MAX_IMPORT_DEPTH = 4;
/**
 * The longest a capture waits for the pictures and fonts a page has started loading. An agent
 * that captures right after opening a page lost icons to a blank, and the blank changed the
 * kit's stylesheet (#1495). Well under `boundedEvaluate`'s 20 seconds.
 */
export const LOAD_WAIT_MS = 3_000;
/** A media type with no character that would end the quoted attribute it is written into. */
const PLAIN_MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

/**
 * Runs in the page being saved: its HTML with scripts dropped, every canvas made an
 * image, and each image's address replaced by a token main fills with the image's
 * bytes. Its stylesheets come beside the HTML, each with the address its own `url()`s
 * count from and the conditions it applies under, and main writes them in. `loaded`
 * is every file the page took, so main fetches the fonts and pictures it drew and not
 * the hundreds a stylesheet may name; null when the list is short: the browser stops counting
 * at 250, and a page can clear its own, which shows as an image or a sheet it lacks.
 * A web component's shadow root is copied as a declarative one, with its own styles in
 * it: without it a menu that its component keeps closed is drawn open. What a frame
 * embeds is another page and is not copied, so each frame a person could see becomes a
 * box its size, never a gap. This script has no translations, so it leaves the box empty
 * with the site's name on it, and main writes what it says (`inlineFiles`). Kangentic's
 * own marks on a page open in a Browser pane are left out (`ANNOTATION_LAYER_HOST_ATTRIBUTE`,
 * `MARK_OUTLINE_ATTRIBUTE` in the renderer's Browser pane).
 *
 * `cleanCopy` is script that takes out of the copy what one site adds to its own pages. It works on
 * `clone`, the copied `<html>`, and `inCopy(selector)`, never on the page. It runs after each copied
 * element is paired with the live one in its place, since taking one out sooner would shift the rest.
 */
const serializePageScript = (cleanCopy: string, kit: KitScriptParts = NO_KIT): string => `(async () => {
  // A picture or font still loading is read as missing and written blank, so wait for what has
  // started, never longer than a bound. A lazy picture off screen starts nothing and is not waited for.
  const settling = [document.fonts.ready, ...Array.from(document.images)
    .filter((image) => !image.complete && image.loading !== 'lazy')
    .map((image) => new Promise((resolve) => { image.addEventListener('load', resolve, { once: true }); image.addEventListener('error', resolve, { once: true }); }))];
  await Promise.race([Promise.all(settling), new Promise((resolve) => setTimeout(resolve, ${LOAD_WAIT_MS}))]);
  const absolute = (value) => { try { return new URL(value, document.baseURI).href; } catch { return null; } };
  const styles = [];
  const harnessMark = ${JSON.stringify(HARNESS_STYLE_ATTRIBUTE)};
  const readSheet = (sheet, conditions, root) => {
    if (!sheet || sheet.disabled) return;
    // A sheet the page's harness added dresses the page for its host and is not the app's.
    if (sheet.ownerNode && sheet.ownerNode.nodeType === 1 && sheet.ownerNode.hasAttribute(harnessMark)) return;
    const within = sheet.media && sheet.media.mediaText ? conditions.concat('@media ' + sheet.media.mediaText) : conditions;
    const base = sheet.href || document.baseURI;
    let rules;
    try { rules = Array.from(sheet.cssRules); }
    catch { if (sheet.href) styles.push({ css: null, base, conditions: within, root }); return; }
    let texts = [];
    const flush = () => { if (texts.length > 0) styles.push({ css: texts.join('\\n'), base, conditions: within, root }); texts = []; };
    for (const rule of rules) {
      // A browser takes no font from a shadow root's styles.
      if (root > 0 && rule instanceof CSSFontFaceRule) continue;
      if (!(rule instanceof CSSImportRule)) { texts.push(rule.cssText); continue; }
      flush();
      const imported = within.slice();
      if (rule.supportsText) imported.push('@supports (' + rule.supportsText + ')');
      if (rule.layerName !== null && rule.layerName !== undefined) imported.push('@layer ' + rule.layerName);
      // From the rule: Chromium 156 leaves the imported sheet's own media empty. A later one fills it in, and the same query twice changes nothing.
      if (rule.media.mediaText) imported.push('@media ' + rule.media.mediaText);
      readSheet(rule.styleSheet, imported, root);
    }
    flush();
  };
  const taken = performance.getEntriesByType('resource');
  const names = new Set(taken.map((entry) => entry.name.split('#')[0]));
  const uncounted = (address) => /^https?:/i.test(address || '') && !names.has(address.split('#')[0]);
  const cleared = taken.length === 0 || Array.from(document.images).some((image) => image.naturalWidth > 0 && uncounted(image.currentSrc))
    || Array.from(document.styleSheets).some((sheet) => uncounted(sheet.href));
  const loaded = taken.length >= 250 || cleared ? null : Array.from(names);
  const fontRanges = Array.from(document.fonts).filter((face) => face.status === 'loaded').map((face) => face.unicodeRange);
  // Copied into a document that runs nothing, so no web component starts again in the copy.
  const still = document.implementation.createHTMLDocument('');
  const clone = still.importNode(document.documentElement, true);
  const ownMarks = '[data-kangentic-annotations], [data-kangentic-inspector], [' + harnessMark + ']';
  // The page and each shadow root in it, beside its copy: a search of the page does not enter a root.
  const liveRoots = [];
  const roots = [];
  const addRoot = (liveRoot, root) => {
    const index = roots.length;
    liveRoots.push(liveRoot); roots.push(root);
    for (const sheet of [...liveRoot.styleSheets, ...liveRoot.adoptedStyleSheets]) readSheet(sheet, [], index);
    const copies = Array.from(root.querySelectorAll('*'));
    Array.from(liveRoot === document ? document.documentElement.querySelectorAll('*') : liveRoot.querySelectorAll('*')).forEach((live, place) => {
      if (!live.matches(':defined')) copies[place].classList.add('kng-undefined');
      if (!live.shadowRoot || live.closest(ownMarks)) return;
      const template = still.createElement('template');
      template.setAttribute('shadowrootmode', 'open');
      template.content.append(...Array.from(live.shadowRoot.childNodes, (node) => still.importNode(node, true)));
      addRoot(live.shadowRoot, template.content);
      copies[place].prepend(template);
    });
  };
  addRoot(document, clone);
  const inLive = (selector) => liveRoots.flatMap((root) => Array.from(root.querySelectorAll(selector)));
  const inCopy = (selector) => roots.flatMap((root) => Array.from(root.querySelectorAll(selector)));
  const liveImages = inLive('img');
  const liveCanvases = inLive('canvas');
  const liveFields = inLive('input, textarea, select');
  const liveFrames = inLive('iframe, frame, object, embed');
  // Listed before any is replaced: an object holds its fallback, so taking one out would shift the pairs after it.
  const clonedCanvases = inCopy('canvas');
  const clonedFields = inCopy('input, textarea, select');
  inCopy('img').forEach((node, index) => {
    const live = liveImages[index];
    if (!live || !live.currentSrc) return;
    // A picture picked from a srcset has the size its density gives it, which its file alone does not say.
    if (live.currentSrc !== live.src && live.naturalWidth > 0 && !node.hasAttribute('width') && !node.hasAttribute('height')) node.setAttribute('width', String(live.naturalWidth));
    node.setAttribute('src', live.currentSrc);
  });
  inCopy('iframe, frame, object, embed').forEach((node, index) => {
    const live = liveFrames[index];
    const place = live ? live.getBoundingClientRect() : null;
    const seen = live && live.clientWidth > 1 && live.clientHeight > 1 && place.right + scrollX > 0 && place.bottom + scrollY > 0
      && live.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    if (!seen) { node.remove(); return; }
    const address = live.getAttribute('src') || live.getAttribute('data');
    let host = '';
    try { const url = new URL(address, document.baseURI); if (address && /^https?:$/.test(url.protocol)) host = url.hostname; } catch {}
    const computed = getComputedStyle(live);
    const box = document.createElement('div');
    box.setAttribute('data-kangentic-left-out', host);
    for (const name of ['position', 'top', 'left', 'margin', 'float', 'z-index', 'transform', 'vertical-align']) box.style.setProperty(name, computed.getPropertyValue(name));
    box.style.cssText += ';box-sizing:border-box;flex:none;overflow:hidden;align-items:center;justify-content:center;text-align:center;padding:4px;'
      + 'border:1px dashed #8c959f;background:#f6f8fa;color:#57606a;font:13px/1.4 system-ui,sans-serif;'
      + 'display:' + (computed.display.startsWith('inline') ? 'inline-flex' : 'flex') + ';width:' + live.offsetWidth + 'px;height:' + live.offsetHeight + 'px';
    node.replaceWith(box);
  });
  const frameset = clone.querySelector('frameset');
  if (frameset) {
    const body = document.createElement('body');
    body.append(...frameset.querySelectorAll('[data-kangentic-left-out]'));
    frameset.replaceWith(body);
  }
  clonedCanvases.forEach((node, index) => {
    const live = liveCanvases[index];
    try {
      const image = document.createElement('img');
      image.src = live.toDataURL();
      image.width = live.width; image.height = live.height;
      image.setAttribute('style', node.getAttribute('style') || '');
      image.className = node.className;
      node.replaceWith(image);
    } catch { node.remove(); }
  });
  clonedFields.forEach((node, index) => {
    const live = liveFields[index];
    if (!live) return;
    if (node.tagName === 'TEXTAREA') node.textContent = live.value;
    else if (node.tagName === 'SELECT') Array.from(node.options).forEach((option, optionIndex) => { if (optionIndex === live.selectedIndex) option.setAttribute('selected', ''); else option.removeAttribute('selected'); });
    else if (live.type === 'checkbox' || live.type === 'radio') { if (live.checked) node.setAttribute('checked', ''); else node.removeAttribute('checked'); }
    else node.setAttribute('value', live.value);
  });
  inCopy(ownMarks).forEach((node) => node.remove());
  ${kit.mark}
  ${cleanCopy}
  ${kit.strip}
  roots.forEach((root, index) => {
    if (root === clone || !styles.some((style) => style.root === index)) return;
    // In the place of the root's own, so a rule that counts its elements counts the same.
    const own = root.querySelector('style, link[rel~="stylesheet"]');
    const style = document.createElement('style'); style.setAttribute('data-kng', String(index));
    if (own) own.replaceWith(style); else root.append(style);
  });
  inCopy('script, noscript, style:not([data-kng]), link[rel~="stylesheet"], link[rel~="preload"], link[rel~="modulepreload"], link[rel~="prefetch"], base, meta[http-equiv]').forEach((node) => node.remove());
  inCopy('*').forEach((node) => { for (const attribute of Array.from(node.attributes)) { if (/^on/i.test(attribute.name)) node.removeAttribute(attribute.name); } });
  const images = [];
  const leaveToken = (node, name, value) => {
    const address = value ? absolute(value) : null;
    if (!address || address.startsWith('data:')) return;
    node.setAttribute(name, 'kng-image-' + images.length);
    images.push(address);
  };
  inCopy('img, source').forEach((node) => {
    node.removeAttribute('srcset'); node.removeAttribute('loading');
    leaveToken(node, 'src', node.getAttribute('src'));
  });
  inCopy('video[poster]').forEach((node) => leaveToken(node, 'poster', node.getAttribute('poster')));
  inCopy('image').forEach((node) => {
    const value = node.getAttribute('href') || node.getAttribute('xlink:href');
    node.removeAttribute('xlink:href');
    if (value) node.setAttribute('href', value);
    leaveToken(node, 'href', value);
  });
  const attributeStyles = [];
  inCopy('[style*="url("]').forEach((node) => {
    attributeStyles.push(node.getAttribute('style'));
    node.setAttribute('style', 'kng-style-' + (attributeStyles.length - 1));
  });
  ${kit.collect}
  let head = clone.querySelector('head');
  if (!head) { head = document.createElement('head'); clone.insertBefore(head, clone.firstChild); }
  const charset = document.createElement('meta'); charset.setAttribute('charset', 'utf-8'); head.insertBefore(charset, head.firstChild);
  const style = document.createElement('style'); style.setAttribute('data-kng', '0'); head.appendChild(style);
  return { html: '<!doctype html>\\n' + clone.outerHTML, images, styles, attributeStyles, base: document.baseURI, loaded, fontRanges, title: document.title || '', width: window.innerWidth${kit.result} };
})()`;

/**
 * What a kit capture adds to the script: nothing, for an Original. The parts run in the order
 * below and share their local names: `mark` defines `kitPicks`, which `collect` reads, and
 * `collect` defines `fragments`, which `result` returns.
 */
interface KitScriptParts {
  /** Marks each picked element in the copy, before anything is taken out of it. */
  mark: string;
  /** Takes out the data and aria attributes no stylesheet names. */
  strip: string;
  /** Reads each picked element's markup, tokens and all, and takes the marks off. */
  collect: string;
  /** The result's extra field. */
  result: string;
}

const NO_KIT: KitScriptParts = { mark: '', strip: '', collect: '', result: '' };

/** The most elements one kit capture picks by selector. */
export const MAX_KIT_FRAGMENTS = 20;

/**
 * The script for a design kit (#1488): the page as an Original reads it, and the markup of each
 * picked element. Selectors are matched in the copy before its attributes are thinned, so a
 * `[data-testid]` selector still finds its element, and two picks of one element each get it. A
 * data or aria attribute that no stylesheet names is taken out: it styles nothing and only costs
 * the agent tokens. One a sheet names stays, since Tailwind and Radix style on `data-state` and
 * `aria-selected`. A sheet of another site is read by main later, so while the page has one, no
 * attribute is taken out: the script cannot see what that sheet names.
 */
export function serializeKitScript(picks: readonly string[]): string {
  const selectors = JSON.stringify(picks.slice(0, MAX_KIT_FRAGMENTS));
  return serializePageScript('', {
    mark: `const kitPicks = ${selectors};
  kitPicks.forEach((selector, index) => { let node = null; try { node = inCopy(selector)[0] || null; } catch {} if (node) { const marks = node.getAttribute('data-kng-fragment'); node.setAttribute('data-kng-fragment', marks ? marks + ' ' + index : String(index)); } });`,
    strip: `if (styles.every((sheet) => sheet.css !== null)) {
    const namedAttributes = new Set();
    for (const sheet of styles) for (const match of sheet.css.matchAll(/\\[\\s*((?:data|aria)-[\\w-]+)/gi)) namedAttributes.add(match[1].toLowerCase());
    inCopy('*').forEach((node) => { for (const attribute of Array.from(node.attributes)) { const name = attribute.name.toLowerCase(); if (/^(data|aria)-/.test(name) && !name.startsWith('data-kng') && name !== 'data-kangentic-left-out' && !namedAttributes.has(name)) node.removeAttribute(attribute.name); } });
  }`,
    collect: `const pickedNodes = kitPicks.map((selector, index) => inCopy('[data-kng-fragment~="' + index + '"]')[0] || null);
  pickedNodes.forEach((node) => { if (node) node.removeAttribute('data-kng-fragment'); });
  const fragments = pickedNodes.map((node) => (node ? node.outerHTML : null));`,
    result: ', fragments',
  });
}

/** The script for any page, with nothing of one site's to take out. */
export const SERIALIZE_PAGE_SCRIPT = serializePageScript('');

export interface SerializedStyle {
  /** Null for a sheet of another site, which the page may not read and main fetches. */
  css: string | null;
  /** What its `url()`s count from. */
  base: string;
  /** The at-rules it applies under, the outermost first. */
  conditions: string[];
  /** The root it styles: 0 is the page, and each shadow root after it. */
  root: number;
}

export interface SerializedPage {
  html: string;
  images: string[];
  styles: SerializedStyle[];
  /** Each `style` attribute that loads a file, its place in the HTML held by a token. */
  attributeStyles: string[];
  /** What an address in the page itself counts from. */
  base: string;
  /** Every file the page loaded. Null when the browser's own list of them is short. A browser counts none that another site's sheet loaded. */
  loaded: string[] | null;
  /** The `unicode-range` of each web font the page drew with. */
  fontRanges: string[];
  title: string;
  /** The page's width in CSS pixels when it was read. */
  width: number;
  /** A kit capture's picked elements, in the order asked, null where a selector matched nothing. */
  fragments?: (string | null)[];
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

function isSerializedStyle(value: unknown): value is SerializedStyle {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.css === null || typeof candidate.css === 'string') && typeof candidate.base === 'string' && isStrings(candidate.conditions)
    && typeof candidate.root === 'number';
}

export function isSerializedPage(value: unknown): value is SerializedPage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.html === 'string' && typeof candidate.title === 'string' && typeof candidate.width === 'number'
    && typeof candidate.base === 'string' && isStrings(candidate.images) && isStrings(candidate.attributeStyles) && isStrings(candidate.fontRanges)
    && (candidate.loaded === null || isStrings(candidate.loaded))
    && Array.isArray(candidate.styles) && candidate.styles.every(isSerializedStyle)
    && (candidate.fragments === undefined || (Array.isArray(candidate.fragments) && candidate.fragments.every((fragment) => fragment === null || typeof fragment === 'string')));
}

/** Runs `work` over every item, a few at a time: one after another, a page of slow files took each one's whole timeout in turn. */
async function aFewAtATime<Item>(items: readonly Item[], work: (item: Item) => Promise<void>): Promise<void> {
  let nextIndex = 0;
  const workRemaining = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const item = items[nextIndex];
      nextIndex += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SNAPSHOT_FILE_FETCHES, items.length) }, workRemaining));
}

/** The address of a file `css` loads, without its `#part`, or null for one that is no file: a data URL, or a part of the page itself. */
function styleFile(address: string, base: string): { address: string; part: string } | null {
  if (address === '' || address.startsWith('#') || /^data:/i.test(address) || !URL.canParse(address, base)) return null;
  const url = new URL(address, base);
  const part = url.hash;
  url.hash = '';
  return { address: url.href, part };
}

/** A `unicode-range` written one way: `U+0000-00FF, U+4??` and `U+0-FF,U+400-4FF` are the same ranges. */
function fontRange(text: string): string {
  return text.split(',').map((part) => {
    const [first, last = first] = part.trim().replace(/^u\+/i, '').split('-');
    return `${parseInt(first.replace(/\?/g, '0'), 16)}-${parseInt(last.replace(/\?/g, 'f'), 16)}`;
  }).join();
}

/** `css` without the font slices the page drew nothing with. A font service cuts one font into a hundred. */
function withoutUnusedFontSlices(css: string, used: ReadonlySet<string>): string {
  return css.replace(/@font-face\s*\{[^}]*\}/gi, (face) => {
    const range = /unicode-range\s*:([^;}]+)/i.exec(face);
    return !range || used.has(fontRange(range[1])) ? face : '';
  });
}

/** The at-rules an `@import`'s condition stands for, the outermost first: `layer(a) supports(b) c` is a layer, a feature and a media query. */
function importConditions(condition: string): string[] {
  let rest = condition;
  const conditions: string[] = [];
  const layer = /^layer(?:\(([^)]*)\))?(?![\w(-])/i.exec(rest);
  if (layer) {
    conditions.push(`@layer ${layer[1] ?? ''}`.trim());
    rest = rest.slice(layer[0].length).trim();
  }
  if (/^supports\(/i.test(rest)) {
    let open = 0;
    let end = rest.indexOf('(');
    for (; end < rest.length; end += 1) {
      if (rest[end] === '(') open += 1;
      else if (rest[end] === ')') open -= 1;
      if (open === 0) break;
    }
    conditions.push(`@supports (${rest.slice(rest.indexOf('(') + 1, end)})`);
    rest = rest.slice(end + 1).trim();
  }
  if (rest !== '') conditions.push(`@media ${rest}`);
  return conditions;
}

/** `css` inside the at-rules it applies under, the outermost first. */
function underConditions(css: string, conditions: readonly string[]): string {
  return conditions.reduceRight((inner, condition) => `${condition} {\n${inner}\n}`, css);
}

/** What the box in place of an embedded frame says, in the app's language. `host` is empty for a frame with no web address. */
function leftOutText(host: string): string {
  return translateText(host === '' ? msg`Embedded content was not copied` : msg`Embedded content was not copied (${{ host }})`);
}

/** A file the page or its styles loaded, as fetched. */
interface PageFile {
  bytes: Buffer;
  /** Its media type, plain enough to write into a quoted attribute. */
  type: string;
}

/** A sheet with its text in hand and its pieces read. `counted`: the browser lists what it loaded. */
interface ReadStyle extends SerializedStyle {
  css: string;
  counted: boolean;
  pieces: CssPiece[];
}

/** Everything main fetched for a page: its sheets with their text, then each `style` attribute, and the files they and the page load. */
interface FetchedPage {
  /** The page's sheets in order, then one entry per `style` attribute that loads a file. */
  styles: ReadStyle[];
  sheetCount: number;
  files: Map<string, PageFile>;
}

/**
 * Fetch what the page needs to stand alone: each sheet of another site (and what it imports), each
 * image the page drew, and each picture and font its styles drew with, through the page's own
 * jar. A file that does not come back is left out.
 */
async function fetchPageFiles(session: Session, page: SerializedPage): Promise<FetchedPage> {
  const request = async (address: string): Promise<Response | null> => {
    // A `file:` or `blob:` address is nothing the jar can fetch, and reading a file of this computer into a page is not its business.
    if (!/^https?:/i.test(address)) return null;
    const response = await session.fetch(address, { signal: AbortSignal.timeout(SNAPSHOT_FILE_TIMEOUT_MS) });
    return response.ok ? response : null;
  };
  let total = 0;
  /** The response's bytes, or null once the page's files pass their limit. Counted as they come, since a response need not say its size. */
  const bytesOf = async (response: Response): Promise<Buffer | null> => {
    if (total + Number(response.headers.get('content-length')) > MAX_SNAPSHOT_FILE_BYTES) {
      await response.body?.cancel();
      return null;
    }
    const chunks: Uint8Array[] = [];
    const reader = response.body?.getReader();
    for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
      total += part.value.length;
      if (total > MAX_SNAPSHOT_FILE_BYTES) {
        await reader?.cancel();
        return null;
      }
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  };

  const usedRanges = new Set(page.fontRanges.map(fontRange));
  const sheetTextsByAddress = new Map<string, Promise<string>>();
  const sheetText = (address: string): Promise<string> => {
    let text = sheetTextsByAddress.get(address);
    if (!text) {
      text = (async () => {
        try {
          const response = await request(address);
          return withoutUnusedFontSlices((response && await bytesOf(response))?.toString('utf8') ?? '', usedRanges);
        } catch {
          // report-ok: a stylesheet the site would not give back leaves its part of the saved still unstyled
          return '';
        }
      })();
      sheetTextsByAddress.set(address, text);
    }
    return text;
  };
  /** A sheet main fetched, the sheets it imports in their places and each address written whole, since those count from other sheets. */
  const fetchedSheet = async (address: string, importedBy: readonly string[]): Promise<string> => {
    const pieces = await withImportsRead(cssPieces(await sheetText(address)), async (imported, condition) => {
      const file = styleFile(imported, address);
      const chain = [...importedBy, address];
      // A sheet that imports one it came from adds nothing, in a browser as here.
      if (!file || chain.includes(file.address) || chain.length > MAX_IMPORT_DEPTH) return '';
      return underConditions(await fetchedSheet(file.address, chain), importConditions(condition));
    });
    return closedCssText(pieces.map((piece) => {
      const file = piece.kind === 'url' ? styleFile(piece.address, address) : null;
      return file ? { kind: 'url' as const, address: file.address + file.part } : piece;
    }));
  };
  const sheets = page.styles.map((style) => ({ ...style, css: style.css ?? '', counted: style.css !== null }));
  // By address: every copy of a web component links the same sheet.
  await aFewAtATime([...new Set(sheets.flatMap((sheet) => (sheet.counted ? [] : [sheet.base])))], async (address) => {
    const css = await fetchedSheet(address, []);
    for (const sheet of sheets) if (!sheet.counted && sheet.base === address) sheet.css = css;
  });

  const styles: ReadStyle[] = [...sheets, ...page.attributeStyles.map((css) => ({ css, base: page.base, conditions: [], root: 0, counted: true }))]
    .map((style) => ({ ...style, pieces: cssPieces(style.css) }));
  const loaded = page.loaded && new Set(page.loaded.map((address) => address.split('#')[0]));
  const styleFiles = new Set<string>();
  for (const style of styles) {
    for (const piece of style.pieces) {
      const file = piece.kind === 'url' ? styleFile(piece.address, style.base) : null;
      if (file && styleFiles.size < MAX_SNAPSHOT_STYLE_FILES && (!loaded || !style.counted || loaded.has(file.address))) styleFiles.add(file.address);
    }
  }

  const files = new Map<string, PageFile>();
  await aFewAtATime([...new Set([...page.images.slice(0, MAX_SNAPSHOT_IMAGES), ...styleFiles])], async (address) => {
    if (total >= MAX_SNAPSHOT_FILE_BYTES) return;
    try {
      const response = await request(address);
      if (!response) return;
      const bytes = await bytesOf(response);
      if (!bytes) return;
      // The type is written inside a quoted attribute, so a header that is not a plain media type is not copied.
      const declared = (response.headers.get('content-type') ?? '').split(';')[0].trim();
      files.set(address, { bytes, type: PLAIN_MEDIA_TYPE.test(declared) ? declared : 'image/png' });
    } catch {
      // report-ok: a file the page could not give back stays blank in the saved still
    }
  });
  return { styles, sheetCount: sheets.length, files };
}

/** Where a fetched file goes in what is written: the address to write, or null to leave it out. `inSheetFile` is true for a kit's own stylesheet. */
type FileAddress = (address: string, inSheetFile: boolean) => string | null;

/** Each sheet and `style` attribute written out, every file it loads put at `addressOf`'s address. */
function writtenStyles(fetched: FetchedPage, addressOf: (address: string, styleIndex: number) => string | null): string[] {
  return fetched.styles.map((style, styleIndex) => {
    const css = cssText(style.pieces.map((piece) => {
      // No script runs in the copy to define a web component, so what was not defined in the page is marked instead.
      if (piece.kind === 'text') return { ...piece, text: piece.text.replace(/:defined\b/g, ':not(.kng-undefined)') };
      const file = piece.kind === 'url' ? styleFile(piece.address, style.base) : null;
      if (!file) return piece;
      const written = addressOf(file.address, styleIndex);
      // An empty data URL, so the saved page asks nothing of the site.
      return { kind: 'url' as const, address: written ? `${written}${file.part}` : 'data:,' };
    }));
    return underConditions(css, style.conditions);
  });
}

/** Fills the serializer's tokens in markup, and the sheets it fills them with. */
interface TokenFiller {
  /** Each sheet and `style` attribute as written, in `FetchedPage.styles` order. */
  written: string[];
  /** `html`, the page or one element of it, with its tokens filled. */
  fill: (html: string) => string;
}

/**
 * Fill the serializer's tokens: each image, each `style` attribute that loads a file, each shadow
 * root's styles, and the box for a frame left out. A token past the image cap, or one whose image
 * did not come back, is left blank. `rootStyles` writes the page's own sheets into its head. The
 * sheets are written once, however many pieces of markup are filled.
 */
function tokenFiller(page: SerializedPage, fetched: FetchedPage, addressOf: FileAddress, rootStyles: (text: string) => string): TokenFiller {
  const written = writtenStyles(fetched, (address, styleIndex) => addressOf(address, styleIndex < fetched.sheetCount && fetched.styles[styleIndex].root === 0));
  // A `</style` in a string would end the element; CSS reads the escaped slash as a slash.
  const sheetTexts = new Map<number, string>();
  fetched.styles.slice(0, fetched.sheetCount).forEach((sheet, index) => {
    sheetTexts.set(sheet.root, `${sheetTexts.get(sheet.root) ?? ''}${written[index].replace(/<\/(?=style)/gi, '<\\/')}\n`);
  });
  const attributeTexts = written.slice(fetched.sheetCount).map((text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;'));

  // One pass over the markup.
  const places = /"kng-(image|style)-(\d+)"|<style data-kng="(\d+)"><\/style>|(<div data-kangentic-left-out="([^"]*)"[^>]*>)<\/div>/g;
  const fill = (html: string): string => html.replace(places, (token, kind: string | undefined, number: string, root: string, box: string | undefined, host: string) => {
    if (box !== undefined) return `${box}${escapeHtml(leftOutText(host))}</div>`;
    if (kind === undefined) {
      const text = sheetTexts.get(Number(root)) ?? '';
      return Number(root) === 0 ? rootStyles(text) : `<style>${text}</style>`;
    }
    const index = Number(number);
    if (kind === 'style') return index < attributeTexts.length ? `"${attributeTexts[index]}"` : token;
    if (index >= page.images.length) return token;
    return `"${(index < MAX_SNAPSHOT_IMAGES && addressOf(page.images[index], false)) || ''}"`;
  });
  return { written, fill };
}

/**
 * The page as one file: each image it drew, and each picture and font its styles drew with, fetched
 * through the page's own jar and written in as a data URL. A file that does not come back is left out.
 */
export async function inlineFiles(session: Session, page: SerializedPage): Promise<string> {
  const fetched = await fetchPageFiles(session, page);
  const dataUrls = new Map([...fetched.files].map(([address, file]) => [address, `data:${file.type};base64,${file.bytes.toString('base64')}`]));
  return tokenFiller(page, fetched, (address) => dataUrls.get(address) ?? null, (text) => `<style>${text}</style>`).fill(page.html);
}

/** The file extension a kit gives a fetched file, by its media type, then by its address. */
const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif',
  'image/svg+xml': '.svg', 'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico',
  'font/woff2': '.woff2', 'font/woff': '.woff', 'font/ttf': '.ttf', 'font/otf': '.otf',
  'application/font-woff': '.woff', 'application/font-woff2': '.woff2', 'application/x-font-ttf': '.ttf',
};
const KNOWN_EXTENSIONS = new Set(Object.values(EXTENSION_BY_TYPE));

function assetName(address: string, file: PageFile): string {
  const digest = createHash('sha256').update(file.bytes).digest('hex').slice(0, 16);
  const byType = EXTENSION_BY_TYPE[file.type.toLowerCase()];
  const byAddress = URL.canParse(address) ? /\.[a-z0-9]+$/i.exec(new URL(address).pathname)?.[0].toLowerCase() : undefined;
  return `${digest}${byType ?? (byAddress && KNOWN_EXTENSIONS.has(byAddress) ? byAddress : '.bin')}`;
}

/** A stylesheet with each rule on a line of its own, so a search of it returns one rule, never the whole sheet. */
export function oneRulePerLine(css: string): string {
  const pieces = cssPieces(css).map((piece) => (piece.kind === 'text' ? { ...piece, text: piece.text.replace(/\}\s*/g, '}\n') } : piece));
  return cssText(pieces).replace(/\n[ \t]*(?=\n)/g, '').replace(/\n{2,}/g, '\n');
}

/** A page read into a design kit (#1488): its stylesheet, its markup, the elements picked from it, and the files they load. */
export interface PageKit {
  /**
   * The page's own sheets in the order it loads them, each one rule per line, each file it loads
   * at `assets/<name>`. Kept apart so a kit can merge the sheets of several screens of one build:
   * a sheet two screens share is the same text, and is kept once (`writeDesignKit`).
   */
  sheets: string[];
  /** The page's markup, its stylesheet linked as `kit/styles.css` and its files at `kit/assets/<name>`, as a board beside the kit's folder reads them. */
  page: string;
  /** Each picked element's markup, in the order asked; null where the selector matched nothing. */
  fragments: (string | null)[];
  /** Each fetched file by its kit name. */
  assets: Map<string, Buffer>;
}

/** The page in the form an agent builds a real drawing from: files it can search, never one long line. */
export async function kitFromPage(session: Session, page: SerializedPage): Promise<PageKit> {
  const fetched = await fetchPageFiles(session, page);
  const named = [...fetched.files].map(([address, file]) => ({ address, name: assetName(address, file), bytes: file.bytes }));
  const names = new Map(named.map(({ address, name }) => [address, name]));
  const addressOf: FileAddress = (address, inSheetFile) => {
    const name = names.get(address);
    if (!name) return null;
    return inSheetFile ? `${KIT_ASSETS_FOLDER}/${name}` : `${KIT_FOLDER_FROM_BOARD}/${KIT_ASSETS_FOLDER}/${name}`;
  };
  const filler = tokenFiller(page, fetched, addressOf, () => `<link rel="stylesheet" href="${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE}">`);
  // The page's own sheets only: a shadow root's styles stay in its markup, where they apply. A
  // page sheet's files are written as the sheet file names them (`addressOf`'s `inSheetFile`).
  const sheets = fetched.styles.slice(0, fetched.sheetCount)
    .flatMap((style, index) => (style.root === 0 ? [oneRulePerLine(filler.written[index]).trim()] : []))
    .filter((sheet) => sheet !== '');
  const markup = (html: string): string => markupLines(filler.fill(html));
  return {
    sheets,
    page: markup(page.html),
    fragments: (page.fragments ?? []).map((fragment) => (fragment === null ? null : markup(fragment))),
    assets: new Map(named.map(({ name, bytes }) => [name, bytes])),
  };
}

/** One frame's page as a whole HTML file, its images, fonts and styles inside it. `cleanCopy` is `serializePageScript`'s. */
export async function savedFrame(session: Session, frame: WebFrameMain, cleanCopy = ''): Promise<{ title: string; html: string }> {
  const result: unknown = await frame.executeJavaScript(serializePageScript(cleanCopy));
  if (!isSerializedPage(result)) throw new Error('The page serializer returned no page');
  return { title: result.title, html: await inlineFiles(session, result) };
}
