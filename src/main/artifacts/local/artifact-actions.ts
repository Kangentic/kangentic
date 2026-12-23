/**
 * What the Artifacts view and an agent's artifact tools both do to a local artifact (#1370):
 * serve it for a picture, and delete it or some of its versions. One body each, so a person's
 * delete and an agent's cannot drift apart in what they lock, forget or announce.
 */

import { randomBytes } from 'node:crypto';
import { versionsBefore } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact } from '../../../shared/types';
import { withTaskLock } from '../../ipc/task-lifecycle-lock';
import { artifactServerKey, getArtifactServer, runningArtifactServer } from './artifact-server';
import { artifactStoreFor, type ArtifactPlace } from './local-artifact-service';
import { LocalArtifactRefusal, type LocalArtifactStore } from './local-artifact-store';

/** Which artifact, in which project and task. */
export interface ArtifactScope {
  projectId: string;
  taskId: string;
  place: ArtifactPlace;
}

/** Serve one artifact on the loopback server; returns where its viewer page is, with a query of the caller's. */
export async function servedViewerUrl(scope: ArtifactScope, artifactId: string): Promise<(query: Record<string, string>) => string> {
  const server = await getArtifactServer();
  // The store is built on each read, so a host that reconnected is reached again.
  const token = server.register(
    artifactServerKey(scope.projectId, scope.taskId, artifactId),
    (version, file) => artifactStoreFor(scope.place).readFile(scope.taskId, artifactId, version, file),
    (version, file) => artifactStoreFor(scope.place).openFile(scope.taskId, artifactId, version, file),
    async (version) => {
      try {
        const files = await artifactStoreFor(scope.place).versionFiles(scope.taskId, artifactId, version);
        return files.map((file) => ({ path: file.path, size: file.source.size }));
      } catch (error) {
        // A version deleted since the view asked has no files to list, and no digest.
        if (error instanceof LocalArtifactRefusal) return null;
        throw error;
      }
    },
  );
  // `keep` tells the viewer this server answers for a version's digest, so it asks for one (#1527).
  return (query) => server.viewerUrl({ a: token, keep: '1', ...query });
}

/**
 * Serve files no artifact holds for as long as `work` runs: under a key and a token of their
 * own, dropped after, so nothing reaches them later and no cache keeps them (#1449).
 */
export async function withOneOffViewerUrl<Result>(
  read: (file: string) => Promise<Buffer | null>,
  work: (urlFor: (query: Record<string, string>) => string) => Promise<Result>,
): Promise<Result> {
  const server = await getArtifactServer();
  const key = `one-off:${randomBytes(12).toString('hex')}`;
  const token = server.register(key, (_version, file) => read(file));
  try {
    return await work((query) => server.viewerUrl({ a: token, ...query }));
  } finally {
    server.unregister(key);
  }
}

/** What a delete takes: the whole artifact, one version, or every version before one. */
export type ArtifactRemoval =
  | { kind: 'artifact' }
  | { kind: 'version'; version: number }
  | { kind: 'before'; version: number };

/** What a delete took: the version numbers, or the whole artifact. An empty list took nothing. */
export type ArtifactRemoved = { kind: 'artifact' } | { kind: 'versions'; numbers: number[] };

/**
 * Delete what `removal` names, inside the task's lock, and forget it on the running server.
 * `after` runs in the same lock once something went (the index, the board, the open views).
 * A version the artifact does not hold is refused, so a stale number never takes another.
 */
export async function removeArtifactParts(
  scope: ArtifactScope,
  store: LocalArtifactStore,
  artifactId: string,
  removal: ArtifactRemoval,
  after: () => Promise<void>,
): Promise<ArtifactRemoved> {
  const key = artifactServerKey(scope.projectId, scope.taskId, artifactId);
  return withTaskLock(scope.taskId, async () => {
    if (removal.kind === 'artifact') {
      await store.deleteArtifact(scope.taskId, artifactId);
      runningArtifactServer()?.unregister(key);
      await after();
      return { kind: 'artifact' };
    }
    const artifact: LocalArtifact | null = await store.get(scope.taskId, artifactId);
    if (!artifact) throw new LocalArtifactRefusal('That artifact is gone.');
    // `before` must name a version the artifact holds too: a number past the newest would take every version.
    if (!artifact.versions.some((entry) => entry.number === removal.version)) throw new LocalArtifactRefusal('That version is gone.');
    const numbers = removal.kind === 'version' ? [removal.version] : versionsBefore(artifact, removal.version).map((entry) => entry.number);
    if (numbers.length === 0) return { kind: 'versions', numbers };
    await store.deleteVersions(scope.taskId, artifactId, numbers);
    const server = runningArtifactServer();
    for (const number of numbers) server?.forgetVersion(key, number);
    await after();
    return { kind: 'versions', numbers };
  });
}
