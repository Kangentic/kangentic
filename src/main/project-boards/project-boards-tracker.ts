import type Database from 'better-sqlite3';
import type { BoardsByProject, ProjectBoards, Session } from '../../shared/types';
import { getOpenProjectDb, peekProjectDb } from '../db/database';

/**
 * Every project's boards, for the project sidebar (#1075): its rows, each
 * board's task count, and which board a task with a session is on, so a board
 * row can show its own agents.
 *
 * The sidebar lists projects nobody has opened, so this reads databases that
 * are not open. It peeks at those (`peekProjectDb`) rather than opening them,
 * which would migrate and keep every one. A database from before boards has no
 * `boards` table and is left out, and the sidebar draws it as one board.
 *
 * A project is read again only after a board write there, or when the set of
 * its tasks with sessions changes. An activity flip costs one scan of the
 * session list.
 */

/** Reads one project's boards, and the board of each given task, or null when it has none to show. A seam for tests. */
export type ProjectBoardsReader = (projectId: string, taskIds: readonly string[]) => ProjectBoards | null;

export function readBoards(db: Database.Database, taskIds: readonly string[]): ProjectBoards | null {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'boards'").get() === undefined) return null;
  const rows = db.prepare('SELECT id, name, is_home FROM boards ORDER BY position ASC, rowid ASC').all() as Array<{ id: string; name: string | null; is_home: number }>;
  const homeId = rows.find((row) => row.is_home === 1)?.id;
  if (homeId === undefined) return null;
  // A column an older build added has no board, which reads as the home board.
  const counts = db.prepare(`
    SELECT COALESCE(lane.board_id, ?) AS board_id, COUNT(*) AS task_count
    FROM tasks task JOIN swimlanes lane ON lane.id = task.swimlane_id
    GROUP BY 1
  `).all(homeId) as Array<{ board_id: string; task_count: number }>;
  const countByBoard = new Map(counts.map((row) => [row.board_id, row.task_count]));
  const boardIdByTaskId: Record<string, string> = {};
  if (rows.length > 1) {
    const boardOfTask = db.prepare(`
      SELECT COALESCE(lane.board_id, ?) AS board_id
      FROM tasks task JOIN swimlanes lane ON lane.id = task.swimlane_id
      WHERE task.id = ?
    `);
    for (const taskId of taskIds) {
      const row = boardOfTask.get(homeId, taskId) as { board_id: string } | undefined;
      if (row) boardIdByTaskId[taskId] = row.board_id;
    }
  }
  return {
    boards: rows.map(({ id, name }) => ({ id, name, isHome: id === homeId, taskCount: countByBoard.get(id) ?? 0 })),
    boardIdByTaskId,
  };
}

export function readProjectBoards(projectId: string, taskIds: readonly string[]): ProjectBoards | null {
  const open = getOpenProjectDb(projectId);
  return open ? readBoards(open, taskIds) : peekProjectDb(projectId, (db) => readBoards(db, taskIds));
}

export interface ProjectBoardsTracker {
  current(): Promise<BoardsByProject>;
  /** A board write in this project: the next `current()` reads it again. */
  markChanged(projectId: string): void;
}

interface CachedBoards {
  boards: ProjectBoards | null;
  /** Read from a closed database with no boards table yet. Opening the project adds the table. */
  fromBeforeBoards: boolean;
  /** The tasks with sessions it was read for. */
  taskKey: string;
}

/**
 * Holds each project's last answer. A read that fails keeps the answer the
 * project had and is reported, and is not tried again until the project changes.
 */
export function createProjectBoardsTracker(deps: {
  listProjectIds: () => string[];
  listSessions: () => ReadonlyArray<Pick<Session, 'taskId' | 'projectId' | 'transient'>>;
  readBoards?: ProjectBoardsReader;
  isOpen?: (projectId: string) => boolean;
  onReadFailure: (error: unknown) => void;
}): ProjectBoardsTracker {
  const read = deps.readBoards ?? readProjectBoards;
  const isOpen = deps.isOpen ?? ((projectId: string) => getOpenProjectDb(projectId) !== undefined);
  const cache = new Map<string, CachedBoards>();
  const changed = new Set<string>();

  return {
    async current(): Promise<BoardsByProject> {
      const taskIdsByProject = new Map<string, Set<string>>();
      for (const session of deps.listSessions()) {
        // A Command Terminal or a workflow's own agent is on no board.
        if (session.transient || !session.taskId) continue;
        const taskIds = taskIdsByProject.get(session.projectId);
        if (taskIds) taskIds.add(session.taskId);
        else taskIdsByProject.set(session.projectId, new Set([session.taskId]));
      }
      const projectIds = deps.listProjectIds();
      let readOne = false;
      for (const projectId of projectIds) {
        const cached = cache.get(projectId);
        const taskIds = [...(taskIdsByProject.get(projectId) ?? [])].sort();
        const taskKey = taskIds.join('\n');
        // With one board, no task's board is ever asked for.
        const tasksMoved = cached !== undefined && cached.taskKey !== taskKey && (cached.boards?.boards.length ?? 0) > 1;
        const migratedSince = cached !== undefined && cached.fromBeforeBoards && isOpen(projectId);
        if (cached !== undefined && !changed.has(projectId) && !tasksMoved && !migratedSince) continue;
        // The first answer reads every project's file. One at a time, so a long
        // list never holds main for all of them at once.
        if (readOne) await new Promise<void>((resolve) => { setImmediate(resolve); });
        readOne = true;
        changed.delete(projectId);
        try {
          const boards = read(projectId, taskIds);
          cache.set(projectId, { boards, taskKey, fromBeforeBoards: boards === null && !isOpen(projectId) });
        } catch (error) { // report-ok: handed to onReadFailure; registerProjectBoardHandlers reports it through handlerStepReporter
          deps.onReadFailure(error);
          cache.set(projectId, { boards: cached?.boards ?? null, taskKey, fromBeforeBoards: false });
        }
      }
      const byProject: BoardsByProject = {};
      for (const projectId of projectIds) {
        const boards = cache.get(projectId)?.boards;
        if (boards) byProject[projectId] = boards;
      }
      const registered = new Set(projectIds);
      for (const projectId of [...cache.keys()]) if (!registered.has(projectId)) cache.delete(projectId);
      return byProject;
    },
    markChanged(projectId: string): void {
      changed.add(projectId);
    },
  };
}
