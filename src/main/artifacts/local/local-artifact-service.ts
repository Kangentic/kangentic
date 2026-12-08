/**
 * The one way main reaches a project's local artifacts (#1370): the store on
 * the right machine, the task row's index kept in step with it, and the event
 * an open Artifacts view listens on.
 */

import { EventEmitter } from 'node:events';
import { summarizeLocalArtifact } from '../../../shared/local-artifacts';
import type { LocalArtifact, LocalArtifactsChangedEvent } from '../../../shared/types';
import { createChokepointReporter } from '../../analytics/handled-report';
import type { TaskRepository } from '../../db/repositories/task-repository';
import { agentPathsForProjectPath, type AgentPaths } from '../../remote/host-paths';
import { hostAccessFor, type HostAccess } from '../../remote/host-transfer';
import { localArtifactFs } from './artifact-fs';
import { hostArtifactFs } from './host-artifact-fs';
import { LocalArtifactRefusal, LocalArtifactStore } from './local-artifact-store';

const localArtifactsReporter = createChokepointReporter('local_artifacts');

export interface ArtifactPlace {
  /** This computer's folder for the project (the stand-in for a remote project). */
  projectPath: string;
  agentPaths: AgentPaths;
  hostAccess: () => HostAccess | null;
}

/** The place for a project's folder, its host reached through the remote host service. */
export function artifactPlaceFor(projectPath: string, agentPaths: AgentPaths = agentPathsForProjectPath(projectPath)): ArtifactPlace {
  return {
    projectPath,
    agentPaths,
    hostAccess: () => (agentPaths.hostId ? hostAccessFor(agentPaths.hostId) : null),
  };
}

/** The store on the machine the project's files live on. A remote project whose host is not reachable is refused. */
export function artifactStoreFor(place: ArtifactPlace): LocalArtifactStore {
  if (place.agentPaths.hostId) {
    const access = place.hostAccess();
    if (!access) throw new LocalArtifactRefusal('This project\'s host is not available, so its artifacts cannot be reached. Try again once it reconnects.');
    return new LocalArtifactStore(hostArtifactFs(access, place.agentPaths.projectFolder));
  }
  return new LocalArtifactStore(localArtifactFs(place.projectPath));
}

/** Fired after every save and delete, once the task's index is written. The IPC layer forwards it as `ARTIFACTS_CHANGED`. */
export const localArtifactEvents = new EventEmitter<{ changed: [LocalArtifactsChangedEvent] }>();

/** The refresh still running for each task, which the next one waits for. */
const refreshChains = new Map<string, Promise<unknown>>();

/**
 * Write the task's index from what is on disk. Returns the artifacts read and
 * whether the index changed, so the caller announces only a real change.
 *
 * One task's refreshes run one at a time, each reading the disk after the one
 * before it wrote. Without that, a list that read before a save finished could
 * write its older index after the save's own refresh.
 */
export function refreshLocalArtifactIndex(
  store: LocalArtifactStore,
  tasks: TaskRepository,
  taskId: string,
): Promise<{ artifacts: LocalArtifact[]; changed: boolean }> {
  const previous = refreshChains.get(taskId) ?? Promise.resolve();
  // allSettled: the earlier refresh's own caller received its error; this one only waits for its end.
  const next = Promise.allSettled([previous]).then(async () => {
    const artifacts = await store.list(taskId);
    const changed = tasks.setLocalArtifacts(taskId, artifacts.map(summarizeLocalArtifact));
    return { artifacts, changed };
  });
  // report-ok: only the chain's end is kept; the caller of `next` receives the error itself.
  const settled = next.then(() => undefined, () => undefined);
  refreshChains.set(taskId, settled);
  void settled.then(() => {
    if (refreshChains.get(taskId) === settled) refreshChains.delete(taskId);
  });
  return next;
}

/**
 * Remove a deleted task's artifacts, on the host for a remote project. Never
 * rejects: the task is already gone, so a failure is reported and the folder is
 * left for the owner. A host that is not reachable is an expected outcome the
 * reporter skips.
 */
export async function removeTaskArtifacts(projectPath: string | null, taskId: string): Promise<void> {
  if (!projectPath) return;
  try {
    await artifactStoreFor(artifactPlaceFor(projectPath)).deleteTask(taskId);
  } catch (error) {
    localArtifactsReporter.report(error, { tags: { stage: 'task_delete' } });
  }
}

/**
 * A move to Done under Settings > Artifacts' Delete: remove the task's artifacts,
 * on the host for a remote project, and empty the archived row's index so its
 * card stops naming them. Never rejects: the move already happened, so a failure
 * is reported and the folder stays, which the next save or list reconciles.
 *
 * It removes whatever is on disk, not what the index says: the index comes from
 * a refresh that can fail after a save, and the orphan sweep never takes a
 * folder whose task row still exists, so a stale index would keep the files for good.
 */
export async function removeTaskArtifactsOnDone(
  projectId: string,
  projectPath: string | null,
  tasks: TaskRepository,
  taskId: string,
): Promise<void> {
  if (!projectPath) return;
  try {
    await artifactStoreFor(artifactPlaceFor(projectPath)).deleteTask(taskId);
  } catch (error) {
    localArtifactsReporter.report(error, { tags: { stage: 'done_delete' } });
    return;
  }
  if (tasks.setLocalArtifacts(taskId, [])) {
    localArtifactEvents.emit('changed', { projectId, taskId, artifactId: null, version: null });
  }
}
