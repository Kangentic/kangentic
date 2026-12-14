import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { replacePathPrefix } from '../../shared/paths';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { writeTransaction } from '../transaction';

/**
 * The stored-path upkeep the task and backlog attachment tables share.
 *
 * Each row stores an absolute `file_path` under its project's `.kangentic/`, so
 * a project folder that moves leaves every row naming the old place. A relocate
 * rewrites the prefix (`rewriteFilePathPrefix`). Rows a relocate wrote before it
 * did that are healed once per project open (`healAttachmentRows`), and a file
 * that is really gone reads as a refusal, not a defect (`readAttachmentFile`).
 * Sentry DESKTOP-5S, #1108.
 */

export type AttachmentTable = 'task_attachments' | 'backlog_attachments';

/** The column each table names its task or backlog item by. */
type AttachmentOwnerColumn = 'task_id' | 'backlog_task_id';

/** One row as the heal reads it: the task or backlog item it belongs to, and where it says its file is. */
interface MovableAttachmentRow {
  id: string;
  owner_id: string;
  file_path: string;
}

/**
 * The codes that mean nothing is at the path. ENOTDIR is POSIX's answer when a
 * folder on the path was replaced by a file, where Windows answers ENOENT.
 */
const MISSING_FILE_CODES: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ENOTDIR']);

/** Read an attachment's bytes. A file that is not there is the user's own deletion or a folder moved away. */
export function readAttachmentFile(filePath: string, filename: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch (error) {
    if (MISSING_FILE_CODES.has((error as NodeJS.ErrnoException).code)) {
      throw new RefusalError(`Attachment file not found: ${filename}`);
    }
    throw error;
  }
}

/**
 * Whether nothing is at `filePath`. A path that cannot be read for another
 * reason (a lock, a permission, a drive that is not answering) counts as there.
 */
function isMissing(filePath: string): boolean {
  try {
    fs.statSync(filePath);
    return false;
  } catch (error) { // report-ok: a failed stat is the answer; any code but a missing one keeps the row where it is.
    return MISSING_FILE_CODES.has((error as NodeJS.ErrnoException).code);
  }
}

/** Rewrite every row of `table` under `oldPrefix` to the same place under `newPrefix`. Returns how many changed. */
export function rewriteFilePathPrefix(
  db: Database.Database,
  table: AttachmentTable,
  oldPrefix: string,
  newPrefix: string,
): number {
  const select = db.prepare(`SELECT id, file_path FROM ${table}`);
  const update = db.prepare(`UPDATE ${table} SET file_path = ? WHERE id = ?`);
  return writeTransaction(db, () => {
    let changed = 0;
    for (const row of select.all() as Array<{ id: string; file_path: string }>) {
      const rewritten = replacePathPrefix(row.file_path, oldPrefix, newPrefix);
      if (rewritten === null || rewritten === row.file_path) continue;
      update.run(rewritten, row.id);
      changed++;
    }
    return changed;
  })();
}

/**
 * Point each row of `table` outside `projectPath` at the same file in its
 * folder there, when that file exists and the stored one is gone. The expected
 * place is built from the row (its owner's folder and its own file name, which
 * carries the attachment id), never parsed out of the old path: a worktree's
 * project path holds a `.kangentic` segment of its own. Rows already under
 * `projectPath` are skipped with no disk read, and a row with no file at the
 * expected place costs one local read. Removes nothing. Returns how many rows
 * changed.
 */
export function healAttachmentRows(
  db: Database.Database,
  table: AttachmentTable,
  ownerColumn: AttachmentOwnerColumn,
  folderOf: (ownerId: string) => string,
  projectPath: string,
): number {
  const rows = db.prepare(`SELECT id, ${ownerColumn} AS owner_id, file_path FROM ${table}`).all() as MovableAttachmentRow[];
  const isUnderProject = (filePath: string): boolean => replacePathPrefix(filePath, projectPath, projectPath) !== null;
  const healed: Array<{ id: string; filePath: string }> = [];
  for (const row of rows) {
    if (isUnderProject(row.file_path)) continue;
    const expected = path.join(folderOf(row.owner_id), path.basename(row.file_path));
    // The expected file is local and usually absent, so it is read first; the
    // stored path may sit on a drive that is slow to answer.
    if (isMissing(expected) || !isMissing(row.file_path)) continue;
    healed.push({ id: row.id, filePath: expected });
  }
  if (healed.length === 0) return 0;
  const update = db.prepare(`UPDATE ${table} SET file_path = ? WHERE id = ?`);
  writeTransaction(db, () => {
    for (const row of healed) update.run(row.filePath, row.id);
  })();
  return healed.length;
}
