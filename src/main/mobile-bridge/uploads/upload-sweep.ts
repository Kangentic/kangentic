import path from 'node:path';
import fs from '../../git/original-fs';
import { deleteTreeWithoutFollowingLinks } from '../../git/removed-worktrees';
import { isShuttingDown } from '../../shutdown-state';
import type { VerifiedOwnership } from '../../project-ownership/project-ownership';
import {
  PASTED_MARKER,
  PASTED_UPLOAD_RETENTION_MS,
  UNUSED_UPLOAD_RETENTION_MS,
  mobileUploadStore,
  parseUploadFolderName,
  uploadsRootFor,
  type UploadStore,
} from './upload-store';

/** When a pasted upload's marker says it was pasted, or null for a folder with no readable marker. */
async function pastedAtOf(folderPath: string): Promise<number | null> {
  try {
    const pastedAt = Date.parse((await fs.promises.readFile(path.join(folderPath, PASTED_MARKER), 'utf8')).trim());
    return Number.isFinite(pastedAt) ? pastedAt : null;
  } catch {
    // report-ok: no marker is the common case, an upload nobody pasted.
    return null;
  }
}

/**
 * Remove what phone uploads left in `.kangentic/uploads/` once it is past keeping: a day after it began when it
 * was never pasted, a week after its paste when it was. The registry's own timers do this while the app runs, so
 * this pass covers what a quit or a crash left. Takes the proof, so an instance that does not own the folder never
 * reaches it, and leaves any upload the running registry still holds. A name this module did not write is kept.
 * Never rejects: what fails is retried at the next open.
 */
export async function sweepExpiredUploads(
  ownership: VerifiedOwnership,
  nowMs = Date.now(),
  store: Pick<UploadStore, 'holdsFolder'> = mobileUploadStore,
): Promise<number> {
  const root = uploadsRootFor(ownership.projectPath);
  let names: string[];
  try {
    names = await fs.promises.readdir(root);
  } catch {
    // report-ok: no uploads folder is the usual case, a project no phone sent a file to.
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (isShuttingDown()) return removed;
    const parsed = parseUploadFolderName(name);
    if (!parsed || store.holdsFolder(name)) continue;
    const folderPath = path.join(root, name);
    const pastedAt = await pastedAtOf(folderPath);
    const expired = pastedAt !== null
      ? nowMs - pastedAt >= PASTED_UPLOAD_RETENTION_MS
      : nowMs - parsed.begunAtMs >= UNUSED_UPLOAD_RETENTION_MS;
    if (!expired) continue;
    try {
      const outcome = await deleteTreeWithoutFollowingLinks(folderPath, {
        beforeBatch: async () => !isShuttingDown(),
        onRemoved: () => {},
      });
      if (outcome === 'deleted') removed += 1;
    } catch (error) {
      // report-ok: an upload folder a process still holds stays until the next open's pass, which retries it.
      console.warn(`[UPLOADS] Could not delete ${name}: ${(error as Error).message}`);
    }
  }
  return removed;
}
