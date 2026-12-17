/**
 * A project's design kit (#1488): the app's stylesheet and markup, captured from a page in the
 * Browser pane and kept as files an agent searches, so a real drawing is built from the app's own
 * styles and never from styles typed by hand.
 *
 * One kit per project, in `.kangentic/design-kit/`, so a later canvas starts from the kit an
 * earlier one made. Each capture checks the stylesheet's hash. The same hash keeps every page and
 * fragment already taken and adds the new ones. A changed hash means the app's styles moved on, so
 * the old pages and fragments are cleared: no drawing is built from markup older than its
 * stylesheet.
 *
 * The agent reads the copy in its drawing folder (`kit-folders.ts`), which sits inside the folder
 * it runs in, so a search needs no permission another folder would.
 */

import { createHash } from 'node:crypto';
import { MAX_ARTIFACT_FILE_BYTES } from '../../../shared/artifacts/local-artifacts';
import { mapInBatches, type ArtifactFs } from './artifact-fs';
import {
  KIT_ASSETS_FOLDER, KIT_FOLDER_FROM_BOARD, KIT_FRAGMENTS_FOLDER, KIT_MARKUP_FOLDER, KIT_PAGES_FOLDER, KIT_RECORD_FILE, KIT_STYLES_FILE,
} from './kit-folders';
import { artifactPlaceFor, designKitFsFor } from './local-artifact-service';
import type { ArtifactFileInput } from './local-artifact-store';
import type { PageKit } from './page-serializer';

/** A fragment's name: what its file is called. */
export const FRAGMENT_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** The longest page slug, before `.html`. */
const MAX_PAGE_SLUG = 60;
/** The record is small; this only bounds a file someone else wrote. */
const MAX_RECORD_BYTES = 1024 * 1024;
/** Files copied at once: each is a round trip on a host. */
const COPY_CONCURRENCY = 6;

export interface KitFragmentRecord {
  selector: string;
  /** The page slug it was taken from. */
  page: string;
}

/** `kit.json`: where the kit came from and what it holds. */
export interface KitRecord {
  /** The page the latest capture read. */
  url: string;
  capturedAt: string;
  /** sha256 of `styles.css`. */
  stylesHash: string;
  /** Each page taken, by slug. */
  pages: Record<string, string>;
  fragments: Record<string, KitFragmentRecord>;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && Object.values(value).every((entry) => typeof entry === 'string');
}

function isFragmentRecords(value: unknown): value is Record<string, KitFragmentRecord> {
  return typeof value === 'object' && value !== null && Object.values(value).every((entry) => (
    typeof entry === 'object' && entry !== null
    && typeof (entry as Record<string, unknown>).selector === 'string' && typeof (entry as Record<string, unknown>).page === 'string'
  ));
}

/** The record in `bytes`, or null for none or one that is not a kit's. */
export function parseKitRecord(bytes: Buffer | null): KitRecord | null {
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    // report-ok: a record that does not parse is no kit, and the next capture writes a whole one
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  if (typeof candidate.url !== 'string' || typeof candidate.capturedAt !== 'string' || typeof candidate.stylesHash !== 'string') return null;
  if (!isStringRecord(candidate.pages) || !isFragmentRecords(candidate.fragments)) return null;
  return { url: candidate.url, capturedAt: candidate.capturedAt, stylesHash: candidate.stylesHash, pages: candidate.pages, fragments: candidate.fragments };
}

/** The project's kit record, or null when nothing was captured yet. */
export async function readKitRecord(kitFs: ArtifactFs): Promise<KitRecord | null> {
  try {
    return parseKitRecord(await kitFs.readFile(kitFs.join(kitFs.root, KIT_RECORD_FILE), MAX_RECORD_BYTES));
  } catch {
    // report-ok: a record that cannot be read (too large to be Kangentic's) is treated as none; a capture then clears nothing and writes a whole one, and a host that is gone fails the writes after it
    return null;
  }
}

/**
 * A page's file name from its address: its path, and a hash route an app draws its screens by
 * (`#/settings`), as lowercase words joined by dashes. The root is `index`.
 */
export function pageSlug(url: string): string {
  if (!URL.canParse(url)) return 'index';
  const parsed = new URL(url);
  const route = parsed.hash.startsWith('#/') ? parsed.hash.slice(1) : '';
  const stem = `${parsed.pathname}${route}`.toLowerCase().replace(/\.html?$/, '').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, MAX_PAGE_SLUG).replace(/-+$/, '');
  return stem === '' ? 'index' : stem;
}

export interface KitPick {
  name: string;
  selector: string;
}

export interface KitCapture {
  url: string;
  kit: PageKit;
  /** In the order the serializer read them, matching `kit.fragments`. */
  picks: readonly KitPick[];
}

/** A file of the kit as the answer lists it: its path in the drawing folder and its size. */
export interface KitFileLine {
  path: string;
  bytes: number;
}

export interface KitWriteResult {
  record: KitRecord;
  /** The record before this capture, or null for the project's first. */
  previous: KitRecord | null;
  /** The stylesheet's hash differs from the last capture's, so earlier pages and fragments were cleared. */
  stylesChanged: boolean;
  /** Names whose selector matched nothing on this page. */
  missed: KitPick[];
  /** Fragments the last kit held that this capture did not take again, after a styles change. */
  dropped: string[];
  /** What this capture wrote, as the drawing folder names it. */
  written: KitFileLine[];
  assetCount: number;
}

const kitFile = (kitFs: ArtifactFs, ...parts: string[]): string => kitFs.join(kitFs.root, ...parts);

/** Write a capture into the project's kit. */
export async function writeDesignKit(kitFs: ArtifactFs, capture: KitCapture, now: Date = new Date()): Promise<KitWriteResult> {
  const previous = await readKitRecord(kitFs);
  const styles = Buffer.from(capture.kit.styles, 'utf8');
  const stylesHash = createHash('sha256').update(styles).digest('hex');
  const stylesChanged = previous !== null && previous.stylesHash !== stylesHash;
  if (stylesChanged) {
    for (const folder of [KIT_PAGES_FOLDER, KIT_FRAGMENTS_FOLDER, KIT_ASSETS_FOLDER]) await kitFs.removeTree(kitFile(kitFs, folder));
  }
  const kept = previous === null || stylesChanged ? { pages: {}, fragments: {} } : { pages: previous.pages, fragments: previous.fragments };
  const slug = pageSlug(capture.url);
  const written: KitFileLine[] = [];
  const write = async (parts: string[], shownAs: string, bytes: Buffer): Promise<void> => {
    if (bytes.length > MAX_ARTIFACT_FILE_BYTES) return;
    await kitFs.writeFile(kitFile(kitFs, ...parts), bytes);
    written.push({ path: shownAs, bytes: bytes.length });
  };

  await write([KIT_STYLES_FILE], `${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE}`, styles);
  const present = new Set((await kitFs.listDir(kitFile(kitFs, KIT_ASSETS_FOLDER)))?.map((entry) => entry.name) ?? []);
  // Named by their bytes, so one already in the kit is the same file.
  const assets = [...capture.kit.assets].filter(([name]) => !present.has(name));
  await mapInBatches(assets, COPY_CONCURRENCY, ([name, bytes]) => kitFs.writeFile(kitFile(kitFs, KIT_ASSETS_FOLDER, name), bytes));
  await write([KIT_PAGES_FOLDER, `${slug}.html`], `${KIT_MARKUP_FOLDER}/${KIT_PAGES_FOLDER}/${slug}.html`, Buffer.from(capture.kit.page, 'utf8'));

  const fragments: Record<string, KitFragmentRecord> = { ...kept.fragments };
  const missed: KitPick[] = [];
  for (const [index, pick] of capture.picks.entries()) {
    const markup = capture.kit.fragments[index] ?? null;
    if (markup === null) {
      missed.push(pick);
      continue;
    }
    const header = `<!-- ${pick.name}: ${pick.selector.replace(/--/g, '- -')} on ${capture.url.replace(/--/g, '- -')} -->\n`;
    await write([KIT_FRAGMENTS_FOLDER, `${pick.name}.html`], `${KIT_MARKUP_FOLDER}/${KIT_FRAGMENTS_FOLDER}/${pick.name}.html`, Buffer.from(`${header}${markup}\n`, 'utf8'));
    fragments[pick.name] = { selector: pick.selector, page: slug };
  }
  const dropped = stylesChanged && previous ? Object.keys(previous.fragments).filter((name) => !(name in fragments)) : [];
  const record: KitRecord = {
    url: capture.url,
    capturedAt: now.toISOString(),
    stylesHash,
    pages: { ...kept.pages, [slug]: capture.url },
    fragments,
  };
  await kitFs.writeFile(kitFile(kitFs, KIT_RECORD_FILE), Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'));
  const assetCount = (await kitFs.listDir(kitFile(kitFs, KIT_ASSETS_FOLDER)))?.length ?? 0;
  return { record, previous, stylesChanged, missed, dropped, written, assetCount };
}

/** Each folder of the kit that is copied, and the drawing folder's part it goes in. The kit writes no deeper folders. */
const COPIED_FOLDERS: readonly (readonly [string, string])[] = [
  [KIT_ASSETS_FOLDER, KIT_FOLDER_FROM_BOARD],
  [KIT_PAGES_FOLDER, KIT_MARKUP_FOLDER],
  [KIT_FRAGMENTS_FOLDER, KIT_MARKUP_FOLDER],
];

/**
 * Copy the project's kit into a task's drawing folder: what a board links into `kit/`, the markup
 * into `kit-markup/`. The two folders are replaced whole, so the copy never keeps a page the kit
 * dropped. `kit.json` stays in the kit.
 */
export async function copyKitInto(kitFs: ArtifactFs, drawings: ArtifactFs, taskFolder: string): Promise<void> {
  const files: { parts: string[]; target: string[] }[] = [{ parts: [KIT_STYLES_FILE], target: [KIT_FOLDER_FROM_BOARD, KIT_STYLES_FILE] }];
  for (const [folder, part] of COPIED_FOLDERS) {
    const entries = await kitFs.listDir(kitFile(kitFs, folder)) ?? [];
    for (const entry of entries) {
      if (!entry.isDirectory) files.push({ parts: [folder, entry.name], target: [part, folder, entry.name] });
    }
  }
  await drawings.removeTree(drawings.join(taskFolder, KIT_FOLDER_FROM_BOARD));
  await drawings.removeTree(drawings.join(taskFolder, KIT_MARKUP_FOLDER));
  await mapInBatches(files, COPY_CONCURRENCY, async ({ parts, target }) => {
    const bytes = await kitFs.readFile(kitFs.join(kitFs.root, ...parts), MAX_ARTIFACT_FILE_BYTES);
    if (bytes) await drawings.writeFile(drawings.join(taskFolder, ...target), bytes);
  });
}

/**
 * The files a save or a picture reads, with the kit's parts no board uses left out. `kit/` holds
 * every file the captured pages loaded, a person's picture among them, and a publish to a page
 * uploads every file of a version. So `kit/` is kept only when a board links its stylesheet, and
 * each of its files only when a board or that stylesheet names it.
 */
export function withoutUnusedKit(files: readonly ArtifactFileInput[]): ArtifactFileInput[] {
  const kitPrefix = `${KIT_FOLDER_FROM_BOARD}/`;
  const inKit = (file: ArtifactFileInput): boolean => file.path.toLowerCase().startsWith(kitPrefix);
  if (!files.some(inKit)) return [...files];
  const textOf = (file: ArtifactFileInput): string => ('bytes' in file ? file.bytes.toString('utf8') : '');
  const boards = files.filter((file) => !inKit(file) && /\.(html?|css)$/i.test(file.path)).map(textOf);
  const stylesPath = `${kitPrefix}${KIT_STYLES_FILE}`;
  const styles = files.find((file) => file.path.toLowerCase() === stylesPath);
  const linked = styles !== undefined && boards.some((text) => text.includes(stylesPath));
  const naming = linked ? [...boards, textOf(styles)] : boards;
  return files.filter((file) => {
    if (!inKit(file)) return true;
    if (file === styles) return linked;
    const name = file.path.slice(file.path.lastIndexOf('/') + 1);
    return naming.some((text) => text.includes(name));
  });
}

function sizeText(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;
}

/** The one line the brief and the notes carry once a project has a kit. */
export function kitLine(record: KitRecord): string {
  return `This project has a design kit, captured from ${record.url} on ${record.capturedAt.slice(0, 10)}. kangentic_artifact_kit copies it into your drawing folder, and takes it again when the app's styles changed.`;
}

/**
 * The kit line for a project's messages to an agent that draws, or null while it has no kit. A
 * host that cannot be reached gives none: the agent still draws, and the next capture answers.
 */
export async function designKitLineFor(projectPath: string | null | undefined): Promise<string | null> {
  if (!projectPath) return null;
  try {
    const record = await readKitRecord(designKitFsFor(artifactPlaceFor(projectPath)));
    return record ? kitLine(record) : null;
  } catch {
    // report-ok: only a host that is not reachable throws here, a refusal the kit tool answers on its own call
    return null;
  }
}

/**
 * The answer to a capture: an index of what is in the drawing folder, never the files themselves.
 * `drawingFolder` is the folder as the agent names it.
 */
export function kitAnswer(result: KitWriteResult, drawingFolder: string): string {
  const { record, previous, stylesChanged, missed, dropped, written, assetCount } = result;
  const lines = [`Captured ${record.url} into the project's design kit and copied it into ${drawingFolder}. Read these by search, never whole:`];
  for (const file of written) lines.push(`  ${file.path} (${sizeText(file.bytes)})`);
  lines.push(`  ${KIT_FOLDER_FROM_BOARD}/${KIT_ASSETS_FOLDER}/ (${assetCount} fonts and pictures the stylesheet loads)`);
  const keptPages = Object.keys(record.pages).filter((slug) => !written.some((file) => file.path.endsWith(`/${KIT_PAGES_FOLDER}/${slug}.html`)));
  const keptFragments = Object.keys(record.fragments).filter((name) => !written.some((file) => file.path.endsWith(`/${KIT_FRAGMENTS_FOLDER}/${name}.html`)));
  if (keptPages.length > 0 || keptFragments.length > 0) {
    lines.push(`Kept from earlier captures with the same styles: ${[...keptPages.map((slug) => `${KIT_PAGES_FOLDER}/${slug}`), ...keptFragments.map((name) => `${KIT_FRAGMENTS_FOLDER}/${name}`)].join(', ')}.`);
  }
  if (stylesChanged && previous) {
    const again = dropped.length > 0 ? ` Take these again where you still need them: ${dropped.map((name) => `${name} (${previous.fragments[name].selector})`).join(', ')}.` : '';
    lines.push(`The app's styles changed since the kit was captured on ${previous.capturedAt.slice(0, 10)}, so its earlier pages and fragments were cleared.${again}`);
  }
  if (missed.length > 0) lines.push(`Matched nothing on this page: ${missed.map((pick) => `${pick.name} (${pick.selector})`).join(', ')}.`);
  lines.push(
    `Link ${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE} from each board, and kangentic-canvas.css for the framing. Paths in the markup count from the drawing folder, so a board in a subfolder adds ../ to them.`,
    'The markup holds the page\'s real data. Draw with sample text that reads like the app\'s own, never names, emails or other data from it.',
  );
  return lines.join('\n');
}
