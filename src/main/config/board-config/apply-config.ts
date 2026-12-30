import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { v4 as uuidv4 } from 'uuid';
import { SwimlaneRepository, deleteSwimlaneRowWithReferences } from '../../db/repositories/swimlane-repository';
import { ActionRepository } from '../../db/repositories/action-repository';
import { getProjectDb } from '../../db/database';
import type { BoardColumnConfig, BoardConfig, PlanApproval, SwimlaneRole } from '../../../shared/types';
import { normalizeSwimlaneRole } from '../../../shared/types';
import {
  allFileColumns,
  collectBoardWarnings,
  describeVersion,
  fileNamesBoards,
  isLegacyPermissionValue,
  isNewerFileFormat,
  legacyKeyReadable,
  newerFormatReason,
  readObjectList,
  validateBoardConfig,
} from './config-helpers';
import { BOARD_FILTER_SHAPE } from '../../../shared/automations/automation-filter';
import { englishText } from '../../../shared/i18n/english';
import type { TextTranslator } from '../../../shared/i18n/text';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { configDeclaresAutomations, configIsAutomationAware, planColumnAutomations } from './apply-automations';
import { boardPriorityLevels } from './priority-levels';
import { claimBoardSections, columnIdsInFile, isUnknownBoardFile, UNKNOWN_BOARD_REASON } from './board-sections';
import { BoardRepository } from '../../db/repositories/board-repository';
import { writeTransaction } from '../../db/transaction';
import { COLUMN_FIELD_DEFAULTS } from './column-field-defaults';
import { readFirstMessageConfig, type FirstMessageConditionProblem } from '../../../shared/automations/first-message';

/**
 * Column keys, by column id, whose value must be reset to the default rather
 * than kept from the database. Apply reads an absent key as "keep what is
 * here", so a key removed from `kangentic.local.json` would otherwise leave
 * the personal value on the lane, and the next write-back would copy it into
 * `kangentic.json`. Only keys the team column does not set are listed: for the
 * rest the merge already carries the team value.
 */
export type ColumnFieldResets = Map<string, Set<keyof BoardColumnConfig>>;

/**
 * Apply a BoardConfig (already loaded + merged from kangentic.json and
 * kangentic.local.json) as the source of truth for the project's SQLite
 * database. One-way sync from config -> DB. If the DB has drift, the
 * config wins.
 *
 * Runs inside a single DB transaction so partial failures don't leave
 * the board in a weird state. Returns a list of warnings for the
 * renderer to surface (duplicate names, missing system columns, etc.).
 *
 * Key invariants enforced here:
 *   - "To Do" role exists and is the first column.
 *   - "Done" role exists and is the last column.
 *   - Columns present in the DB but absent from config are either
 *     ghosted (if they hold tasks) or deleted (if empty), but only
 *     when the config uses id-tracked columns. Hand-written configs
 *     without ids are treated as additive to avoid wiping the DB.
 *   - Each board in the file is applied to its own board here
 *     (`claimBoardSections`). A board a file's `boards` no longer lists
 *     loses its columns the same way, and goes once it has none. A task
 *     is never deleted.
 *   - Action and transition reconciliation mirrors the same additive-
 *     vs-destructive rule based on id presence.
 *
 * Pure in the sense that it touches only the DB (via repositories) and
 * the passed-in config object - no file I/O, no network.
 *
 * `translate` is the language the warnings come back in: the UI's for the
 * board's banner, English for an agent.
 *
 * `applied` is false when nothing reached the database (no config, or one the
 * validator rejected), so a caller can tell the `resetFields` it passed were
 * never used.
 */
export function applyBoardConfigToDb(
  projectId: string,
  effectiveConfig: BoardConfig | null,
  options: { resetFields?: ColumnFieldResets; translate?: TextTranslator } = {},
): { warnings: string[]; applied: boolean } {
  const translate = options.translate ?? englishText;
  const warnings = collectBoardWarnings(translate);
  if (!effectiveConfig) return { warnings: warnings.lines, applied: false };

  const fatalError = validateBoardConfig(effectiveConfig, translate);
  if (fatalError) {
    return { warnings: [fatalError], applied: false };
  }

  const config = effectiveConfig;
  if (isUnknownBoardFile(projectId, config)) return { warnings: [translate(UNKNOWN_BOARD_REASON)], applied: false };
  const resetFields: ColumnFieldResets = options.resetFields ?? new Map();
  const db = getProjectDb(projectId);
  const swimlaneRepo = new SwimlaneRepository(db);
  const boardRepo = new BoardRepository(db);
  const actionRepo = new ActionRepository(db);
  const automationRepo = new AutomationRepository(db);

  // A newer file applies as far as this build can read it. Its writers refuse
  // (`readProblem` in board-config-manager.ts), and a row it cannot fully read
  // keeps its column's current automations (`planColumnAutomations`).
  if (isNewerFileFormat(config.version)) {
    warnings.push(newerFormatReason(config.version));
  }

  // The top-level lists an older format wrote. Read only where that format
  // still carries them; past it they are skipped, and said so.
  const version = describeVersion(config.version);
  const actionsReadable = legacyKeyReadable('actions', config.version);
  const transitionsReadable = legacyKeyReadable('transitions', config.version);
  if (!actionsReadable && config.actions !== undefined) {
    warnings.push(retiredTopLevelList('actions', version));
  }
  if (!transitionsReadable && config.transitions !== undefined) {
    warnings.push(retiredTopLevelList('transitions', version));
  }
  // Every shortcut shows in the header and the menu now. A format 4 file's
  // `display` is read and dropped quietly; a newer file that still has one says so.
  if (!legacyKeyReadable('shortcutDisplay', config.version)
    && readObjectList<Record<string, unknown>>(config.shortcuts).some((shortcut) => shortcut.display !== undefined)) {
    warnings.push(msg`kangentic.json uses a shortcut display, which file format ${{ version }} no longer reads. Every shortcut shows in the header and the menu.`);
  }
  const fileActions = actionsReadable ? (config.actions || []) : [];
  const fileTransitions = transitionsReadable ? (config.transitions || []) : [];

  const transaction = writeTransaction(db, () => {
    // An edit to a board this file does not list still has to reach a file.
    const boardsNeedingWrite = boardRepo.idsNeedingWrite();
    const sections = claimBoardSections(boardRepo, swimlaneRepo.listAll(), config);
    const existingLanes = swimlaneRepo.listAll();
    const existingById = new Map(existingLanes.map((lane) => [lane.id, lane]));
    const firstMessagePriorityLevels = boardPriorityLevels(projectId);
    const automationsReset = (columnId: string | undefined): boolean =>
      columnId !== undefined && resetFields.get(columnId)?.has('automations') === true;
    const fileColumns = allFileColumns(config);
    const appliesAutomations = configDeclaresAutomations(fileColumns) || fileColumns.some((column) => automationsReset(column.id));
    // Whether an absent `automations` key means "none" or "this writer did not
    // know about them". Only a file that uses the key somewhere earns the
    // first reading; see `configIsAutomationAware`.
    const automationAware = configIsAutomationAware(fileColumns);

    for (const { boardId, columns } of sections) {
      // Normalize legacy role: "backlog" → "todo" (backlog is now a separate view).
      // This one PROMOTES rather than drops, so it has to run before the catch-all
      // below - nulling it instead would leave the board with no To Do role, and the
      // hasTodo check further down would then prepend a second To Do column.
      for (const column of columns) {
        if (column.role === 'backlog' as SwimlaneRole) {
          column.role = 'todo';
          if (column.name === 'Backlog') column.name = 'To Do';
        }
      }

      // Anything still outside the union is a column this build does not know as a
      // system column, so it becomes a custom column. Without this, a teammate's
      // kangentic.json could write an arbitrary role string straight into SQLite (the
      // column has no CHECK constraint) where nothing could later repair it: update()
      // does not write role. That is how a role reached the renderer's two-key icon
      // map and crashed the Board Manager.
      for (const column of columns) {
        // Read through `unknown`: the declared type says `SwimlaneRole | undefined`, but
        // this value came from JSON.parse, so `"role": null` arrives as a real null.
        // A column with no role is already a custom column, so only a role that was
        // actually present and failed the union is worth warning about.
        const declaredRole: unknown = column.role;
        const normalized = normalizeSwimlaneRole(declaredRole);
        if (normalized === null && declaredRole !== undefined && declaredRole !== null) {
          const columnName = column.name;
          const role = String(declaredRole);
          warnings.push(msg`Column "${{ columnName }}" has an unknown role "${{ role }}". Treated as a custom column.`);
        }
        column.role = normalized ?? undefined;
      }

      // Permission keys an older format wrote. `migrateBoardColumnFields`
      // converts them where the file's format still carries them and leaves them
      // otherwise, so what is left here is retired: the column keeps its current
      // permission mode rather than take an old value no mode is named.
      for (const column of columns) {
        const legacyFields = column as unknown as Record<string, unknown>;
        const columnName = column.name;
        if (legacyFields.permissionStrategy !== undefined && !legacyKeyReadable('permissionStrategy', config.version)) {
          warnings.push(msg`Column "${{ columnName }}" uses permissionStrategy, which file format ${{ version }} no longer reads. Kept its current permission mode.`);
        }
        if (isLegacyPermissionValue(column.permissionMode) && !legacyKeyReadable('legacyPermissionValue', config.version)) {
          warnings.push(msg`Column "${{ columnName }}" uses an old permissionMode value, which file format ${{ version }} no longer reads. Kept its current permission mode.`);
          column.permissionMode = undefined;
        }
      }

      const hasTodo = columns.some((column) => column.role === 'todo');
      if (!hasTodo) {
        const existingTodo = existingLanes.find((lane) => lane.board_id === boardId && lane.role === 'todo');
        columns.unshift({
          id: existingTodo?.id,
          name: existingTodo?.name ?? 'To Do',
          role: 'todo',
          icon: 'layers',
          color: '#6b7280',
          autoSpawn: false,
        });
        warnings.push(msg`kangentic.json is missing a To Do column. Added default.`);
      }

      const hasDone = columns.some((column) => column.role === 'done');
      if (!hasDone) {
        const existingDone = existingLanes.find((lane) => lane.board_id === boardId && lane.role === 'done');
        columns.push({
          id: existingDone?.id,
          name: existingDone?.name ?? 'Done',
          role: 'done',
          icon: 'circle-check-big',
          color: '#10b981',
          autoSpawn: false,
          archived: true,
        });
        warnings.push(msg`kangentic.json is missing a done column. Added default.`);
      }

      // Enforce position: To Do first, Done last.
      const todoIndex = columns.findIndex((column) => column.role === 'todo');
      if (todoIndex > 0) {
        const [todoColumn] = columns.splice(todoIndex, 1);
        columns.unshift(todoColumn);
        warnings.push(msg`To Do column must be first. Position corrected.`);
      }

      const doneIndex = columns.findIndex((column) => column.role === 'done');
      if (doneIndex >= 0 && doneIndex < columns.length - 1) {
        const [doneColumn] = columns.splice(doneIndex, 1);
        columns.push(doneColumn);
        warnings.push(msg`Done column must be last. Position corrected.`);
      }

      // --- Reconcile columns ---
      for (let index = 0; index < columns.length; index++) {
        const columnConfig = columns[index];
        const existing = columnConfig.id ? existingById.get(columnConfig.id) : undefined;

        const isTodo = columnConfig.role === 'todo';
        const isDone = columnConfig.role === 'done';
        // Not `?? existing` like its siblings: build omits the default, so a
        // teammate turning Automatic off removes the key, and keeping the old
        // value would leave plans approving on every other machine. An absent
        // key is Manual.
        const planApproval: PlanApproval = !isTodo && !isDone && columnConfig.planApproval === 'automatic' ? 'automatic' : 'manual';
        // An absent key is no limit, not "keep what is here": no limit is what
        // build-config omits, so a teammate turning the limit off must reach this
        // machine. A bad value in a hand-edited file reads as no limit too.
        const maxAgents = !isTodo && !isDone && typeof columnConfig.maxAgents === 'number' && columnConfig.maxAgents >= 1
          ? Math.floor(columnConfig.maxAgents)
          : null;
        // An absent key is the default, not "keep what is here", for the reason
        // above: the export omits the default. To Do and Done start no agent.
        // A Condition this build cannot read keeps the column's current one, as
        // an unreadable row guard keeps the column's rows, and the write-back
        // refuses the file (`fileHoldsUnreadableAutomations`).
        const firstMessageRead = isTodo || isDone
          ? null
          : readFirstMessageConfig(columnConfig.automations, firstMessagePriorityLevels);
        if (firstMessageRead?.conditionProblem) {
          warnings.push(firstMessageConditionWarning(columnConfig.name, firstMessageRead.conditionProblem));
        }
        const firstMessage = firstMessageRead === null
          ? { first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null }
          : firstMessageRead.conditionProblem === null
            ? firstMessageRead.fields
            : {
              first_message_enabled: firstMessageRead.fields.first_message_enabled,
              first_message: firstMessageRead.fields.first_message,
              first_message_filter: existing?.first_message_filter ?? null,
              first_message_condition: existing?.first_message_condition ?? null,
            };

        if (existing) {
          if (existing.board_id !== boardId) swimlaneRepo.setBoard(existing.id, boardId);
          // The database's value, or the default for a key the local file just
          // stopped setting (see ColumnFieldResets).
          const resetKeys = resetFields.get(existing.id);
          const kept = <Value>(key: keyof typeof COLUMN_FIELD_DEFAULTS, existingValue: Value): Value =>
            resetKeys?.has(key) ? (COLUMN_FIELD_DEFAULTS[key] as Value) : existingValue;
          swimlaneRepo.update({
            id: existing.id,
            name: columnConfig.name,
            description: columnConfig.description ?? kept('description', existing.description),
            color: columnConfig.color ?? kept('color', existing.color),
            icon: columnConfig.icon ?? kept('icon', existing.icon),
            position: index,
            is_archived: isDone ? true : (isTodo ? false : (columnConfig.archived ?? kept('archived', existing.is_archived))),
            is_ghost: false,
            permission_mode: (isTodo || isDone) ? null : (columnConfig.permissionMode ?? kept('permissionMode', existing.permission_mode)),
            // KNOWN GAP: this write does NOT reconcile the tasks already in the
            // column the way SWIMLANE_UPDATE and the profile writer do (see
            // reconcileAutoSpawnChange), so a `git pull` that flips `autoSpawn`
            // still needs a restart to take effect. Deliberate: this path runs off
            // the kangentic.json file watcher for whichever project changed on
            // disk, which is often not the focused one, making an automatic spawn
            // from here materially riskier than one from a deliberate user edit.
            auto_spawn: (isTodo || isDone) ? false : (columnConfig.autoSpawn ?? kept('autoSpawn', existing.auto_spawn)),
            // auto_command / auto_command_mode are NOT written from the config
            // any more. The column's message is a `send_message` automation now,
            // applied below; writing the legacy fields here would put the message
            // somewhere nothing reads, which is precisely how it went quiet.
            agent_override: (isTodo || isDone) ? null : (columnConfig.agentOverride ?? kept('agentOverride', existing.agent_override)),
            model_override: (isTodo || isDone) ? null : (columnConfig.modelOverride ?? kept('modelOverride', existing.model_override)),
            effort_override: (isTodo || isDone) ? null : (columnConfig.effortOverride ?? kept('effortOverride', existing.effort_override)),
            handoff_context: columnConfig.handoffContext ?? kept('handoffContext', existing.handoff_context),
            session_target: (isTodo || isDone) ? 'main' : (columnConfig.sessionTarget ?? kept('sessionTarget', existing.session_target)),
            session_spawn_strategy: (isTodo || isDone) ? 'create_or_resume' : (columnConfig.sessionSpawnStrategy ?? kept('sessionSpawnStrategy', existing.session_spawn_strategy)),
            plan_approval: planApproval,
            max_agents: maxAgents,
            ...firstMessage,
          });
        } else {
          swimlaneRepo.create({
            id: columnConfig.id,
            board_id: boardId,
            name: columnConfig.name,
            description: columnConfig.description ?? COLUMN_FIELD_DEFAULTS.description,
            role: columnConfig.role,
            color: columnConfig.color ?? COLUMN_FIELD_DEFAULTS.color,
            icon: columnConfig.icon ?? COLUMN_FIELD_DEFAULTS.icon,
            is_archived: isDone ? true : (isTodo ? false : (columnConfig.archived ?? COLUMN_FIELD_DEFAULTS.archived)),
            is_ghost: false,
            permission_mode: (isTodo || isDone) ? null : (columnConfig.permissionMode ?? COLUMN_FIELD_DEFAULTS.permissionMode),
            auto_spawn: (isTodo || isDone) ? false : (columnConfig.autoSpawn ?? COLUMN_FIELD_DEFAULTS.autoSpawn),
            auto_command: null,
            auto_command_mode: 'immediate',
            agent_override: (isTodo || isDone) ? null : (columnConfig.agentOverride ?? COLUMN_FIELD_DEFAULTS.agentOverride),
            model_override: (isTodo || isDone) ? null : (columnConfig.modelOverride ?? COLUMN_FIELD_DEFAULTS.modelOverride),
            effort_override: (isTodo || isDone) ? null : (columnConfig.effortOverride ?? COLUMN_FIELD_DEFAULTS.effortOverride),
            handoff_context: columnConfig.handoffContext ?? COLUMN_FIELD_DEFAULTS.handoffContext,
            session_target: (isTodo || isDone) ? 'main' : (columnConfig.sessionTarget ?? COLUMN_FIELD_DEFAULTS.sessionTarget),
            session_spawn_strategy: (isTodo || isDone) ? 'create_or_resume' : (columnConfig.sessionSpawnStrategy ?? COLUMN_FIELD_DEFAULTS.sessionSpawnStrategy),
            plan_approval: planApproval,
            max_agents: maxAgents,
            ...firstMessage,
            position: index,
          });
        }
      }

      // --- Reconcile automations ---
      //
      // Runs against the post-reconcile lanes, matched by NAME, because a
      // hand-written config may carry no column ids at all and the create above
      // has just minted them.
      //
      // Only when the config declares automations anywhere: the same
      // additive-vs-destructive rule the columns and actions above use. A
      // hand-written file that has never mentioned automations must not silently
      // delete the ones a user built in the app.
      // A column whose local file stopped declaring automations is replanned from
      // what the merge now holds (the team list, or none), whatever the rest of
      // the file says.
      if (appliesAutomations) {
        const lanesByName = new Map(swimlaneRepo.listForBoard(boardId).map((lane) => [lane.name, lane]));
        for (const columnConfig of columns) {
          const lane = lanesByName.get(columnConfig.name);
          if (!lane) continue;
          // A legacy file speaks only for the columns that carry a message. Every
          // other column keeps what it has, because the file has said nothing
          // about it rather than said it is empty. A column that does carry an
          // `automations` value here is a malformed one (a well-formed value would
          // have made the file aware), planned only so it is warned about.
          if (!automationAware && !automationsReset(lane.id) && columnConfig.autoCommand === undefined && columnConfig.automations === undefined) continue;
          const plan = planColumnAutomations(columnConfig, { formatVersion: config.version, priorityLevels: boardPriorityLevels(projectId), translate });
          warnings.lines.push(...plan.warnings);
          // A malformed container is reported, not applied. Replacing would
          // delete the column's rows over a typo.
          if (plan.keepExisting) continue;
          automationRepo.replaceForColumn(lane.id, plan.rows);
        }
      }
    }

    // Ghost or delete columns not in config.
    // Skip when no config entries have ids (hand-written config without ids is additive,
    // not destructive. Write-back will serialize the new UUIDs for future reconciliation.)
    const fileColumnIds = columnIdsInFile(config);
    const reconciledBoards = new Set(sections.filter((section) => section.columns.some((column) => column.id)).map((section) => section.boardId));
    // A board the file's list leaves out was deleted by whoever wrote it, unless
    // it has a change here that never reached a file.
    const listedBoards = new Set([...sections.map((section) => section.boardId), ...boardsNeedingWrite]);
    const droppedBoards = fileNamesBoards(config)
      ? boardRepo.list().map((board) => board.id).filter((id) => !listedBoards.has(id))
      : [];
    for (const id of droppedBoards) reconciledBoards.add(id);
    if (reconciledBoards.size > 0) {
      for (const existing of existingLanes) {
        if (!reconciledBoards.has(existing.board_id) || fileColumnIds.has(existing.id)) continue;
        if (existing.is_ghost) continue;

        const taskCount = db.prepare('SELECT COUNT(*) as c FROM tasks WHERE swimlane_id = ?').get(existing.id) as { c: number };
        if (taskCount.c > 0) {
          swimlaneRepo.setGhost(existing.id, true);
        } else {
          // Bypasses swimlaneRepo.delete() on purpose: that refuses role-bearing
          // lanes, and the config is allowed to drop one.
          deleteSwimlaneRowWithReferences(db, existing.id);
        }
      }
    }

    swimlaneRepo.deleteEmptyGhosts();
    for (const id of droppedBoards) boardRepo.deleteIfEmpty(id);

    // --- Reconcile actions ---
    const existingActions = actionRepo.list();
    const existingActionsById = new Map(existingActions.map((action) => [action.id, action]));
    const configActionIds = new Set(fileActions.filter((action) => action.id).map((action) => action.id!));

    for (const actionConfig of fileActions) {
      const existing = actionConfig.id ? existingActionsById.get(actionConfig.id) : undefined;

      if (existing) {
        actionRepo.update({
          id: existing.id,
          name: actionConfig.name,
          type: actionConfig.type,
          config_json: JSON.stringify(actionConfig.config),
        });
      } else {
        actionRepo.create({
          id: actionConfig.id,
          name: actionConfig.name,
          type: actionConfig.type,
          config_json: JSON.stringify(actionConfig.config),
        });
      }
    }

    if (configActionIds.size > 0) {
      for (const existing of existingActions) {
        if (configActionIds.has(existing.id)) continue;
        actionRepo.delete(existing.id);
      }
    }

    // --- Reconcile transitions ---
    // Delete-and-replace only the (from, to) pairs that appear in config.
    // Pairs NOT mentioned in config are preserved.
    if (fileTransitions.length > 0) {
      // An older format's list, from before a project had other boards.
      const reconciledLanes = swimlaneRepo.listForBoard(sections[0].boardId);
      const reconciledActions = actionRepo.list();
      const laneByName = new Map(reconciledLanes.map((lane) => [lane.name, lane]));
      const actionByName = new Map(reconciledActions.map((action) => [action.name, action]));

      for (const transitionConfig of fileTransitions) {
        const toLane = laneByName.get(transitionConfig.to);
        if (!toLane) {
          const columnName = transitionConfig.to;
          warnings.push(msg`Transition references unknown column "${{ columnName }}". Skipped.`);
          continue;
        }

        const fromId = transitionConfig.from === '*' ? '*' : laneByName.get(transitionConfig.from)?.id;
        if (!fromId) {
          const columnName = transitionConfig.from;
          warnings.push(msg`Transition references unknown column "${{ columnName }}". Skipped.`);
          continue;
        }

        db.prepare('DELETE FROM swimlane_transitions WHERE from_swimlane_id = ? AND to_swimlane_id = ?')
          .run(fromId, toLane.id);

        for (let order = 0; order < transitionConfig.actions.length; order++) {
          const actionName = transitionConfig.actions[order];
          const action = actionByName.get(actionName);
          if (!action) {
            warnings.push(msg`Transition references unknown action "${{ actionName }}". Skipped.`);
            continue;
          }

          db.prepare(
            'INSERT INTO swimlane_transitions (id, from_swimlane_id, to_swimlane_id, action_id, execution_order) VALUES (?, ?, ?, ?, ?)'
          ).run(uuidv4(), fromId, toLane.id, action.id, order);
        }
      }
    }

    // --- Resolve planExitTarget name -> UUID ---
    for (const { boardId, columns } of sections) {
      const finalLanes = swimlaneRepo.listForBoard(boardId);
      const finalLaneByName = new Map(finalLanes.map((lane) => [lane.name, lane]));

      for (const columnConfig of columns) {
        if (!columnConfig.planExitTarget) {
          // A target the local file stopped setting, with none from the team.
          const sourceLane = finalLaneByName.get(columnConfig.name);
          if (sourceLane && resetFields.get(sourceLane.id)?.has('planExitTarget')) {
            swimlaneRepo.update({ id: sourceLane.id, plan_exit_target_id: null });
          }
          continue;
        }
        const sourceLane = finalLaneByName.get(columnConfig.name);
        const targetLane = finalLaneByName.get(columnConfig.planExitTarget);
        if (sourceLane && targetLane) {
          swimlaneRepo.update({
            id: sourceLane.id,
            plan_exit_target_id: targetLane.id,
          });
        } else if (sourceLane && !targetLane) {
          swimlaneRepo.update({
            id: sourceLane.id,
            plan_exit_target_id: null,
          });
          const columnName = columnConfig.planExitTarget;
          warnings.push(msg`planExitTarget references unknown column "${{ columnName }}". Cleared.`);
        }
      }
    }

    // The file has the boards it lists, so nothing of theirs is left to write.
    const appliedBoards = new Set(fileNamesBoards(config) ? sections.map((section) => section.boardId) : []);
    boardRepo.setNeedingWrite(boardsNeedingWrite.filter((id) => !appliedBoards.has(id)));
  });

  transaction();
  return { warnings: warnings.lines, applied: true };
}

/** A top-level list an older file format wrote, in a file past it. */
function retiredTopLevelList(key: 'actions' | 'transitions', version: string): MessageDescriptor {
  return msg`kangentic.json uses ${{ key }}, which file format ${{ version }} no longer reads. Skipped.`;
}

/** Why a column's first message kept the Condition it has. */
function firstMessageConditionWarning(columnName: string, problem: FirstMessageConditionProblem): MessageDescriptor {
  switch (problem.kind) {
    case 'filter-shape': {
      const shape = BOARD_FILTER_SHAPE;
      return msg`In "${{ columnName }}", its first message has a filter that is not ${{ shape }}. Kept the column's current first message Condition.`;
    }
    case 'unknown-priorities': {
      const priorities = problem.priorities.map((priority) => `"${priority}"`).join(', ');
      return msg`In "${{ columnName }}", its first message has a filter priority ${{ priorities }} that is not one of this project's priority levels. Kept the column's current first message Condition.`;
    }
    case 'condition-not-text':
      return msg`In "${{ columnName }}", its first message has a condition that is not text. Kept the column's current first message Condition.`;
  }
}
