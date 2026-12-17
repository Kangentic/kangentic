/**
 * The one way main reaches a project's local artifacts (#1370): the store on
 * the right machine, the task row's index kept in step with it, and the event
 * an open Artifacts view listens on.
 */

import { EventEmitter } from 'node:events';
import { summarizeLocalArtifact } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact, LocalArtifactsChangedEvent, Task } from '../../../shared/types';
import { createChokepointReporter } from '../../analytics/handled-report';
import type { TaskRepository } from '../../db/repositories/task-repository';
import { agentPathsForProjectPath, type AgentPaths } from '../../remote/host-paths';
import { hostAccessFor, type HostAccess } from '../../remote/host-transfer';
import { DRAWINGS_FOLDER, PUBLISH_FOLDER_SUFFIX, agentRunFolderFor } from '../drawing-folder';
import { localArtifactFs, type ArtifactFs } from './artifact-fs';
import { hostArtifactFs } from './host-artifact-fs';
import { DESIGN_KIT_FOLDER } from './kit-folders';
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

/** The refusal for a remote project whose host is not reachable, one sentence wherever it is met. */
export function hostUnavailableRefusal(): LocalArtifactRefusal {
  return new LocalArtifactRefusal('This project\'s host is not available, so its artifacts cannot be reached. Try again once it reconnects.');
}

/** One of the project's `.kangentic` folders, on the machine its files live on. A remote project whose host is not reachable is refused. */
function artifactFsFor(place: ArtifactPlace, folder?: string): ArtifactFs {
  if (place.agentPaths.hostId) {
    const access = place.hostAccess();
    if (!access) throw hostUnavailableRefusal();
    return hostArtifactFs(access, place.agentPaths.projectFolder, folder);
  }
  return localArtifactFs(place.projectPath, folder);
}

/**
 * The drawings folder of the folder a task's agent runs in (`agentRunFolderFor`), on the machine
 * that folder is on. A task's own drawings are `join(root, taskId)`. A remote project whose host
 * is not reachable is refused.
 */
export function drawingsFsFor(place: ArtifactPlace, agentRunFolder: string): ArtifactFs {
  if (place.agentPaths.hostId) {
    const access = place.hostAccess();
    if (!access) throw hostUnavailableRefusal();
    return hostArtifactFs(access, place.agentPaths.toAgent(agentRunFolder), DRAWINGS_FOLDER);
  }
  return localArtifactFs(agentRunFolder, DRAWINGS_FOLDER);
}

/** A task's own drawing folder and the fs it is on, in the folder its agent runs in. A remote project whose host is not reachable is refused. */
export function taskDrawingsFor(place: ArtifactPlace, task: Task): { drawings: ArtifactFs; folder: string } {
  const drawings = drawingsFsFor(place, agentRunFolderFor(task, place.projectPath));
  return { drawings, folder: drawings.join(drawings.root, task.id) };
}

/** The project's design kit (#1488), on the machine the project's files live on. A remote project whose host is not reachable is refused. */
export function designKitFsFor(place: ArtifactPlace): ArtifactFs {
  return artifactFsFor(place, DESIGN_KIT_FOLDER);
}

/** The store on the machine the project's files live on. A remote project whose host is not reachable is refused. */
export function artifactStoreFor(place: ArtifactPlace): LocalArtifactStore {
  return new LocalArtifactStore(artifactFsFor(place));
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
  await deleteTaskFolder(projectPath, taskId, 'task_delete');
}

/**
 * Delete a task's folder, and its drawings when it had no worktree to hold them
 * (`drawingFolderFor`). Reports a failure under `stage` and returns the store, or
 * null when the delete failed.
 */
async function deleteTaskFolder(projectPath: string, taskId: string, stage: string): Promise<LocalArtifactStore | null> {
  try {
    const place = artifactPlaceFor(projectPath);
    const store = artifactStoreFor(place);
    await store.deleteTask(taskId);
    const drawings = artifactFsFor(place, DRAWINGS_FOLDER);
    await drawings.removeTree(drawings.join(drawings.root, taskId));
    await drawings.removeTree(drawings.join(drawings.root, `${taskId}${PUBLISH_FOLDER_SUFFIX}`));
    return store;
  } catch (error) {
    localArtifactsReporter.report(error, { tags: { stage } });
    return null;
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
 *
 * The index is then written from the disk through the task's refresh chain, not
 * set to empty: a refresh that read before the delete would otherwise land after
 * it, and a save made after a quick move back out of Done would be dropped from it.
 */
export async function removeTaskArtifactsOnDone(
  projectId: string,
  projectPath: string | null,
  tasks: TaskRepository,
  taskId: string,
): Promise<void> {
  if (!projectPath) return;
  const store = await deleteTaskFolder(projectPath, taskId, 'done_delete');
  if (!store) return;
  try {
    const { changed } = await refreshLocalArtifactIndex(store, tasks, taskId);
    if (changed) localArtifactEvents.emit('changed', { projectId, taskId, artifactId: null, version: null });
  } catch (error) {
    localArtifactsReporter.report(error, { tags: { stage: 'done_index' } });
  }
}
