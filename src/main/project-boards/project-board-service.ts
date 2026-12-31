import { v4 as uuidv4 } from 'uuid';
import type { BoardColumnConfig, BoardProfile, CreatedProjectBoard, Project, ProjectBoard } from '../../shared/types';
import { FIRST_BOARD_NAME, boardNameTakenMessage, boardWithName } from '../../shared/board/project-boards';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { englishText } from '../../shared/i18n/english';
import { readBoardLanes, serializeColumn } from '../config/board-config/build-config';
import { importBoardColumns } from '../config/board-config/import-columns';
import { pruneDeletedColumnsFromProfiles } from '../config/board-config/prune-profile-references';
import { getProjectDb } from '../db/database';
import { DEFAULT_SWIMLANES } from '../db/migrations/default-data';
import { BoardRepository } from '../db/repositories/board-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { writeTransaction } from '../db/transaction';
import { handlerStepReporter } from '../ipc/helpers/handler-step-report';
import { announceTaskBoardChange, reloadInMainWindow } from '../ipc/helpers/task-write-announce';
import type { IpcContext } from '../ipc/ipc-context';

/**
 * Creating, copying, renaming and reordering a project's boards (#1075). The
 * left panel's IPC handlers and the MCP board tools both call these, so a board
 * an agent makes is the one a person would have made. Deleting one is in
 * `project-board-delete.ts`.
 *
 * Each takes the project it acts on, never the open one: the left panel and an
 * agent both reach boards of a project nobody has open.
 *
 * Not `src/main/boards/`, which is the tracker integrations.
 */

function requireProject(context: IpcContext, projectId: string): Project {
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new RefusalError(`Project ${projectId} not found`);
  return project;
}

export function boardRowOrThrow(boards: BoardRepository, boardId: string): ProjectBoard {
  const board = boards.getById(boardId);
  if (!board) throw new RefusalError('This board no longer exists.');
  return board;
}

/** `requireProject`, with its files taken in first when it is not open. Every board write starts here. */
export async function requireCurrentProject(context: IpcContext, projectId: string): Promise<Project> {
  const project = requireProject(context, projectId);
  await context.boardConfigManager.catchUpWithFiles(project.id, project.path);
  return project;
}

/** Tell every listener, the main window too, that a project's boards or their columns changed. */
export function announceBoards(context: IpcContext, projectId: string, columnIds: string[]): void {
  announceTaskBoardChange(context, projectId, { change: 'swimlane-updated', ids: columnIds });
  reloadInMainWindow(context, projectId);
}

function requireFreeName(boards: BoardRepository, name: string, exceptBoardId?: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new RefusalError('A board needs a name.');
  const taken = boardWithName(boards.list(), trimmed, exceptBoardId);
  if (taken) throw new RefusalError(englishText(boardNameTakenMessage(taken.name ?? FIRST_BOARD_NAME)));
  return trimmed;
}

function newSystemColumn(role: 'todo' | 'done'): BoardColumnConfig {
  const seeded = DEFAULT_SWIMLANES.find((column) => column.role === role);
  if (!seeded) throw new Error(`The default board has no ${role} column.`);
  return { id: uuidv4(), name: seeded.name, role, color: seeded.color, icon: seeded.icon };
}

/** Every board has a To Do first and a Done last, whatever it was copied from. */
function withSystemColumns(columns: BoardColumnConfig[]): BoardColumnConfig[] {
  return [
    ...(columns.some((column) => column.role === 'todo') ? [] : [newSystemColumn('todo')]),
    ...columns,
    ...(columns.some((column) => column.role === 'done') ? [] : [newSystemColumn('done')]),
  ];
}

/**
 * Add a board and its columns in one transaction, and name the home board when
 * this is the second. `alsoWrite` runs last inside it, so a throw there leaves
 * no board behind.
 */
function insertBoard(
  context: IpcContext,
  project: Project,
  input: { id: string; name: string; columns: BoardColumnConfig[]; alsoWrite?: () => void },
): CreatedProjectBoard {
  const db = getProjectDb(project.id);
  const boards = new BoardRepository(db);
  const created = writeTransaction(db, () => {
    const home = boards.home();
    const namedFirstBoard = home.name === null;
    if (namedFirstBoard) boards.rename(home.id, FIRST_BOARD_NAME);
    const board = boards.create({ id: input.id, name: input.name });
    const notes = importBoardColumns(project.id, board.id, input.columns);
    input.alsoWrite?.();
    return { board, namedFirstBoard, notes };
  })();
  const notSavedReason = context.boardConfigManager.writeBackForProject(project.id, project.path);
  announceBoards(context, project.id, new SwimlaneRepository(db).listForBoard(input.id).map((column) => column.id));
  return { ...created, notSavedReason };
}

/** A new board with a To Do and a Done column. */
export async function createProjectBoard(context: IpcContext, projectId: string, name: string): Promise<CreatedProjectBoard> {
  const project = await requireCurrentProject(context, projectId);
  const freeName = requireFreeName(new BoardRepository(getProjectDb(projectId)), name);
  return insertBoard(context, project, { id: uuidv4(), name: freeName, columns: withSystemColumns([]) });
}

/**
 * A new board with another board's columns, settings and automations, and none
 * of its tasks. Personal settings stay personal: the copies get their own
 * entries in `kangentic.local.json`.
 */
export async function duplicateProjectBoard(context: IpcContext, projectId: string, sourceBoardId: string, name: string): Promise<CreatedProjectBoard> {
  const project = await requireCurrentProject(context, projectId);
  const manager = context.boardConfigManager;
  const boards = new BoardRepository(getProjectDb(projectId));
  const source = boardRowOrThrow(boards, sourceBoardId);
  const freeName = requireFreeName(boards, name);
  manager.assertLocalColumnsCopyable(projectId, project.path);
  // Read as holding no Board Profile, it would leave the copy without its settings and not say so.
  manager.assertTeamFileReadable(project.path);

  const { lanes, laneById, automationsByLane, priorityLevels } = readBoardLanes(projectId, source.id);
  const copies = lanes.map((lane) => ({ sourceId: lane.id, sourceName: lane.name, id: uuidv4() }));
  const columns = lanes.map((lane, index): BoardColumnConfig => ({
    ...serializeColumn(lane, {
      automations: automationsByLane.get(lane.id) ?? [],
      existingColumn: null,
      targetNameOf: (laneId) => laneById.get(laneId)?.name,
      priorityLevels,
    }),
    id: copies[index].id,
  }));

  // Board Profiles key their settings by column. Written first, because a file
  // that cannot be written then refuses the copy before anything exists.
  const profileAccessors = {
    getBoardProfiles: () => manager.getBoardProfiles(project.path),
    setBoardProfiles: (profiles: BoardProfile[]) => manager.setBoardProfiles(profiles, project.path),
  };
  const profilesCopied = copyProfileEntries(profileAccessors, copies);
  const boardId = uuidv4();
  try {
    return insertBoard(context, project, {
      id: boardId,
      name: freeName,
      columns: withSystemColumns(columns),
      alsoWrite: () => manager.copyLocalColumns(projectId, project.path, source, { boardId, columns: copies }),
    });
  } catch (error) {
    if (profilesCopied) pruneBoardFromProfiles(context, project, copies.map((copy) => ({ id: copy.id, name: copy.sourceName })));
    throw error;
  }
}

/**
 * Drop a board's columns from every Board Profile. Returns why it could not,
 * and never throws: the board is gone by then, and the rest of its removal has
 * to go on. An entry left behind names a column that does not exist, which
 * nothing reads.
 */
export function pruneBoardFromProfiles(
  context: IpcContext,
  project: Project,
  columns: ReadonlyArray<{ id: string; name: string }>,
): string | null {
  const manager = context.boardConfigManager;
  const boardColumnIds = new Set(columns.map((column) => column.id));
  try {
    pruneDeletedColumnsFromProfiles(
      {
        getBoardProfiles: () => manager.getBoardProfiles(project.path),
        setBoardProfiles: (profiles) => manager.setBoardProfiles(profiles, project.path),
      },
      columns.map((column) => ({ columnId: column.id, columnName: column.name, boardColumnIds })),
    );
    return null;
  } catch (error) {
    handlerStepReporter.report(error, { tags: { area: 'project_boards', step: 'prune_profiles' } });
    return error instanceof Error ? error.message : String(error);
  }
}

/** Give each copied column the settings every Board Profile has for its source. Returns whether any had some. */
function copyProfileEntries(
  accessors: { getBoardProfiles: () => BoardProfile[]; setBoardProfiles: (profiles: BoardProfile[]) => void },
  copies: ReadonlyArray<{ sourceId: string; id: string }>,
): boolean {
  let copied = false;
  const profiles = accessors.getBoardProfiles().map((profile) => {
    const entries = copies.flatMap(({ sourceId, id }) => {
      const entry = profile.columns?.[sourceId];
      return entry ? [[id, structuredClone(entry)] as const] : [];
    });
    if (entries.length === 0) return profile;
    copied = true;
    return { ...profile, columns: { ...profile.columns, ...Object.fromEntries(entries) } };
  });
  if (copied) accessors.setBoardProfiles(profiles);
  return copied;
}

/**
 * Copy a board into another project, for an agent. Only what the source's team
 * shares goes along: `notes` says what was left out and what may not work
 * there.
 */
export async function copyBoardToProject(
  context: IpcContext,
  source: { projectId: string; boardId: string },
  target: { projectId: string; name: string },
): Promise<CreatedProjectBoard> {
  const sourceProject = await requireCurrentProject(context, source.projectId);
  const targetProject = await requireCurrentProject(context, target.projectId);
  const board = boardRowOrThrow(new BoardRepository(getProjectDb(source.projectId)), source.boardId);
  const freeName = requireFreeName(new BoardRepository(getProjectDb(target.projectId)), target.name);

  const team = context.boardConfigManager.teamColumnsOfBoard(source.projectId, sourceProject.path, board);
  const sourceColumnIds = new Set(team.columns.map((column) => column.id));
  const created = insertBoard(context, targetProject, {
    id: uuidv4(),
    name: freeName,
    columns: withSystemColumns(team.columns.map((column) => ({ ...structuredClone(column), id: uuidv4() }))),
  });

  const quoted = (names: string[]): string => names.map((name) => `"${name}"`).join(', ');
  const notes = [...created.notes];
  if (team.personalColumns.length > 0) {
    notes.push(`Left out, because only this computer's kangentic.local.json has them: ${quoted(team.personalColumns)}.`);
  }
  if (team.overriddenColumns.length > 0) {
    notes.push(`Copied with the team's settings, not this computer's own: ${quoted(team.overriddenColumns)}.`);
  }
  const profileNames = context.boardConfigManager.getBoardProfiles(sourceProject.path)
    .filter((profile) => Object.keys(profile.columns ?? {}).some((columnId) => sourceColumnIds.has(columnId)))
    .map((profile) => profile.name);
  if (profileNames.length > 0) notes.push(`Settings from these Board Profiles were not copied: ${quoted(profileNames)}.`);
  if (team.columns.some((column) => column.automations !== undefined)) {
    notes.push(`Its automations were copied as they are. Check that any script, label or address they name exists in ${targetProject.name}.`);
  }
  return { ...created, notes };
}

export async function renameProjectBoard(
  context: IpcContext,
  projectId: string,
  boardId: string,
  name: string,
): Promise<{ board: ProjectBoard; notSavedReason: string | null }> {
  const project = await requireCurrentProject(context, projectId);
  const boards = new BoardRepository(getProjectDb(projectId));
  boardRowOrThrow(boards, boardId);
  const board = boards.rename(boardId, requireFreeName(boards, name, boardId));
  const notSavedReason = context.boardConfigManager.writeBackForProject(project.id, project.path);
  announceBoards(context, projectId, []);
  return { board, notSavedReason };
}

/** `boardIds` is the whole new order. */
export async function reorderProjectBoards(context: IpcContext, projectId: string, boardIds: string[]): Promise<{ notSavedReason: string | null }> {
  const project = await requireCurrentProject(context, projectId);
  new BoardRepository(getProjectDb(projectId)).reorder(boardIds);
  const notSavedReason = context.boardConfigManager.writeBackForProject(project.id, project.path);
  announceBoards(context, projectId, []);
  return { notSavedReason };
}
