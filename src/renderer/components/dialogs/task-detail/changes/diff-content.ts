import type { GitFileContentInput, GitFileContentResult, GitImageSide } from '../../../../../shared/types';
import { imageKindForPath, imageMimeTypeForPath } from '../../../../../shared/git/image-preview';
import { CHANGES_FILE_SEED_MAX_CHARS, isChangesFileSeedFor, type PopOutChangesFileSeed } from '../../../../../shared/pop-out/pop-out';
import { readAsDataUrl } from '../../../../lib/read-as-data-url';

/**
 * What the Changes panel fetches for one selected file, shared by its two
 * hosts (the in-app ChangesPanel and the per-file pop-out) so both decide the
 * same way which reads a file needs and prepare images the same way.
 */

/**
 * One side of an image, prepared for display. Everything a render needs is
 * worked out here, in the async fetch path, so the image view itself holds no
 * effect-driven state: a data URL (no object URL to revoke), and the natural
 * size from a real decode, which also catches bytes the browser cannot read.
 */
export type DiffImageSide =
  | { kind: 'image'; size: number; dataUrl: string; width: number; height: number }
  | { kind: 'too-large'; size: number }
  | { kind: 'lfs-pointer'; size: number }
  | { kind: 'undecodable'; size: number }
  | { kind: 'unreadable' };

/** A side that decoded, so it can be drawn and compared pixel by pixel. */
export type DecodedImageSide = Extract<DiffImageSide, { kind: 'image' }>;

/** Main's name for each side's bytes. A side main could not read has none. */
export interface DiffImageFingerprints {
  original?: string;
  modified?: string;
}

/** Both sides of a changed image. A side is null when the file's status has none. */
export interface DiffImageContent {
  original: DiffImageSide | null;
  modified: DiffImageSide | null;
  /**
   * Sent back on the next fetch of the same file, so main can answer that a
   * side has not changed. Kept off the sides themselves: bytes main resends
   * unchanged (a working-tree read inside the racy window) then keep the side
   * object they already had, and the pixel diff's cache, keyed on side
   * identity, still hits.
   */
  fingerprints: DiffImageFingerprints;
}

export interface DiffContent {
  text: GitFileContentResult;
  /** Set for raster images and SVG, null for every other file. */
  image: DiffImageContent | null;
}

/**
 * What a diff is read against, with no file named: the paths, the base branch
 * and the selection (a commit, a range, or a live scope). One value per panel,
 * so a file's diff and the images its markdown preview loads are always read
 * at the same revision.
 */
export type DiffContentScope = Omit<GitFileContentInput, 'filePath' | 'status' | 'oldPath'>;

/** A string naming a scope, for keying anything read under it. */
export function diffScopeKey(scope: DiffContentScope): string {
  return JSON.stringify([
    scope.worktreePath ?? null,
    scope.projectPath,
    scope.baseBranch,
    scope.commitOid ?? null,
    scope.range ? [scope.range.base, scope.range.head] : null,
    scope.scope ?? null,
  ]);
}

/**
 * Read one image a markdown file names, for the document preview: a data URL,
 * or null when it cannot be shown (missing, too large, an LFS pointer, not an
 * image). `side` is the side of the diff the preview shows, `modified` for
 * every status but a deletion. The image need not be in the panel's file
 * list, so its status is chosen to read only that side: `A` reads the modified
 * side alone, `D` the original alone, at the same per-scope revision the
 * markdown file's own side comes from.
 */
export async function fetchDocumentImage(scope: DiffContentScope, filePath: string, side: 'original' | 'modified'): Promise<string | null> {
  const mimeType = imageMimeTypeForPath(filePath);
  if (mimeType === null) return null;
  const result = await window.electronAPI.git.fileImage({ ...scope, filePath, status: side === 'original' ? 'D' : 'A' });
  const read = side === 'original' ? result.original : result.modified;
  if (read === null || read.kind !== 'bytes') return null;
  return readAsDataUrl(new Blob([arrayBufferBacked(read.bytes)], { type: mimeType }));
}

/**
 * What the panel hands a file window it opens for content it already shows
 * (`popOut.open`'s seed), or undefined when the content does not travel: an
 * image, whose prepared sides are large and would skip the fingerprint
 * exchange, and text past the seed's size limit. The window then reads as it
 * does with no seed.
 */
export function changesFileSeedFrom(filePath: string, content: DiffContent): PopOutChangesFileSeed | undefined {
  if (content.image !== null) return undefined;
  const { original, modified, language } = content.text;
  if (original.length + modified.length > CHANGES_FILE_SEED_MAX_CHARS) return undefined;
  return { filePath, original, modified, language };
}

/** The content a file window starts on, from the seed its open carried, or null when there is none for this file. */
export function diffContentFromSeed(seed: unknown, filePath: string): DiffContent | null {
  if (!isChangesFileSeedFor(seed, filePath)) return null;
  return { text: { original: seed.original, modified: seed.modified, language: seed.language }, image: null };
}

export const EMPTY_DIFF_TEXT: GitFileContentResult = { original: '', modified: '', language: 'plaintext' };

export const EMPTY_DIFF_CONTENT: DiffContent = { text: EMPTY_DIFF_TEXT, image: null };

/**
 * Prepared image payloads the in-app panel keeps cached across file switches.
 * Past this, the least recently viewed image entries are dropped: a branch of
 * regenerated screenshots would otherwise keep every one resident.
 */
const IMAGE_CACHE_BUDGET_BYTES = 64 * 1024 * 1024;

/**
 * Fetch what the diff pane shows for one file. A raster image reads bytes only
 * (it has no text form). A binary file that is not an image needs neither
 * read, since its pane shows the binary placeholder. Everything else reads
 * text, and an SVG also reads its bytes for the image view, including an SVG
 * `.gitattributes` marks binary (its markup is still a valid image). Reading
 * the bytes rather than reusing the text keeps a failed read apart from an
 * empty file, and reports the file's real byte size.
 *
 * `previous` is content already fetched for this same file and scope. Its
 * image fingerprints go to main, and a side main answers `unchanged`, or
 * resends byte for byte, is that same side object, so a refresh that changed
 * nothing neither re-decodes an image nor misses the pixel diff's cache.
 */
export async function fetchDiffContent(
  input: GitFileContentInput,
  binary: boolean,
  previous: DiffContent | null = null,
): Promise<DiffContent> {
  const imageKind = imageKindForPath(input.filePath);
  if (binary && imageKind === null) return EMPTY_DIFF_CONTENT;

  const previousImage = previous?.image ?? null;
  if (imageKind === 'raster') return { text: EMPTY_DIFF_TEXT, image: await fetchImageSides(input, previousImage) };
  if (imageKind === 'svg') {
    // The image half settles on its own: an SVG is first of all a text diff,
    // and a failed image read must not take the text down with it. A null
    // image then shows as a failed read in the preview alone.
    const [text, image] = await Promise.all([
      window.electronAPI.git.fileContent(input),
      // report-ok: main's IPC wrap reports a handler's rejection, and the SVG preview alone
      // shows a failed read while its text diff stays.
      fetchImageSides(input, previousImage).catch(() => null),
    ]);
    return { text, image };
  }
  return { text: await window.electronAPI.git.fileContent(input), image: null };
}

async function fetchImageSides(input: GitFileContentInput, previous: DiffImageContent | null): Promise<DiffImageContent> {
  const known = previous?.fingerprints ?? {};
  const result = await window.electronAPI.git.fileImage({
    ...input,
    knownFingerprints: { original: known.original, modified: known.modified },
  });
  const mimeType = imageMimeTypeForPath(input.filePath) ?? 'application/octet-stream';
  const [original, modified] = await Promise.all([
    prepareImageSide(result.original, previous?.original ?? null, known.original, mimeType),
    prepareImageSide(result.modified, previous?.modified ?? null, known.modified, mimeType),
  ]);
  return {
    original: original.side,
    modified: modified.side,
    fingerprints: { original: original.fingerprint, modified: modified.fingerprint },
  };
}

interface PreparedSide {
  side: DiffImageSide | null;
  fingerprint?: string;
}

async function prepareImageSide(
  side: GitImageSide | null,
  previous: DiffImageSide | null,
  previousFingerprint: string | undefined,
  mimeType: string,
): Promise<PreparedSide> {
  if (side === null) return { side: null };
  if (side.kind === 'unreadable') return { side: { kind: 'unreadable' } };
  if (side.kind === 'unchanged') {
    // Main matched the fingerprint this fetch sent, which came from `previous`.
    // A mismatch here would mean main answered for a side this caller never
    // held; showing nothing is safer than showing the wrong image.
    if (previous !== null && previous.kind !== 'unreadable' && previousFingerprint === side.fingerprint) {
      return { side: previous, fingerprint: side.fingerprint };
    }
    return { side: { kind: 'unreadable' } };
  }
  if (side.kind !== 'bytes') return { side: { kind: side.kind, size: side.size }, fingerprint: side.fingerprint };
  const dataUrl = await readAsDataUrl(new Blob([arrayBufferBacked(side.bytes)], { type: mimeType }));
  // The same bytes again (main resends a working-tree side read inside its
  // racy window): keep the side already held rather than decode a copy.
  if (previous !== null && previous.kind === 'image' && previous.dataUrl === dataUrl) {
    return { side: previous, fingerprint: side.fingerprint };
  }
  return { side: await decodeSide(dataUrl, side.size), fingerprint: side.fingerprint };
}

/**
 * Load an image from a data URL. Waits for the `load` event rather than
 * `HTMLImageElement.decode()`: Chromium never settles `decode()` while the
 * document is hidden (a minimized window, a covered pop-out), which left a
 * file selected or refreshed there on a spinner, while `load` and `error`
 * fire either way. A byte stream that is not an image fires `error`.
 */
export function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Not image data'));
    image.src = dataUrl;
  });
}

/** Load once up front: the result carries the natural size, and a failure means the bytes are not an image. */
async function decodeSide(dataUrl: string, size: number): Promise<DiffImageSide> {
  let image: HTMLImageElement;
  try {
    image = await loadImage(dataUrl);
  } catch {
    // report-ok: the file's bytes are not an image, and the pane says the side cannot be decoded.
    return { kind: 'undecodable', size };
  }
  if (image.naturalWidth === 0 || image.naturalHeight === 0) return { kind: 'undecodable', size };
  return { kind: 'image', size, dataUrl, width: image.naturalWidth, height: image.naturalHeight };
}

/** IPC's structured clone always hands the renderer an ArrayBuffer-backed view; copy only if it did not. */
function arrayBufferBacked(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return new Uint8Array(bytes);
}

function imageSideEqual(first: DiffImageSide | null, second: DiffImageSide | null): boolean {
  if (first === null || second === null) return first === second;
  if (first.kind === 'unreadable' || second.kind === 'unreadable') return first.kind === second.kind;
  if (first.kind === 'image' || second.kind === 'image') {
    return first.kind === 'image' && second.kind === 'image'
      && first.size === second.size && first.dataUrl === second.dataUrl;
  }
  return first.kind === second.kind && first.size === second.size;
}

/**
 * Whether a background refresh produced anything the pane would draw
 * differently. Text compares as strings and images compare by their data URL,
 * which encodes every byte, so a regenerated PNG of the same size still counts
 * as changed. A side main answered `unchanged` is the previous side itself,
 * whose data URL is the same string, so that comparison is immediate.
 * Fingerprints are not compared: they name the bytes, they are not drawn.
 */
export function diffContentEqual(first: DiffContent, second: DiffContent): boolean {
  if (first.text.original !== second.text.original) return false;
  if (first.text.modified !== second.text.modified) return false;
  if (first.text.language !== second.text.language) return false;
  if (first.image === null || second.image === null) return first.image === second.image;
  return imageSideEqual(first.image.original, second.image.original)
    && imageSideEqual(first.image.modified, second.image.modified);
}

/**
 * The cache budget's weight for one entry: the length of its sides' data
 * URLs. That is the memory a cached entry holds for certain. Its decoded
 * pixels are not counted, because Chromium may drop them for an image that
 * is off screen and decodes again on demand. The Diff mode's masks are not
 * counted either: they are cached against side identity and are freed with
 * the entry.
 */
export function diffContentImageBytes(content: DiffContent): number {
  if (content.image === null) return 0;
  let total = 0;
  for (const side of [content.image.original, content.image.modified]) {
    if (side !== null && side.kind === 'image') total += side.dataUrl.length;
  }
  return total;
}

/**
 * Drop the least recently used image entries until the cache's images fit the
 * budget. Relies on Map insertion order, so a cache hit must re-insert its key
 * to count as recently used (DiffContentCache does). Text-only entries are
 * never evicted here, and neither is the newest entry, which is the file on
 * screen.
 */
export function trimImageCache<Entry extends { result: DiffContent }>(
  cache: Map<string, Entry>,
  budgetBytes: number = IMAGE_CACHE_BUDGET_BYTES,
): void {
  let total = 0;
  let newestKey: string | null = null;
  for (const [key, entry] of cache) {
    total += diffContentImageBytes(entry.result);
    newestKey = key;
  }
  for (const [key, entry] of cache) {
    if (total <= budgetBytes || key === newestKey) return;
    const weight = diffContentImageBytes(entry.result);
    if (weight === 0) continue;
    cache.delete(key);
    total -= weight;
  }
}

/**
 * The in-app panel's content cache, least recently used first. A read counts
 * as a use, so the order trimImageCache evicts by is kept by the cache itself
 * rather than by every caller remembering to re-insert what it read.
 */
export class DiffContentCache<Entry extends { result: DiffContent }> {
  private readonly entries = new Map<string, Entry>();
  private readonly imageBudgetBytes: number;

  constructor(imageBudgetBytes: number = IMAGE_CACHE_BUDGET_BYTES) {
    this.imageBudgetBytes = imageBudgetBytes;
  }

  get(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    trimImageCache(this.entries, this.imageBudgetBytes);
  }

  /** The cached keys, least recently used first. Listing them is not a use. */
  keys(): string[] {
    return [...this.entries.keys()];
  }
}

export type ImageCompareMode = 'side-by-side' | 'slider' | 'overlay' | 'diff';

export interface ImageCompareState {
  /** Both sides decoded, so Slider, Overlay and Diff can draw them on one canvas. */
  comparable: boolean;
  /** The chosen mode, or Side by side when the sides cannot be compared. */
  effectiveMode: ImageCompareMode;
  /** Both sides exist and at least one decoded, so the mode row has something to switch. */
  showsModeRow: boolean;
  /** The diff toolbar's split/stacked toggle applies: the mode row shows and lays the images out side by side. */
  showsLayoutToggle: boolean;
}

/**
 * Which comparison an image pair supports. One function for the image view
 * and the diff toolbar, so the toolbar's layout toggle can never disagree
 * with the mode the view actually draws.
 */
export function imageCompareState(image: DiffImageContent, mode: ImageCompareMode): ImageCompareState {
  const { original, modified } = image;
  const comparable = original?.kind === 'image' && modified?.kind === 'image';
  const effectiveMode = comparable ? mode : 'side-by-side';
  const showsModeRow = original !== null && modified !== null && (original.kind === 'image' || modified.kind === 'image');
  return { comparable, effectiveMode, showsModeRow, showsLayoutToggle: showsModeRow && effectiveMode === 'side-by-side' };
}
