import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { BacklogAttachment } from '../../../shared/types';
import { attachmentDiskName } from '../attachment-filename';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { healAttachmentRows, readAttachmentFile, rewriteFilePathPrefix } from './attachment-paths';

export class BacklogAttachmentRepository {
  constructor(private db: Database.Database) {}

  list(backlogTaskId: string): BacklogAttachment[] {
    return this.db.prepare(
      'SELECT * FROM backlog_attachments WHERE backlog_task_id = ? ORDER BY created_at ASC'
    ).all(backlogTaskId) as BacklogAttachment[];
  }

  getById(id: string): BacklogAttachment | undefined {
    return this.db.prepare(
      'SELECT * FROM backlog_attachments WHERE id = ?'
    ).get(id) as BacklogAttachment | undefined;
  }

  add(
    projectPath: string,
    backlogTaskId: string,
    filename: string,
    base64Data: string,
    mediaType: string,
  ): BacklogAttachment {
    const id = uuidv4();
    const now = new Date().toISOString();

    const diskName = attachmentDiskName(id, filename);

    const attachDir = attachmentDir(projectPath, backlogTaskId);
    // sync-write-ok: this write precedes the INSERT below, so it must throw
    // rather than degrade - swallowing it would leave a DB row pointing at a
    // file that was never written. Reached from savePendingAttachments()
    // inside the BACKLOG_CREATE / BACKLOG_UPDATE handlers (backlog.ts),
    // whose throw rejects the invoke; NewBacklogTaskDialog.tsx's handleSubmit
    // now catches that rejection and toasts it.
    fs.mkdirSync(attachDir, { recursive: true });

    const filePath = path.join(attachDir, diskName);
    const buffer = Buffer.from(base64Data, 'base64');
    // sync-write-ok: same reason as the mkdir above.
    fs.writeFileSync(filePath, buffer);

    const attachment: BacklogAttachment = {
      id,
      backlog_task_id: backlogTaskId,
      filename,
      file_path: filePath,
      media_type: mediaType,
      size_bytes: buffer.length,
      created_at: now,
    };

    this.db.prepare(`
      INSERT INTO backlog_attachments (id, backlog_task_id, filename, file_path, media_type, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(attachment.id, attachment.backlog_task_id, attachment.filename, attachment.file_path, attachment.media_type, attachment.size_bytes, attachment.created_at);

    this.syncAttachmentCount(backlogTaskId);

    return attachment;
  }

  remove(id: string): void {
    const attachment = this.getById(id);
    if (!attachment) return;

    try {
      fs.unlinkSync(attachment.file_path);
    } catch { /* report-ok: the file is already gone, and the row is removed either way. */ }

    this.db.prepare('DELETE FROM backlog_attachments WHERE id = ?').run(id);
    this.syncAttachmentCount(attachment.backlog_task_id);
  }

  deleteByTaskId(backlogTaskId: string): void {
    const attachments = this.list(backlogTaskId);
    for (const attachment of attachments) {
      try {
        fs.unlinkSync(attachment.file_path);
      } catch { /* report-ok: the file is already gone, and the rows are removed either way. */ }
    }

    this.db.prepare('DELETE FROM backlog_attachments WHERE backlog_task_id = ?').run(backlogTaskId);
    this.syncAttachmentCount(backlogTaskId);

    // Try to clean up the empty attachments directory
    if (attachments.length > 0) {
      try {
        const dir = path.dirname(attachments[0].file_path);
        fs.rmdirSync(dir);
        // Also try to remove the parent backlog/<taskId> directory if empty
        fs.rmdirSync(path.dirname(dir));
      } catch { /* report-ok: rmdir refuses a folder that is not empty or is already gone. */ }
    }
  }

  getPathsForTask(backlogTaskId: string): string[] {
    const rows = this.db.prepare(
      'SELECT file_path FROM backlog_attachments WHERE backlog_task_id = ? ORDER BY created_at ASC'
    ).all(backlogTaskId) as Array<{ file_path: string }>;
    return rows.map((row) => row.file_path);
  }

  getDataUrl(id: string): string {
    const attachment = this.getById(id);
    if (!attachment) throw new RefusalError(`Backlog attachment ${id} not found`);

    const buffer = readAttachmentFile(attachment.file_path, attachment.filename);
    const base64 = buffer.toString('base64');
    return `data:${attachment.media_type};base64,${base64}`;
  }

  /**
   * Rewrite every row's path under `oldPrefix` to the same place under
   * `newPrefix`, for a project relocation. Returns how many rows changed.
   */
  rewritePathPrefix(oldPrefix: string, newPrefix: string): number {
    return rewriteFilePathPrefix(this.db, 'backlog_attachments', oldPrefix, newPrefix);
  }

  /**
   * Point rows a relocation before the prefix rewrite left at the old folder at
   * the same file in `projectPath` (see `healAttachmentRows`). Returns how many
   * rows changed.
   */
  healMovedFiles(projectPath: string): number {
    return healAttachmentRows(
      this.db,
      'backlog_attachments',
      'backlog_task_id',
      (backlogTaskId) => attachmentDir(projectPath, backlogTaskId),
      projectPath,
    );
  }

  /** Keep backlog_tasks.attachment_count in sync with actual attachment rows. */
  private syncAttachmentCount(backlogTaskId: string): void {
    const count = (this.db.prepare(
      'SELECT COUNT(*) as c FROM backlog_attachments WHERE backlog_task_id = ?'
    ).get(backlogTaskId) as { c: number }).c;
    this.db.prepare(
      'UPDATE backlog_tasks SET attachment_count = ? WHERE id = ?'
    ).run(count, backlogTaskId);
  }
}

/** Where a backlog item's attachments are written. */
function attachmentDir(projectPath: string, backlogTaskId: string): string {
  return path.join(projectPath, '.kangentic', 'backlog', backlogTaskId, 'attachments');
}
