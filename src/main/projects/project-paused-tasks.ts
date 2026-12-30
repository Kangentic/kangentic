import type { PausedTasksByProject, ProjectPausedTask, Session, Swimlane, SuspendedBy, Task } from '../../shared/types';
import { preferSessionForTask } from '../../shared/sessions/session-liveness';
import { isPausedTaskSession } from '../../shared/sessions/session-resume-eligibility';
import { getExistingProjectDb } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';

/**
 * The paused cards the project sidebar counts (#1366): every board card whose
 * footer reads Paused or Paused while idle, across every project, whichever
 * board is open.
 *
 * The session registry already spans every project, so which cards are paused
 * is a registry read. Only the words the tip shows (number, title, column) and
 * whether the card is still on the board (a Done move archives the task and
 * keeps its paused row) live in each project's database. So the tracker reads
 * the databases only when the set of paused sessions changes or a board write
 * was announced, never on the activity flips that fire `session-changed` many
 * times a second across a busy machine.
 */

/** A task's current session, when it is a pause that counts. */
export interface PausedSessionSource {
  projectId: string;
  taskId: string;
  sessionId: string;
  suspendedBy: SuspendedBy | null;
}

/**
 * The paused sessions the sidebar counts, one per task: the task's current
 * session as the board card picks it (`preferSessionForTask`), when that row is
 * a suspended task session whose start reached an agent. A row with a
 * `startBlockedReason` shows why its start failed on the card, not Paused.
 */
export function pausedSessionsOf(
  sessions: ReadonlyArray<Pick<Session, 'id' | 'taskId' | 'projectId' | 'status' | 'startedAt' | 'transient' | 'startBlockedReason' | 'suspendedBy'>>,
): PausedSessionSource[] {
  type SessionRow = (typeof sessions)[number];
  const currentByTaskId = new Map<string, SessionRow>();
  for (const session of sessions) {
    // A Command Terminal or a workflow's own agent belongs to no board card.
    if (session.transient || !session.taskId) continue;
    const current = currentByTaskId.get(session.taskId);
    currentByTaskId.set(session.taskId, current ? preferSessionForTask(current, session) : session);
  }
  const paused: PausedSessionSource[] = [];
  for (const session of currentByTaskId.values()) {
    if (!isPausedTaskSession(session) || session.startBlockedReason) continue;
    paused.push({
      projectId: session.projectId,
      taskId: session.taskId,
      sessionId: session.id,
      suspendedBy: session.suspendedBy ?? null,
    });
  }
  return paused;
}

/** One string per paused set: equal keys mean the registry half of the answer did not move. */
export function pausedSessionsKey(sources: ReadonlyArray<PausedSessionSource>): string {
  return sources
    .map((source) => `${source.projectId}|${source.taskId}|${source.sessionId}|${source.suspendedBy ?? ''}`)
    .sort()
    .join('\n');
}

/** What the tip needs from one project's database. */
export interface ProjectBoardRows {
  tasks: ReadonlyArray<Pick<Task, 'id' | 'display_id' | 'title' | 'swimlane_id' | 'position' | 'archived_at'>>;
  lanes: ReadonlyArray<Pick<Swimlane, 'id' | 'name' | 'position' | 'board_id'>>;
}

/** Reads one project's rows for the given tasks, or null when its database is gone. A seam for tests. */
export type ProjectBoardReader = (projectId: string, taskIds: readonly string[]) => ProjectBoardRows | null;

/**
 * Production reader. `getExistingProjectDb` never creates a file: a project
 * deleted under a session that is still listed must not come back as an empty
 * database. A project not opened yet this launch is opened, migrated and cached
 * like any other open, so this read can throw. The monitor's resolver is not
 * reused because it opens through `getProjectDb`, which does create one, and
 * builds far more than this reads.
 */
export function readProjectBoardRows(projectId: string, taskIds: readonly string[]): ProjectBoardRows | null {
  const db = getExistingProjectDb(projectId);
  if (!db) return null;
  const taskRepository = new TaskRepository(db);
  const tasks: Task[] = [];
  for (const taskId of taskIds) {
    const task = taskRepository.getById(taskId);
    if (task) tasks.push(task);
  }
  return { tasks, lanes: new SwimlaneRepository(db).listAll() };
}

/**
 * Joins the paused sessions to their cards. A card that is archived (in Done)
 * or gone is dropped, and so is a project whose database is gone. Each
 * project's list runs in board order: column, then the card's place in it.
 *
 * With `onReadFailure`, a project whose read throws is left out and reported
 * there, so one broken database does not take every other project's count with
 * it. Without it the throw reaches the caller.
 */
export function buildPausedTasksByProject(
  sources: ReadonlyArray<PausedSessionSource>,
  readRows: ProjectBoardReader,
  onReadFailure?: (projectId: string, error: unknown) => void,
): PausedTasksByProject {
  const sourcesByProject = new Map<string, PausedSessionSource[]>();
  for (const source of sources) {
    const list = sourcesByProject.get(source.projectId);
    if (list) list.push(source);
    else sourcesByProject.set(source.projectId, [source]);
  }
  const byProject: PausedTasksByProject = {};
  for (const [projectId, projectSources] of sourcesByProject) {
    const taskIds = projectSources.map((source) => source.taskId);
    let rows: ProjectBoardRows | null;
    if (onReadFailure) {
      try {
        rows = readRows(projectId, taskIds);
      } catch (error) { // report-ok: handed to onReadFailure; registerProjectPausedTasksHandlers reports it through handlerStepReporter
        onReadFailure(projectId, error);
        continue;
      }
    } else {
      rows = readRows(projectId, taskIds);
    }
    if (!rows) continue;
    const taskById = new Map(rows.tasks.map((task) => [task.id, task]));
    const laneById = new Map(rows.lanes.map((lane) => [lane.id, lane]));
    const entries: Array<{ entry: ProjectPausedTask; lanePosition: number; taskPosition: number }> = [];
    for (const source of projectSources) {
      const task = taskById.get(source.taskId);
      if (!task || task.archived_at) continue;
      const lane = laneById.get(task.swimlane_id);
      entries.push({
        entry: {
          taskId: task.id,
          displayId: task.display_id,
          title: task.title,
          columnName: lane?.name ?? '',
          boardId: lane?.board_id ?? null,
          suspendedBy: source.suspendedBy,
        },
        lanePosition: lane?.position ?? Number.MAX_SAFE_INTEGER,
        taskPosition: task.position,
      });
    }
    if (entries.length === 0) continue;
    entries.sort((left, right) => left.lanePosition - right.lanePosition || left.taskPosition - right.taskPosition);
    byProject[projectId] = entries.map(({ entry }) => entry);
  }
  return byProject;
}

export interface PausedTasksTracker {
  /** The current answer, rebuilt only when it can have changed. */
  current(): PausedTasksByProject;
  /** A board write was announced: the next `current()` re-reads the databases. */
  markBoardChanged(): void;
}

/**
 * Holds the last answer and the registry key it was built from. `current()`
 * scans the registry (an in-memory list) every time, and touches a database
 * only when that scan's key differs from the last one or a board write came in
 * since. An activity flip changes neither, so it costs one list scan.
 *
 * With `onReadFailure`, a project whose database read throws keeps the cards it
 * had in the last answer, and the failure is reported there. Its next read waits
 * for the next change to the paused set or the next board write: retrying on
 * every activity flip would re-open a locked or broken file several times a
 * second on main's thread.
 */
export function createPausedTasksTracker(deps: {
  listSessions: () => ReadonlyArray<Session>;
  readRows?: ProjectBoardReader;
  onReadFailure?: (error: unknown) => void;
}): PausedTasksTracker {
  const readRows = deps.readRows ?? readProjectBoardRows;
  let lastKey: string | null = null;
  let boardChanged = true;
  let cached: PausedTasksByProject = {};
  return {
    current(): PausedTasksByProject {
      const sources = pausedSessionsOf(deps.listSessions());
      const key = pausedSessionsKey(sources);
      if (key === lastKey && !boardChanged) return cached;
      // State moves only after a build that worked, so a throw (no
      // `onReadFailure`) is tried again on the next call rather than leaving the
      // old answer standing.
      const onReadFailure = deps.onReadFailure;
      const failedProjectIds: string[] = [];
      const next = buildPausedTasksByProject(
        sources,
        readRows,
        onReadFailure
          ? (projectId, error) => {
            failedProjectIds.push(projectId);
            onReadFailure(error);
          }
          : undefined,
      );
      for (const projectId of failedProjectIds) {
        const kept = cached[projectId];
        if (kept) next[projectId] = kept;
      }
      cached = next;
      lastKey = key;
      boardChanged = false;
      return cached;
    },
    markBoardChanged(): void {
      boardChanged = true;
    },
  };
}
