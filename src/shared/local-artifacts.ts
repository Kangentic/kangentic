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
import type { LocalArtifact, LocalArtifactOriginalKind, LocalArtifactSummary } from './types';

const ORIGINAL_KINDS: readonly LocalArtifactOriginalKind[] = ['web', 'claude', 'figma', 'pdf', 'image'];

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

/** A number a version can have: a whole number whose folder name `versionOfFolder` reads back. */
export function isVersionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && versionOfFolder(versionFolder(value)) === value;
}

export function latestVersion(artifact: Pick<LocalArtifact, 'versions'>): number | null {
  return artifact.versions.length > 0 ? artifact.versions[artifact.versions.length - 1].number : null;
}

export function summarizeLocalArtifact(artifact: LocalArtifact): LocalArtifactSummary {
  return {
    id: artifact.id,
    name: artifact.name,
    kind: artifact.kind,
    latestVersion: latestVersion(artifact),
    originalKind: artifact.original?.kind ?? null,
    updatedAt: artifact.updatedAt,
  };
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
      updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : '',
    });
  }
  return summaries;
}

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
