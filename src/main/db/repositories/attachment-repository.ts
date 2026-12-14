import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { TaskAttachment } from '../../../shared/types';
import { attachmentDiskName } from '../attachment-filename';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { healAttachmentRows, readAttachmentFile, rewriteFilePathPrefix } from './attachment-paths';

export class AttachmentRepository {
  constructor(private db: Database.Database) {}

  list(taskId: string): TaskAttachment[] {
    return this.db.prepare(
      'SELECT * FROM task_attachments WHERE task_id = ? ORDER BY created_at ASC'
    ).all(taskId) as TaskAttachment[];
  }

  getById(id: string): TaskAttachment | undefined {
    return this.db.prepare(
      'SELECT * FROM task_attachments WHERE id = ?'
    ).get(id) as TaskAttachment | undefined;
  }

  add(
    projectPath: string,
    taskId: string,
    filename: string,
    base64Data: string,
    mediaType: string,
  ): TaskAttachment {
    const id = uuidv4();
    const now = new Date().toISOString();

    const diskName = attachmentDiskName(id, filename);

    const attachDir = attachmentDir(projectPath, taskId);
    // sync-write-ok: this write precedes the INSERT below, so it must throw
    // rather than degrade - swallowing it would leave a DB row pointing at a
    // file that was never written. Two callers, both now catching: the
    // ATTACHMENT_ADD handler (rejects the invoke; useAttachments.ts toasts
    // it) for the task-detail add, and TASK_CREATE's pendingAttachments loop
    // (task-crud.ts) for the New Task dialog, whose NewTaskDialog.tsx catch
    // now toasts it too.
    fs.mkdirSync(attachDir, { recursive: true });

    const filePath = path.join(attachDir, diskName);
    const buffer = Buffer.from(base64Data, 'base64');
    // sync-write-ok: same reason as the mkdir above.
    fs.writeFileSync(filePath, buffer);

    const attachment: TaskAttachment = {
      id,
      task_id: taskId,
      filename,
      file_path: filePath,
      media_type: mediaType,
      size_bytes: buffer.length,
      created_at: now,
    };

    this.db.prepare(`
      INSERT INTO task_attachments (id, task_id, filename, file_path, media_type, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(attachment.id, attachment.task_id, attachment.filename, attachment.file_path, attachment.media_type, attachment.size_bytes, attachment.created_at);

    return attachment;
  }

  remove(id: string): void {
    const attachment = this.getById(id);
    if (!attachment) return;

    // Delete file from disk
    try {
      fs.unlinkSync(attachment.file_path);
    } catch { /* report-ok: the file is already gone, and the row is removed either way. */ }

    this.db.prepare('DELETE FROM task_attachments WHERE id = ?').run(id);
  }

  deleteByTaskId(taskId: string): void {
    const attachments = this.list(taskId);
    for (const attachment of attachments) {
      try {
        fs.unlinkSync(attachment.file_path);
      } catch { /* report-ok: the file is already gone, and the rows are removed either way. */ }
    }

    this.db.prepare('DELETE FROM task_attachments WHERE task_id = ?').run(taskId);

    // Try to clean up the empty attachments directory
    if (attachments.length > 0) {
      try {
        const dir = path.dirname(attachments[0].file_path);
        fs.rmdirSync(dir);
        // Also try to remove the parent tasks/<taskId> directory if empty
        fs.rmdirSync(path.dirname(dir));
      } catch { /* report-ok: rmdir refuses a folder that is not empty or is already gone. */ }
    }
  }

  getPathsForTask(taskId: string): string[] {
    const rows = this.db.prepare(
      'SELECT file_path FROM task_attachments WHERE task_id = ? ORDER BY created_at ASC'
    ).all(taskId) as Array<{ file_path: string }>;
    return rows.map((r) => r.file_path);
  }

  getDataUrl(id: string): string {
    const attachment = this.getById(id);
    if (!attachment) throw new RefusalError(`Attachment ${id} not found`);

    const buffer = readAttachmentFile(attachment.file_path, attachment.filename);
    const base64 = buffer.toString('base64');
    return `data:${attachment.media_type};base64,${base64}`;
  }

  /**
   * Rewrite every row's path under `oldPrefix` to the same place under
   * `newPrefix`, for a project relocation. Covers archived tasks, since it reads
   * the whole table. Returns how many rows changed.
   */
  rewritePathPrefix(oldPrefix: string, newPrefix: string): number {
    return rewriteFilePathPrefix(this.db, 'task_attachments', oldPrefix, newPrefix);
  }

  /**
   * Point rows a relocation before the prefix rewrite left at the old folder at
   * the same file in `projectPath`, once the old file is gone and the new one is
   * there. Rows already under `projectPath` cost no disk read. Returns how many
   * rows changed.
   */
  healMovedFiles(projectPath: string): number {
    return healAttachmentRows(this.db, 'task_attachments', 'task_id', (taskId) => attachmentDir(projectPath, taskId), projectPath);
  }
}

/** Where a task's attachments are written. */
function attachmentDir(projectPath: string, taskId: string): string {
  return path.join(projectPath, '.kangentic', 'tasks', taskId, 'attachments');
}
