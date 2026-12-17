/**
 * A project's design kit (#1488): the app's stylesheet and markup, captured from a page in the
 * Browser pane and kept as files an agent searches, so a real drawing is built from the app's own
 * styles and never from styles typed by hand.
 *
 * One kit per project, in `.kangentic/design-kit/`, so a later canvas starts from the kit an
 * earlier one made. Each capture checks the stylesheet's hash. The same hash keeps every page and
 * fragment already taken and adds the new ones. A changed hash means the app's styles moved on, so
 * the old pages and fragments are cleared: no drawing is built from markup older than its
 * stylesheet. `kit.json` is the list of what the kit holds, and a copy takes only what it names, so
 * a capture that stopped part way never hands an agent markup the record does not vouch for.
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
import { LocalArtifactRefusal, type ArtifactFileInput } from './local-artifact-store';
import type { PageKit } from './page-serializer';

/** A name Windows gives a device, so `con.html` is no file there whatever its extension. */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** A fragment's name: what its file is called. Never a Windows device name. */
export const FRAGMENT_NAME = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9-]{0,47}$/;

/** A page slug or fragment name as `kit.json` may hold it: a file name in the kit and nothing more. */
const KIT_FILE_STEM = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The longest page slug, before `.html`. */
const MAX_PAGE_SLUG = 60;
/** The record is small; this only bounds a file someone else wrote. */
const MAX_RECORD_BYTES = 1024 * 1024;
/** Files copied at once: each is a round trip on a host. */
const COPY_CONCURRENCY = 6;

interface KitFragmentRecord {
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

const hasStemKeys = (value: object): boolean => Object.keys(value).every((key) => KIT_FILE_STEM.test(key));

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && hasStemKeys(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function isFragmentRecords(value: unknown): value is Record<string, KitFragmentRecord> {
  return typeof value === 'object' && value !== null && hasStemKeys(value) && Object.values(value).every((entry) => (
    typeof entry === 'object' && entry !== null
    && typeof (entry as Record<string, unknown>).selector === 'string' && typeof (entry as Record<string, unknown>).page === 'string'
  ));
}

/** The record in `bytes`, or null for none or one that is not a kit's, a key that is no file name in the kit included. */
export function parseKitRecord(bytes: Buffer | null): KitRecord | null {
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    // report-ok: a record that does not parse is no kit, and the next capture clears the folders and writes a whole one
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
    // report-ok: a record that cannot be read (too large to be Kangentic's) is treated as none; a capture then clears the folders and writes a whole one, and a host that is gone fails the writes after it
    return null;
  }
}

/**
 * A page's file name from its address: its path, and a hash route an app draws its screens by
 * (`#/settings`), as lowercase words joined by dashes. The root is `index`, and a Windows device
 * name gets `-page` after it.
 */
export function pageSlug(url: string): string {
  if (!URL.canParse(url)) return 'index';
  const parsed = new URL(url);
  const route = parsed.hash.startsWith('#/') ? parsed.hash.slice(1) : '';
  const stem = `${parsed.pathname}${route}`.toLowerCase().replace(/\.html?$/, '').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, MAX_PAGE_SLUG).replace(/-+$/, '');
  if (stem === '') return 'index';
  return WINDOWS_DEVICE_NAME.test(stem) ? `${stem}-page` : stem;
}

/**
 * Captures of one project's kit, one at a time: a capture clears and rewrites the folders a copy
 * reads, so two tasks capturing at once would each see half of the other's. Keyed by the kit's
 * folder, which names the project on the machine its files live on.
 */
const kitQueues = new Map<string, Promise<void>>();

/** Run `work` once every earlier capture of the same kit has finished. */
export async function withKitLock<Result>(kitFs: ArtifactFs, work: () => Promise<Result>): Promise<Result> {
  const key = kitFs.root;
  const running = (kitQueues.get(key) ?? Promise.resolve()).then(work);
  // The caller awaits `running` below and gets its failure; the queue only waits for it to end.
  const settled = running.then(() => undefined, () => undefined); // report-ok: the caller awaits `running` and gets its failure
  kitQueues.set(key, settled);
  try {
    return await running;
  } finally {
    if (kitQueues.get(key) === settled) kitQueues.delete(key);
  }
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
interface KitFileLine {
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
  /** Page slugs and fragment names an earlier capture with the same styles took, and this one did not. */
  keptPages: string[];
  keptFragments: string[];
  assetCount: number;
}

const kitFile = (kitFs: ArtifactFs, ...parts: string[]): string => kitFs.join(kitFs.root, ...parts);

const writeRecord = (kitFs: ArtifactFs, record: KitRecord): Promise<void> => (
  kitFs.writeFile(kitFile(kitFs, KIT_RECORD_FILE), Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'))
);

/** Write a capture into the project's kit. A file past an artifact's limit refuses the capture before anything is written. */
export async function writeDesignKit(kitFs: ArtifactFs, capture: KitCapture, now: Date = new Date()): Promise<KitWriteResult> {
  const previous = await readKitRecord(kitFs);
  const styles = Buffer.from(capture.kit.styles, 'utf8');
  const stylesHash = createHash('sha256').update(styles).digest('hex');
  const slug = pageSlug(capture.url);
  const page = Buffer.from(capture.kit.page, 'utf8');
  const missed: KitPick[] = [];
  const taken: { pick: KitPick; bytes: Buffer }[] = [];
  for (const [index, pick] of capture.picks.entries()) {
    const markup = capture.kit.fragments[index] ?? null;
    if (markup === null) {
      missed.push(pick);
      continue;
    }
    const header = `<!-- ${pick.name}: ${pick.selector.replace(/--/g, '- -')} on ${capture.url.replace(/--/g, '- -')} -->\n`;
    taken.push({ pick, bytes: Buffer.from(`${header}${markup}\n`, 'utf8') });
  }
  const oversized = [
    { what: 'stylesheet', bytes: styles },
    { what: 'page', bytes: page },
    ...taken.map(({ pick, bytes }) => ({ what: `fragment "${pick.name}"`, bytes })),
  ].find(({ bytes }) => bytes.length > MAX_ARTIFACT_FILE_BYTES);
  if (oversized) {
    throw new LocalArtifactRefusal(`The captured ${oversized.what} is larger than ${Math.round(MAX_ARTIFACT_FILE_BYTES / (1024 * 1024))} MB, so the design kit was not changed. Name a smaller part of the page.`);
  }

  const stylesChanged = previous !== null && previous.stylesHash !== stylesHash;
  // With no record (the first capture, or one that does not parse) nothing says what the folders
  // match, so they are cleared as for a styles change.
  if (previous === null || stylesChanged) {
    // The record is emptied first, so a capture that stops part way leaves none naming a cleared file.
    if (previous !== null) await writeRecord(kitFs, { ...previous, pages: {}, fragments: {} });
    await Promise.all([KIT_PAGES_FOLDER, KIT_FRAGMENTS_FOLDER, KIT_ASSETS_FOLDER].map((folder) => kitFs.removeTree(kitFile(kitFs, folder))));
  }
  const kept = previous === null || stylesChanged ? { pages: {}, fragments: {} } : { pages: previous.pages, fragments: previous.fragments };
  const written: KitFileLine[] = [];

  await kitFs.writeFile(kitFile(kitFs, KIT_STYLES_FILE), styles);
  written.push({ path: `${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE}`, bytes: styles.length });
  const present = new Set((await kitFs.listDir(kitFile(kitFs, KIT_ASSETS_FOLDER)))?.map((entry) => entry.name) ?? []);
  // Named by their bytes, so one already in the kit is the same file.
  const assets = [...capture.kit.assets].filter(([name]) => !present.has(name));
  await mapInBatches(assets, COPY_CONCURRENCY, ([name, bytes]) => kitFs.writeFile(kitFile(kitFs, KIT_ASSETS_FOLDER, name), bytes));
  await kitFs.writeFile(kitFile(kitFs, KIT_PAGES_FOLDER, `${slug}.html`), page);
  written.push({ path: `${KIT_MARKUP_FOLDER}/${KIT_PAGES_FOLDER}/${slug}.html`, bytes: page.length });
  await mapInBatches(taken, COPY_CONCURRENCY, ({ pick, bytes }) => kitFs.writeFile(kitFile(kitFs, KIT_FRAGMENTS_FOLDER, `${pick.name}.html`), bytes));

  const fragments: Record<string, KitFragmentRecord> = { ...kept.fragments };
  for (const { pick, bytes } of taken) {
    written.push({ path: `${KIT_MARKUP_FOLDER}/${KIT_FRAGMENTS_FOLDER}/${pick.name}.html`, bytes: bytes.length });
    fragments[pick.name] = { selector: pick.selector, page: slug };
  }
  const takenNames = new Set(taken.map(({ pick }) => pick.name));
  const dropped = stylesChanged && previous ? Object.keys(previous.fragments).filter((name) => !takenNames.has(name)) : [];
  const record: KitRecord = {
    url: capture.url,
    capturedAt: now.toISOString(),
    stylesHash,
    pages: { ...kept.pages, [slug]: capture.url },
    fragments,
  };
  await writeRecord(kitFs, record);
  return {
    record,
    previous,
    stylesChanged,
    missed,
    dropped,
    written,
    keptPages: Object.keys(kept.pages).filter((keptSlug) => keptSlug !== slug),
    keptFragments: Object.keys(kept.fragments).filter((name) => !takenNames.has(name)),
    assetCount: present.size + assets.length,
  };
}

/**
 * Copy the project's kit into a task's drawing folder: what a board links into `kit/`, the markup
 * into `kit-markup/`. Only the pages and fragments `kit.json` names are copied, and `kit-markup/`
 * is replaced whole, so the copy never keeps a page the kit dropped. An asset is named by its
 * bytes, so one already in the drawing folder is not copied again; a folder holding one the kit no
 * longer has is copied again whole. `kit.json` stays in the kit.
 */
export async function copyKitInto(kitFs: ArtifactFs, drawings: ArtifactFs, taskFolder: string): Promise<void> {
  const record = await readKitRecord(kitFs);
  const files: { parts: string[]; target: string[] }[] = [{ parts: [KIT_STYLES_FILE], target: [KIT_FOLDER_FROM_BOARD, KIT_STYLES_FILE] }];
  for (const slug of Object.keys(record?.pages ?? {})) {
    files.push({ parts: [KIT_PAGES_FOLDER, `${slug}.html`], target: [KIT_MARKUP_FOLDER, KIT_PAGES_FOLDER, `${slug}.html`] });
  }
  for (const name of Object.keys(record?.fragments ?? {})) {
    files.push({ parts: [KIT_FRAGMENTS_FOLDER, `${name}.html`], target: [KIT_MARKUP_FOLDER, KIT_FRAGMENTS_FOLDER, `${name}.html`] });
  }
  const fileNames = (entries: Awaited<ReturnType<ArtifactFs['listDir']>>): string[] => (entries ?? []).filter((entry) => !entry.isDirectory).map((entry) => entry.name);
  const kitAssets = fileNames(await kitFs.listDir(kitFile(kitFs, KIT_ASSETS_FOLDER)));
  const assetsCopy = drawings.join(taskFolder, KIT_FOLDER_FROM_BOARD, KIT_ASSETS_FOLDER);
  const copied = fileNames(await drawings.listDir(assetsCopy));
  const inKit = new Set(kitAssets);
  const stale = copied.some((name) => !inKit.has(name));
  if (stale) await drawings.removeTree(assetsCopy);
  const alreadyCopied = new Set(stale ? [] : copied);
  for (const name of kitAssets) {
    if (!alreadyCopied.has(name)) files.push({ parts: [KIT_ASSETS_FOLDER, name], target: [KIT_FOLDER_FROM_BOARD, KIT_ASSETS_FOLDER, name] });
  }
  await drawings.removeTree(drawings.join(taskFolder, KIT_MARKUP_FOLDER));
  await mapInBatches(files, COPY_CONCURRENCY, async ({ parts, target }) => {
    const bytes = await kitFs.readFile(kitFs.join(kitFs.root, ...parts), MAX_ARTIFACT_FILE_BYTES);
    if (bytes) await drawings.writeFile(drawings.join(taskFolder, ...target), bytes);
  });
}

const escapedForPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The files a save or a picture reads, with the kit's parts no board uses left out. `kit/` holds
 * every file the captured pages loaded, a person's picture among them, and a publish to a page
 * uploads every file of a version. So `kit/` is kept only when a board links its stylesheet, and
 * each of its files only when a board or that stylesheet names it. The texts are read once, for
 * every kit file's name at the same time.
 */
export function withoutUnusedKit(files: readonly ArtifactFileInput[]): ArtifactFileInput[] {
  const kitPrefix = `${KIT_FOLDER_FROM_BOARD}/`;
  const inKit = (file: ArtifactFileInput): boolean => file.path.toLowerCase().startsWith(kitPrefix);
  if (!files.some(inKit)) return [...files];
  const textOf = (file: ArtifactFileInput): string => ('bytes' in file ? file.bytes.toString('utf8') : '');
  const nameOf = (file: ArtifactFileInput): string => file.path.slice(file.path.lastIndexOf('/') + 1);
  const boards = files.filter((file) => !inKit(file) && /\.(html?|css)$/i.test(file.path)).map(textOf);
  const stylesPath = `${kitPrefix}${KIT_STYLES_FILE}`;
  const styles = files.find((file) => file.path.toLowerCase() === stylesPath);
  const linked = styles !== undefined && boards.some((text) => text.includes(stylesPath));
  const naming = linked ? [...boards, textOf(styles)] : boards;
  // Longest first, so a name inside a longer one is not taken for it.
  const names = [...new Set(files.filter((file) => inKit(file) && file !== styles).map(nameOf))].sort((first, second) => second.length - first.length);
  const named = new Set<string>();
  if (names.length > 0) {
    const anyName = new RegExp(names.map(escapedForPattern).join('|'), 'g');
    for (const text of naming) for (const match of text.matchAll(anyName)) named.add(match[0]);
  }
  return files.filter((file) => {
    if (!inKit(file)) return true;
    if (file === styles) return linked;
    return named.has(nameOf(file));
  });
}

function sizeText(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;
}

/** The one line the brief and the notes carry once a project has a kit. */
function kitLine(record: KitRecord): string {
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
  const { record, previous, stylesChanged, missed, dropped, written, keptPages, keptFragments, assetCount } = result;
  const lines = [`Captured ${record.url} into the project's design kit and copied it into ${drawingFolder}. Read these by search, never whole:`];
  for (const file of written) lines.push(`  ${file.path} (${sizeText(file.bytes)})`);
  lines.push(`  ${KIT_FOLDER_FROM_BOARD}/${KIT_ASSETS_FOLDER}/ (${assetCount} fonts and pictures the stylesheet loads)`);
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
