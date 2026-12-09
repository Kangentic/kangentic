/**
 * What a person brings into the Artifacts view (#1370 [24, 36]), made into a
 * new artifact's Original:
 *
 * - a dropped image, PDF or HTML page, copied into `original/` with a page
 *   that shows it (the viewer opens an Original at `original/index.html`);
 * - a web page or a claude.ai artifact link, saved as one HTML page in seconds
 *   from an offscreen surface in the task's own browser jar, so a page the
 *   person is signed in to saves as they see it;
 * - a Figma link, kept as a link with a picture of what the page showed: its
 *   file cannot be read offline, and the agent reads it with its own Figma
 *   tools when asked to Edit.
 *
 * The saved page is a still: its scripts are dropped, its styles inlined and
 * its images made data URLs, because the artifact server lets a page reach
 * nothing off the loopback origin.
 */

import path from 'node:path';
import type { WebContents, WebFrameMain } from 'electron';
import { RefusalError } from '../../../shared/refusal';
import { MAX_ARTIFACT_FILE_BYTES, cleanArtifactName } from '../../../shared/local-artifacts';
import type { LocalArtifactOriginalKind } from '../../../shared/types';
import type { ArtifactFileInput } from './local-artifact-store';
import { DEFAULT_LANE_WIDTH, withSnapshotPage } from '../../browser/browser-lane-manager';
import { CANVAS_MANIFEST_FILE, MAX_BOARD_TITLE_LENGTH, PAGE_ENTRY_FILE } from '../../../shared/canvas-manifest';

/** What `saveOriginal` takes, less the task. */
export interface OriginalInput {
  name: string;
  kind: LocalArtifactOriginalKind;
  url?: string;
  files: ArtifactFileInput[];
}

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image', '.svg': 'image', '.avif': 'image', '.bmp': 'image',
};

/** How long a link's page may take to load and draw before it is saved as it stands. */
const SNAPSHOT_SETTLE_MS = 1_500;
/** How long a claude.ai page may take to put its artifact frame up. */
const CLAUDE_FRAME_WAIT_MS = 10_000;
const MAX_SNAPSHOT_IMAGES = 80;
const MAX_SNAPSHOT_IMAGE_BYTES = 30 * 1024 * 1024;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character] ?? character);
}

/** A plain file name for `original/`: no folders, no characters a path would trip on. */
function safeFileName(fileName: string, fallback: string): string {
  const base = path.basename(fileName.replace(/\\/g, '/')).replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '').trim();
  return base.length > 0 && base.length <= 120 ? base : fallback;
}

/** The page the viewer opens for an Original that is one file. */
function wrapperPage(title: string, body: string): Buffer {
  return Buffer.from([
    '<!doctype html>',
    '<html><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>html,body{margin:0;background:#fff}body{display:flex;justify-content:center}img{max-width:100%;height:auto;display:block}embed{width:100%;height:100vh;border:0}.link{font:14px system-ui,sans-serif;padding:48px;color:#333}</style>',
    '</head><body>',
    body,
    '</body></html>',
    '',
  ].join('\n'), 'utf8');
}

/**
 * A link's Original is one board, so it has a Play that opens the real site
 * (#1370 [41]). The board is as wide as the page the copy was taken in, which is
 * the snapshot window's width.
 */
function linkBoardManifest(title: string): ArtifactFileInput {
  const manifest = { boards: [{ file: PAGE_ENTRY_FILE, title: title.slice(0, MAX_BOARD_TITLE_LENGTH), width: DEFAULT_LANE_WIDTH }] };
  return { path: CANVAS_MANIFEST_FILE, bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') };
}

/** A dropped file as an Original. HTML is the page itself; an image or a PDF gets a page that shows it. */
export function originalFromFile(fileName: unknown, dataBase64: unknown): OriginalInput {
  if (typeof fileName !== 'string' || typeof dataBase64 !== 'string') throw new RefusalError('That file could not be read.');
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length === 0) throw new RefusalError('That file is empty.');
  if (bytes.length > MAX_ARTIFACT_FILE_BYTES) throw new RefusalError('That file is larger than 25 MB.');
  const extension = path.extname(fileName).toLowerCase();
  const name = cleanArtifactName(path.basename(fileName, path.extname(fileName))) ?? 'Original';
  if (extension === '.html' || extension === '.htm') {
    return { name, kind: 'web', files: [{ path: 'index.html', bytes }] };
  }
  if (extension === '.pdf') {
    const file = safeFileName(fileName, 'original.pdf');
    return {
      name,
      kind: 'pdf',
      files: [{ path: file, bytes }, { path: 'index.html', bytes: wrapperPage(name, `<embed src="${encodeURI(file)}" type="application/pdf">`) }],
    };
  }
  if (IMAGE_TYPES[extension]) {
    const file = safeFileName(fileName, `original${extension}`);
    return {
      name,
      kind: 'image',
      files: [{ path: file, bytes }, { path: 'index.html', bytes: wrapperPage(name, `<img src="${encodeURI(file)}" alt="">`) }],
    };
  }
  throw new RefusalError('Drop an image, a PDF or an HTML page.');
}

/** Which kind of link this is, or a refusal for one that is not a web address. */
export function linkKind(rawUrl: string): { url: URL; kind: LocalArtifactOriginalKind } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    // report-ok: a pasted value that is not a URL is the person's typo, refused below
    throw new RefusalError('That is not a web address.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RefusalError('That is not a web address.');
  const host = url.hostname.toLowerCase();
  if (host === 'figma.com' || host.endsWith('.figma.com')) return { url, kind: 'figma' };
  if (host === 'claude.ai' || host.endsWith('.claude.ai')) return { url, kind: 'claude' };
  return { url, kind: 'web' };
}

/** The picture of a Figma page in `original/`. */
export const FIGMA_PICTURE_FILE = 'figma.png';

/**
 * The site name a Figma page title ends with, after a bar, a hyphen or an en
 * dash. The en dash is built from its code point: the writing-style scan bans
 * the character itself from source.
 */
const FIGMA_TITLE_SEPARATOR = new RegExp(`\\s*[|${String.fromCharCode(0x2013)}-]\\s*Figma\\s*$`, 'i');

/**
 * A Figma link's Original: the link, and a picture of what the page showed
 * when it was added (#1370 [41]). Figma draws on a canvas a saved page cannot
 * carry, so the copy is a picture. With no picture, a page that names the link.
 * Nothing judges what the picture shows: a sign-in page is copied as it stands,
 * and Play on the board signs in.
 */
export function figmaOriginal(url: URL, picture: Buffer | null, pageTitle = ''): OriginalInput {
  // The page names the file ("Home Page - Figma", "Kit | Figma"); a link's last
  // path part is a slug at best and a number at worst.
  const titled = cleanArtifactName(pageTitle.replace(FIGMA_TITLE_SEPARATOR, ''));
  const name = titled ?? cleanArtifactName(decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '').replace(/-/g, ' ')) ?? 'Figma file';
  if (picture && picture.length > 0) {
    return {
      name,
      kind: 'figma',
      url: url.href,
      files: [
        { path: FIGMA_PICTURE_FILE, bytes: picture },
        { path: PAGE_ENTRY_FILE, bytes: wrapperPage(name, `<img src="${FIGMA_PICTURE_FILE}" alt="">`) },
        linkBoardManifest(name),
      ],
    };
  }
  const page = wrapperPage(name, `<div class="link">Figma file: ${escapeHtml(url.href)}<br><br>Edit asks the agent to rebuild it from Figma.</div>`);
  return { name, kind: 'figma', url: url.href, files: [{ path: PAGE_ENTRY_FILE, bytes: page }, linkBoardManifest(name)] };
}

/** How long a Figma page may take to draw its file before the picture is taken. */
const FIGMA_SETTLE_MS = 6_000;

/** A Figma link, pictured from an offscreen page in the task's browser jar. */
export async function originalFromFigma(input: { projectId: string; taskId: string; url: URL }): Promise<OriginalInput> {
  const shot = await withSnapshotPage({ projectId: input.projectId, ownerKey: input.taskId, url: input.url.href }, async (guest) => {
    await delay(FIGMA_SETTLE_MS);
    const image = await guest.capturePage();
    return { picture: image.isEmpty() ? null : image.toPNG(), title: guest.getTitle() };
  });
  return figmaOriginal(input.url, shot.picture, shot.title);
}

/**
 * Runs in the page being saved: its HTML with scripts and frames dropped, its
 * stylesheets inlined, every canvas made an image, and each image's address
 * replaced by a token main fills with the image's bytes.
 */
const SERIALIZE_PAGE_SCRIPT = `(async () => {
  const absolute = (value) => { try { return new URL(value, document.baseURI).href; } catch { return null; } };
  const styles = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try { styles.push(Array.from(sheet.cssRules).map((rule) => rule.cssText).join('\\n')); }
    catch { if (sheet.href) { try { const response = await fetch(sheet.href); if (response.ok) styles.push(await response.text()); } catch {} } }
  }
  const liveCanvases = Array.from(document.querySelectorAll('canvas'));
  const liveFields = Array.from(document.querySelectorAll('input, textarea, select'));
  const clone = document.documentElement.cloneNode(true);
  Array.from(clone.querySelectorAll('canvas')).forEach((node, index) => {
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
  Array.from(clone.querySelectorAll('input, textarea, select')).forEach((node, index) => {
    const live = liveFields[index];
    if (!live) return;
    if (node.tagName === 'TEXTAREA') node.textContent = live.value;
    else if (node.tagName === 'SELECT') Array.from(node.options).forEach((option, optionIndex) => { if (optionIndex === live.selectedIndex) option.setAttribute('selected', ''); else option.removeAttribute('selected'); });
    else if (live.type === 'checkbox' || live.type === 'radio') { if (live.checked) node.setAttribute('checked', ''); else node.removeAttribute('checked'); }
    else node.setAttribute('value', live.value);
  });
  clone.querySelectorAll('script, noscript, iframe, frame, object, embed, style, link[rel~="stylesheet"], link[rel~="preload"], link[rel~="modulepreload"], link[rel~="prefetch"], base, meta[http-equiv]').forEach((node) => node.remove());
  clone.querySelectorAll('*').forEach((node) => { for (const attribute of Array.from(node.attributes)) { if (/^on/i.test(attribute.name)) node.removeAttribute(attribute.name); } });
  const images = [];
  clone.querySelectorAll('img, source').forEach((node) => {
    const source = node.getAttribute('src');
    const address = source ? absolute(source) : null;
    node.removeAttribute('srcset'); node.removeAttribute('loading');
    if (!address || address.startsWith('data:')) return;
    node.setAttribute('src', 'kng-image-' + images.length);
    images.push(address);
  });
  let head = clone.querySelector('head');
  if (!head) { head = document.createElement('head'); clone.insertBefore(head, clone.firstChild); }
  const charset = document.createElement('meta'); charset.setAttribute('charset', 'utf-8'); head.insertBefore(charset, head.firstChild);
  const style = document.createElement('style'); style.textContent = styles.join('\\n'); head.appendChild(style);
  return { html: '<!doctype html>\\n' + clone.outerHTML, images, title: document.title || '' };
})()`;

interface SerializedPage {
  html: string;
  images: string[];
  title: string;
}

function isSerializedPage(value: unknown): value is SerializedPage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.html === 'string' && typeof candidate.title === 'string'
    && Array.isArray(candidate.images) && candidate.images.every((entry) => typeof entry === 'string');
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * The frame that holds the content: a claude.ai artifact draws inside a frame of
 * its own. A claude.ai page that shows no such frame (it asked for a sign-in, or
 * the link is gone) is copied as it stands, like any page: Kangentic never
 * decides what a sign-in page looks like, the person sees the copy (#1370 [41]).
 */
async function contentFrame(guest: WebContents, kind: LocalArtifactOriginalKind): Promise<WebFrameMain> {
  const main = guest.mainFrame;
  if (kind !== 'claude') return main;
  const deadline = Date.now() + CLAUDE_FRAME_WAIT_MS;
  while (Date.now() < deadline) {
    const frame = main.framesInSubtree.find((candidate) => {
      if (candidate === main) return false;
      try {
        return new URL(candidate.url).hostname.endsWith('claudeusercontent.com');
      } catch {
        // report-ok: a frame still on about:blank has no host yet; the loop asks again
        return false;
      }
    });
    if (frame) {
      // Its own content draws after the frame appears.
      await delay(SNAPSHOT_SETTLE_MS);
      return frame;
    }
    await delay(250);
  }
  return main;
}

/** Each image the page drew, fetched through the task's jar, as a data URL in place of its token. */
async function inlineImages(guest: WebContents, page: SerializedPage): Promise<string> {
  let html = page.html;
  let total = 0;
  const addresses = page.images.slice(0, MAX_SNAPSHOT_IMAGES);
  for (const [index, address] of addresses.entries()) {
    let replacement = '';
    try {
      const response = await guest.session.fetch(address);
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        total += bytes.length;
        if (total <= MAX_SNAPSHOT_IMAGE_BYTES) {
          const type = (response.headers.get('content-type') ?? 'image/png').split(';')[0].trim();
          replacement = `data:${type};base64,${bytes.toString('base64')}`;
        }
      }
    } catch {
      // report-ok: an image the page could not give back stays blank in the saved still
    }
    html = html.split(`"kng-image-${index}"`).join(`"${replacement}"`);
  }
  for (let index = addresses.length; index < page.images.length; index += 1) html = html.split(`"kng-image-${index}"`).join('""');
  return html;
}

/** A link's Original by its kind: a Figma picture, or the page saved as HTML. */
export function originalFromAnyLink(input: { projectId: string; taskId: string; url: URL; kind: LocalArtifactOriginalKind }): Promise<OriginalInput> {
  return input.kind === 'figma'
    ? originalFromFigma({ projectId: input.projectId, taskId: input.taskId, url: input.url })
    : originalFromLink(input);
}

/**
 * A web page or a claude.ai artifact saved as one HTML page. A one-shot page in
 * the task's browser jar loads it, so its sign-in carries over, and it is
 * closed again once the page is saved. It is not the task's browser surface:
 * nothing can drive it and nothing on screen changes (`withSnapshotPage`).
 */
export async function originalFromLink(input: { projectId: string; taskId: string; url: URL; kind: LocalArtifactOriginalKind }): Promise<OriginalInput> {
  return withSnapshotPage({ projectId: input.projectId, ownerKey: input.taskId, url: input.url.href }, async (guest) => {
    await delay(SNAPSHOT_SETTLE_MS);
    const frame = await contentFrame(guest, input.kind);
    const result: unknown = await frame.executeJavaScript(SERIALIZE_PAGE_SCRIPT);
    if (!isSerializedPage(result)) throw new Error('The page serializer returned no page');
    const html = await inlineImages(guest, result);
    const bytes = Buffer.from(html, 'utf8');
    if (bytes.length > MAX_ARTIFACT_FILE_BYTES) throw new RefusalError('That page is larger than 25 MB.');
    const name = cleanArtifactName(result.title) ?? cleanArtifactName(input.url.hostname) ?? 'Original';
    return { name, kind: input.kind, url: input.url.href, files: [{ path: PAGE_ENTRY_FILE, bytes }, linkBoardManifest(name)] };
  });
}
