/**
 * What a person brings into the Artifacts view (#1370 [24, 36]), made into a
 * new artifact's Original:
 *
 * - a dropped file of any type, copied into `original/` with a page that
 *   shows it (`file-originals.ts`; the viewer opens `original/index.html`);
 * - a web page or a claude.ai artifact link, saved as one HTML page in seconds
 *   from an offscreen surface in the task's own browser jar, so a page the
 *   person is signed in to saves as they see it (`page-serializer.ts`);
 * - a claude.ai Design canvas link, saved as a canvas with each board a file of
 *   its own (`claude-canvas-original.ts`);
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
import type { WebContents, WebFrameMain } from 'electron';
import { msg } from '@lingui/core/runtime-macro';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { MAX_ARTIFACT_FILE_BYTES, UNNAMED_ORIGINAL, cleanArtifactName } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifactOriginalKind } from '../../../shared/types';
import type { ArtifactCopySource, ArtifactFileInput } from './local-artifact-store';
import { DEFAULT_LANE_WIDTH, withSnapshotPage } from '../../browser/browser-lane-manager';
import { MAX_BOARD_TITLE_LENGTH, PAGE_ENTRY_FILE } from '../../../shared/artifacts/canvas-manifest';
import { allowedBoardWidth, canvasManifestFile } from './canvas-manifest-file';
import { claudeArtifactFrame, claudeArtifactName } from './claude-artifact-frame';
import { originalFromClaudeCanvas } from './claude-canvas-original';
import { reportClaudeLayout } from './claude-layout-report';
import { checkClaudeShell } from './claude-shell-check';
import { translateText } from '../../i18n/main-i18n';
import { escapeHtml } from '../../shared/escape-html';
import { wrapperPage } from './file-originals';
import { imagePng } from './image-png';
import { savedFrame } from './page-serializer';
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
  /** The page opened but may not be the one meant (`judgePage`), so any later copy replaces this one. */
  provisional?: true;
}

/**
 * What a link came to. `unopened` is a link this person cannot open: an error answer, a
 * sign-in somewhere else, or a claude.ai page with no artifact in it. There is nothing to
 * save, and the view shows the live page instead (#1470).
 */
export type LinkOriginal = { outcome: 'opened'; original: OriginalInput } | { outcome: 'unopened' };

/** How long a link's page may take to load and draw before it is saved as it stands. */
const SNAPSHOT_SETTLE_MS = 1_500;
/** How long a claude.ai page may take to put its artifact frame up. */
const CLAUDE_FRAME_WAIT_MS = 10_000;
/**
 * How long a settled claude.ai page may hold no frame on its content host before its artifact
 * counts as one that won't open. claude.ai puts a warm-up frame there while the page loads and
 * keeps it until the content's own frame is in, however slow the artifact is, and takes it down
 * when the artifact can't be shown. Measured 2026-12-16: the frame was gone 0.6 s into a missing
 * artifact, and stayed through a data request held for 6 s on one that opened.
 */
const CLAUDE_NO_FRAME_MS = 1_000;
/**
 * The manifest of an Original that is one page, such as a link's: one board, so it
 * has a Play that opens the real site (#1370 [41]). The board is as wide as the page
 * the copy was taken in: the snapshot window's width, or a Browser pane's. A
 * claude.ai canvas lists its own boards (`canvasOriginalFiles`).
 */
export function linkBoardManifest(title: string, pageWidth: number = DEFAULT_LANE_WIDTH): ArtifactFileInput {
  return canvasManifestFile({ boards: [{ file: PAGE_ENTRY_FILE, title: title.slice(0, MAX_BOARD_TITLE_LENGTH), width: allowedBoardWidth(pageWidth) }] });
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
  const name = cleanArtifactName(path.basename(shownName, path.extname(shownName))) ?? UNNAMED_ORIGINAL;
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
  const name = cleanArtifactName(path.basename(fileName, path.extname(fileName))) ?? UNNAMED_ORIGINAL;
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

/** The empty page claude.ai loads on its content host while it asks for the artifact. */
const CLAUDE_WARM_UP_PATH = '/_warmup';

/** The frame under `main` that holds a claude.ai artifact's content, if one has appeared yet. The warm-up frame holds none. */
export function findClaudeContentFrame(main: WebFrameMain): WebFrameMain | undefined {
  return main.framesInSubtree.find((candidate) => {
    if (candidate === main) return false;
    try {
      const address = new URL(candidate.url);
      return isClaudeContentHost(address.hostname) && address.pathname !== CLAUDE_WARM_UP_PATH;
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
 * It does not judge the page: `originalFromFigma` does, before it calls this.
 */
export function figmaOriginal(url: URL, picture: Buffer | null, pageTitle = ''): OriginalInput {
  // The page names the file ("Home Page - Figma", "Kit | Figma"); a link's last
  // path part is a slug at best and a number at worst.
  const titled = cleanArtifactName(pageTitle.replace(FIGMA_TITLE_SEPARATOR, ''));
  // `Figma file` is saved as the artifact's name, so it stays English in every language.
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
  // The page is saved, so it keeps the language the app runs in now.
  const address = url.href;
  const editButton = translateText(msg`Edit`);
  const link = translateText(msg`Figma file: ${{ address }}`);
  const nextStep = translateText(msg({
    message: '{editButton} asks the agent to rebuild it from Figma.',
    comment: 'editButton is the label of the Edit button in the Artifacts view, already translated.',
  }), { editButton });
  const page = wrapperPage(name, `<div class="link">${escapeHtml(link)}<br><br>${escapeHtml(nextStep)}</div>`);
  return { name, kind: 'figma', url: url.href, files: [{ path: PAGE_ENTRY_FILE, bytes: page }, linkBoardManifest(name)] };
}

/** How long a Figma page may take to draw its file before the picture is taken. */
const FIGMA_SETTLE_MS = 6_000;

/** What a loaded page says about itself, read in the page. */
const PAGE_ANSWER_SCRIPT = `(() => {
  const navigation = performance.getEntriesByType('navigation')[0];
  return {
    address: location.href,
    status: navigation ? navigation.responseStatus : 0,
    asksForPassword: [...document.querySelectorAll('input[type="password"]')].some((field) => field.getClientRects().length > 0),
  };
})()`;

/**
 * Whether the site moved `link` and kept its path, as a language prefix, a trailing
 * slash or another host does. The page is still the link's own. Whole path parts are
 * matched, so `/a` is not kept by `/auth/login`. A link to a site's front page has no
 * path to keep, so only the same address counts.
 */
function keptThePath(link: URL, landed: URL): boolean {
  const linkPath = link.pathname.replace(/\/+$/, '');
  if (linkPath === '') return landed.host === link.host && landed.pathname === link.pathname;
  return `${landed.pathname}/`.includes(`${linkPath}/`);
}

/** Whether `landed` carries `link` along to come back to, as a sign-in does (`?next=/report`). */
function comesBackTo(link: URL, landed: URL): boolean {
  return [...landed.searchParams.values()].some((value) => value.includes(link.host) || (link.pathname.length > 1 && value.includes(link.pathname)));
}

/**
 * What the page that loaded is to the link. `unopened`: an error answer, or a page
 * elsewhere that asks for a password or means to come back to the link, as a sign-in
 * does. `unsure`: a page at the link's own address with a password field in it, which
 * may be a sign-in or a public page with one in its header. It is copied, and the copy
 * is `provisional`. A sign-in none of these tell apart reads as `opened`.
 */
async function judgePage(guest: WebContents, link: URL): Promise<'opened' | 'unsure' | 'unopened'> {
  try {
    const answer: unknown = await guest.mainFrame.executeJavaScript(PAGE_ANSWER_SCRIPT);
    if (typeof answer !== 'object' || answer === null) return 'opened';
    const { address, status, asksForPassword } = answer as { address?: unknown; status?: unknown; asksForPassword?: unknown };
    if (typeof status === 'number' && status >= 400) return 'unopened';
    const landed = typeof address === 'string' && URL.canParse(address) ? new URL(address) : null;
    if (landed && !keptThePath(link, landed)) {
      if (comesBackTo(link, landed)) return 'unopened';
      // A front page that sends everyone on (`/` to `/home`) says nothing about a sign-in by itself.
      if (asksForPassword === true && link.pathname.length > 1) return 'unopened';
    }
    return asksForPassword === true ? 'unsure' : 'opened';
  } catch {
    // report-ok: a page that moved on while it was asked has no answer, and its copy is saved as any other
    return 'opened';
  }
}

/** A Figma link, pictured from an offscreen page in the task's browser jar. */
export async function originalFromFigma(input: { projectId: string; taskId: string; url: URL }): Promise<LinkOriginal> {
  return withSnapshotPage({ projectId: input.projectId, ownerKey: input.taskId, url: input.url.href }, async (guest): Promise<LinkOriginal> => {
    await delay(SNAPSHOT_SETTLE_MS);
    if (await judgePage(guest, input.url) === 'unopened') return { outcome: 'unopened' };
    await delay(FIGMA_SETTLE_MS - SNAPSHOT_SETTLE_MS);
    const image = await guest.capturePage();
    const picture = image.isEmpty() ? null : await imagePng(image, 'link_original');
    // Asked again: Figma's own scripts may send the person to its sign-in only once they run.
    const page = await judgePage(guest, input.url);
    if (page === 'unopened') return { outcome: 'unopened' };
    // With no picture the copy is only a page that names the link, which says less than any picture before it.
    const provisional = page === 'unsure' || picture === null;
    return { outcome: 'opened', original: { ...figmaOriginal(input.url, picture, guest.getTitle()), ...(provisional ? { provisional: true as const } : {}) } };
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The addresses of a page's frames, as its markup names them. A frame's own `url` stays blank until its page answers. */
const FRAME_ADDRESSES_SCRIPT = '[...document.querySelectorAll(\'iframe\')].map((frame) => frame.src)';

/**
 * Whether a claude.ai page holds any frame on its content host, the warm-up one included: its
 * artifact may still come. Null when the page did not answer.
 */
async function holdsClaudeFrame(main: WebFrameMain): Promise<boolean | null> {
  try {
    const addresses: unknown = await main.executeJavaScript(FRAME_ADDRESSES_SCRIPT);
    return Array.isArray(addresses) && addresses.some((address) => (
      typeof address === 'string' && URL.canParse(address) && isClaudeContentHost(new URL(address).hostname)
    ));
  } catch {
    // report-ok: a page that moved on while it was asked has no answer yet, and the wait asks again
    return null;
  }
}

/**
 * The frame a claude.ai artifact draws its content in, or null when the page has
 * none to show: the link is gone, it is another account's, or claude.ai asks for a
 * sign-in. A slow artifact gets the whole wait. It ends early only once the page has
 * held no frame on the content host for `CLAUDE_NO_FRAME_MS`, never by the page's
 * text, which changes with the language.
 */
async function claudeContentFrame(guest: WebContents): Promise<WebFrameMain | null> {
  const main = guest.mainFrame;
  const startedAt = Date.now();
  let lastHeldAt = startedAt;
  let holdsFrame = false;
  while (Date.now() - startedAt < CLAUDE_FRAME_WAIT_MS) {
    const frame = findClaudeContentFrame(main);
    if (frame) {
      // Its own content draws after the frame appears.
      await delay(SNAPSHOT_SETTLE_MS);
      return frame;
    }
    const held = await holdsClaudeFrame(main);
    if (held !== null) holdsFrame = held;
    // No answer counts as held: the page is busy, not empty.
    if (held !== false) lastHeldAt = Date.now();
    else if (Date.now() - lastHeldAt >= CLAUDE_NO_FRAME_MS) return null;
    await delay(250);
  }
  // A frame was there to the end and never became the artifact's. A page that closed is neither.
  if (holdsFrame && !guest.isDestroyed()) reportClaudeLayout('content_frame_timeout');
  return null;
}

/** A link's Original by its kind: a Figma picture, or the page saved as HTML. */
export function originalFromAnyLink(input: { projectId: string; taskId: string; url: URL; kind: LocalArtifactOriginalKind }): Promise<LinkOriginal> {
  return input.kind === 'figma'
    ? originalFromFigma({ projectId: input.projectId, taskId: input.taskId, url: input.url })
    : originalFromLink(input);
}

/**
 * A web page or a claude.ai artifact saved as one HTML page, or a claude.ai Design
 * canvas as a canvas with a file per board. A one-shot page in
 * the task's browser jar loads it, so its sign-in carries over, and it is
 * closed again once the page is saved. It is not the task's browser surface:
 * nothing can drive it and nothing on screen changes (`withSnapshotPage`).
 */
export async function originalFromLink(input: { projectId: string; taskId: string; url: URL; kind: LocalArtifactOriginalKind }): Promise<LinkOriginal> {
  return withSnapshotPage({ projectId: input.projectId, ownerKey: input.taskId, url: input.url.href }, async (guest): Promise<LinkOriginal> => {
    await delay(SNAPSHOT_SETTLE_MS);
    // Asked before the wait for a frame, so an error answer or a sign-in is known in the settle's time.
    const page = await judgePage(guest, input.url);
    if (page === 'unopened') return { outcome: 'unopened' };
    const frame = input.kind === 'claude' ? await claudeContentFrame(guest) : guest.mainFrame;
    if (!frame) return { outcome: 'unopened' };
    const canvas = input.kind === 'claude' ? await originalFromClaudeCanvas(guest, frame, reportClaudeLayout) : null;
    if (canvas) {
      const name = cleanArtifactName(canvas.title ?? '') ?? cleanArtifactName(guest.getTitle()) ?? UNNAMED_ORIGINAL;
      return { outcome: 'opened', original: { name, kind: input.kind, url: input.url.href, files: canvas.files } };
    }
    if (input.kind === 'claude') await checkClaudeShell(guest, frame, reportClaudeLayout);
    const { title, html } = await savedFrame(guest.session, input.kind === 'claude' ? await claudeArtifactFrame(frame) : frame);
    const bytes = Buffer.from(html, 'utf8');
    if (bytes.length > MAX_ARTIFACT_FILE_BYTES) throw new RefusalError('That page is larger than 25 MB.');
    const shownName = input.kind === 'claude' ? claudeArtifactName(title, guest) : cleanArtifactName(title);
    const name = shownName ?? cleanArtifactName(input.url.hostname) ?? UNNAMED_ORIGINAL;
    return {
      outcome: 'opened',
      original: {
        name,
        kind: input.kind,
        url: input.url.href,
        files: [{ path: PAGE_ENTRY_FILE, bytes }, linkBoardManifest(name)],
        ...(page === 'unsure' ? { provisional: true as const } : {}),
      },
    };
  });
}
