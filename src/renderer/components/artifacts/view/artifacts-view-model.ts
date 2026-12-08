import type { LocalArtifact, LocalArtifactVersion } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifact-viewer-protocol';

/**
 * What the Artifacts view decides without a DOM (#1370): which version shows,
 * and what each delete in the version menu removes. Kept apart from the
 * components so the unit tier runs the real decisions.
 */

/** Newest first, the order the version menu lists. */
export function versionsNewestFirst(artifact: LocalArtifact): LocalArtifactVersion[] {
  return [...artifact.versions].sort((left, right) => right.number - left.number);
}

export function latestVersionNumber(artifact: LocalArtifact): number | null {
  return artifact.versions.reduce<number | null>((latest, version) => (latest === null || version.number > latest ? version.number : latest), null);
}

/**
 * The version the view shows. The one the person picked while it still exists,
 * else the newest save, else the Original, else nothing (an artifact whose
 * versions were all deleted and that was never started from anything).
 */
export function shownVersion(artifact: LocalArtifact, picked: ViewerVersionRef | null): ViewerVersionRef | null {
  if (picked === 'original' && artifact.original) return 'original';
  if (typeof picked === 'number' && artifact.versions.some((version) => version.number === picked)) return picked;
  const latest = latestVersionNumber(artifact);
  if (latest !== null) return latest;
  return artifact.original ? 'original' : null;
}

/** What "Delete previous versions" removes from `version`: every older save, oldest first. Empty for the oldest. */
export function previousVersions(artifact: LocalArtifact, version: number): LocalArtifactVersion[] {
  return artifact.versions
    .filter((entry) => entry.number < version)
    .sort((left, right) => left.number - right.number);
}

/** Bytes on disk for the whole artifact: every version and the Original. */
export function artifactBytes(artifact: LocalArtifact): number {
  return artifact.versions.reduce((total, version) => total + version.bytes, artifact.original?.bytes ?? 0);
}

/** Bytes a list of versions holds. */
export function versionsBytes(versions: readonly LocalArtifactVersion[]): number {
  return versions.reduce((total, version) => total + version.bytes, 0);
}
