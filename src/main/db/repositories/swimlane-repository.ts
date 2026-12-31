import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { Swimlane, SwimlaneCreateInput, SwimlaneUpdateInput, SwimlaneRole, PermissionMode, SessionTarget, SessionSpawnStrategy } from '../../../shared/types';
import { normalizeSwimlaneRole } from '../../../shared/types';
import { isPlanApproval } from '../../../shared/workflows/plan-approval';
import { normalizeFirstMessage, normalizeFirstMessageCondition } from '../../../shared/automations/first-message';
import { normalizeTaskFilter, remapTaskFilterPriorities, taskFilterFromJson, taskFilterToJson } from '../../../shared/automations/automation-filter';
import { writeTransaction } from '../transaction';
import { BoardRepository, noteColumnEdited } from './board-repository';
import { renameAutomationColumnReferences } from './automation-repository';
import { RefusalError } from '../../../shared/error-reporting/refusal';

/** Raw row shape returned by better-sqlite3 for the swimlanes table. */
interface SwimlaneRow {
  id: string;
  // Resolved by SELECT_SWIMLANES: a row an older build wrote without one reads as the home board's.
  board_id: string;
  name: string;
  role: string | null;
  position: number;
  color: string;
  icon: string | null;
  is_archived: number;
  is_ghost: number;
  permission_mode: string | null;
  auto_spawn: number;
  auto_command: string | null;
  plan_exit_target_id: string | null;
  agent_override: string | null;
  model_override: string | null;
  effort_override: string | null;
  handoff_context: number;
  // NOT NULL DEFAULT in the schema, so always a string from a SELECT. mapRow keeps
  // a defensive `?? default` purely for rows read mid-migration.
  session_target: string;
  session_spawn_strategy: string;
  created_at: string;
  // Added via ALTER TABLE, so physically last in the row.
  description: string | null;
  // NOT NULL DEFAULT in the schema; mapRow keeps a defensive `?? default` for
  // rows read mid-migration.
  auto_command_mode: string;
  // NOT NULL DEFAULT 'manual'; narrowed in mapRow.
  plan_approval: string;
  // NULL means no limit; narrowed in mapRow.
  max_agents: number | null;
  // NOT NULL DEFAULT 1; undefined only on a row read mid-migration.
  first_message_enabled?: number;
  // NULL is the default first message; narrowed in mapRow.
  first_message: string | null;
  // The row's Condition (#1303): Task lines as filter JSON, and Evaluation text. NULL is none.
  first_message_filter?: string | null;
  first_message_condition?: string | null;
}

/**
 * Every column read. A column with no board, or one naming a board that is
 * gone, is on the home board, so no column and none of its tasks ever drop out
 * of a read. The columns come board by board, each in its own order.
 */
const SELECT_SWIMLANES = `
  SELECT lane.*, board.id AS board_id
  FROM swimlanes lane
  JOIN boards board ON board.id = COALESCE(
    (SELECT id FROM boards WHERE id = lane.board_id),
    (SELECT id FROM boards WHERE is_home = 1)
  )
`;
const SWIMLANE_ORDER = 'ORDER BY board.position ASC, board.rowid ASC, lane.position ASC, lane.rowid ASC';

/**
 * Delete a swimlane row and every DB reference that points at it, atomically.
 *
 * Three call sites need exactly this trio and used to each carry their own copy:
 * `SwimlaneRepository.delete`, `SwimlaneRepository.deleteEmptyGhosts`, and the
 * board-config reconciler (`apply-config.ts`), which deliberately bypasses
 * `delete()`'s guards so it can drop role-bearing lanes. Any fourth caller (the
 * MCP `delete_column` handler) would have forked it again, which is how a
 * reference gets missed.
 *
 * Deliberately NOT cleaned: `sessions.isolated_swimlane_id`. Null there MEANS
 * "main session" (see `SessionRepository.getLatestForTaskByTypeAndIsolation`), so
 * nulling a stale value would promote an isolated record into the main slot and
 * collide in the resume dedup key; deleting the rows would lose transcript
 * history. A stale id is inert - nothing ever matches a swimlane that is gone.
 *
 * Guards (role column, non-empty) belong to the CALLER, not here.
 */
export function deleteSwimlaneRowWithReferences(db: Database.Database, id: string): void {
  const tx = writeTransaction(db, () => {
    db.prepare('DELETE FROM swimlane_transitions WHERE from_swimlane_id = ? OR to_swimlane_id = ?').run(id, id);
    // The column's automations. `column_automations.swimlane_id` declares
    // ON DELETE CASCADE and `foreign_keys = ON` is set, so this is belt and
    // braces rather than the only mechanism. It is here anyway because every
    // other reference in this function is explicit, and a reader should not
    // have to know a pragma is on to know the rows go.
    db.prepare('DELETE FROM column_automations WHERE swimlane_id = ?').run(id);
    // Clear dangling plan_exit_target_id references
    db.prepare('UPDATE swimlanes SET plan_exit_target_id = NULL WHERE plan_exit_target_id = ?').run(id);
    db.prepare('DELETE FROM swimlanes WHERE id = ?').run(id);
  });
  tx();
}

export class SwimlaneRepository {
  constructor(private db: Database.Database) {}

  /**
   * The columns of every board, board by board. For a reader that looks columns
   * up by id or must see the whole project. A name, a role or "the next column"
   * means nothing across boards, so a reader of those asks `listForBoard`.
   */
  listAll(): Swimlane[] {
    const rows = this.db.prepare(`${SELECT_SWIMLANES} ${SWIMLANE_ORDER}`).all() as SwimlaneRow[];
    return rows.map(this.mapRow);
  }

  /** One board's columns, in order. */
  listForBoard(boardId: string): Swimlane[] {
    const rows = this.db.prepare(`${SELECT_SWIMLANES} WHERE board.id = ? ${SWIMLANE_ORDER}`).all(boardId) as SwimlaneRow[];
    return rows.map(this.mapRow);
  }

  /** The home board's columns, in order: the board a project always has. */
  listHome(): Swimlane[] {
    return this.listForBoard(new BoardRepository(this.db).home().id);
  }

  /** The columns of the board a column is on, or none for a column that is gone. */
  listForBoardOf(columnId: string): Swimlane[] {
    const column = this.getById(columnId);
    return column ? this.listForBoard(column.board_id) : [];
  }

  getById(id: string): Swimlane | undefined {
    const row = this.db.prepare(`${SELECT_SWIMLANES} WHERE lane.id = ?`).get(id) as SwimlaneRow | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  create(input: SwimlaneCreateInput & { id?: string; is_ghost?: boolean; role?: SwimlaneRole; position?: number }): Swimlane {
    const now = new Date().toISOString();
    const id = input.id ?? uuidv4();
    const boards = new BoardRepository(this.db);
    const boardId = input.board_id ?? boards.home().id;
    // No foreign key says so, and a column of no board shows nowhere.
    if (!boards.getById(boardId)) throw new RefusalError('This board no longer exists.');

    let insertPos: number;
    if (input.position !== undefined) {
      insertPos = input.position;
    } else {
      // Insert before the board's 'done' column (if any), otherwise at its end
      const boardColumns = this.listForBoard(boardId);
      const doneColumn = boardColumns.find((column) => column.role === 'done');

      if (doneColumn) {
        insertPos = doneColumn.position;
        // Shift done column (and anything after) up by one
        this.openSlot(boardId, insertPos);
      } else {
        insertPos = (boardColumns.at(-1)?.position ?? -1) + 1;
      }
    }

    const swimlane: Swimlane = {
      id,
      board_id: boardId,
      name: input.name,
      description: input.description ?? null,
      role: input.role ?? null,
      position: insertPos,
      color: input.color || '#3b82f6',
      icon: input.icon || null,
      is_archived: input.is_archived || false,
      is_ghost: input.is_ghost || false,
      permission_mode: input.permission_mode ?? null,
      auto_spawn: input.auto_spawn ?? true,
      auto_command: input.auto_command ?? null,
      auto_command_mode: input.auto_command_mode ?? 'immediate',
      first_message_enabled: input.first_message_enabled ?? true,
      first_message: normalizeFirstMessage(input.first_message),
      first_message_filter: normalizeTaskFilter(input.first_message_filter),
      first_message_condition: normalizeFirstMessageCondition(input.first_message_condition),
      plan_exit_target_id: input.plan_exit_target_id ?? null,
      plan_approval: input.plan_approval ?? 'manual',
      agent_override: input.agent_override ?? null,
      model_override: input.model_override ?? null,
      effort_override: input.effort_override ?? null,
      handoff_context: input.handoff_context ?? false,
      session_target: input.session_target ?? 'main',
      session_spawn_strategy: input.session_spawn_strategy ?? 'create_or_resume',
      max_agents: input.max_agents ?? null,
      created_at: now,
    };

    this.db.prepare(
      'INSERT INTO swimlanes (id, board_id, name, description, role, position, color, icon, is_archived, is_ghost, permission_mode, auto_spawn, auto_command, auto_command_mode, first_message_enabled, first_message, first_message_filter, first_message_condition, plan_exit_target_id, plan_approval, agent_override, model_override, effort_override, handoff_context, session_target, session_spawn_strategy, max_agents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(swimlane.id, swimlane.board_id, swimlane.name, swimlane.description, swimlane.role, swimlane.position, swimlane.color, swimlane.icon, swimlane.is_archived ? 1 : 0, swimlane.is_ghost ? 1 : 0, swimlane.permission_mode, swimlane.auto_spawn ? 1 : 0, swimlane.auto_command, swimlane.auto_command_mode, swimlane.first_message_enabled ? 1 : 0, swimlane.first_message, taskFilterToJson(swimlane.first_message_filter), swimlane.first_message_condition, swimlane.plan_exit_target_id, swimlane.plan_approval, swimlane.agent_override, swimlane.model_override, swimlane.effort_override, swimlane.handoff_context ? 1 : 0, swimlane.session_target, swimlane.session_spawn_strategy, swimlane.max_agents, swimlane.created_at);
    noteColumnEdited(this.db, swimlane.id);

    return swimlane;
  }

  /** Make room at a position of one board: the column there and those after it move up one. */
  openSlot(boardId: string, position: number): void {
    const shift = this.db.prepare('UPDATE swimlanes SET position = position + 1 WHERE id = ?');
    for (const column of this.listForBoard(boardId)) {
      if (column.position >= position) shift.run(column.id);
    }
  }

  update(input: SwimlaneUpdateInput): Swimlane {
    const existing = this.getById(input.id);
    if (!existing) throw new RefusalError(`Swimlane ${input.id} not found`);

    const updated = { ...existing };
    if (input.name !== undefined) updated.name = input.name;
    if (input.description !== undefined) updated.description = input.description;
    if (input.color !== undefined) updated.color = input.color;
    if (input.icon !== undefined) updated.icon = input.icon;
    if (input.position !== undefined) updated.position = input.position;
    if (input.is_archived !== undefined) updated.is_archived = input.is_archived;
    if (input.is_ghost !== undefined) updated.is_ghost = input.is_ghost;
    if (input.permission_mode !== undefined) updated.permission_mode = input.permission_mode;
    if (input.auto_spawn !== undefined) updated.auto_spawn = input.auto_spawn;
    if (input.auto_command !== undefined) updated.auto_command = input.auto_command;
    if (input.auto_command_mode !== undefined) updated.auto_command_mode = input.auto_command_mode;
    if (input.first_message_enabled !== undefined) updated.first_message_enabled = input.first_message_enabled;
    if (input.first_message !== undefined) updated.first_message = normalizeFirstMessage(input.first_message);
    if (input.first_message_filter !== undefined) updated.first_message_filter = normalizeTaskFilter(input.first_message_filter);
    if (input.first_message_condition !== undefined) updated.first_message_condition = normalizeFirstMessageCondition(input.first_message_condition);
    if (input.plan_exit_target_id !== undefined) updated.plan_exit_target_id = input.plan_exit_target_id;
    if (input.plan_approval !== undefined) updated.plan_approval = input.plan_approval;
    if (input.agent_override !== undefined) updated.agent_override = input.agent_override;
    if (input.model_override !== undefined) updated.model_override = input.model_override;
    if (input.effort_override !== undefined) updated.effort_override = input.effort_override;
    if (input.handoff_context !== undefined) updated.handoff_context = input.handoff_context;
    if (input.session_target !== undefined) updated.session_target = input.session_target;
    if (input.session_spawn_strategy !== undefined) updated.session_spawn_strategy = input.session_spawn_strategy;
    if (input.max_agents !== undefined) updated.max_agents = input.max_agents;

    // `role` is deliberately absent here, and from SwimlaneUpdateInput. A column's
    // role is identity, fixed at create: it decides which lane is the To Do slot and
    // which is Done, and reorder/delete guard on it. Making it settable would also
    // reopen the hole the read-path narrowing above closes, by giving a Board Manager
    // save a way to persist an arbitrary role string. A bad role already on disk is
    // repaired by the catch-all in runProjectMigrations, not from here.
    writeTransaction(this.db, () => {
      this.db.prepare(
        'UPDATE swimlanes SET name = ?, description = ?, color = ?, icon = ?, position = ?, is_archived = ?, is_ghost = ?, permission_mode = ?, auto_spawn = ?, auto_command = ?, auto_command_mode = ?, first_message_enabled = ?, first_message = ?, first_message_filter = ?, first_message_condition = ?, plan_exit_target_id = ?, plan_approval = ?, agent_override = ?, model_override = ?, effort_override = ?, handoff_context = ?, session_target = ?, session_spawn_strategy = ?, max_agents = ? WHERE id = ?'
      ).run(updated.name, updated.description, updated.color, updated.icon, updated.position, updated.is_archived ? 1 : 0, updated.is_ghost ? 1 : 0, updated.permission_mode, updated.auto_spawn ? 1 : 0, updated.auto_command, updated.auto_command_mode, updated.first_message_enabled ? 1 : 0, updated.first_message, taskFilterToJson(updated.first_message_filter), updated.first_message_condition, updated.plan_exit_target_id, updated.plan_approval, updated.agent_override, updated.model_override, updated.effort_override, updated.handoff_context ? 1 : 0, updated.session_target, updated.session_spawn_strategy, updated.max_agents, updated.id);
      noteColumnEdited(this.db, updated.id);
      // An automation that names this column (Move to column's Column) follows
      // the rename, in the same transaction, so a renamed column never strands
      // a row that pointed at it.
      if (existing.name !== updated.name) {
        renameAutomationColumnReferences(
          this.db,
          existing.name,
          updated.name,
          this.listForBoard(existing.board_id).map((column) => column.id),
        );
      }
    })();

    return updated;
  }

  /** `ids` is one board's new column order. The other boards' columns stay as they are. */
  reorder(ids: string[]): void {
    if (ids.length === 0) return;
    const allLanes = this.listForBoardOf(ids[0]);
    const boardColumnIds = new Set(allLanes.map((lane) => lane.id));
    if (ids.some((id) => !boardColumnIds.has(id))) {
      throw new RefusalError('A new column order can only name columns of one board.');
    }
    // Build a map of id → role for validation
    const roleById = new Map(allLanes.map((l) => [l.id, l.role]));

    // Validate locked column constraints:
    // 1. 'todo' must be at position 0
    const todoId = allLanes.find((lane) => lane.role === 'todo')?.id;
    if (todoId && ids[0] !== todoId) {
      throw new RefusalError('To Do column must remain at position 0.');
    }

    // 2. Custom columns (role=null) cannot be at position 0 (To Do slot)
    if (!roleById.get(ids[0])) {
      throw new RefusalError('Custom columns cannot be at the first position.');
    }

    const tx = writeTransaction(this.db, () => {
      const stmt = this.db.prepare('UPDATE swimlanes SET position = ? WHERE id = ?');
      ids.forEach((id, index) => {
        stmt.run(index, id);
      });
      noteColumnEdited(this.db, ids[0]);
    });
    tx();
  }

  delete(id: string): void {
    // Cannot delete system columns (backlog, done)
    const lane = this.getById(id);
    if (lane && lane.role) {
      throw new RefusalError(`Cannot delete the ${lane.role} column.`);
    }

    const taskCount = this.db.prepare('SELECT COUNT(*) as c FROM tasks WHERE swimlane_id = ?').get(id) as { c: number };
    if (taskCount.c > 0) {
      throw new RefusalError('Cannot delete swimlane with tasks. Move or delete tasks first.');
    }
    noteColumnEdited(this.db, id);
    deleteSwimlaneRowWithReferences(this.db, id);
  }

  /**
   * Remap every column's first message Task lines after the project's priority
   * levels were deleted or reordered, the same mapping the tasks and the
   * automation rows get. The caller runs it in the remap's transaction.
   */
  remapFirstMessageFilterPriorities(mapping: Readonly<Record<number, number>>): void {
    const rows = this.db.prepare('SELECT id, first_message_filter FROM swimlanes WHERE first_message_filter IS NOT NULL').all() as Array<{ id: string; first_message_filter: string | null }>;
    const update = this.db.prepare('UPDATE swimlanes SET first_message_filter = ? WHERE id = ?');
    for (const row of rows) {
      const remapped = remapTaskFilterPriorities(taskFilterFromJson(row.first_message_filter), mapping);
      update.run(taskFilterToJson(remapped), row.id);
    }
  }

  /** Put a column on another board. Only the `kangentic.json` apply does this, when the file has it there. */
  setBoard(id: string, boardId: string): void {
    this.db.prepare('UPDATE swimlanes SET board_id = ? WHERE id = ?').run(boardId, id);
  }

  /** Mark a swimlane as a ghost column (removed from team config but has tasks). */
  setGhost(id: string, isGhost: boolean): void {
    this.db.prepare('UPDATE swimlanes SET is_ghost = ? WHERE id = ?').run(isGhost ? 1 : 0, id);
  }

  /** Delete empty ghost columns. Returns number of ghosts removed. */
  deleteEmptyGhosts(): number {
    const ghosts = this.db.prepare('SELECT id FROM swimlanes WHERE is_ghost = 1').all() as Array<{ id: string }>;
    let removed = 0;
    for (const ghost of ghosts) {
      const taskCount = this.db.prepare('SELECT COUNT(*) as c FROM tasks WHERE swimlane_id = ?').get(ghost.id) as { c: number };
      if (taskCount.c === 0) {
        deleteSwimlaneRowWithReferences(this.db, ghost.id);
        removed++;
      }
    }
    return removed;
  }

  private mapRow(row: SwimlaneRow): Swimlane {
    return {
      id: row.id,
      board_id: row.board_id,
      name: row.name,
      description: row.description || null,
      // Narrowed, not asserted, for the same reason as auto_command_mode below.
      // The column is plain TEXT with no CHECK, and roles that left the union
      // ('planning', 'running') are still on disk wherever the one-shot migrations
      // that cleared them had already run. `as SwimlaneRole` let those through and
      // crashed the Board Manager's role-icon lookup.
      role: normalizeSwimlaneRole(row.role),
      position: row.position,
      color: row.color,
      icon: row.icon || null,
      is_archived: Boolean(row.is_archived),
      is_ghost: Boolean(row.is_ghost),
      permission_mode: (row.permission_mode as PermissionMode) ?? null,
      auto_spawn: Boolean(row.auto_spawn),
      auto_command: row.auto_command || null,
      // Narrowed, not asserted. `as AutoCommandMode` would let any string the
      // column happens to hold (raw SQL, a hand-edited row) through as a valid
      // mode, and since every consumer tests `=== 'deferred'` it would then act
      // as 'immediate' anyway - just without saying so. This makes that the
      // defined behavior rather than an accident of the comparison operator.
      auto_command_mode: row.auto_command_mode === 'deferred' ? 'deferred' : 'immediate',
      // A row read before the column existed has no value: the row is on.
      first_message_enabled: row.first_message_enabled !== 0,
      // Narrowed: a blank message or the default spelled out is the default.
      first_message: normalizeFirstMessage(row.first_message),
      first_message_filter: taskFilterFromJson(row.first_message_filter),
      first_message_condition: normalizeFirstMessageCondition(row.first_message_condition),
      plan_exit_target_id: row.plan_exit_target_id || null,
      // Narrowed like auto_command_mode: anything unknown is the safe default.
      plan_approval: isPlanApproval(row.plan_approval) ? row.plan_approval : 'manual',
      agent_override: row.agent_override || null,
      model_override: row.model_override || null,
      effort_override: row.effort_override || null,
      handoff_context: Boolean(row.handoff_context),
      session_target: (row.session_target as SessionTarget) ?? 'main',
      session_spawn_strategy: (row.session_spawn_strategy as SessionSpawnStrategy) ?? 'create_or_resume',
      // Narrowed: a limit under one would hold every task forever, and the
      // absent column on a row read mid-migration is no limit too.
      max_agents: row.max_agents && row.max_agents >= 1 ? row.max_agents : null,
      created_at: row.created_at,
    };
  }
}
