/**
 * The Artifacts view's IPC (#1370): list a task's local artifacts, the URLs to
 * load one from, and the three deletes. Every call names the project the user
 * acted in ([[project-scoped-ipc]]). A remote project's artifacts are read and
 * deleted on its host.
 *
 * A save comes from an agent through MCP (`artifact-commands.ts`); both paths
 * fire `localArtifactEvents`, which this module forwards as `ARTIFACTS_CHANGED`.
 */

import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { RefusalError } from '../../../shared/refusal';
import { isArtifactTaskId, isLocalArtifactId, versionsBefore } from '../../../shared/local-artifacts';
import type { LocalArtifact, LocalArtifactUrls, LocalArtifactsChangedEvent } from '../../../shared/types';
import { getProjectDb } from '../../db/database';
import { TaskRepository } from '../../db/repositories/task-repository';
import { agentPathsForProject } from '../../remote/host-paths';
import { announceArtifactsChanged } from '../../artifacts/artifact-linking';
import { getArtifactServer, runningArtifactServer } from '../../artifacts/local/artifact-server';
import { artifactPlaceFor, artifactStoreFor, localArtifactEvents, refreshLocalArtifactIndex, type ArtifactPlace } from '../../artifacts/local/local-artifact-service';
import type { LocalArtifactStore } from '../../artifacts/local/local-artifact-store';
import type { IpcContext } from '../ipc-context';
import { broadcast } from '../../pop-out/window-broadcast';
import { withTaskLock } from '../task-lifecycle-lock';

interface Scope {
  projectId: string;
  taskId: string;
  place: ArtifactPlace;
  store: LocalArtifactStore;
  tasks: TaskRepository;
}

function scopeOf(context: IpcContext, projectId: unknown, taskId: unknown): Scope {
  if (typeof projectId !== 'string' || typeof taskId !== 'string' || !isArtifactTaskId(taskId)) {
    throw new RefusalError('That task is not on a board.');
  }
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new RefusalError('That project is no longer open.');
  const place = artifactPlaceFor(project.path, agentPathsForProject(project));
  const tasks = new TaskRepository(getProjectDb(projectId));
  if (!tasks.getById(taskId)) throw new RefusalError('That task is no longer on the board.');
  return { projectId, taskId, place, store: artifactStoreFor(place), tasks };
}

function artifactIdOf(artifactId: unknown): string {
  if (typeof artifactId !== 'string' || !isLocalArtifactId(artifactId)) throw new RefusalError('That artifact is gone.');
  return artifactId;
}

function versionOf(version: unknown): number {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new RefusalError('That version is gone.');
  return version;
}

/** The server's name for one artifact, stable for the launch. */
function serverKey(projectId: string, taskId: string, artifactId: string): string {
  return `${projectId}:${taskId}:${artifactId}`;
}

/** The artifact as its record holds it, refused when it or `version` is gone. */
async function recordedArtifact(scope: Scope, artifactId: string, version?: number): Promise<LocalArtifact> {
  const artifact = await scope.store.get(scope.taskId, artifactId);
  if (!artifact) throw new RefusalError('That artifact is gone.');
  if (version !== undefined && !artifact.versions.some((entry) => entry.number === version)) throw new RefusalError('That version is gone.');
  return artifact;
}

/** After a delete: the index, the board, the open view. */
async function afterChange(context: IpcContext, scope: Scope, artifactId: string): Promise<void> {
  const { changed } = await refreshLocalArtifactIndex(scope.store, scope.tasks, scope.taskId);
  if (changed) announceArtifactsChanged(context, scope.projectId, scope.taskId);
  localArtifactEvents.emit('changed', { projectId: scope.projectId, taskId: scope.taskId, artifactId, version: null });
}

export function registerLocalArtifactHandlers(context: IpcContext): void {
  // Registered once per run; `context.mainWindow` is read at send time, so a rebuilt window still hears it.
  // To the main window and every pop-out that hosts task windows (the Agent Monitor's).
  localArtifactEvents.on('changed', (event: LocalArtifactsChangedEvent) => broadcast(context.mainWindow, IPC.ARTIFACTS_CHANGED, event));

  ipcMain.handle(IPC.ARTIFACTS_LIST, async (_event, taskId: unknown, projectId: unknown): Promise<LocalArtifact[]> => {
    const scope = scopeOf(context, projectId, taskId);
    // Disk (or the host) is the truth; the task row's index follows it.
    const { artifacts, changed } = await refreshLocalArtifactIndex(scope.store, scope.tasks, scope.taskId);
    if (changed) announceArtifactsChanged(context, scope.projectId, scope.taskId);
    return artifacts;
  });

  ipcMain.handle(IPC.ARTIFACTS_URLS, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown): Promise<LocalArtifactUrls> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const server = await getArtifactServer();
    const { place, taskId: validTaskId } = scope;
    // The store is built on each read, so a host that reconnected is reached again.
    const token = server.register(
      serverKey(scope.projectId, validTaskId, validArtifactId),
      (version, file) => artifactStoreFor(place).readFile(validTaskId, validArtifactId, version, file),
    );
    return {
      origin: server.origin,
      baseUrl: `${server.origin}/a/${token}/`,
      viewerUrl: server.viewerUrl({ a: token }),
    };
  });

  ipcMain.handle(IPC.ARTIFACTS_DELETE_VERSION, async (_event, taskId: unknown, artifactId: unknown, version: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const number = versionOf(version);
    await withTaskLock(scope.taskId, async () => {
      await recordedArtifact(scope, validArtifactId, number);
      await scope.store.deleteVersions(scope.taskId, validArtifactId, [number]);
      runningArtifactServer()?.forgetVersion(serverKey(scope.projectId, scope.taskId, validArtifactId), number);
      await afterChange(context, scope, validArtifactId);
    });
  });

  ipcMain.handle(IPC.ARTIFACTS_DELETE_PREVIOUS_VERSIONS, async (_event, taskId: unknown, artifactId: unknown, version: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    const keepFrom = versionOf(version);
    await withTaskLock(scope.taskId, async () => {
      // `keepFrom` must be a version the artifact holds: a number past the newest would take every version.
      const artifact = await recordedArtifact(scope, validArtifactId, keepFrom);
      const older = versionsBefore(artifact, keepFrom);
      if (older.length === 0) return;
      await scope.store.deleteVersions(scope.taskId, validArtifactId, older);
      const server = runningArtifactServer();
      for (const number of older) server?.forgetVersion(serverKey(scope.projectId, scope.taskId, validArtifactId), number);
      await afterChange(context, scope, validArtifactId);
    });
  });

  ipcMain.handle(IPC.ARTIFACTS_DELETE, async (_event, taskId: unknown, artifactId: unknown, projectId: unknown): Promise<void> => {
    const scope = scopeOf(context, projectId, taskId);
    const validArtifactId = artifactIdOf(artifactId);
    await withTaskLock(scope.taskId, async () => {
      await scope.store.deleteArtifact(scope.taskId, validArtifactId);
      runningArtifactServer()?.unregister(serverKey(scope.projectId, scope.taskId, validArtifactId));
      await afterChange(context, scope, validArtifactId);
    });
  });
}
