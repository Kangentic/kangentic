/**
 * Dev-only: fill a preview task with sample artifacts, one per kind of file the
 * Artifacts view draws, plus a canvas with three versions, so every kind can be
 * looked at without finding and dropping each file by hand (#1370).
 *
 * The samples are the files in `tests/fixtures/artifact-samples/` of the
 * worktree the preview runs from, so a file added there is seeded with no code
 * change:
 *   - a file becomes an Original through the same functions a dropped file takes
 *   - a folder becomes one artifact, each `v<N>` folder in it a version saved as
 *     an agent's save is
 *
 * Build-excluded from production: imported only behind `__KANGENTIC_DEV__`
 * guards (src/main/index.ts), so esbuild dead-code elimination drops this
 * module from prod bundles. See `.claude/rules/dev-tooling-build-exclusion.md`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { versionOfFolder } from '../../shared/artifacts/local-artifacts';
import type { DevSeedArtifactsResult } from '../../shared/types';
import { announceArtifactsChanged } from '../../main/artifacts/artifact-linking';
import { originalFromPath } from '../../main/artifacts/local/artifact-originals';
import { readLocalSource } from '../../main/artifacts/local/artifact-source-files';
import { artifactPlaceFor, artifactStoreFor, localArtifactEvents, refreshLocalArtifactIndex } from '../../main/artifacts/local/local-artifact-service';
import type { LocalArtifactStore } from '../../main/artifacts/local/local-artifact-store';
import { getProjectDb } from '../../main/db/database';
import { TaskRepository } from '../../main/db/repositories/task-repository';
import type { IpcContext } from '../../main/ipc/ipc-context';
import { withTaskLock } from '../../main/ipc/task-lifecycle-lock';

const SAMPLES_FOLDER = path.join('tests', 'fixtures', 'artifact-samples');

/** The sample folder `name` as one artifact, its `v<N>` folders saved in order. */
async function seedVersions(store: LocalArtifactStore, taskId: string, samples: string, name: string): Promise<void> {
  const numbers = (await fs.readdir(path.join(samples, name)))
    .map(versionOfFolder)
    .filter((number): number is number => number !== null)
    .sort((left, right) => left - right);
  let artifactId: string | undefined;
  for (const number of numbers) {
    const files = await readLocalSource(path.join(samples, name, `v${number}`));
    const saved = await store.saveVersion({ taskId, artifactId, name, files });
    artifactId = saved.artifact.id;
  }
}

async function seedArtifacts(context: IpcContext, worktreePath: string, projectId: string, taskId: string): Promise<DevSeedArtifactsResult> {
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new Error('The project is not registered');
  const tasks = new TaskRepository(getProjectDb(projectId));
  if (!tasks.getById(taskId)) throw new Error('The task is not on the board');
  const store = artifactStoreFor(artifactPlaceFor(project.path));
  const samples = path.join(worktreePath, SAMPLES_FOLDER);
  const entries = await fs.readdir(samples, { withFileTypes: true });
  // The overview lists the newest first: files from Z to A, then the folders, read there as the canvas and then A to Z.
  const named = entries.sort((left, right) => right.name.localeCompare(left.name));
  const ordered = [...named.filter((entry) => entry.isFile()), ...named.filter((entry) => entry.isDirectory())];

  return withTaskLock(taskId, async () => {
    for (const entry of ordered) {
      if (entry.isDirectory()) {
        await seedVersions(store, taskId, samples, entry.name);
        continue;
      }
      const original = await originalFromPath(entry.name, path.join(samples, entry.name));
      await store.commitOriginal(await store.stageOriginal({ taskId, ...original }));
    }
    const { artifacts } = await refreshLocalArtifactIndex(store, tasks, taskId);
    announceArtifactsChanged(context, projectId, taskId);
    for (const artifact of artifacts) {
      localArtifactEvents.emit('changed', { projectId, taskId, artifactId: artifact.id, version: null });
    }
    return { artifacts: artifacts.length };
  });
}

let devIpcRegistered = false;

/** Register the dev-only IPC behind the TestHarness "Seed Artifacts" button. Idempotent. */
export function registerSeedArtifactsDevIpc(getContext: () => IpcContext | null, worktreePath: string): void {
  if (devIpcRegistered) return;
  devIpcRegistered = true;
  ipcMain.handle(IPC.DEV_SEED_ARTIFACTS, (_event, projectId: string, taskId: string): Promise<DevSeedArtifactsResult> => {
    const context = getContext();
    if (!context) throw new Error('IPC not initialized');
    return seedArtifacts(context, worktreePath, projectId, taskId);
  });
}
