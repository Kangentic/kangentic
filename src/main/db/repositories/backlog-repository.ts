import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type {
  BacklogTask,
  BacklogTaskCreateInput,
  BacklogTaskUpdateInput,
  TaskIssueLink,
} from '../../../shared/types';
import { writeTransaction } from '../transaction';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { NO_CONNECTED_SERVERS, parseIssueLink, toTaskIssueLink, type IssueLinkServers } from '../../../shared/issue-links/issue-reference';
import { IssueLinkRepository } from './issue-link-repository';

/**
 * How many external ids one dedup query binds. The clause binds two parameters
 * per id, so this stays an order of magnitude under SQLite's bound-parameter
 * ceiling while keeping a single-page lookup to one round trip.
 */
const EXTERNAL_ID_QUERY_CHUNK = 400;

/** Row shape as stored in SQLite (labels is a JSON string). */
interface BacklogTaskRow {
  id: string;
  title: string;
  description: string;
  priority: number;
  labels: string;
  position: number;
  assignee: string | null;
  due_date: string | null;
  item_type: string | null;
  external_id: string | null;
  external_source: string | null;
  external_url: string | null;
  external_repository: string | null;
  sync_status: string | null;
  external_metadata: string | null;
  attachment_count: number;
  created_at: string;
  updated_at: string;
}

function rowToItem(row: BacklogTaskRow): BacklogTask {
  let labels: string[] = [];
  try {
    labels = JSON.parse(row.labels);
  } catch {
    // report-ok: malformed labels JSON in a column only Kangentic writes reads as no labels.
  }
  let externalMetadata: Record<string, unknown> | null = null;
  if (row.external_metadata) {
    try {
      externalMetadata = JSON.parse(row.external_metadata);
    } catch {
      // report-ok: malformed metadata JSON in a column only Kangentic writes reads as none.
    }
  }
  return {
    ...row,
    priority: row.priority,
    labels,
    external_metadata: externalMetadata,
  };
}

export class BacklogRepository {
  constructor(private db: Database.Database) {}

  list(): BacklogTask[] {
    const rows = this.db.prepare(
      'SELECT * FROM backlog_tasks ORDER BY position ASC'
    ).all() as BacklogTaskRow[];
    return rows.map(rowToItem);
  }

  getById(id: string): BacklogTask | undefined {
    const row = this.db.prepare(
      'SELECT * FROM backlog_tasks WHERE id = ?'
    ).get(id) as BacklogTaskRow | undefined;
    return row ? rowToItem(row) : undefined;
  }

  /**
   * One transaction, so an item never lands without the issue links it was
   * given. `issueLinkServers` are the connected self-managed servers its
   * `externalUrl` may be on: an import passes them, so a self-managed issue is
   * linked to the item too.
   */
  create(input: BacklogTaskCreateInput, issueLinkServers: IssueLinkServers = NO_CONNECTED_SERVERS): BacklogTask {
    return writeTransaction(this.db, () => this.createWithinTransaction(input, issueLinkServers))();
  }

  private createWithinTransaction(input: BacklogTaskCreateInput, issueLinkServers: IssueLinkServers): BacklogTask {
    const now = new Date().toISOString();
    const id = uuidv4();
    const maxPos = this.db.prepare(
      'SELECT COALESCE(MAX(position), -1) as max FROM backlog_tasks'
    ).get() as { max: number };
    const position = maxPos.max + 1;

    const row: BacklogTaskRow = {
      id,
      title: input.title,
      description: input.description ?? '',
      priority: input.priority ?? 0,
      labels: JSON.stringify(input.labels ?? []),
      position,
      assignee: input.assignee ?? null,
      due_date: input.dueDate ?? null,
      item_type: input.itemType ?? null,
      external_id: input.externalId ?? null,
      external_source: input.externalSource ?? null,
      external_url: input.externalUrl ?? null,
      external_repository: input.externalRepository ?? null,
      sync_status: input.syncStatus ?? null,
      external_metadata: input.externalMetadata ? JSON.stringify(input.externalMetadata) : null,
      attachment_count: 0,
      created_at: now,
      updated_at: now,
    };

    this.db.prepare(`
      INSERT INTO backlog_tasks (id, title, description, priority, labels, position, assignee, due_date, item_type, external_id, external_source, external_url, external_repository, sync_status, external_metadata, attachment_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.title, row.description, row.priority, row.labels, row.position,
      row.assignee, row.due_date, row.item_type,
      row.external_id, row.external_source, row.external_url, row.external_repository, row.sync_status,
      row.external_metadata, row.attachment_count, row.created_at, row.updated_at,
    );

    // An item keeps the issues it is linked to (a demoted task's). An imported
    // one is linked to the issue it came from.
    const imported = input.externalUrl ? parseIssueLink(input.externalUrl, issueLinkServers) : null;
    // The title is the tracker's own, read by the import a moment ago.
    const issueLinks: TaskIssueLink[] = input.issueLinks ?? (imported ? [toTaskIssueLink(imported, input.title)] : []);
    if (issueLinks.length > 0) new IssueLinkRepository(this.db).add({ backlogTaskId: id }, issueLinks);

    return rowToItem(row);
  }

  /** The issues an item is linked to, which a promote hands to its task. */
  listIssueLinks(id: string): TaskIssueLink[] {
    return new IssueLinkRepository(this.db).list({ backlogTaskId: id });
  }

  update(input: BacklogTaskUpdateInput): BacklogTask {
    const existing = this.getById(input.id);
    if (!existing) throw new RefusalError(`Backlog task ${input.id} not found`);

    const now = new Date().toISOString();
    const title = input.title ?? existing.title;
    const description = input.description ?? existing.description;
    const priority = input.priority ?? existing.priority;
    const labels = input.labels ?? existing.labels;

    this.db.prepare(`
      UPDATE backlog_tasks
      SET title = ?, description = ?, priority = ?, labels = ?, updated_at = ?
      WHERE id = ?
    `).run(title, description, priority, JSON.stringify(labels), now, input.id);

    return {
      ...existing,
      title,
      description,
      priority,
      labels,
      updated_at: now,
    };
  }

  delete(id: string): void {
    const item = this.getById(id);
    if (!item) return;
    writeTransaction(this.db, () => {
      this.db.prepare('DELETE FROM backlog_tasks WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM task_issue_links WHERE backlog_task_id = ?').run(id);
      // Shift positions down for tasks after the deleted one
      this.db.prepare(
        'UPDATE backlog_tasks SET position = position - 1 WHERE position > ?'
      ).run(item.position);
    })();
  }

  /**
   * Persist a new order. `movedId`, the row a drag moved, also has its `updated_at` stamped, so
   * the backlog's Updated column counts a reorder as activity. The rows it displaced keep theirs,
   * and a `movedId` that is not in `ids` stamps nothing.
   */
  reorder(ids: string[], movedId?: string): void {
    const updatePosition = this.db.prepare(
      'UPDATE backlog_tasks SET position = ? WHERE id = ?'
    );
    writeTransaction(this.db, () => {
      ids.forEach((id, index) => {
        updatePosition.run(index, id);
      });
      if (movedId && ids.includes(movedId)) {
        this.db.prepare('UPDATE backlog_tasks SET updated_at = ? WHERE id = ?')
          .run(new Date().toISOString(), movedId);
      }
    })();
  }

  bulkDelete(ids: string[]): void {
    if (ids.length === 0) return;
    writeTransaction(this.db, () => {
      const deleteStmt = this.db.prepare('DELETE FROM backlog_tasks WHERE id = ?');
      const deleteLinks = this.db.prepare('DELETE FROM task_issue_links WHERE backlog_task_id = ?');
      for (const id of ids) {
        deleteStmt.run(id);
        deleteLinks.run(id);
      }
      // Resequence all positions to remove gaps
      const remaining = this.db.prepare(
        'SELECT id FROM backlog_tasks ORDER BY position ASC'
      ).all() as Array<{ id: string }>;
      const updatePosition = this.db.prepare(
        'UPDATE backlog_tasks SET position = ? WHERE id = ?'
      );
      remaining.forEach((row, index) => {
        updatePosition.run(index, row.id);
      });
    })();
  }

  /** Rename a label across all backlog tasks. Returns count of modified tasks. */
  renameLabel(oldName: string, newName: string): number {
    const allItems = this.db.prepare(
      'SELECT id, labels FROM backlog_tasks'
    ).all() as Array<{ id: string; labels: string }>;

    let modifiedCount = 0;
    const now = new Date().toISOString();
    const updateStatement = this.db.prepare(
      'UPDATE backlog_tasks SET labels = ?, updated_at = ? WHERE id = ?'
    );

    writeTransaction(this.db, () => {
      for (const row of allItems) {
        let labels: string[];
        // report-ok: a row whose labels are not JSON, in a column only Kangentic writes, holds
        // no label to rename.
        try { labels = JSON.parse(row.labels); } catch { continue; }
        const index = labels.indexOf(oldName);
        if (index === -1) continue;
        labels[index] = newName;
        // Deduplicate in case newName already exists
        const unique = [...new Set(labels)];
        updateStatement.run(JSON.stringify(unique), now, row.id);
        modifiedCount++;
      }
    })();

    return modifiedCount;
  }

  /** Remove a label from all backlog tasks. Returns count of modified tasks. */
  deleteLabel(name: string): number {
    const allItems = this.db.prepare(
      'SELECT id, labels FROM backlog_tasks'
    ).all() as Array<{ id: string; labels: string }>;

    let modifiedCount = 0;
    const now = new Date().toISOString();
    const updateStatement = this.db.prepare(
      'UPDATE backlog_tasks SET labels = ?, updated_at = ? WHERE id = ?'
    );

    writeTransaction(this.db, () => {
      for (const row of allItems) {
        let labels: string[];
        // report-ok: a row whose labels are not JSON, in a column only Kangentic writes, holds
        // no label to remove.
        try { labels = JSON.parse(row.labels); } catch { continue; }
        const filtered = labels.filter((label) => label !== name);
        if (filtered.length === labels.length) continue;
        updateStatement.run(JSON.stringify(filtered), now, row.id);
        modifiedCount++;
      }
    })();

    return modifiedCount;
  }

  /** Remap task priorities using a mapping of old index -> new index. */
  remapPriorities(mapping: Record<number, number>): number {
    const allItems = this.db.prepare(
      'SELECT id, priority FROM backlog_tasks'
    ).all() as Array<{ id: string; priority: number }>;

    let modifiedCount = 0;
    const now = new Date().toISOString();
    const updateStatement = this.db.prepare(
      'UPDATE backlog_tasks SET priority = ?, updated_at = ? WHERE id = ?'
    );

    writeTransaction(this.db, () => {
      for (const row of allItems) {
        const newPriority = mapping[row.priority];
        if (newPriority !== undefined && newPriority !== row.priority) {
          updateStatement.run(newPriority, now, row.id);
          modifiedCount++;
        }
      }
    })();

    return modifiedCount;
  }

  /**
   * Find which external IDs from a given source are already imported.
   *
   * Scans both the backlog (`backlog_tasks`) AND promoted board tasks (`tasks`):
   * promoting a backlog item deletes its backlog row and carries the external
   * origin onto the board task, so a board-only match must still count as
   * "imported" to prevent re-importing the same issue. Archived board tasks are
   * intentionally included (they are recoverable, not deleted).
   *
   * With a `repository` (the saved source's), a row stamped with another
   * repository does not count (#872): two repository folders, or two GitHub
   * repos, can hold the same id. A row with none (imported before the column
   * existed, or made here) still matches by source alone, as it always did.
   */
  findByExternalIds(source: string, externalIds: string[], repository?: string | null): Set<string> {
    if (externalIds.length === 0) return new Set();
    const matched = new Set<string>();
    // Chunked, because the Import dialog's paint path passes the ENTIRE remote
    // cache rather than one page. The query binds two parameters per id (once per
    // unioned table), so a few thousand cached items would exceed SQLite's
    // bound-parameter ceiling and fail the read outright, and every distinct length
    // compiles a fresh statement. A fixed chunk bounds both.
    const repositoryKey = repository ?? null;
    // No repository asked for matches every row; otherwise a row of that
    // repository or of none. Bound twice per table, once for each `?`.
    const repositoryClause = 'AND (? IS NULL OR external_repository IS NULL OR external_repository = ?)';
    for (let start = 0; start < externalIds.length; start += EXTERNAL_ID_QUERY_CHUNK) {
      const chunk = externalIds.slice(start, start + EXTERNAL_ID_QUERY_CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.prepare(
        `SELECT external_id FROM backlog_tasks WHERE external_source = ? AND external_id IN (${placeholders}) ${repositoryClause}
       UNION
       SELECT external_id FROM tasks WHERE external_source = ? AND external_id IN (${placeholders}) ${repositoryClause}`
      ).all(source, ...chunk, repositoryKey, repositoryKey, source, ...chunk, repositoryKey, repositoryKey) as Array<{ external_id: string }>;
      for (const row of rows) matched.add(row.external_id);
    }
    return matched;
  }

  /**
   * Create a backlog task from an existing task's title/description.
   *
   * External origin (when present on a previously-imported task) is carried back
   * so a demote->reimport round-trip stays deduplicated, mirroring the promote path.
   */
  createFromTask(
    title: string,
    description: string,
    priority?: number,
    labels?: string[],
    externalOrigin?: { externalId: string | null; externalSource: string | null; externalUrl: string | null; externalRepository?: string | null },
    issueLinks?: TaskIssueLink[],
  ): BacklogTask {
    return this.create({
      title,
      description,
      priority: priority ?? 0,
      labels: labels ?? [],
      issueLinks,
      externalId: externalOrigin?.externalId ?? undefined,
      externalSource: externalOrigin?.externalSource ?? undefined,
      externalUrl: externalOrigin?.externalUrl ?? undefined,
      externalRepository: externalOrigin?.externalRepository ?? undefined,
    });
  }
}
