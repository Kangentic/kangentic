/**
 * A project's design kit (#1488, #1495): the app's stylesheet and markup, captured from a page in
 * the agent's own browser and kept as files an agent searches, so a real drawing is built from the app's
 * own styles and never from styles typed by hand.
 *
 * One kit per BUILD, in `.kangentic/design-kit/builds/<key>/`, so one task capturing another screen or
 * another branch's build never clears what another task draws from. The key of a page Kangentic
 * serves for a task (`design-serve`) is that server's build key, set once when it started: the
 * commit, and a hash of the uncommitted changes when there are any. Every screen of one build
 * therefore merges into one kit. A page Kangentic did not serve is keyed by its origin
 * (`origin-<host>-<port>`), since nothing says which build it came from.
 *
 * Within a key a capture only adds. A sheet whose text the kit already holds is kept once, a new one
 * is appended after the rest, and pages and fragments of other screens stay. So the stylesheet a
 * board links only grows, and a second screen's capture never restyles a board drawn from the first.
 * A rebuild on the same origin appends its changed sheets after the old ones: later rules win, so
 * the newest build's styles apply, and the old rules stay in the file. `kit.json` is the list of
 * what a kit holds, and a copy takes only what it names, so a capture that stopped part way never
 * hands an agent markup the record does not vouch for.
 *
 * The agent reads the copy in its drawing folder (`kit-folders.ts`), which sits inside the folder
 * it runs in, so a search needs no permission another folder would. With no page open, the kit tool
 * copies the saved kit that fits the task best (`chooseKitToCopy`) and says how old it is.
 */

import { createHash } from 'node:crypto';
import { MAX_ARTIFACT_FILE_BYTES } from '../../../shared/artifacts/local-artifacts';
import { gitAt } from '../../git/git-client';
import { mapInBatches, type ArtifactFs } from './artifact-fs';
import {
  KIT_ASSETS_FOLDER, KIT_BUILDS_FOLDER, KIT_FOLDER_FROM_BOARD, KIT_FRAGMENTS_FOLDER, KIT_MARKUP_FOLDER, KIT_PAGES_FOLDER, KIT_RECORD_FILE, KIT_STYLES_FILE,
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

/** A build's folder name: a commit's short sha with an optional changes hash, or an origin. Never a Windows device name. */
const KIT_KEY = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9-]{0,79}$/;

/** The longest page slug, before `.html`. */
const MAX_PAGE_SLUG = 60;
/** The record is small; this only bounds a file someone else wrote. */
const MAX_RECORD_BYTES = 1024 * 1024;
/** Files copied at once: each is a round trip on a host. */
const COPY_CONCURRENCY = 6;
/** Build kits kept: the newest by capture time. An older one is removed on the next capture. */
export const MAX_BUILD_KITS = 6;

/** The files of the single kit #1488 kept at the folder's root, removed on the first capture by build. */
const LEGACY_ROOT_PARTS = [KIT_STYLES_FILE, KIT_RECORD_FILE, KIT_PAGES_FOLDER, KIT_FRAGMENTS_FOLDER, KIT_ASSETS_FOLDER];

interface KitFragmentRecord {
  selector: string;
  /** The page slug it was taken from. */
  page: string;
}

/** The build a kit was captured from, when Kangentic served it. */
export interface KitBuild {
  /** The full commit sha the server's worktree was at when it started. */
  commit: string;
  /** The worktree held uncommitted changes then; the key carries their hash. */
  dirty: boolean;
}

interface KitSheetRecord {
  /** sha256 of the sheet's text. */
  hash: string;
  /** The page it was first seen on. */
  source: string;
}

/** `<key>/kit.json`: where the kit came from and what it holds. */
export interface KitRecord {
  /** The folder it lives in, under `design-kit/`. */
  key: string;
  /** The page the latest capture read. */
  url: string;
  capturedAt: string;
  /** Null for a page Kangentic did not serve, keyed by its origin. */
  build: KitBuild | null;
  /** The sheets `styles.css` holds, in the order they are written there. */
  sheets: KitSheetRecord[];
  /** Each page taken, by slug, with its address. */
  pages: Record<string, string>;
  fragments: Record<string, KitFragmentRecord>;
}

/** Where a capture is filed. */
export interface KitKey {
  key: string;
  build: KitBuild | null;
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

function isSheetRecords(value: unknown): value is KitSheetRecord[] {
  return Array.isArray(value) && value.every((entry) => (
    typeof entry === 'object' && entry !== null
    && typeof (entry as Record<string, unknown>).hash === 'string' && typeof (entry as Record<string, unknown>).source === 'string'
  ));
}

function parseBuild(value: unknown): KitBuild | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || value === undefined) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(candidate.commit) || typeof candidate.dirty !== 'boolean') return undefined;
  return { commit: candidate.commit, dirty: candidate.dirty };
}

/** The record in `bytes`, or null for none or one that is not a kit's, a key that is no file name in the kit included. */
export function parseKitRecord(bytes: Buffer | null): KitRecord | null {
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    // report-ok: a record that does not parse is no kit, and the next capture of that build writes a whole one
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  if (typeof candidate.key !== 'string' || !KIT_KEY.test(candidate.key)) return null;
  // A capture time that is no time is not Kangentic's, and would read as "NaN days ago".
  if (typeof candidate.url !== 'string' || typeof candidate.capturedAt !== 'string' || Number.isNaN(Date.parse(candidate.capturedAt))) return null;
  const build = parseBuild(candidate.build);
  if (build === undefined || !isSheetRecords(candidate.sheets)) return null;
  if (!isStringRecord(candidate.pages) || !isFragmentRecords(candidate.fragments)) return null;
  return {
    key: candidate.key, url: candidate.url, capturedAt: candidate.capturedAt, build,
    sheets: candidate.sheets, pages: candidate.pages, fragments: candidate.fragments,
  };
}

const kitFile = (kitFs: ArtifactFs, key: string, ...parts: string[]): string => kitFs.join(kitFs.root, KIT_BUILDS_FOLDER, key, ...parts);

/** One build's kit record, or null when that build has none yet. */
export async function readKitRecord(kitFs: ArtifactFs, key: string): Promise<KitRecord | null> {
  try {
    const record = parseKitRecord(await kitFs.readFile(kitFile(kitFs, key, KIT_RECORD_FILE), MAX_RECORD_BYTES));
    // A record copied into another build's folder names that build, not this one.
    return record && record.key === key ? record : null;
  } catch {
    // report-ok: a record that cannot be read (too large to be Kangentic's) is treated as none; a capture then writes a whole one, and a host that is gone fails the writes after it
    return null;
  }
}

/** Every build's kit the project holds, newest capture first. */
export async function listKitRecords(kitFs: ArtifactFs): Promise<KitRecord[]> {
  const folders = ((await kitFs.listDir(kitFs.join(kitFs.root, KIT_BUILDS_FOLDER))) ?? []).filter((entry) => entry.isDirectory && KIT_KEY.test(entry.name));
  const records = await mapInBatches(folders, COPY_CONCURRENCY, (entry) => readKitRecord(kitFs, entry.name));
  return records.filter((record): record is KitRecord => record !== null)
    .sort((first, second) => second.capturedAt.localeCompare(first.capturedAt));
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

/** The key of a page Kangentic did not serve: its origin, as a folder name. */
export function originKitKey(url: string): string {
  if (!URL.canParse(url)) return 'origin-page';
  const parsed = new URL(url);
  const port = parsed.port !== '' ? parsed.port : (parsed.protocol === 'https:' ? '443' : '80');
  const host = parsed.hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page';
  return `origin-${host}-${port}`;
}

/**
 * Captures of one project's kits, one at a time: a capture appends to a kit and prunes old ones,
 * so two tasks capturing at once would each see half of the other's. Keyed by the kits' folder,
 * which names the project on the machine its files live on.
 */
const kitQueues = new Map<string, Promise<void>>();

/** Run `work` once every earlier capture of the same project's kits has finished. */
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
  /** The build's record before this capture, or null for its first. */
  previous: KitRecord | null;
  /** Sheets this capture added to the build's stylesheet. */
  addedSheets: number;
  /** Names whose selector matched nothing on this page. */
  missed: KitPick[];
  /** What this capture wrote, as the drawing folder names it. */
  written: KitFileLine[];
  /** Page slugs and fragment names an earlier capture of this build took, and this one did not. */
  keptPages: string[];
  keptFragments: string[];
  assetCount: number;
  /** The single kit #1488 kept at the folder's root was removed. */
  legacyCleared: boolean;
  /** Older builds' kits removed to keep the newest `MAX_BUILD_KITS`. */
  pruned: string[];
}

const writeRecord = (kitFs: ArtifactFs, record: KitRecord): Promise<void> => (
  kitFs.writeFile(kitFile(kitFs, record.key, KIT_RECORD_FILE), Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'))
);

const sheetHash = (sheet: string): string => createHash('sha256').update(sheet, 'utf8').digest('hex');

/** Remove the root-level kit #1488 kept, once. Its pages may be another build's, so it is not kept. */
async function clearLegacyKit(kitFs: ArtifactFs): Promise<boolean> {
  // Asked file by file: an artifact fs never lists its own root.
  const present = async (name: string): Promise<boolean> => {
    const handle = await kitFs.openRead(kitFs.join(kitFs.root, name));
    await handle?.close();
    return handle !== null;
  };
  const legacy = (await present(KIT_RECORD_FILE)) || (await present(KIT_STYLES_FILE))
    || (await kitFs.listDir(kitFs.join(kitFs.root, KIT_PAGES_FOLDER))) !== null;
  if (!legacy) return false;
  // The record first, so a removal that stops part way leaves no record naming a removed file.
  await kitFs.removeTree(kitFs.join(kitFs.root, KIT_RECORD_FILE));
  await Promise.all(LEGACY_ROOT_PARTS.filter((name) => name !== KIT_RECORD_FILE).map((name) => kitFs.removeTree(kitFs.join(kitFs.root, name))));
  return true;
}

/**
 * Remove all but the newest `MAX_BUILD_KITS` build kits, never `keep`, and every build folder with no
 * readable record: a capture that stopped before its record left it, and no kit names its files.
 * Runs under `withKitLock`, so no other capture is between its files and its record.
 */
async function pruneBuildKits(kitFs: ArtifactFs, keep: string): Promise<string[]> {
  const folders = ((await kitFs.listDir(kitFs.join(kitFs.root, KIT_BUILDS_FOLDER))) ?? []).filter((entry) => entry.isDirectory && KIT_KEY.test(entry.name));
  const read = await mapInBatches(folders, COPY_CONCURRENCY, (entry) => readKitRecord(kitFs, entry.name));
  const records = read.filter((record): record is KitRecord => record !== null)
    .sort((first, second) => second.capturedAt.localeCompare(first.capturedAt));
  const unrecorded = folders.filter((entry, index) => read[index] === null && entry.name !== keep).map((entry) => entry.name);
  const stale = [...records.filter((record) => record.key !== keep).slice(MAX_BUILD_KITS - 1).map((record) => record.key), ...unrecorded];
  await Promise.all(stale.map((key) => kitFs.removeTree(kitFile(kitFs, key))));
  return stale;
}

/** Whether `text`, sheets joined by newlines, holds `sheet` as a whole sheet and not inside another one. */
function holdsWholeSheet(text: string, sheet: string): boolean {
  for (let index = text.indexOf(sheet); index !== -1; index = text.indexOf(sheet, index + 1)) {
    const end = index + sheet.length;
    if ((index === 0 || text[index - 1] === '\n') && (end === text.length || text[end] === '\n')) return true;
  }
  return false;
}

interface SheetMerge {
  /** What `kit.json` lists, in the order `styles.css` holds the sheets. */
  sheets: KitSheetRecord[];
  /** Sheets this capture appended. */
  appended: number;
  styles: Buffer;
}

/**
 * The build's stylesheet with this capture's new sheets appended, each once. A record whose
 * stylesheet is gone starts it again from this capture's sheets. A capture that stopped after
 * appending and before its record names a sheet the file already holds whole: the retry records it
 * without writing it twice.
 */
function mergeSheets(previous: KitRecord | null, existingStyles: Buffer | null, captured: readonly string[], source: string): SheetMerge {
  const kept = existingStyles ? [...(previous?.sheets ?? [])] : [];
  const known = new Set(kept.map((sheet) => sheet.hash));
  const existingText = existingStyles?.toString('utf8') ?? '';
  const toWrite: { text: string; record: KitSheetRecord }[] = [];
  for (const sheet of captured) {
    const hash = sheetHash(sheet);
    if (known.has(hash)) continue;
    known.add(hash);
    const record = { hash, source };
    if (existingStyles && holdsWholeSheet(existingText, sheet)) kept.push(record);
    else toWrite.push({ text: sheet, record });
  }
  const appended = toWrite.map((entry) => entry.text).join('\n');
  const styles = existingStyles
    ? (appended === '' ? existingStyles : Buffer.concat([existingStyles, Buffer.from(`${existingStyles.length > 0 ? '\n' : ''}${appended}`, 'utf8')]))
    : Buffer.from(appended, 'utf8');
  return { sheets: [...kept, ...toWrite.map((entry) => entry.record)], appended: toWrite.length, styles };
}

/**
 * Write a capture into its build's kit, adding to what that build already holds. A file past an
 * artifact's limit refuses the capture before anything is written. Never touches another build's kit,
 * except to remove the oldest past `MAX_BUILD_KITS`.
 */
export async function writeDesignKit(kitFs: ArtifactFs, capture: KitCapture, target: KitKey, now: Date = new Date()): Promise<KitWriteResult> {
  if (!KIT_KEY.test(target.key)) throw new Error('A design kit key must be a plain folder name');
  const previous = await readKitRecord(kitFs, target.key);
  const slug = pageSlug(capture.url);
  const page = Buffer.from(capture.kit.page, 'utf8');

  const existingStyles = previous ? (await kitFs.readFile(kitFile(kitFs, target.key, KIT_STYLES_FILE), MAX_ARTIFACT_FILE_BYTES)) : null;
  const { sheets, appended: addedSheets, styles } = mergeSheets(previous, existingStyles, capture.kit.sheets, capture.url);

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
  // After the size check, so a refused capture changes nothing. A build that already has a kit
  // came after the first capture, which cleared the old root kit, so it is not looked for again.
  const legacyCleared = previous ? false : await clearLegacyKit(kitFs);

  const kept = previous ? { pages: previous.pages, fragments: previous.fragments } : { pages: {}, fragments: {} };
  const written: KitFileLine[] = [];
  if (styles !== existingStyles) await kitFs.writeFile(kitFile(kitFs, target.key, KIT_STYLES_FILE), styles);
  written.push({ path: `${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE}`, bytes: styles.length });
  const present = new Set((await kitFs.listDir(kitFile(kitFs, target.key, KIT_ASSETS_FOLDER)))?.map((entry) => entry.name) ?? []);
  // Named by their bytes, so one already in the kit is the same file.
  const assets = [...capture.kit.assets].filter(([name]) => !present.has(name));
  await mapInBatches(assets, COPY_CONCURRENCY, ([name, bytes]) => kitFs.writeFile(kitFile(kitFs, target.key, KIT_ASSETS_FOLDER, name), bytes));
  await kitFs.writeFile(kitFile(kitFs, target.key, KIT_PAGES_FOLDER, `${slug}.html`), page);
  written.push({ path: `${KIT_MARKUP_FOLDER}/${KIT_PAGES_FOLDER}/${slug}.html`, bytes: page.length });
  await mapInBatches(taken, COPY_CONCURRENCY, ({ pick, bytes }) => kitFs.writeFile(kitFile(kitFs, target.key, KIT_FRAGMENTS_FOLDER, `${pick.name}.html`), bytes));

  const fragments: Record<string, KitFragmentRecord> = { ...kept.fragments };
  for (const { pick, bytes } of taken) {
    written.push({ path: `${KIT_MARKUP_FOLDER}/${KIT_FRAGMENTS_FOLDER}/${pick.name}.html`, bytes: bytes.length });
    fragments[pick.name] = { selector: pick.selector, page: slug };
  }
  const takenNames = new Set(taken.map(({ pick }) => pick.name));
  const record: KitRecord = {
    key: target.key,
    url: capture.url,
    capturedAt: now.toISOString(),
    build: target.build,
    sheets,
    pages: { ...kept.pages, [slug]: capture.url },
    fragments,
  };
  await writeRecord(kitFs, record);
  const pruned = await pruneBuildKits(kitFs, target.key);
  return {
    record,
    previous,
    addedSheets,
    missed,
    written,
    keptPages: Object.keys(kept.pages).filter((keptSlug) => keptSlug !== slug),
    keptFragments: Object.keys(kept.fragments).filter((name) => !takenNames.has(name)),
    assetCount: present.size + assets.length,
    legacyCleared,
    pruned,
  };
}

/**
 * Copy one build's kit into a task's drawing folder: what a board links into `kit/`, the markup
 * into `kit-markup/`. Only the pages and fragments `kit.json` names are copied, and `kit-markup/`
 * is replaced whole, so the copy never keeps a page the kit dropped. An asset is named by its
 * bytes, so one already in the drawing folder is not copied again; a folder holding one the kit no
 * longer has is copied again whole. `kit.json` stays in the kit.
 */
export async function copyKitInto(kitFs: ArtifactFs, key: string, drawings: ArtifactFs, taskFolder: string): Promise<void> {
  const record = await readKitRecord(kitFs, key);
  const files: { parts: string[]; target: string[] }[] = [{ parts: [KIT_STYLES_FILE], target: [KIT_FOLDER_FROM_BOARD, KIT_STYLES_FILE] }];
  for (const slug of Object.keys(record?.pages ?? {})) {
    files.push({ parts: [KIT_PAGES_FOLDER, `${slug}.html`], target: [KIT_MARKUP_FOLDER, KIT_PAGES_FOLDER, `${slug}.html`] });
  }
  for (const name of Object.keys(record?.fragments ?? {})) {
    files.push({ parts: [KIT_FRAGMENTS_FOLDER, `${name}.html`], target: [KIT_MARKUP_FOLDER, KIT_FRAGMENTS_FOLDER, `${name}.html`] });
  }
  const fileNames = (entries: Awaited<ReturnType<ArtifactFs['listDir']>>): string[] => (entries ?? []).filter((entry) => !entry.isDirectory).map((entry) => entry.name);
  const kitAssets = fileNames(await kitFs.listDir(kitFile(kitFs, key, KIT_ASSETS_FOLDER)));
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
    const bytes = await kitFs.readFile(kitFile(kitFs, key, ...parts), MAX_ARTIFACT_FILE_BYTES);
    if (bytes) await drawings.writeFile(drawings.join(taskFolder, ...target), bytes);
  });
}

/** Whether `commit` is the checkout's HEAD or an ancestor of it. A git that cannot answer says no. */
export async function isAncestorOfHead(checkout: string, commit: string): Promise<boolean> {
  try {
    // The merge base of an ancestor and HEAD is the ancestor itself.
    const base = (await gitAt(checkout).raw(['merge-base', commit, 'HEAD'])).trim();
    return base !== '' && base.startsWith(commit);
  } catch {
    // report-ok: an unknown commit, no common history or a checkout git cannot read all mean the kit is not from this branch, which the answer says
    return false;
  }
}

/** The kit a call with no page copies, and whether it is from this task's branch. */
export interface KitChoice {
  record: KitRecord;
  /** True when the kit is the build Kangentic serves for this task, or one of its branch's commits. */
  onBranch: boolean;
}

/**
 * The saved kit that fits a task best: the build Kangentic serves for it now, else the newest
 * kit of a commit on its branch, else the newest of any build, then of any origin, said to be off
 * its branch. Null when the project has no kit. The branch checks run together, since a project
 * holds at most `MAX_BUILD_KITS` builds.
 */
export async function chooseKitToCopy(
  records: readonly KitRecord[],
  servedKey: string | null,
  onBranch: (commit: string) => Promise<boolean>,
): Promise<KitChoice | null> {
  const served = servedKey === null ? undefined : records.find((record) => record.key === servedKey);
  if (served) return { record: served, onBranch: true };
  const branchAnswers = await Promise.all(records.map((record) => (record.build ? onBranch(record.build.commit) : Promise.resolve(false))));
  const newestOnBranch = records.find((_record, index) => branchAnswers[index]);
  if (newestOnBranch) return { record: newestOnBranch, onBranch: true };
  const anyBuild = records.find((record) => record.build !== null) ?? records[0];
  return anyBuild ? { record: anyBuild, onBranch: false } : null;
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

/** `2026-12-17 13:05 UTC`, as an agent reads a capture's time. */
function clockText(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** How long ago, in the largest whole unit: "4 minutes ago", "2 hours ago", "3 days ago". */
export function ageText(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return 'at a time Kangentic cannot read';
  const minutes = Math.max(0, Math.floor((now.getTime() - at) / 60_000));
  const count = (value: number, unit: string): string => `${value} ${unit}${value === 1 ? '' : 's'} ago`;
  if (minutes < 1) return 'just now';
  if (minutes < 60) return count(minutes, 'minute');
  if (minutes < 60 * 24) return count(Math.floor(minutes / 60), 'hour');
  return count(Math.floor(minutes / (60 * 24)), 'day');
}

/** "a build of 7d41e09", "a build of 7d41e09 with uncommitted changes", or null for a page Kangentic did not serve. */
function buildText(build: KitBuild | null): string | null {
  if (!build) return null;
  return `a build of ${build.commit.slice(0, 7)}${build.dirty ? ' with uncommitted changes' : ''}`;
}

/** The one line the brief and the notes carry once a project has a kit. */
function kitLine(record: KitRecord): string {
  const build = buildText(record.build);
  return `This project has a design kit, captured from ${record.url} on ${record.capturedAt.slice(0, 10)} at ${record.capturedAt.slice(11, 16)} UTC${build ? `, ${build}` : ''}. `
    + 'kangentic_artifact_kit copies it into your drawing folder with or without a page open, and says how old it is. '
    + 'Capture again only when the screen you draw changed since then.';
}

/**
 * The kit line for a project's messages to an agent that draws, or null while it has no kit. Names
 * the newest kit. A host that cannot be reached gives none: the agent still draws, and the next
 * capture answers.
 */
export async function designKitLineFor(projectPath: string | null | undefined): Promise<string | null> {
  if (!projectPath) return null;
  try {
    const [newest] = await listKitRecords(designKitFsFor(artifactPlaceFor(projectPath)));
    return newest ? kitLine(newest) : null;
  } catch {
    // report-ok: only a host that is not reachable throws here, a refusal the kit tool answers on its own call
    return null;
  }
}

/** Where the page a capture read came from, as the kit answer says it. */
export type KitSource =
  | { kind: 'served'; startedAt: string }
  | { kind: 'other-task' }
  | { kind: 'origin' };

const READ_BY_SEARCH = 'Read these by search, never whole:';

function drawingLines(): string[] {
  return [
    `Link ${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE} from each board, and kangentic-canvas.css for the framing. Paths in the markup count from the drawing folder, so a board in a subfolder adds ../ to them.`,
    'The markup holds the page\'s real data. Draw with sample text that reads like the app\'s own, never names, emails or other data from it.',
  ];
}

/**
 * The answer to a capture: an index of what is in the drawing folder, never the files
 * themselves. `drawingFolder` is the folder as the agent names it.
 */
export function kitAnswer(result: KitWriteResult, drawingFolder: string, source: KitSource, now: Date = new Date()): string {
  const { record, missed, written, keptPages, keptFragments, assetCount, legacyCleared } = result;
  const build = buildText(record.build);
  const screens = Object.keys(record.pages).length;
  let head: string;
  if (source.kind === 'served') {
    head = `Captured ${record.url}, which Kangentic serves from this task's worktree (started ${ageText(source.startedAt, now)}), ${build ?? 'a build'} (this task's branch), into that build's kit and copied it into ${drawingFolder}.`;
  } else if (source.kind === 'other-task') {
    head = `Captured ${record.url}, ${build ?? 'a build'} that Kangentic serves for another task, not this task's branch. The capture filed under that build and never touched this task's kit, and was copied into ${drawingFolder}.`;
  } else {
    head = `Captured ${record.url} into the kit for its origin and copied it into ${drawingFolder}. Kangentic did not serve this page, so it cannot tell which build it came from. Name a serve command in kangentic.json and Kangentic serves this task's worktree for its Design agent.`;
  }
  const lines = [head, READ_BY_SEARCH];
  for (const file of written) {
    const merged = file.path === `${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE}` && screens > 1
      ? `, merged from ${screens} screens of this ${record.build ? 'build' : 'origin'}` : '';
    lines.push(`  ${file.path} (${sizeText(file.bytes)}${merged})`);
  }
  lines.push(`  ${KIT_FOLDER_FROM_BOARD}/${KIT_ASSETS_FOLDER}/ (${assetCount} fonts and pictures the stylesheet loads)`);
  if (keptPages.length > 0 || keptFragments.length > 0) {
    const kept = [...keptPages.map((slug) => `${KIT_PAGES_FOLDER}/${slug}.html`), ...keptFragments.map((name) => `${KIT_FRAGMENTS_FOLDER}/${name}.html`)];
    lines.push(`Kept from earlier captures of this ${record.build ? 'build' : 'origin'}: ${kept.join(', ')}.`);
  }
  if (legacyCleared) lines.push('The project\'s older single kit was removed: kits are now kept per build, so capture each screen you draw again.');
  if (missed.length > 0) lines.push(`Matched nothing on this page: ${missed.map((pick) => `${pick.name} (${pick.selector})`).join(', ')}.`);
  lines.push(...drawingLines());
  return lines.join('\n');
}

/** The files a copy of `record` put in the drawing folder, as the answer lists them. */
function copiedLines(record: KitRecord, stylesBytes: number | null): string[] {
  const lines = [`  ${KIT_FOLDER_FROM_BOARD}/${KIT_STYLES_FILE}${stylesBytes === null ? '' : ` (${sizeText(stylesBytes)})`}`];
  for (const slug of Object.keys(record.pages)) lines.push(`  ${KIT_MARKUP_FOLDER}/${KIT_PAGES_FOLDER}/${slug}.html`);
  for (const name of Object.keys(record.fragments)) lines.push(`  ${KIT_MARKUP_FOLDER}/${KIT_FRAGMENTS_FOLDER}/${name}.html`);
  lines.push(`  ${KIT_FOLDER_FROM_BOARD}/${KIT_ASSETS_FOLDER}/`);
  return lines;
}

/** The answer to a call with no page open: the saved kit copied as it is, and how old it is. */
export function copiedKitAnswer(choice: KitChoice, drawingFolder: string, stylesBytes: number | null, now: Date = new Date()): string {
  const { record, onBranch } = choice;
  const build = buildText(record.build);
  const lines = [
    `No page is open in your browser, so nothing was captured. Copied the project's saved kit as it is into ${drawingFolder}. ${READ_BY_SEARCH}`,
    ...copiedLines(record, stylesBytes),
    `It was captured ${ageText(record.capturedAt, now)} (${clockText(record.capturedAt)}) from ${record.url}${build ? `, ${build}` : ''}. If the screen you draw changed since then, open it in your browser (kangentic_browser_open_pane) and call this again.`,
  ];
  if (!onBranch) {
    lines.push('It is not from this task\'s branch, so its styles may not match what this task changed. Open this task\'s page in your browser (kangentic_browser_open_pane) and call this again to capture its own build.');
  }
  lines.push(...drawingLines());
  return lines.join('\n');
}

/** The size of a build's stylesheet, or null when it cannot be read. */
export async function kitStylesBytes(kitFs: ArtifactFs, key: string): Promise<number | null> {
  try {
    return (await kitFs.readFile(kitFile(kitFs, key, KIT_STYLES_FILE), MAX_ARTIFACT_FILE_BYTES))?.length ?? null;
  } catch {
    // report-ok: the size is only a hint in the answer, and the copy that just ran read the same file
    return null;
  }
}
