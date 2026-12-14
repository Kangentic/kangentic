/**
 * What a person brings into the Artifacts view (#1370 [24, 36]), made into a
 * new artifact's Original:
 *
 * - a dropped file of any type, copied into `original/` with a page that
 *   shows it (`file-originals.ts`; the viewer opens `original/index.html`);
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

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Session, WebContents, WebFrameMain } from 'electron';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { MAX_ARTIFACT_FILE_BYTES, cleanArtifactName } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifactOriginalKind } from '../../../shared/types';
import type { ArtifactCopySource, ArtifactFileInput } from './local-artifact-store';
import { DEFAULT_LANE_WIDTH, withSnapshotPage } from '../../browser/browser-lane-manager';
import { CANVAS_MANIFEST_FILE, MAX_BOARD_TITLE_LENGTH, MAX_BOARD_WIDTH, MIN_BOARD_WIDTH, PAGE_ENTRY_FILE } from '../../../shared/artifacts/canvas-manifest';
import { escapeHtml, wrapperPage } from './file-originals';
import { convertFileAtReporting, convertFileReporting } from './convert-file-reporting';

/** What `saveOriginal` takes, less the task. */
export interface OriginalInput {
  name: string;
  kind: LocalArtifactOriginalKind;
  url?: string;
  files: ArtifactFileInput[];
  /** Which of `files` an agent reads in place of the file itself. */
  readable?: string;
  /** An agent captured these files, so they are never taken again from `url`. */
  captured?: true;
}

/** How long a link's page may take to load and draw before it is saved as it stands. */
const SNAPSHOT_SETTLE_MS = 1_500;
/** How long a claude.ai page may take to put its artifact frame up. */
const CLAUDE_FRAME_WAIT_MS = 10_000;
const MAX_SNAPSHOT_IMAGES = 80;
const MAX_SNAPSHOT_IMAGE_BYTES = 30 * 1024 * 1024;
/** How long one image may take, so a page whose image never answers still saves. */
const SNAPSHOT_IMAGE_TIMEOUT_MS = 10_000;
/** How many of a page's images are asked for at once. */
const SNAPSHOT_IMAGE_FETCHES = 6;
/** A media type with no character that would end the quoted attribute it is written into. */
const PLAIN_MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

/**
 * A link's Original is one board, so it has a Play that opens the real site
 * (#1370 [41]). The board is as wide as the page the copy was taken in: the
 * snapshot window's width, or a Browser pane's.
 */
export function linkBoardManifest(title: string, pageWidth: number = DEFAULT_LANE_WIDTH): ArtifactFileInput {
  const width = Math.min(MAX_BOARD_WIDTH, Math.max(MIN_BOARD_WIDTH, Math.round(pageWidth)));
  const manifest = { boards: [{ file: PAGE_ENTRY_FILE, title: title.slice(0, MAX_BOARD_TITLE_LENGTH), width }] };
  return { path: CANVAS_MANIFEST_FILE, bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') };
}

/**
 * A dropped file on this computer as an Original, of any type and size (#1370
 * [42]): copied from where it is, never read whole, with a page that shows it.
 * The path is the one Electron gave the renderer for the dropped file. `transfer`
 * rides the copy: a person's Cancel, and progress for a copy sent to a host.
 */
export async function originalFromPath(fileName: unknown, sourcePath: unknown, transfer: Pick<ArtifactCopySource, 'stop' | 'onProgress'> = {}): Promise<OriginalInput> {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) throw new RefusalError('That file could not be read.');
  let size: number;
  try {
    const stat = await fs.stat(sourcePath);
    if (!stat.isFile()) throw new RefusalError('That is not a file.');
    size = stat.size;
  } catch (error) {
    if (error instanceof RefusalError) throw error;
    // report-ok: a dropped file moved or deleted since the drop is the person's own, refused with a sentence
    throw new RefusalError('That file could not be read.');
  }
  if (size === 0) throw new RefusalError('That file is empty.');
  const shownName = typeof fileName === 'string' && fileName.length > 0 ? fileName : path.basename(sourcePath);
  const name = cleanArtifactName(path.basename(shownName, path.extname(shownName))) ?? 'Original';
  const converted = await convertFileAtReporting({
    fileName: shownName,
    copyFrom: { place: 'local', path: sourcePath, size, ...transfer },
    readBytes: () => fs.readFile(sourcePath),
  });
  return { name, ...converted };
}

/** A dropped file with no place on disk, as an Original: its bytes came with it, so it holds what one file in memory may. */
export async function originalFromFile(fileName: unknown, dataBase64: unknown): Promise<OriginalInput> {
  if (typeof fileName !== 'string' || typeof dataBase64 !== 'string') throw new RefusalError('That file could not be read.');
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length === 0) throw new RefusalError('That file is empty.');
  if (bytes.length > MAX_ARTIFACT_FILE_BYTES) throw new RefusalError('That file is larger than 25 MB.');
  const name = cleanArtifactName(path.basename(fileName, path.extname(fileName))) ?? 'Original';
  return { name, ...(await convertFileReporting(fileName, bytes)) };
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
  if (isHostOrSubdomain(host, 'figma.com')) return { url, kind: 'figma' };
  if (isHostOrSubdomain(host, 'claude.ai')) return { url, kind: 'claude' };
  return { url, kind: 'web' };
}

/** Whether the lowercase `host` is `domain` or a host under it, never one that only ends in its letters. */
function isHostOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Whether `hostname` is the host claude.ai draws an artifact's content on, or one under it. */
export function isClaudeContentHost(hostname: string): boolean {
  return isHostOrSubdomain(hostname.toLowerCase(), 'claudeusercontent.com');
}

/** The frame under `main` that holds a claude.ai artifact's content, if one has appeared yet. */
export function findClaudeContentFrame(main: WebFrameMain): WebFrameMain | undefined {
  return main.framesInSubtree.find((candidate) => {
    if (candidate === main) return false;
    try {
      return isClaudeContentHost(new URL(candidate.url).hostname);
    } catch {
      // report-ok: a frame still on about:blank has no host yet; the caller asks again
      return false;
    }
  });
}

/** The picture of a Figma page in `original/`. */
export const FIGMA_PICTURE_FILE = 'figma.png';

/**
 * The site name a Figma page title ends with, after a bar, a hyphen or an en
 * dash. The en dash is built from its code point: the writing-style scan bans
 * the character itself from source.
 */
const FIGMA_TITLE_SEPARATOR = new RegExp(`\\s*[|${String.fromCharCode(0x2013)}-]\\s*Figma\\s*$`, 'i');

/** A link's path part as text. One that is not valid percent-encoding (`%ZZ`) is kept as written. */
function decodedPathPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    // report-ok: a malformed escape in a pasted link is the link's own text, shown as it stands
    return part;
  }
}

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
  const name = titled ?? cleanArtifactName(decodedPathPart(url.pathname.split('/').filter(Boolean).pop() ?? '').replace(/-/g, ' ')) ?? 'Figma file';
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
 * replaced by a token main fills with the image's bytes. Kangentic's own marks on
 * a page open in a Browser pane are left out (`ANNOTATION_LAYER_HOST_ATTRIBUTE`,
 * `MARK_OUTLINE_ATTRIBUTE` in the renderer's Browser pane).
 */
export const SERIALIZE_PAGE_SCRIPT = `(async () => {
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
  clone.querySelectorAll('[data-kangentic-annotations], [data-kangentic-inspector]').forEach((node) => node.remove());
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
  return { html: '<!doctype html>\\n' + clone.outerHTML, images, title: document.title || '', width: window.innerWidth };
})()`;

export interface SerializedPage {
  html: string;
  images: string[];
  title: string;
  /** The page's width in CSS pixels when it was read. */
  width: number;
}

export function isSerializedPage(value: unknown): value is SerializedPage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.html === 'string' && typeof candidate.title === 'string' && typeof candidate.width === 'number'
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
    const frame = findClaudeContentFrame(main);
    if (frame) {
      // Its own content draws after the frame appears.
      await delay(SNAPSHOT_SETTLE_MS);
      return frame;
    }
    await delay(250);
  }
  return main;
}

/** Each image the page drew, fetched through the page's own jar, as a data URL in place of its token. */
export async function inlineImages(session: Session, page: SerializedPage): Promise<string> {
  const addresses = page.images.slice(0, MAX_SNAPSHOT_IMAGES);
  const replacements = addresses.map(() => '');
  let total = 0;
  let nextIndex = 0;
  // A few at a time: one after another, a page of slow images took each one's whole timeout in turn.
  const fetchRemaining = async (): Promise<void> => {
    while (nextIndex < addresses.length) {
      const index = nextIndex;
      nextIndex += 1;
      const address = addresses[index];
      // A `file:` or `blob:` address is nothing the jar can fetch, and reading a file of this computer into a page is not its business.
      if (!/^https?:/i.test(address) || total >= MAX_SNAPSHOT_IMAGE_BYTES) continue;
      try {
        const response = await session.fetch(address, { signal: AbortSignal.timeout(SNAPSHOT_IMAGE_TIMEOUT_MS) });
        if (!response.ok) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        total += bytes.length;
        if (total > MAX_SNAPSHOT_IMAGE_BYTES) continue;
        // The type is written inside a quoted attribute, so a header that is not a plain media type is not copied.
        const declared = (response.headers.get('content-type') ?? '').split(';')[0].trim();
        const type = PLAIN_MEDIA_TYPE.test(declared) ? declared : 'image/png';
        replacements[index] = `data:${type};base64,${bytes.toString('base64')}`;
      } catch {
        // report-ok: an image the page could not give back stays blank in the saved still
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SNAPSHOT_IMAGE_FETCHES, addresses.length) }, fetchRemaining));
  // One pass over the page. A token past the image cap, or one whose image did not come back, is left blank.
  return page.html.replace(/"kng-image-(\d+)"/g, (token, written: string) => {
    const index = Number(written);
    return index < page.images.length ? `"${replacements[index] ?? ''}"` : token;
  });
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
    const html = await inlineImages(guest.session, result);
    const bytes = Buffer.from(html, 'utf8');
    if (bytes.length > MAX_ARTIFACT_FILE_BYTES) throw new RefusalError('That page is larger than 25 MB.');
    const name = cleanArtifactName(result.title) ?? cleanArtifactName(input.url.hostname) ?? 'Original';
    return { name, kind: input.kind, url: input.url.href, files: [{ path: PAGE_ENTRY_FILE, bytes }, linkBoardManifest(name)] };
  });
}
