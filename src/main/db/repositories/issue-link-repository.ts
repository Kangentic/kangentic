import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { TaskIssueLink, TaskIssueLinkChanges } from '../../../shared/types';
import { issueLinkKey, type IssueTracker } from '../../../shared/issue-links/issue-reference';

/** Whose links a call reads or writes: a board task, or a Backlog item. */
export type IssueLinkOwner = { taskId: string } | { backlogTaskId: string };

/**
 * The column every task SELECT adds (`TaskRepository.SELECT_WITH_COUNT`): the
 * task's issue links as one JSON array, in the order linked. `rowToTask` reads
 * it with `parseIssueLinksColumn`.
 */
export const ISSUE_LINKS_SELECT_COLUMN = `(
  SELECT json_group_array(json_object(
    'url', ordered.url, 'tracker', ordered.tracker, 'issue_id', ordered.issue_id,
    'display_id', ordered.display_id, 'repository', ordered.repository, 'title', ordered.title
  ))
  FROM (SELECT * FROM task_issue_links WHERE task_id = t.id ORDER BY position, created_at) ordered
) AS issue_links_json`;

const TRACKERS: ReadonlySet<string> = new Set<IssueTracker>(['github', 'azuredevops', 'jira', 'linear', 'gitlab', 'trello', 'bitbucket']);

function isIssueLink(value: unknown): value is TaskIssueLink {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.url === 'string'
    && typeof candidate.tracker === 'string' && TRACKERS.has(candidate.tracker)
    && typeof candidate.issue_id === 'string'
    && typeof candidate.display_id === 'string'
    && (candidate.repository === null || typeof candidate.repository === 'string')
    && (candidate.title === null || typeof candidate.title === 'string');
}

/** The links `ISSUE_LINKS_SELECT_COLUMN` read, or none for a row read without it. */
export function parseIssueLinksColumn(json: string | null | undefined): TaskIssueLink[] {
  // Most tasks have no links, and the subselect still returns '[]' for them.
  if (!json || json === '[]') return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter(isIssueLink) : [];
  } catch { // report-ok: SQLite built this JSON itself; a row it cannot read shows no issue rather than failing the board
    return [];
  }
}

interface IssueLinkRow {
  id: string;
  url: string;
  tracker: string;
  issue_id: string;
  display_id: string;
  repository: string | null;
  title: string | null;
}

/** A row as a link, before `isIssueLink` checks its tracker. */
function rowToLink(row: IssueLinkRow): TaskIssueLink {
  return {
    url: row.url,
    tracker: row.tracker as IssueTracker,
    issue_id: row.issue_id,
    display_id: row.display_id,
    repository: row.repository,
    title: row.title,
  };
}

function ownerColumn(owner: IssueLinkOwner): { column: 'task_id' | 'backlog_task_id'; id: string } {
  return 'taskId' in owner ? { column: 'task_id', id: owner.taskId } : { column: 'backlog_task_id', id: owner.backlogTaskId };
}

/**
 * The tracker issues tasks and Backlog items are linked to (#1317). The links
 * are Kangentic's own record: nothing here writes to a tracker.
 */
export class IssueLinkRepository {
  constructor(private readonly db: Database.Database) {}

  list(owner: IssueLinkOwner): TaskIssueLink[] {
    const { column, id } = ownerColumn(owner);
    const rows = this.db.prepare(`SELECT * FROM task_issue_links WHERE ${column} = ? ORDER BY position, created_at`).all(id) as IssueLinkRow[];
    return rows.map(rowToLink).filter(isIssueLink);
  }

  /** Adds each link the owner does not already have, after its last one. Returns how many were added. */
  add(owner: IssueLinkOwner, links: readonly TaskIssueLink[]): number {
    const { column, id } = ownerColumn(owner);
    const last = this.db.prepare(`SELECT COALESCE(MAX(position), -1) AS position FROM task_issue_links WHERE ${column} = ?`).get(id) as { position: number };
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO task_issue_links (id, task_id, backlog_task_id, tracker, issue_id, display_id, repository, url, title, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    // The unique index compares urls, and one issue can have two (`issueLinkKey`).
    const heldKeys = new Set(this.list(owner).map((link) => issueLinkKey(link.url)));
    let position = last.position;
    let added = 0;
    for (const link of links) {
      const key = issueLinkKey(link.url);
      if (heldKeys.has(key)) continue;
      heldKeys.add(key);
      position += 1;
      const result = insert.run(
        uuidv4(),
        column === 'task_id' ? id : null,
        column === 'backlog_task_id' ? id : null,
        link.tracker, link.issue_id, link.display_id, link.repository, link.url, link.title, position, now,
      );
      added += result.changes;
    }
    return added;
  }

  /** Takes links off the owner, by url. Returns how many were removed. */
  remove(owner: IssueLinkOwner, urls: readonly string[]): number {
    const { column, id } = ownerColumn(owner);
    const statement = this.db.prepare(`DELETE FROM task_issue_links WHERE ${column} = ? AND url = ?`);
    let removed = 0;
    for (const url of urls) removed += statement.run(id, url).changes;
    return removed;
  }

  /** Removes, then adds. The caller holds the transaction. */
  apply(owner: IssueLinkOwner, changes: TaskIssueLinkChanges): boolean {
    const removed = changes.remove?.length ? this.remove(owner, changes.remove) : 0;
    const added = changes.add?.length ? this.add(owner, changes.add) : 0;
    return removed + added > 0;
  }

  /**
   * Links whose title is not known yet, for the pass that looks titles up
   * later: one row per url, newest first, up to `limit` urls. `skipUrls` are
   * passed over before the limit counts, so links that never answer cannot
   * hold every place in the pass ahead of older ones that would.
   */
  listUntitled(limit: number, skipUrls: ReadonlySet<string> = new Set()): Array<TaskIssueLink & { taskId: string | null; backlogTaskId: string | null }> {
    // The url breaks a tie: every link an upgrade seeded shares one created_at.
    const rows = this.db.prepare(`
      SELECT * FROM task_issue_links WHERE title IS NULL ORDER BY created_at DESC, url
    `).all() as Array<IssueLinkRow & { task_id: string | null; backlog_task_id: string | null }>;
    const seen = new Set<string>();
    const untitled: Array<TaskIssueLink & { taskId: string | null; backlogTaskId: string | null }> = [];
    for (const row of rows) {
      if (untitled.length >= limit) break;
      if (seen.has(row.url) || skipUrls.has(row.url)) continue;
      seen.add(row.url);
      const link = { ...rowToLink(row), taskId: row.task_id, backlogTaskId: row.backlog_task_id };
      if (isIssueLink(link)) untitled.push(link);
    }
    return untitled;
  }

  /** Fills in a title found later, on every owner's copy of the link. Returns the board tasks it touched. */
  setTitle(url: string, title: string): string[] {
    const taskIds = (this.db.prepare('SELECT DISTINCT task_id FROM task_issue_links WHERE url = ? AND title IS NULL AND task_id IS NOT NULL').all(url) as Array<{ task_id: string }>)
      .map((row) => row.task_id);
    this.db.prepare('UPDATE task_issue_links SET title = ? WHERE url = ? AND title IS NULL').run(title, url);
    return taskIds;
  }

  /** Hands every link from one owner to another, as a promote or a demote does. The caller holds the transaction. */
  move(from: IssueLinkOwner, to: IssueLinkOwner): void {
    const links = this.list(from);
    if (links.length === 0) return;
    this.add(to, links);
    this.deleteAll(from);
  }

  deleteAll(owner: IssueLinkOwner): void {
    const { column, id } = ownerColumn(owner);
    this.db.prepare(`DELETE FROM task_issue_links WHERE ${column} = ?`).run(id);
  }
}
