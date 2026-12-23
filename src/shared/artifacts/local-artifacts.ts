/**
 * Local artifacts (#1370): the names, limits and small pure helpers that main,
 * the renderer and the viewer page share. No I/O.
 *
 * Layout under the project's `.kangentic/artifacts/<taskId>/<artifactId>/`:
 *   artifact.json   the `LocalArtifact` record
 *   original/       what a person brought, when anything was saved
 *   v<N>/           each saved version, never changed once written
 */

import { isRecord } from './canvas-manifest';
import type { LocalArtifact, LocalArtifactOriginalKind, LocalArtifactPublished, LocalArtifactSummary } from '../types';

const ORIGINAL_KINDS = ['web', 'claude', 'figma', 'pdf', 'image', 'video', 'audio', 'text', 'document', 'file'] as const satisfies readonly LocalArtifactOriginalKind[];

export function isOriginalKind(value: unknown): value is LocalArtifactOriginalKind {
  return typeof value === 'string' && (ORIGINAL_KINDS as readonly string[]).includes(value);
}

export const ARTIFACTS_FOLDER = 'artifacts';
export const ARTIFACT_RECORD_FILE = 'artifact.json';
export const ORIGINAL_FOLDER = 'original';

/** One version holds at most this many files. */
export const MAX_ARTIFACT_FILES = 400;
/** One file of a version, and one version whole. */
export const MAX_ARTIFACT_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_ARTIFACT_VERSION_BYTES = 80 * 1024 * 1024;
export const MAX_ARTIFACT_NAME_LENGTH = 120;
/** Artifacts on one task. */
export const MAX_TASK_LOCAL_ARTIFACTS = 50;

const ARTIFACT_ID = /^[a-z0-9]{12}$/;
/** A task id is a UUID; a looser plain-name check keeps it out of a path's way all the same. */
const TASK_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isLocalArtifactId(value: unknown): value is string {
  return typeof value === 'string' && ARTIFACT_ID.test(value);
}

export function isArtifactTaskId(value: unknown): value is string {
  return typeof value === 'string' && TASK_ID.test(value) && value !== '.' && value !== '..';
}

export function versionFolder(number: number): string {
  return `v${number}`;
}

/** The version a folder name holds, or null for any other name. */
export function versionOfFolder(name: string): number | null {
  const match = /^v([1-9]\d{0,6})$/.exec(name);
  return match ? Number(match[1]) : null;
}

/**
 * A version's revision: its save time in base 36. A version being built is
 * replaced by each save of its build (#1370 [47]), so its address carries the
 * revision and the browser, which keeps a version's files for good, fetches the
 * new files. Null for a save time that does not parse.
 */
export function versionRevision(savedAt: string): string | null {
  const time = Date.parse(savedAt);
  return Number.isFinite(time) && time >= 0 ? Math.floor(time).toString(36) : null;
}

/** A version's segment in a served address: `v3`, or `v3.r<revision>`. */
export function versionUrlSegment(number: number, revision: string | null): string {
  return revision ? `${versionFolder(number)}.r${revision}` : versionFolder(number);
}

/** The version a served address segment names, with or without its revision, or null. */
export function versionOfUrlSegment(segment: string): number | null {
  const match = /^(v[1-9]\d{0,6})(?:\.r[0-9a-z]{1,12})?$/.exec(segment);
  return match ? versionOfFolder(match[1]) : null;
}

/** The first segment of a version digest's served address: `/d/<token>/<v3|v3.r<revision>>`. */
export const VERSION_DIGEST_ROUTE = 'd';

/**
 * One version's files by their path in it, each with a hash of its bytes, or null for a file that
 * could not be read. The viewer compares two of them to keep a board whose page did not change (#1527).
 */
export interface VersionDigest {
  files: Record<string, string | null>;
}

/** A digest as the server sent it, or null for anything else. */
export function parseVersionDigest(value: unknown): VersionDigest | null {
  if (!isRecord(value) || !isRecord(value.files)) return null;
  const files: Record<string, string | null> = {};
  for (const [file, hash] of Object.entries(value.files)) {
    if (hash !== null && typeof hash !== 'string') return null;
    files[file] = hash;
  }
  return { files };
}

/** A number a version can have: a whole number whose folder name `versionOfFolder` reads back. */
export function isVersionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && versionOfFolder(versionFolder(value)) === value;
}

/**
 * A record's or an index's published page read back, or null for anything that is not one.
 * Only an http(s) link: the view opens it in a browser.
 */
export function parsePublished(value: unknown): LocalArtifactPublished | null {
  if (!isRecord(value) || typeof value.url !== 'string' || !/^https?:\/\//i.test(value.url) || !isVersionNumber(value.version)) return null;
  return {
    url: value.url,
    version: value.version,
    ...(value.form === 'page' || value.form === 'canvas' ? { form: value.form } : {}),
    ...(Array.isArray(value.files) ? { files: value.files.filter((file): file is string => typeof file === 'string') } : {}),
    ...(typeof value.accountId === 'string' && value.accountId !== '' ? { accountId: value.accountId } : {}),
    publishedAt: typeof value.publishedAt === 'string' ? value.publishedAt : '',
  };
}

/** The key a window reports a shown Publish button by, and main matches a Publish end against. */
export function publishButtonKey(projectId: string, taskId: string, artifactId: string, version: number): string {
  return `${projectId}:${taskId}:${artifactId}:${version}`;
}

export function latestVersion(artifact: Pick<LocalArtifact, 'versions'>): number | null {
  return artifact.versions.length > 0 ? artifact.versions[artifact.versions.length - 1].number : null;
}

/**
 * The PDF file the version on screen is, or null for anything else. A board is a sandboxed frame,
 * which runs no plugin, and Chromium's PDF viewer is one, so a PDF is never drawn as a page.
 */
export function shownPdf(artifact: Pick<LocalArtifact, 'original' | 'versions'>, shown: number | 'original' | null): string | null {
  if (shown === null) return null;
  if (shown === 'original') return artifact.original?.kind === 'pdf' ? artifact.original.file ?? null : null;
  return artifact.versions.find((version) => version.number === shown)?.pdf ?? null;
}

/** A published page as the task row lists it: its file list stays in the artifact's own record. */
function summarizePublished(published: LocalArtifactPublished | undefined): LocalArtifactPublished | null {
  if (!published) return null;
  const { files: _files, ...listed } = published;
  return listed;
}

export function summarizeLocalArtifact(artifact: LocalArtifact): LocalArtifactSummary {
  return {
    id: artifact.id,
    name: artifact.name,
    kind: artifact.kind,
    latestVersion: latestVersion(artifact),
    originalKind: artifact.original?.kind ?? null,
    originalUrl: artifact.original?.url ?? null,
    published: summarizePublished(artifact.published),
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
  };
}

/**
 * Whether a link's artifact holds only a page saved in place of the link's own (`standIn`, from a
 * build before #1470), so the link counts as never copied: its card shows no picture, nothing
 * takes it again by itself, and a click tries the link.
 */
export function neverCopied(artifact: Pick<LocalArtifact, 'original' | 'versions'>): boolean {
  return artifact.original?.standIn === true && artifact.original.url !== undefined && artifact.versions.length === 0;
}

/** A link as main stores an Original's: `URL.href`, or the text as written when it does not parse. */
export function linkKey(link: string): string {
  try {
    return new URL(link.trim()).href;
  } catch {
    // report-ok: a link that does not parse is matched as written; nothing failed.
    return link.trim();
  }
}

/**
 * How a task's links pair with the local copies opened from them (#1370 [20]).
 * A link opens in the Artifacts view as its Original, so the first open copies
 * it and later opens reuse that copy. The link keeps its own card (its tool's
 * logo, its name, its account), and a copy that belongs to a listed link gets
 * no card of its own and no place in the board card's count. When two copies
 * came from one link, the newest is the one its card opens; the older keeps a
 * card, so nothing is hidden. The overview and the board card's pill both
 * pair through here, so they count the same artifacts.
 */
export interface LinkCopies<Copy> {
  /** The copy a link's card opens, by the link as the task lists it. */
  copyByLink: Map<string, Copy>;
  /** The local artifacts that keep cards of their own, in their order. */
  ownCards: Copy[];
}

export function pairLinksWithCopies<Copy extends { id: string; createdAt: string }>(
  links: readonly string[],
  copies: readonly Copy[],
  sourceUrlOf: (copy: Copy) => string | null | undefined,
): LinkCopies<Copy> {
  const newestByKey = new Map<string, Copy>();
  for (const copy of copies) {
    const source = sourceUrlOf(copy);
    if (!source) continue;
    const key = linkKey(source);
    const held = newestByKey.get(key);
    if (!held || copy.createdAt > held.createdAt) newestByKey.set(key, copy);
  }
  const copyByLink = new Map<string, Copy>();
  const paired = new Set<string>();
  for (const link of links) {
    const copy = newestByKey.get(linkKey(link));
    if (!copy) continue;
    copyByLink.set(link, copy);
    paired.add(copy.id);
  }
  return { copyByLink, ownCards: copies.filter((copy) => !paired.has(copy.id)) };
}

/** The `tasks.local_artifacts` column read back. Anything malformed is dropped, never thrown. */
export function parseLocalArtifactSummaries(text: string | null | undefined): LocalArtifactSummary[] {
  // Every task row is read through here, and nearly every one holds the column's default.
  if (!text || text === '[]') return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch { // report-ok: a damaged index reads as none; the next save rewrites it from disk
    return [];
  }
  if (!Array.isArray(value)) return [];
  const summaries: LocalArtifactSummary[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    if (!isLocalArtifactId(candidate.id) || typeof candidate.name !== 'string') continue;
    if (candidate.kind !== 'page' && candidate.kind !== 'canvas') continue;
    summaries.push({
      id: candidate.id,
      name: candidate.name,
      kind: candidate.kind,
      latestVersion: isVersionNumber(candidate.latestVersion) ? candidate.latestVersion : null,
      originalKind: isOriginalKind(candidate.originalKind) ? candidate.originalKind : null,
      // An index written before these fields reads as no link and no age, until the next save rewrites it.
      originalUrl: typeof candidate.originalUrl === 'string' ? candidate.originalUrl : null,
      published: parsePublished(candidate.published),
      createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : '',
      updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : '',
    });
  }
  return summaries;
}

/** The name of an Original nothing else names. English in every language: it is saved, and an agent reads it back. */
export const UNNAMED_ORIGINAL = 'Original';

/** A name as an agent or a person gave it: trimmed, one line, cut to the limit. Null when nothing is left. */
export function cleanArtifactName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, MAX_ARTIFACT_NAME_LENGTH).trim();
  return cleaned === '' ? null : cleaned;
}

/**
 * The versions older than `number`, oldest first: what "Delete previous versions" removes.
 * Main deletes their numbers; the version menu also reads their sizes.
 */
export function versionsBefore<Version extends { number: number }>(artifact: { versions: readonly Version[] }, number: number): Version[] {
  return artifact.versions
    .filter((version) => version.number < number)
    .sort((left, right) => left.number - right.number);
}

/** The most images one message to an agent carries. The message box stops there, and main refuses more. */
export const MAX_MESSAGE_IMAGES = 10;
