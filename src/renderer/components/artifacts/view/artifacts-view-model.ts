import type { LocalArtifact, LocalArtifactVersion, TaskArtifact } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { latestVersion, linkKey, pairLinksWithCopies, type LinkCopies } from '../../../../shared/artifacts/local-artifacts';
import { artifactDisplayName } from '../../../../shared/artifacts/task-artifacts';

/**
 * What the Artifacts view decides without a DOM (#1370): which version shows,
 * and what each delete in the version menu removes. Kept apart from the
 * components so the unit tier runs the real decisions.
 */

/** Newest first, the order the version menu lists. */
export function versionsNewestFirst(artifact: LocalArtifact): LocalArtifactVersion[] {
  return [...artifact.versions].sort((left, right) => right.number - left.number);
}

/**
 * The version the view shows. The one the person picked while it still exists,
 * else the newest save, else the Original, else nothing (an artifact whose
 * versions were all deleted and that was never started from anything).
 */
export function shownVersion(artifact: LocalArtifact, picked: ViewerVersionRef | null): ViewerVersionRef | null {
  if (picked === 'original' && artifact.original) return 'original';
  if (typeof picked === 'number' && artifact.versions.some((version) => version.number === picked)) return picked;
  const latest = latestVersion(artifact);
  if (latest !== null) return latest;
  return artifact.original ? 'original' : null;
}

/**
 * The version a build is drawing (#1370 [47]: one build is one version). Before
 * the turn's first save it is the next number; after it, the version that save
 * made, which each later save of the turn replaces.
 */
export function buildingVersionOf(artifact: LocalArtifact, latestAtSend: number | null): number {
  const latest = latestVersion(artifact);
  return latest !== null && latest > (latestAtSend ?? 0) ? latest : artifact.nextVersion;
}

/** Bytes on disk for the whole artifact: every version and the Original. */
export function artifactBytes(artifact: LocalArtifact): number {
  return artifact.versions.reduce((total, version) => total + version.bytes, artifact.original?.bytes ?? 0);
}

/** Bytes a list of versions holds. */
export function versionsBytes(versions: readonly LocalArtifactVersion[]): number {
  return versions.reduce((total, version) => total + version.bytes, 0);
}

/** The overview's pairing of the task's links with their copies (`pairLinksWithCopies`, #1370 [20]). */
export function pairLinksWithLocalCopies(links: readonly string[], local: readonly LocalArtifact[]): LinkCopies<LocalArtifact> {
  return pairLinksWithCopies(links, local, (artifact) => artifact.original?.url);
}

/** What a link is called while it opens: its name on the task, an old record's, else what its address says. */
export function linkName(url: string, links: readonly TaskArtifact[], local: readonly LocalArtifact[]): string {
  const key = linkKey(url);
  const onTask = links.find((link) => linkKey(link.url) === key);
  if (onTask) return artifactDisplayName(onTask);
  return local.find((artifact) => artifact.original?.url !== undefined && linkKey(artifact.original.url) === key)?.name
    ?? artifactDisplayName({ url, name: null });
}

/** What an overview card says its artifact is, as a fact the card turns into words. */
export type ArtifactCardKind =
  | { type: 'version'; version: number }
  | { type: 'original' | 'image' | 'video' | 'audio' | 'text' }
  /** A product's name or a file's extension, the same in every language. */
  | { type: 'named'; name: string };

/** The product that makes a document, by its file's extension. */
const DOCUMENT_PRODUCTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^xls/, 'Excel'],
  [/^doc/, 'Word'],
  [/^ppt/, 'PowerPoint'],
];

/** The newest version, or before any version what was brought in. */
export function artifactCardKind(artifact: LocalArtifact): ArtifactCardKind {
  const version = latestVersion(artifact);
  if (version !== null) return { type: 'version', version };
  const original = artifact.original;
  if (!original) return { type: 'original' };
  const extension = original.file?.includes('.') ? original.file.split('.').pop()?.toLowerCase() ?? '' : '';
  switch (original.kind) {
    case 'pdf': return { type: 'named', name: 'PDF' };
    case 'image':
    case 'video':
    case 'audio': return { type: original.kind };
    case 'text': return /^(md|markdown)$/.test(extension) ? { type: 'named', name: 'Markdown' } : { type: 'text' };
    case 'document': {
      const product = DOCUMENT_PRODUCTS.find(([pattern]) => pattern.test(extension));
      if (product) return { type: 'named', name: product[1] };
      return extension ? { type: 'named', name: `.${extension}` } : { type: 'original' };
    }
    case 'file': return extension ? { type: 'named', name: `.${extension}` } : { type: 'original' };
    default: return { type: 'original' };
  }
}
