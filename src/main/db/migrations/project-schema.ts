import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { LINEAGE_DELTA_SET_SQL } from '../repositories/usage-history-repository';
import { parseStringList } from '../string-list';
import { seedDefaultSwimlanes } from './default-data';
import { migrateBoards } from './boards-migration';
import { migrateSpawnAgentConfig } from './spawn-agent-config-migration';
import { runAutomationsMigration } from './automations-migration';
import { worktreeFolderFromPath } from '../../git/worktree-folder';
import { SWIMLANE_ROLES } from '../../../shared/types';
import { artifactKey } from '../../../shared/artifacts/artifact-platforms';
import { NO_CONNECTED_SERVERS, parseIssueLink } from '../../../shared/issue-links/issue-reference';
import { artifactNamesByKey, borrowArtifactNames, foldArtifacts, parseStoredArtifacts } from '../../../shared/artifacts/task-artifacts';
import { writeTransaction } from '../transaction';

const WORKFLOW_HOLDS_RELEASED_FLAG = 'workflow_task_holds_released_at';
const TEXT_MATCH_NOT_STRIPPED_FLAG = 'text_match_not_stripped_at';
const ARTIFACTS_FOLDED_FLAG = 'artifacts_folded_at';
const TASK_FILTERS_TWO_LISTS_FLAG = 'task_filters_two_lists_at';

export function runProjectMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS swimlanes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT,
      position INTEGER NOT NULL,
      color TEXT NOT NULL DEFAULT '#3b82f6',
      icon TEXT DEFAULT NULL,
      is_archived INTEGER NOT NULL DEFAULT 0,
      permission_mode TEXT DEFAULT NULL,
      auto_spawn INTEGER NOT NULL DEFAULT 1,
      auto_command TEXT DEFAULT NULL,
      auto_command_mode TEXT NOT NULL DEFAULT 'immediate',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      swimlane_id TEXT NOT NULL REFERENCES swimlanes(id),
      position INTEGER NOT NULL,
      agent TEXT,
      session_id TEXT,
      worktree_path TEXT,
      branch_name TEXT,
      pr_number INTEGER,
      pr_url TEXT,
      pr_state TEXT,
      head_sha TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_swimlane_position ON tasks(swimlane_id, position);

    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS swimlane_transitions (
      id TEXT PRIMARY KEY,
      from_swimlane_id TEXT NOT NULL,
      to_swimlane_id TEXT NOT NULL REFERENCES swimlanes(id),
      action_id TEXT NOT NULL REFERENCES actions(id),
      execution_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_transitions_from_to ON swimlane_transitions(from_swimlane_id, to_swimlane_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      session_type TEXT NOT NULL,
      agent_session_id TEXT,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      permission_mode TEXT,
      prompt TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      exit_code INTEGER,
      started_at TEXT NOT NULL,
      suspended_at TEXT,
      exited_at TEXT
    );

    CREATE TABLE IF NOT EXISTS usage_history (
      id TEXT PRIMARY KEY,
      session_record_id TEXT NOT NULL UNIQUE,
      recorded_at TEXT NOT NULL,
      session_started_at TEXT NOT NULL,
      session_type TEXT,
      total_cost_usd REAL NOT NULL,
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      total_duration_ms INTEGER,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      model_id TEXT,
      model_display_name TEXT,
      lines_added INTEGER NOT NULL DEFAULT 0,
      lines_removed INTEGER NOT NULL DEFAULT 0,
      files_changed INTEGER NOT NULL DEFAULT 0,
      compaction_count INTEGER NOT NULL DEFAULT 0,
      agent TEXT,
      effort TEXT
    );
  `);

  // Migration: add 'role' column for existing databases
  const hasRoleColumn = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>).some((col) => col.name === 'role');
  if (!hasRoleColumn) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN role TEXT');
    // Backfill roles for the default seed columns by position
    const lanes = db.prepare('SELECT id, position, is_archived FROM swimlanes ORDER BY position ASC').all() as Array<{ id: string; position: number; is_archived: number }>;
    const roleMap: Record<number, string> = { 0: 'todo', 1: 'planning', 2: 'running' };
    for (const lane of lanes) {
      const role = lane.is_archived ? 'done' : roleMap[lane.position] || null;
      if (role) {
        db.prepare('UPDATE swimlanes SET role = ? WHERE id = ?').run(role, lane.id);
      }
    }
  }

  // Migration: add 'icon' column for custom swimlane icons
  const hasIconColumn = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>).some((col) => col.name === 'icon');
  if (!hasIconColumn) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN icon TEXT DEFAULT NULL');
  }

  // Migration: add 'archived_at' column for the Done auto-archive feature
  const hasArchivedAtColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>).some((col) => col.name === 'archived_at');
  if (!hasArchivedAtColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT DEFAULT NULL');
  }

  // Migration: add 'base_branch' column for per-task base branch override
  const hasBaseBranchColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'base_branch');
  if (!hasBaseBranchColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN base_branch TEXT DEFAULT NULL');
  }

  // Migration: add 'pr_state' column so the authoritative branch->PR resolver can
  // persist open/draft/merged/closed and re-resolution can reflect state changes.
  const hasPrStateColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'pr_state');
  if (!hasPrStateColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN pr_state TEXT DEFAULT NULL');
  }

  // Migration: add 'head_sha' column - the captured worktree HEAD commit, an
  // immutable anchor that lets PR resolution survive worktree deletion (Done) and
  // branch renames (resolve by commit when branch/number are unavailable).
  const hasHeadShaColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'head_sha');
  if (!hasHeadShaColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN head_sha TEXT DEFAULT NULL');
  }

  // Migration: add 'pushed_branch' column - the branch the task's work was
  // actually pushed to when it differs from the local branch_name. Agents push
  // under a team convention while the worktree stays on the Kangentic slug, and
  // every branch-keyed PR anchor then looks up a branch no PR was opened from.
  // Separate from branch_name because that one names the LOCAL branch a restore
  // re-attaches to.
  const hasPushedBranchColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'pushed_branch');
  if (!hasPushedBranchColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN pushed_branch TEXT DEFAULT NULL');
  }

  // Migration: add 'resolved_base_branch' column - the base a task's worktree
  // was ACTUALLY cut from, as resolved against the repo's real refs. Separate
  // from 'base_branch' (the user's explicit choice, NULL for most tasks)
  // because ensureTaskBranchCheckout treats a NULL base_branch as "nothing to
  // check out"; backfilling that column would change spawn behavior.
  const hasResolvedBaseBranchColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'resolved_base_branch');
  if (!hasResolvedBaseBranchColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN resolved_base_branch TEXT DEFAULT NULL');
  }

  // Migration: add 'use_worktree' column for per-task worktree override
  const hasUseWorktreeColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'use_worktree');
  if (!hasUseWorktreeColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN use_worktree INTEGER DEFAULT NULL');
  }

  // Migration: carry external origin onto promoted tasks so import dedup survives
  // promotion. A backlog item imported from GitHub/Asana/etc. loses its backlog row
  // when promoted; without these columns the board task has no trace of its origin,
  // so the same issue could be re-imported. The dedup query now scans tasks too.
  const tasksColumns = (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((col) => col.name);
  if (!tasksColumns.includes('external_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN external_id TEXT DEFAULT NULL');
  }
  if (!tasksColumns.includes('external_source')) {
    db.exec('ALTER TABLE tasks ADD COLUMN external_source TEXT DEFAULT NULL');
  }
  if (!tasksColumns.includes('external_url')) {
    db.exec('ALTER TABLE tasks ADD COLUMN external_url TEXT DEFAULT NULL');
  }

  // Migration: drop FK on from_swimlane_id to allow wildcard '*' source.
  // SQLite requires table recreation to remove a constraint.
  const fkInfo = db.prepare("PRAGMA foreign_key_list('swimlane_transitions')").all() as Array<{ from: string; table: string }>;
  const hasFkOnFrom = fkInfo.some((fk) => fk.from === 'from_swimlane_id' && fk.table === 'swimlanes');
  if (hasFkOnFrom) {
    db.exec(`
      CREATE TABLE swimlane_transitions_new (
        id TEXT PRIMARY KEY,
        from_swimlane_id TEXT NOT NULL,
        to_swimlane_id TEXT NOT NULL REFERENCES swimlanes(id),
        action_id TEXT NOT NULL REFERENCES actions(id),
        execution_order INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO swimlane_transitions_new SELECT * FROM swimlane_transitions;
      DROP TABLE swimlane_transitions;
      ALTER TABLE swimlane_transitions_new RENAME TO swimlane_transitions;
      CREATE INDEX IF NOT EXISTS idx_transitions_from_to ON swimlane_transitions(from_swimlane_id, to_swimlane_id);
    `);
  }

  // Data migration: convert explicit per-source transitions to wildcard '*' source.
  // This ensures actions fire when moving from ANY column into the target, not just
  // from specific columns (e.g. Backlog -> Planning becomes * -> Planning).
  const hasWildcard = db.prepare(
    "SELECT COUNT(*) as c FROM swimlane_transitions WHERE from_swimlane_id = '*'"
  ).get() as { c: number };

  if (hasWildcard.c === 0) {
    // Group existing transitions by target swimlane + action, keeping the lowest execution_order
    const existing = db.prepare(
      'SELECT DISTINCT to_swimlane_id, action_id, MIN(execution_order) as execution_order FROM swimlane_transitions GROUP BY to_swimlane_id, action_id ORDER BY to_swimlane_id, execution_order'
    ).all() as Array<{ to_swimlane_id: string; action_id: string; execution_order: number }>;

    if (existing.length > 0) {
      const tx = writeTransaction(db, () => {
        db.prepare('DELETE FROM swimlane_transitions').run();
        const insert = db.prepare(
          'INSERT INTO swimlane_transitions (id, from_swimlane_id, to_swimlane_id, action_id, execution_order) VALUES (?, ?, ?, ?, ?)'
        );
        for (const row of existing) {
          insert.run(uuidv4(), '*', row.to_swimlane_id, row.action_id, row.execution_order);
        }
      });
      tx();
    }
  }

  // Migration: create task_attachments table for image/file attachments
  const hasAttachmentsTable = (db.prepare(
    "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='task_attachments'"
  ).get() as { c: number }).c > 0;
  if (!hasAttachmentsTable) {
    db.exec(`
      CREATE TABLE task_attachments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_task_attachments_task_id ON task_attachments(task_id);
    `);
  }

  // Per-row data migrations for spawn_agent actions. The pure transform
  // lives in spawn-agent-config-migration.ts so it can be unit-tested
  // without a real DB handle.
  const spawnActions = db.prepare(
    "SELECT id, config_json FROM actions WHERE type = 'spawn_agent'"
  ).all() as Array<{ id: string; config_json: string }>;

  for (const action of spawnActions) {
    try {
      const parsed = JSON.parse(action.config_json);
      const { config, changed } = migrateSpawnAgentConfig(parsed);
      if (changed) {
        db.prepare('UPDATE actions SET config_json = ? WHERE id = ?')
          .run(JSON.stringify(config), action.id);
      }
    } catch {
      // report-ok: a malformed config in a legacy column only Kangentic wrote is skipped and
      // left as it is. This pass runs again at the next open.
    }
  }

  // Migration: add permission_mode (formerly permission_strategy) and auto_spawn columns to swimlanes
  const swimlaneColNames = new Set(
    (db.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((col) => col.name),
  );
  const hasPermColumn = swimlaneColNames.has('permission_mode') || swimlaneColNames.has('permission_strategy');
  if (!hasPermColumn) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN permission_mode TEXT DEFAULT NULL');
    db.exec('ALTER TABLE swimlanes ADD COLUMN auto_spawn INTEGER NOT NULL DEFAULT 1');
    // Backfill: backlog/done columns don't auto-spawn; planning uses plan mode
    db.exec("UPDATE swimlanes SET auto_spawn = 0 WHERE role IN ('todo', 'backlog', 'done')");
    db.exec("UPDATE swimlanes SET permission_mode = 'plan' WHERE role = 'planning'");
    // Convert running role to custom column (no longer a system role)
    db.exec("UPDATE swimlanes SET role = NULL WHERE role = 'running'");
  }

  // Migration: add auto_command column to swimlanes
  const hasAutoCommand = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'auto_command');
  if (!hasAutoCommand) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN auto_command TEXT DEFAULT NULL');
  }

  // Migration: rename is_terminal -> is_archived
  const hasIsTerminal = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'is_terminal');
  if (hasIsTerminal) {
    db.exec('ALTER TABLE swimlanes RENAME COLUMN is_terminal TO is_archived');
  }

  // Migration: add plan_exit_target_id column and remove planning system role
  const hasPlanExitTargetId = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'plan_exit_target_id');
  if (!hasPlanExitTargetId) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN plan_exit_target_id TEXT DEFAULT NULL');
    // Ensure icon is explicit on any planning-role column before removing the role
    db.exec("UPDATE swimlanes SET icon = 'map' WHERE role = 'planning' AND icon IS NULL");
    // Remove planning role - it becomes a regular column with permission_mode='plan'
    db.exec("UPDATE swimlanes SET role = NULL WHERE role = 'planning'");
    // Auto-set plan_exit_target_id for plan-mode columns to the next column by position
    // Uses > + ORDER BY ASC instead of = position+1 for gap-safe lookup
    db.exec(`
      UPDATE swimlanes SET plan_exit_target_id = (
        SELECT s2.id FROM swimlanes s2
        WHERE s2.position > (
          SELECT s3.position FROM swimlanes s3 WHERE s3.id = swimlanes.id
        ) AND s2.role IS NULL
        ORDER BY s2.position ASC
        LIMIT 1
      ) WHERE permission_mode = 'plan' AND plan_exit_target_id IS NULL
    `);
  }

  // Migration: add 'suspended_by' column to track who suspended the session
  const hasSuspendedBy = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((col) => col.name === 'suspended_by');
  if (!hasSuspendedBy) {
    db.exec("ALTER TABLE sessions ADD COLUMN suspended_by TEXT DEFAULT NULL");
  }

  // Migration: add 'is_ghost' column to swimlanes
  const hasSwimlaneIsGhost = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'is_ghost');
  if (!hasSwimlaneIsGhost) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN is_ghost INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: add session metrics columns for completed task summaries
  const sessionColumns = new Set(
    (db.pragma('table_info(sessions)') as Array<{ name: string }>).map((col) => col.name),
  );
  const metricsColumns: Array<[string, string]> = [
    ['total_cost_usd', 'REAL DEFAULT NULL'],
    ['total_input_tokens', 'INTEGER DEFAULT NULL'],
    ['total_output_tokens', 'INTEGER DEFAULT NULL'],
    ['model_id', 'TEXT DEFAULT NULL'],
    ['model_display_name', 'TEXT DEFAULT NULL'],
    ['total_duration_ms', 'INTEGER DEFAULT NULL'],
    ['tool_call_count', 'INTEGER DEFAULT NULL'],
    ['lines_added', 'INTEGER DEFAULT NULL'],
    ['lines_removed', 'INTEGER DEFAULT NULL'],
    ['files_changed', 'INTEGER DEFAULT NULL'],
    // JSON-encoded per-tool aggregates (PerToolStat[]). Captured at session
    // exit/suspend so the completed task view can show a breakdown for
    // archived tasks where the in-memory event log is no longer available.
    ['tool_breakdown', 'TEXT DEFAULT NULL'],
    // Number of context compactions during this session record's CLI run
    // (PreCompact hooks, counted by the activity engine). NOT NULL DEFAULT 0 so
    // existing rows and never-compacted runs sum correctly into the per-task
    // lifetime rollup and the column matches its non-null `SessionRecord` type and
    // the `usage_history` sibling. Per-run; lifetime = SUM across the task's rows.
    ['compaction_count', 'INTEGER NOT NULL DEFAULT 0'],
    // Context occupancy last reported (the card's percent). A take-back of an
    // agent a host kept running (#913) seeds the bar from this, because the
    // agent writes nothing until it next acts. NULL when occupancy was never
    // known. Distinct from total_input_tokens: Cursor's TUI paints a percent
    // and no token count.
    ['used_percentage', 'REAL DEFAULT NULL'],
  ];
  for (const [columnName, columnDef] of metricsColumns) {
    if (!sessionColumns.has(columnName)) {
      db.exec(`ALTER TABLE sessions ADD COLUMN ${columnName} ${columnDef}`);
    }
  }

  // Migration: mirror compaction_count into the append-only usage_history ledger
  // so the per-period rollups can carry it too. Idempotent for existing DBs (the
  // CREATE TABLE above already includes it for fresh ones).
  const hasUsageHistoryCompactionCount = (db.pragma('table_info(usage_history)') as Array<{ name: string }>)
    .some((col) => col.name === 'compaction_count');
  if (!hasUsageHistoryCompactionCount) {
    db.exec('ALTER TABLE usage_history ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: add 'isolated_swimlane_id' so a task can hold multiple parallel,
  // independently-resumable sessions. NULL means the task's main session; a
  // swimlane id means the separate, context-isolated session that belongs to that
  // 'isolated'-strategy column, so re-entering that column resumes its own
  // conversation, disconnected from the main session. Existing rows are NULL (main).
  const hasIsolatedSwimlaneId = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((col) => col.name === 'isolated_swimlane_id');
  if (!hasIsolatedSwimlaneId) {
    db.exec('ALTER TABLE sessions ADD COLUMN isolated_swimlane_id TEXT DEFAULT NULL');
  }

  // Migration: record the model/effort a session was spawned or resumed with
  // (the `--model` / `--effort` flag value; NULL = agent default, no flag). This
  // is the ground truth the column-transition delta compares against, so a move
  // restarts the session only when its real running value differs from the
  // destination, never because the leaving column or a drifted kangentic.json
  // column config disagrees.
  // Distinct from `model_id` (agent-reported, captured at exit via metrics).
  const hasAppliedModel = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((col) => col.name === 'applied_model');
  if (!hasAppliedModel) {
    db.exec('ALTER TABLE sessions ADD COLUMN applied_model TEXT DEFAULT NULL');
  }
  const hasAppliedEffort = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((col) => col.name === 'applied_effort');
  if (!hasAppliedEffort) {
    db.exec('ALTER TABLE sessions ADD COLUMN applied_effort TEXT DEFAULT NULL');
  }

  // Migration: record the PTY grid a session last had (its spawn grid, then
  // every applied resize except a phone's), so a resume after a desktop restart
  // or a pty host crash spawns at it instead of the 120x30 default. In memory a
  // respawn already starts at its predecessor's grid; this is the copy that
  // survives the registry. NULL = never recorded (rows from before this column,
  // or a session whose grid never reached the record).
  const sessionColumnNames = new Set(
    (db.pragma('table_info(sessions)') as Array<{ name: string }>).map((column) => column.name),
  );
  for (const gridColumn of ['last_pty_cols', 'last_pty_rows']) {
    if (!sessionColumnNames.has(gridColumn)) {
      db.exec(`ALTER TABLE sessions ADD COLUMN ${gridColumn} INTEGER DEFAULT NULL`);
    }
  }

  // Migration: record when a transcript read for a record's per-tool Tokens
  // estimates answered and gave this record nothing to keep, so the earlier-run
  // Tokens fill (fillEarlierRunResultTokens) does not read that transcript again
  // on every launch. A UTC ISO timestamp; NULL = never read, or the read wrote
  // estimates (which the fill sees on the rows themselves).
  if (!sessionColumnNames.has('result_tokens_read_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN result_tokens_read_at TEXT DEFAULT NULL');
  }

  // Migration: rename permission_strategy column -> permission_mode
  const currentSwimlaneCols = new Set(
    (db.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((col) => col.name),
  );
  if (currentSwimlaneCols.has('permission_strategy') && !currentSwimlaneCols.has('permission_mode')) {
    db.exec('ALTER TABLE swimlanes RENAME COLUMN permission_strategy TO permission_mode');
  }

  // Data migration: rename legacy permission_mode values in swimlanes
  db.prepare("UPDATE swimlanes SET permission_mode = 'default' WHERE permission_mode = 'project-settings'").run();
  db.prepare("UPDATE swimlanes SET permission_mode = 'default' WHERE permission_mode = 'manual'").run();
  db.prepare("UPDATE swimlanes SET permission_mode = 'bypassPermissions' WHERE permission_mode = 'dangerously-skip'").run();
  db.prepare("UPDATE swimlanes SET permission_mode = 'bypassPermissions' WHERE permission_mode = 'bypass-permissions'").run();

  // Data migration: rename legacy permission_mode values in session records
  db.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions' WHERE permission_mode = 'bypass-permissions'").run();
  db.prepare("UPDATE sessions SET permission_mode = 'default' WHERE permission_mode = 'manual'").run();

  // Migration: rename 'Backlog' swimlane to 'To Do' and migrate role 'backlog' -> 'todo'
  db.prepare("UPDATE swimlanes SET name = 'To Do' WHERE role IN ('backlog', 'todo') AND name IN ('Backlog', 'Not Started')").run();
  db.prepare("UPDATE swimlanes SET role = 'todo' WHERE role = 'backlog'").run();

  // Data migration: drop any role outside the union, so a column that is not a
  // system column is stored as one (role NULL).
  //
  // The earlier 'planning' -> NULL and 'running' -> NULL conversions each live inside
  // a one-shot `if (!hasColumn)` guard, so a database whose permission_mode and
  // plan_exit_target_id columns already existed never ran them, and a role written
  // later (a teammate's kangentic.json, a hand-edited row) is never converted at all.
  // Those values then reach the renderer's two-key role -> icon map and render
  // `<undefined />`, which blanks the board via the ErrorBoundary.
  //
  // This one is unconditional, so it also repairs a role that arrives after the
  // schema settles. It MUST stay the last statement that REPAIRS a `role`: the
  // backlog remap above PROMOTES to 'todo', and running this first would null it
  // instead, leaving the board with no To Do role for applyBoardConfigToDb to find.
  // seedDefaultSwimlanes further down does write `role` later, but it inserts
  // trusted literals into a fresh table rather than repairing an existing value.
  db.prepare(
    `UPDATE swimlanes SET role = NULL WHERE role IS NOT NULL AND role NOT IN (${SWIMLANE_ROLES.map(() => '?').join(', ')})`
  ).run(...SWIMLANE_ROLES);

  // Migration: create backlog_tasks table for staging tasks before the board
  // (Originally created as backlog_items, renamed to backlog_tasks below)
  const hasBacklogTable = (db.prepare(
    "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='backlog_tasks'"
  ).get() as { c: number }).c > 0;
  const hasLegacyBacklogTable = (db.prepare(
    "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='backlog_items'"
  ).get() as { c: number }).c > 0;
  if (!hasBacklogTable && !hasLegacyBacklogTable) {
    db.exec(`
      CREATE TABLE backlog_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 0,
        labels TEXT NOT NULL DEFAULT '[]',
        position INTEGER NOT NULL,
        external_id TEXT DEFAULT NULL,
        external_source TEXT DEFAULT NULL,
        external_url TEXT DEFAULT NULL,
        sync_status TEXT DEFAULT NULL,
        attachment_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_backlog_position ON backlog_tasks(position);
      CREATE INDEX idx_backlog_external ON backlog_tasks(external_source, external_id);
    `);
  }

  // Migration: create backlog_attachments table for backlog task file attachments
  const hasBacklogAttachmentsTable = (db.prepare(
    "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='backlog_attachments'"
  ).get() as { c: number }).c > 0;
  if (!hasBacklogAttachmentsTable) {
    db.exec(`
      CREATE TABLE backlog_attachments (
        id TEXT PRIMARY KEY,
        backlog_task_id TEXT NOT NULL REFERENCES backlog_tasks(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_backlog_attachments_task_id ON backlog_attachments(backlog_task_id);
    `);
  }

  // Migration: add import-related columns to backlog_tasks for external source integration
  const backlogTableName = hasLegacyBacklogTable && !hasBacklogTable ? 'backlog_items' : 'backlog_tasks';
  const backlogColumns = (db.pragma(`table_info(${backlogTableName})`) as Array<{ name: string }>)
    .map((col) => col.name);
  if (!backlogColumns.includes('assignee')) {
    db.exec(`ALTER TABLE ${backlogTableName} ADD COLUMN assignee TEXT DEFAULT NULL`);
  }
  if (!backlogColumns.includes('due_date')) {
    db.exec(`ALTER TABLE ${backlogTableName} ADD COLUMN due_date TEXT DEFAULT NULL`);
  }
  if (!backlogColumns.includes('item_type')) {
    db.exec(`ALTER TABLE ${backlogTableName} ADD COLUMN item_type TEXT DEFAULT NULL`);
  }
  if (!backlogColumns.includes('external_metadata')) {
    db.exec(`ALTER TABLE ${backlogTableName} ADD COLUMN external_metadata TEXT DEFAULT NULL`);
  }

  // Migration: rename backlog_items -> backlog_tasks (for existing DBs)
  if (hasLegacyBacklogTable && !hasBacklogTable) {
    db.exec('ALTER TABLE backlog_items RENAME TO backlog_tasks');
  }
  // Migration: rename backlog_item_id -> backlog_task_id in backlog_attachments (for existing DBs)
  const attachmentColumns = (db.pragma('table_info(backlog_attachments)') as Array<{ name: string }>)
    .map((col) => col.name);
  if (attachmentColumns.includes('backlog_item_id')) {
    db.exec('ALTER TABLE backlog_attachments RENAME COLUMN backlog_item_id TO backlog_task_id');
  }

  // Migration: add display_id column for short human-readable task IDs
  const hasDisplayIdColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'display_id');
  if (!hasDisplayIdColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN display_id INTEGER DEFAULT NULL');
    // Backfill existing tasks with sequential display IDs ordered by creation time
    const existingTasks = db.prepare('SELECT id FROM tasks ORDER BY created_at ASC').all() as Array<{ id: string }>;
    const updateDisplayId = db.prepare('UPDATE tasks SET display_id = ? WHERE id = ?');
    const backfillTransaction = writeTransaction(db, () => {
      let counter = 1;
      for (const task of existingTasks) {
        updateDisplayId.run(counter, task.id);
        counter++;
      }
    });
    backfillTransaction();
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_display_id ON tasks(display_id)');
  }

  // Migration: monotonic display_id high-water mark.
  //
  // display_id used to be allocated as MAX(display_id) + 1, but `delete()` is a
  // hard DELETE, so removing the highest-numbered task handed its number to the
  // next one created. Since a task's worktree directory is now named after its
  // display_id, a recycled number could adopt a leftover directory belonging to
  // the deleted task. The counter only ever moves forward.
  db.exec('CREATE TABLE IF NOT EXISTS project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec(`INSERT OR IGNORE INTO project_meta (key, value)
    SELECT 'display_id_high_water', CAST(COALESCE(MAX(display_id), 0) AS TEXT) FROM tasks`);

  // Migration: add worktree_folder - the write-once directory name for a task's
  // worktree. Backfilled ONLY from worktree_path, which is unambiguous.
  //
  // Deliberately NOT backfilled from sessions.cwd here. runProjectMigrations
  // receives only the database handle; the project path lives in the global DB,
  // so this migration has no anchor to tell a task's own worktree cwd apart from
  // a project that is itself registered AT a worktree path (an opened worktree,
  // or a /preview ephemeral project). In that case a task that never had a
  // worktree has a session cwd equal to the project root, which already contains
  // the marker, and a bare marker search would write a permanently wrong value
  // into a write-once column. That recovery happens at use time instead, where
  // the project path is available - see recoverLegacyWorktreeFolder.
  const hasWorktreeFolderColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'worktree_folder');
  if (!hasWorktreeFolderColumn) {
    // ALTER + backfill run in ONE transaction because the guard above tests only
    // for the column's existence. A crash between the two would leave the column
    // present and the guard satisfied, so the backfill would never run again -
    // and the column is write-once, so a task whose worktree_path is later nulled
    // by a Done move would lose its folder name permanently. Same reasoning, and
    // the same shape, as the run_mode migration further down this file.
    const addWorktreeFolderTransaction = writeTransaction(db, () => {
      db.exec('ALTER TABLE tasks ADD COLUMN worktree_folder TEXT DEFAULT NULL');
      const tasksWithWorktree = db
        .prepare('SELECT id, worktree_path FROM tasks WHERE worktree_path IS NOT NULL')
        .all() as Array<{ id: string; worktree_path: string }>;
      const updateWorktreeFolder = db.prepare('UPDATE tasks SET worktree_folder = ? WHERE id = ?');
      for (const task of tasksWithWorktree) {
        const folderName = worktreeFolderFromPath(task.worktree_path);
        if (folderName) updateWorktreeFolder.run(folderName, task.id);
      }
    });
    addWorktreeFolderTransaction();
  }

  // --- Add labels and priority columns to tasks ---
  const hasTaskLabelsColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>).some((col) => col.name === 'labels');
  if (!hasTaskLabelsColumn) {
    db.exec("ALTER TABLE tasks ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'");
  }
  const hasTaskPriorityColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>).some((col) => col.name === 'priority');
  if (!hasTaskPriorityColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: add detail_view_state column - a per-task JSON blob holding the
  // task-detail dialog's layout (divider ratio, open side panel, Changes view
  // mode, selected diff file, maximized, reviewed-file marks, diff scope,
  // file-tree width) so reopening a task restores it across app restarts.
  const hasDetailViewStateColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'detail_view_state');
  if (!hasDetailViewStateColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN detail_view_state TEXT DEFAULT NULL');
  }

  // Migration: rename claude_session_id -> agent_session_id
  const hasClaudeSessionIdColumn = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((col) => col.name === 'claude_session_id');
  if (hasClaudeSessionIdColumn) {
    db.exec('ALTER TABLE sessions RENAME COLUMN claude_session_id TO agent_session_id');
  }

  // Migration: add agent_override column to swimlanes for per-column agent selection
  const hasAgentOverride = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'agent_override');
  if (!hasAgentOverride) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN agent_override TEXT DEFAULT NULL');
  }

  // Migration: add handoff_context column to swimlanes for per-column handoff toggle
  const hasHandoffContext = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'handoff_context');
  if (!hasHandoffContext) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN handoff_context INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: add model_override and effort_override columns to swimlanes for per-column
  // model/effort selection. NULL means "inherit from project default" (the agent's own default).
  const hasModelOverride = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'model_override');
  if (!hasModelOverride) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN model_override TEXT DEFAULT NULL');
  }
  const hasEffortOverride = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((col) => col.name === 'effort_override');
  if (!hasEffortOverride) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN effort_override TEXT DEFAULT NULL');
  }

  // Migration: per-column session model (two orthogonal axes).
  //   session_target ('main' default | 'isolated') - which session track a task
  //     runs on. Renamed in place from the original 'session_strategy' column;
  //     the values are unchanged, so no data backfill is needed.
  //   session_spawn_strategy ('create_or_resume' default | 'always_spawn_new') -
  //     what to do with that track on column entry.
  // Idempotent across fresh DBs, DBs still on the old 'session_strategy' column,
  // and already-migrated DBs (each ALTER is guarded against the live column set).
  const swimlaneColumnNames = (): string[] =>
    (db.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((col) => col.name);
  let swimlaneCols = swimlaneColumnNames();
  if (swimlaneCols.includes('session_strategy') && !swimlaneCols.includes('session_target')) {
    db.exec('ALTER TABLE swimlanes RENAME COLUMN session_strategy TO session_target');
    swimlaneCols = swimlaneColumnNames();
  }
  if (!swimlaneCols.includes('session_target')) {
    db.exec("ALTER TABLE swimlanes ADD COLUMN session_target TEXT NOT NULL DEFAULT 'main'");
    swimlaneCols = swimlaneColumnNames();
  }
  if (!swimlaneCols.includes('session_spawn_strategy')) {
    db.exec("ALTER TABLE swimlanes ADD COLUMN session_spawn_strategy TEXT NOT NULL DEFAULT 'create_or_resume'");
  }

  // Migration: add per-task model_override and effort_override columns. Set
  // by the ContextBar popover; takes precedence over the swimlane override
  // (so the user's explicit "use Sonnet for this task" choice is sticky
  // across column moves). NULL means "inherit from the swimlane".
  const hasTaskModelOverride = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'model_override');
  if (!hasTaskModelOverride) {
    db.exec('ALTER TABLE tasks ADD COLUMN model_override TEXT DEFAULT NULL');
  }
  const hasTaskEffortOverride = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'effort_override');
  if (!hasTaskEffortOverride) {
    db.exec('ALTER TABLE tasks ADD COLUMN effort_override TEXT DEFAULT NULL');
  }

  // Migration: add per-task agent_override column. Set at task creation via
  // the New Task dialog's Advanced section; takes precedence over the
  // swimlane's `agent_override` and the project's default agent. When set,
  // the agent is locked for the task's entire lifetime - column moves cannot
  // change it, and the model/effort overrides set alongside are valid for
  // exactly this agent. NULL means "inherit from the swimlane".
  const hasTaskAgentOverride = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'agent_override');
  if (!hasTaskAgentOverride) {
    db.exec('ALTER TABLE tasks ADD COLUMN agent_override TEXT DEFAULT NULL');
  }

  // Migration: session_transcripts table for agent-agnostic PTY output capture.
  // No FK on session_id - the transcript row may be created before the sessions
  // row exists (PTY data arrives during spawn, before executeSpawnAgent inserts
  // the DB record).
  //
  // If the table already exists with a FK (from an earlier migration), drop and
  // recreate it without the FK. Safe because the table is new and has no
  // production data yet.
  const hasTranscriptTable = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='session_transcripts'",
  ).get() as { name: string } | undefined) !== undefined;
  if (hasTranscriptTable) {
    // Check if the existing table has a FK constraint (old version)
    const foreignKeys = db.pragma("foreign_key_list('session_transcripts')") as Array<{ table: string }>;
    if (foreignKeys.length > 0) {
      db.exec('DROP TABLE session_transcripts');
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_transcripts (
      session_id TEXT PRIMARY KEY,
      transcript TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  // A raw transcript is now written as ordered pieces, one row per flush
  // (`TranscriptRepository`). The one growing value above was rewritten whole
  // on every flush, 127 to 164 ms at 19 MB; its rows are converted to pieces
  // by the retrieval worker and read as the oldest part until then. `text` is
  // the last column, so a size or count read never touches its overflow pages.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_transcript_chunks (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      chars INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    )
  `);
  // A raw transcript outlives its session row: agent CLIs clean up their own
  // session files, so it is Kangentic's durable copy of what the terminal
  // showed. The trigger that deleted it with its session is dropped.
  db.exec('DROP TRIGGER IF EXISTS trg_sessions_delete_transcript');

  // Migration: handoffs table for cross-agent context transfer provenance
  db.exec(`
    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      trigger TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_handoffs_task_id ON handoffs(task_id)');

  // Migration: remove hardcoded agent from spawn_agent action configs.
  // The default seed data previously set agent:'claude' which overrides the
  // project's default agent and column agent_override settings. Clear it so
  // the agent resolution chain respects user configuration.
  const hardcodedAgentActions = db.prepare(
    "SELECT id, config_json FROM actions WHERE type = 'spawn_agent'",
  ).all() as Array<{ id: string; config_json: string }>;
  for (const action of hardcodedAgentActions) {
    try {
      const config = JSON.parse(action.config_json);
      if (config.agent === 'claude') {
        delete config.agent;
        db.prepare('UPDATE actions SET config_json = ? WHERE id = ?').run(
          JSON.stringify(config),
          action.id,
        );
      }
    } catch {
      // report-ok: a malformed config in a legacy column only Kangentic wrote is skipped and
      // left as it is. This pass runs again at the next open.
    }
  }

  // Migration: replace packet_json with session_history_path in handoffs table.
  // Session history passthrough stores the native file path instead of a
  // manufactured context packet. The add and the drop are separate guarded
  // steps because the add shipped first, on its own.
  const handoffColumns = db.prepare("PRAGMA table_info('handoffs')").all() as Array<{ name: string }>;
  const hasSessionHistoryPath = handoffColumns.some((column) => column.name === 'session_history_path');
  if (!hasSessionHistoryPath) {
    db.exec('ALTER TABLE handoffs ADD COLUMN session_history_path TEXT');
  }
  // A database created before this drop still has packet_json, NOT NULL with
  // no default. The repository stopped writing it, so every handoff INSERT
  // failed there. The CREATE above no longer declares it, so a new database
  // never has it. Nothing reads the column. No index, key or trigger names it,
  // which is what lets SQLite drop it in place.
  if (handoffColumns.some((column) => column.name === 'packet_json')) {
    db.exec('ALTER TABLE handoffs DROP COLUMN packet_json');
  }

  // Migration: add description column to swimlanes for a free-form, team-shared
  // column purpose blurb (surfaced as a header tooltip, round-trips via kangentic.json).
  const hasSwimlaneDescription = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((column) => column.name === 'description');
  if (!hasSwimlaneDescription) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN description TEXT DEFAULT NULL');
  }

  // Migration: conversation-memory index (searchable transcripts). A per-project
  // retrieval store over the STRUCTURED transcript (TranscriptEntry-derived
  // chunks), NOT the raw session_transcripts scrollback blob.
  //
  // `memory_chunks` is corpus-generic (a `corpus` column): conversations, task
  // records, session changes, commits and source code share it. `session_id`
  // and `task_id` are nullable for the corpora that have neither; the
  // conversation corpus always sets them.
  //
  // The vector tables (one vec0 table per embedded corpus) are deliberately
  // NOT created here: they need the sqlite-vec extension, which only the
  // retrieval worker loads. The worker creates them at runtime
  // (RetrievalStore.ensureVecTable()) when the extension loaded. No trigger
  // may reference them: main and the pty host never load the extension, so a
  // trigger body naming vec0 would fail every write that fires it there. Vec
  // rows are cleaned by the worker's own code.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_chunks (
      id INTEGER PRIMARY KEY,
      corpus TEXT NOT NULL DEFAULT 'conversation',
      doc_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      session_id TEXT,
      task_id TEXT,
      agent_session_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      token_estimate INTEGER NOT NULL,
      ts_start INTEGER,
      ts_end INTEGER,
      turn_uuid_start TEXT,
      turn_uuid_end TEXT,
      embedded_model TEXT,
      meta_json TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(corpus, doc_id, seq)
    )
  `);
  // A document's chunks in seq order come from the table's own UNIQUE(corpus,
  // doc_id, seq) index. `idx_memory_chunks_doc` on the same three columns
  // duplicated it (every read kept the same plan and time without it) at the
  // cost of a second index write per chunk, so it is dropped. The indexes over
  // this table added since are built by the retrieval worker, not here
  // (`retrieval/index-builds.ts`): each reads the whole table, and a migration
  // runs on main.
  db.exec('DROP INDEX IF EXISTS idx_memory_chunks_doc');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_chunks_session ON memory_chunks(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_chunks_embedded ON memory_chunks(embedded_model)');

  // FTS5 external-content index over memory_chunks.text. FTS5 is compiled into
  // the shipped better-sqlite3, so this is always safe. External content (not
  // contentless) so snippet()/highlight() can return text.
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
      text,
      content='memory_chunks',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    )
  `);
  // Source code stays out of the full-text index. Code is found by meaning:
  // over 17 code questions keyword search put the answer file in the top five
  // 12 times against 16 by meaning, even for questions naming an identifier.
  // And the FTS table is shared, so every keyword search walks every corpus's
  // matches before filtering: 12k code chunks full of common identifiers would
  // slow every conversation search. All three triggers skip code alike; a
  // 'delete' for a row the index never held would corrupt an external-content
  // index. The old unconditional triggers are replaced under new names.
  db.exec('DROP TRIGGER IF EXISTS trg_memory_chunks_ai');
  db.exec('DROP TRIGGER IF EXISTS trg_memory_chunks_ad');
  db.exec('DROP TRIGGER IF EXISTS trg_memory_chunks_au');
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_memory_chunks_fts_ai AFTER INSERT ON memory_chunks
    WHEN new.corpus <> 'code' BEGIN
      INSERT INTO memory_chunks_fts(rowid, text) VALUES (new.id, new.text);
    END
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_memory_chunks_fts_ad AFTER DELETE ON memory_chunks
    WHEN old.corpus <> 'code' BEGIN
      INSERT INTO memory_chunks_fts(memory_chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_memory_chunks_fts_au AFTER UPDATE OF text ON memory_chunks
    WHEN old.corpus <> 'code' BEGIN
      INSERT INTO memory_chunks_fts(memory_chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO memory_chunks_fts(rowid, text) VALUES (new.id, new.text);
    END
  `);

  // Per-document index bookkeeping: staleness signature (path/mtime/size) so a
  // sweep can skip unchanged sources, and a terminal 'unsupported' status for
  // raw-only agents that have no structured parser.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_index_state (
      corpus TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      session_id TEXT,
      source_path TEXT,
      source_mtime_ms INTEGER,
      source_size INTEGER,
      entry_count INTEGER NOT NULL DEFAULT 0,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ok',
      indexed_at TEXT NOT NULL,
      resume_point TEXT,
      PRIMARY KEY (corpus, doc_id)
    )
  `);
  // Where the next walk of a growing conversation transcript starts, as JSON
  // (`ResumePoint` in `conversation-indexer.ts`). Added in place: ADD COLUMN
  // changes only the schema, whatever the table holds.
  const hasResumePoint = (db.pragma('table_info(memory_index_state)') as Array<{ name: string }>)
    .some((column) => column.name === 'resume_point');
  if (!hasResumePoint) db.exec('ALTER TABLE memory_index_state ADD COLUMN resume_point TEXT');

  db.exec('CREATE TABLE IF NOT EXISTS memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  // Per-document vector sums for the Knowledge Graph's projection pass, so a
  // rebuild reads only what changed (`graph/projection-engine.ts`). `full_sum`
  // is every folded vector of the document; `prefix_sum` is those at or below
  // `prefix_through_seq`, a run no later write can change, so a document whose
  // tail grew is read again from there only. Both are Float64 bytes. The counts,
  // `indexed_at` and `text_bytes` are what the pass compares against the live
  // index to decide a row still holds, and `version` moves on every write and
  // every invalidation, so a pass that read a row writes it back only if nothing
  // touched it in between. Replaces the `graph_projection_sums_v1` meta blob,
  // which was 19 MB rewritten whole on every rebuild.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_doc_sums (
      corpus TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      model_tag TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      chunk_count INTEGER NOT NULL,
      embedded_count INTEGER NOT NULL,
      indexed_at TEXT,
      text_bytes INTEGER NOT NULL,
      folded_count INTEGER NOT NULL,
      full_sum BLOB,
      prefix_through_seq INTEGER NOT NULL DEFAULT -1,
      prefix_count INTEGER NOT NULL DEFAULT 0,
      prefix_text_bytes INTEGER NOT NULL DEFAULT 0,
      prefix_sum BLOB,
      PRIMARY KEY (corpus, doc_id)
    )
  `);
  // A chunk deleted, or its vector lost or replaced, clears the document's
  // `full_sum`, and empties the prefix when the chunk is in it, whatever wrote
  // it: the store's own writes, the record sweep's purge of a deleted
  // session's conversation, or anything written later. Triggers rather than
  // store code, so no path can be missed. The full sum has to go even for a
  // chunk above the prefix: a vector
  // replaced under a new model of the same width moves no count and no index
  // time, so nothing else would tell the pass. The pass then reads the document
  // again from what is left of its prefix. Every right-hand side of an UPDATE
  // reads the row as it was, so each CASE tests the prefix before this write.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_memory_chunks_doc_sums_ad AFTER DELETE ON memory_chunks BEGIN
      UPDATE memory_doc_sums
         SET full_sum = NULL,
             prefix_through_seq = CASE WHEN prefix_through_seq >= old.seq THEN -1 ELSE prefix_through_seq END,
             prefix_count = CASE WHEN prefix_through_seq >= old.seq THEN 0 ELSE prefix_count END,
             prefix_text_bytes = CASE WHEN prefix_through_seq >= old.seq THEN 0 ELSE prefix_text_bytes END,
             prefix_sum = CASE WHEN prefix_through_seq >= old.seq THEN NULL ELSE prefix_sum END,
             version = version + 1
       WHERE corpus = old.corpus AND doc_id = old.doc_id
         AND (full_sum IS NOT NULL OR prefix_through_seq >= old.seq);
    END
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_memory_chunks_doc_sums_au AFTER UPDATE OF embedded_model ON memory_chunks
    WHEN old.embedded_model IS NOT NULL AND (new.embedded_model IS NULL OR new.embedded_model <> old.embedded_model) BEGIN
      UPDATE memory_doc_sums
         SET full_sum = NULL,
             prefix_through_seq = CASE WHEN prefix_through_seq >= old.seq THEN -1 ELSE prefix_through_seq END,
             prefix_count = CASE WHEN prefix_through_seq >= old.seq THEN 0 ELSE prefix_count END,
             prefix_text_bytes = CASE WHEN prefix_through_seq >= old.seq THEN 0 ELSE prefix_text_bytes END,
             prefix_sum = CASE WHEN prefix_through_seq >= old.seq THEN NULL ELSE prefix_sum END,
             version = version + 1
       WHERE corpus = old.corpus AND doc_id = old.doc_id
         AND (full_sum IS NOT NULL OR prefix_through_seq >= old.seq);
    END
  `);

  // Task summaries: one or two sentences per finished task, written by the
  // Knowledge Graph's agent (`src/main/retrieval/summary/`). `input_hash` is
  // what the summary was written from, so a task whose input moved is
  // rewritten; an empty one marks a summary the user asked to rewrite. `agent`,
  // `model` and `effort` record what wrote it, so Settings can say so and a
  // rewrite with a new choice skips the ones already written with it. Keyed by
  // task and removed with it by the summary sweep, the only delete: a summary
  // is text an agent wrote, not something the index can re-derive, so Rebuild
  // marks summaries for rewriting instead of dropping them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_task_summaries (
      task_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      created_at TEXT NOT NULL
    )
  `);
  // Migration: the effort a summary was written at, for a table made before it.
  const hasSummaryEffortColumn = (db.pragma('table_info(memory_task_summaries)') as Array<{ name: string }>)
    .some((column) => column.name === 'effort');
  if (!hasSummaryEffortColumn) {
    db.exec('ALTER TABLE memory_task_summaries ADD COLUMN effort TEXT DEFAULT NULL');
  }

  // Durable per-turn token-usage ledger. Each assistant turn that reported usage
  // gets one row, keyed by the turn's own uuid. This is the long-lived record that
  // cost / burn-rate analysis reads from: it is populated by ConversationIndexer
  // from the parsed transcript at index time, so it SURVIVES the agent pruning its
  // native JSONL - unlike the in-transcript `usage` field, which is re-derived on
  // each parse and vanishes with the source file. Counts are kept as raw
  // components (fresh input, output, cache-creation, cache-read) so downstream
  // analysis can weight fresh input against the much cheaper cache reads.
  //
  // Keyed by turn_uuid because a `--resume` REPLAYS its parent's turns verbatim
  // under the same uuid; the PK dedups a replayed turn back onto one row so
  // per-task / per-project totals never double-count a shared turn.
  //
  // Deliberately NO sessions-DELETE cascade (unlike memory_chunks below): this is a
  // durable ledger, not a rebuildable index. A shared turn attributed to a resuming
  // session must not be wiped when that session row is deleted while the turn still
  // lives in another session's transcript, and the token history is meant to
  // outlive the sessions it describes. Orphan tolerance is the intended durability
  // behavior; each row is a handful of integers.
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_turn_usage (
      turn_uuid TEXT PRIMARY KEY,
      agent_session_id TEXT,
      session_id TEXT,
      task_id TEXT,
      model TEXT,
      ts INTEGER,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_turn_usage_task ON conversation_turn_usage(task_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_turn_usage_session ON conversation_turn_usage(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_turn_usage_ts ON conversation_turn_usage(ts)');

  // Migration: subagent attribution on the turn-usage ledger.
  //
  // A fan-out task's subagents (Task-tool spawns) write their own transcripts,
  // which the ledger never saw - measured at 83% of the turns and 71% of the
  // cache-read tokens on a real /code-review session. `subagent_id` is the
  // DISCRIMINATOR: it is NULL for every main-thread turn, so a reader that means
  // "the driver" (which is what every reader meant by construction before these
  // columns existed) says `subagent_id IS NULL` and keeps its historical series
  // comparable. Without it, inserting subagent rows would silently redefine every
  // existing query with no marker in the series where the change happened.
  //
  // `agent_type` is the subagent's declared type ('review-finder', 'test-builder',
  // ...), which makes per-finder attribution free. `parent_tool_use_id` ties a
  // subagent back to the spawning turn already in the ledger, and `spawn_depth`
  // covers nesting (observed at 1 and 2).
  const turnUsageColumns = new Set(
    (db.pragma('table_info(conversation_turn_usage)') as Array<{ name: string }>).map((column) => column.name),
  );
  const subagentColumns: Array<[string, string]> = [
    ['subagent_id', 'TEXT DEFAULT NULL'],
    ['agent_type', 'TEXT DEFAULT NULL'],
    ['spawn_depth', 'INTEGER DEFAULT NULL'],
    ['parent_tool_use_id', 'TEXT DEFAULT NULL'],
  ];
  for (const [columnName, columnDef] of subagentColumns) {
    if (!turnUsageColumns.has(columnName)) {
      db.exec(`ALTER TABLE conversation_turn_usage ADD COLUMN ${columnName} ${columnDef}`);
    }
  }
  // Gives the project-wide windowed breakdown its GROUP BY agent_type ordering
  // without a sort. It does NOT prune on subagent_id: that column is not in the
  // index, so the leading `subagent_id IS NOT NULL` predicate is still applied
  // per row. A partial index (WHERE subagent_id IS NOT NULL) would serve the
  // predicate too, but it needs its own name or a DROP, because CREATE INDEX IF
  // NOT EXISTS is a no-op against the shape already created here. The per-task
  // breakdown rides idx_turn_usage_task, which already exists and IS selective.
  db.exec('CREATE INDEX IF NOT EXISTS idx_turn_usage_agent_type ON conversation_turn_usage(agent_type, ts)');

  // Covering index for the two per-session main-thread rollups the dashboard
  // runs on every load: `listUsageRollup`'s `session_turns` CTE (breakdown
  // tokens) and `getGroupedUsageSince`'s `session_tokens` CTE (the cost
  // allocation denominator). Both group every main-thread turn by session and
  // sum the same two token columns, so carrying them in the index turns a
  // 214k-row table walk into a pure index scan.
  //
  // Measured on the dogfooding project (214k turns, 2.4k sessions): the
  // breakdown rollup went from 93 ms to 18 ms per project, which matters
  // because the app-wide scope runs it once per registered project on the
  // synchronous main thread that also owns the PTYs.
  //
  // PARTIAL on `subagent_id IS NULL` deliberately. Every reader of these
  // aggregates is main-thread-only, so the subagent rows are dead weight in
  // the index, and SQLite only picks a partial index up when the query repeats
  // its predicate - which both CTEs do. `idx_turn_usage_session` stays: it
  // serves `getForSession`, which reads a session's subagent rows too.
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_turn_usage_main_session '
    + 'ON conversation_turn_usage(session_id, ts, input_tokens, output_tokens) '
    + 'WHERE subagent_id IS NULL',
  );

  // Migration: the spawn-link side of `parent_tool_use_id`.
  //
  // `parent_tool_use_id` holds the tool-use id of the spawning call, but nothing
  // recorded WHICH turn emitted a given tool-use id, so it was half a join with no
  // other side: `conversation_turn_usage.turn_uuid` is the transcript record's own
  // uuid for a main-thread row and `sub:<subagentId>:<messageId>` for a subagent
  // one, and neither is a tool-use id. This table is the missing half - one row per
  // subagent-spawning tool call, mapping that call's id to the turn that emitted it.
  //
  // Deliberately minimal. `turn_uuid` joins straight back to the ledger, which
  // already carries session_id / task_id / ts, so denormalizing them here would only
  // create a second copy to keep in sync. Rows are written by whichever parser saw
  // the emitting turn: the main transcript for a depth-1 spawn, the subagent
  // transcript for a deeper one, which is what lets a nested subagent resolve to its
  // parent rather than only to a depth number.
  //
  // No sessions-DELETE cascade, for the same reason the ledger it serves has none:
  // it is durable bookkeeping, not a rebuildable index.
  db.exec(`
    CREATE TABLE IF NOT EXISTS turn_spawn_links (
      tool_use_id TEXT PRIMARY KEY,
      turn_uuid TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `);
  // Serves the reverse direction (given a driver turn, which spawns did it make).
  // The forward direction, which is the one the fan-out rollup drives, rides the
  // PRIMARY KEY on tool_use_id.
  db.exec('CREATE INDEX IF NOT EXISTS idx_turn_spawn_links_turn ON turn_spawn_links(turn_uuid)');

  // Durable activity-disposition-interval ledger: one row per continuous span
  // a session spent in one `ActivityDisposition` bucket ('idle' - needing the
  // user, covering both ActivityState idle and permission - or 'active' -
  // the agent working on its own, ActivityState thinking; see
  // shared/activity-engine/activity-state.ts's dispositionOf). The engine itself is
  // in-memory only (recentTransitions is a debug-only bounded ring, wiped on
  // deleteSession/dispose), and the one on-disk trace (events.jsonl) is
  // neither faithful - it records raw hook events, not committed
  // transitions, so a raw idle cancelled by the 400ms stability window still
  // appears there with no matching UI change - nor reliably retained
  // (truncated on session-dir reuse, deleted on cleanup). This table is the
  // only durable, faithful record of the engine's committed transitions.
  //
  // Symmetric by design (both dispositions, not idle-only): deriving "active
  // time" as (session lifetime) minus (idle time) is fragile - it needs
  // exact session-boundary timestamps, breaks across a task's multiple
  // sessions (resume) and suspend/resume gaps, and a crash-orphaned open
  // interval (see below) would corrupt the subtraction silently. Recording
  // both directly means "active time" and "idle time" are each a straight
  // SUM over this table, no inverse math or session-boundary reconciliation
  // needed.
  //
  // enter_trigger / exit_trigger carry the engine's own TransitionTrigger
  // labels (activity-engine.ts) so a consumer can tell a hook-authoritative
  // park (`event:idle`) from a watchdog guess (`timer:stale-thinking`,
  // `timer:stuck-subagent`, `force-idle`), and a real human reply
  // (`event:prompt` with no synthetic detail) from the agent resuming itself
  // (`event:prompt:pty-activity`, `force-thinking`) - without those, an
  // average "wait time" silently mixes in the engine's own known false-idle
  // classes.
  //
  // One row per INTERVAL, not per transition: a permission<->idle crossing
  // stays within the same 'idle'-disposition interval (both map to the same
  // disposition, so nothing closes/reopens), so `duration_ms` is a stored
  // column instead of requiring a self-join to reconstruct.
  //
  // KNOWN GAP - the seed span is NOT recorded. The window before a session's
  // first DISPOSITION FLIP is skipped, since the engine's `initSession` seed
  // carries no prior state to diff against. This is larger than it sounds:
  // events within a turn (tool/subagent/bg-shell) keep the predicate at
  // 'thinking' and commit no transition, so a fresh spawn's entire first
  // active turn contributes 0ms to `activeMs`, and an idle-seeded session
  // (resume) that is never answered produces NO ROW AT ALL - `getForTask`
  // returns empty for exactly the "how long has this been waiting on me"
  // question. The live board tooltip reads `needsUserSince` off the engine
  // instead and is unaffected. Closing this needs the engine to announce its
  // seed (an explicit onSessionSeeded hook), not a ring-shape heuristic.
  //
  // Deliberately NO sessions-DELETE cascade, matching conversation_turn_usage
  // above - but for a different reason: that table's no-cascade protects a
  // turn shared across a resume, which does not apply here (an interval
  // belongs to exactly one session). This table's durability is the entire
  // point: an interval must outlive the session row that produced it, the
  // same way the token ledger outlives the transcript file it was read from.
  // A quit or a crash leaves the interval it was in open (`ended_ms IS NULL`).
  // Since task #952 the first open of a project in a launch closes those
  // (`ActivityIntervalStore.closeIntervalsLeftOpen`, from
  // `resumeSuspendedSessions`): at the session's own suspend or exit time,
  // `app-quit`, else at the interval's start, `app-crash`. A session the
  // registry still holds live is left alone. Consumers still filter open rows.
  // started_ms/ended_ms are the epoch-ms columns the store's duration_ms
  // arithmetic and started_ms index actually use (matching
  // conversation_turn_usage's `ts INTEGER` above). started_at/ended_at are a
  // TEXT ISO 8601 MIRROR of those same two instants (per utc-timestamps.md),
  // written by the store from the same input so the two representations can
  // never drift - not independently sourced, not user-suppliable. They exist
  // purely for readability: a human (or an agent) reading raw SQL via
  // kangentic_query_db, or the kangentic_get_activity_intervals MCP tool's
  // response, gets a real timestamp instead of having to convert epoch ms by
  // hand. ended_at is NULL exactly when ended_ms is (the interval is open).
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_activity_intervals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      task_id TEXT,
      disposition TEXT NOT NULL,
      state TEXT NOT NULL,
      previous_state TEXT NOT NULL,
      enter_trigger TEXT NOT NULL,
      started_ms INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      ended_ms INTEGER,
      ended_at TEXT,
      duration_ms INTEGER,
      exit_trigger TEXT,
      recorded_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_activity_intervals_task ON session_activity_intervals(task_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_activity_intervals_session ON session_activity_intervals(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_activity_intervals_started ON session_activity_intervals(started_ms)');
  // Resolves the one open interval for a session (WHERE session_id = ? AND
  // ended_ms IS NULL) without holding row ids in memory across a restart.
  db.exec('CREATE INDEX IF NOT EXISTS idx_activity_intervals_open ON session_activity_intervals(session_id, ended_ms)');

  // A deleted session's conversation used to leave the index by trigger,
  // inside main's own delete transaction: every chunk row and its full-text
  // rows, which for a long conversation held main (and the write lock) for as
  // long as that took. The retrieval worker's record sweep deletes such
  // conversations a page at a time instead (`orphanedConversationDocIds`).
  db.exec('DROP TRIGGER IF EXISTS trg_sessions_delete_memory');

  // Hot-path indices for session lookups.
  // - sessions(task_id, started_at): getLatestForTask, cost summaries, per-task history
  // - sessions(task_id, session_type, isolated_swimlane_id, started_at): getLatestForTaskByTypeAndIsolation,
  //   the resume-decision hot path for per-column isolated sessions
  // - sessions(status): getResumable, getOrphaned, markRunningAsOrphaned
  // - sessions(agent_session_id): findByIdOrAgentSessionId (resume-by-agent-id path)
  // - tasks(session_id): listBySessionId used by session-changed IPC events
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_task_started ON sessions(task_id, started_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_task_type_isolation_started ON sessions(task_id, session_type, isolated_swimlane_id, started_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_agent_session_id ON sessions(agent_session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_session_id ON tasks(session_id)');

  // Import dedup scans promoted board tasks by external origin (mirrors idx_backlog_external).
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_external ON tasks(external_source, external_id)');

  // usage_history query indices (usage-dashboard period bucketing uses session_started_at).
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_history_session_started_at ON usage_history(session_started_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_history_recorded_at ON usage_history(recorded_at)');

  // Migration: add 'agent' column so the usage dashboard can break usage down
  // by agent (Claude vs Codex vs ...). Stamped at capture time from the
  // session manager's recorded agent name (generic - no agent-name branching);
  // best-effort backfill resolves surviving session -> task rows (the agent
  // name lives on the task). Rows whose session/task was deleted stay NULL and
  // render as "(unknown)".
  const hasUsageHistoryAgent = (db.pragma('table_info(usage_history)') as Array<{ name: string }>)
    .some((col) => col.name === 'agent');
  if (!hasUsageHistoryAgent) {
    db.exec('ALTER TABLE usage_history ADD COLUMN agent TEXT');
    db.exec(`
      UPDATE usage_history SET agent = (
        SELECT t.agent
          FROM sessions s
          JOIN tasks t ON t.id = s.task_id
         WHERE s.id = usage_history.session_record_id
      )
      WHERE agent IS NULL
    `);
  }

  // Migration: add 'effort' column so the usage dashboard can break usage down
  // by reasoning effort. Stamped at capture time from the session record's
  // applied_effort (the last spawn/resume value - the same ground truth the
  // injection delta falls back to); best-effort backfill from surviving
  // session rows. NULL means agent default (no flag), rendered "(default)".
  const hasUsageHistoryEffort = (db.pragma('table_info(usage_history)') as Array<{ name: string }>)
    .some((col) => col.name === 'effort');
  if (!hasUsageHistoryEffort) {
    db.exec('ALTER TABLE usage_history ADD COLUMN effort TEXT');
    db.exec(`
      UPDATE usage_history SET effort = (
        SELECT s.applied_effort
          FROM sessions s
         WHERE s.id = usage_history.session_record_id
      )
      WHERE effort IS NULL
    `);
  }

  // One-shot backfill: populate the history from existing sessions so that
  // installs upgrading to this version do not see "All Time" reset to zero.
  // Guarded by row count + INSERT OR IGNORE so re-running is safe.
  const historyRowCount = (db.prepare('SELECT COUNT(*) AS c FROM usage_history').get() as { c: number }).c;
  if (historyRowCount === 0) {
    const sourceRows = db.prepare(`
      SELECT s.id, s.started_at, s.suspended_at, s.exited_at, s.session_type,
             s.total_cost_usd, s.total_input_tokens, s.total_output_tokens,
             s.total_duration_ms, s.tool_call_count, s.model_id, s.model_display_name,
             s.lines_added, s.lines_removed, s.files_changed,
             t.agent AS agent, s.applied_effort AS effort
      FROM sessions s
      LEFT JOIN tasks t ON t.id = s.task_id
      WHERE s.total_cost_usd IS NOT NULL
    `).all() as Array<{
      id: string;
      started_at: string;
      suspended_at: string | null;
      exited_at: string | null;
      session_type: string | null;
      total_cost_usd: number;
      total_input_tokens: number | null;
      total_output_tokens: number | null;
      total_duration_ms: number | null;
      tool_call_count: number | null;
      model_id: string | null;
      model_display_name: string | null;
      lines_added: number | null;
      lines_removed: number | null;
      files_changed: number | null;
      agent: string | null;
      effort: string | null;
    }>;
    if (sourceRows.length > 0) {
      const insertBackfill = db.prepare(`
        INSERT OR IGNORE INTO usage_history
          (id, session_record_id, recorded_at, session_started_at, session_type,
           total_cost_usd, total_input_tokens, total_output_tokens,
           total_duration_ms, tool_call_count, model_id, model_display_name,
           lines_added, lines_removed, files_changed, agent, effort)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const transaction = writeTransaction(db, () => {
        for (const row of sourceRows) {
          insertBackfill.run(
            uuidv4(),
            row.id,
            row.exited_at ?? row.suspended_at ?? row.started_at,
            row.started_at,
            row.session_type,
            row.total_cost_usd,
            row.total_input_tokens ?? 0,
            row.total_output_tokens ?? 0,
            row.total_duration_ms,
            row.tool_call_count ?? 0,
            row.model_id,
            row.model_display_name,
            row.lines_added ?? 0,
            row.lines_removed ?? 0,
            row.files_changed ?? 0,
            row.agent,
            row.effort,
          );
        }
      });
      transaction();
    }
  }

  // Migration: make total_cost_usd / total_duration_ms SUMMABLE across a
  // conversation's `--resume` legs.
  //
  // The agent reports both as CUMULATIVE-PER-CONVERSATION readings, but each
  // resume leg is its own `sessions` row and therefore its own usage_history
  // row, so the dashboard's flat SUM added the running total once per leg. On
  // the dogfooding install that read $113,209 where the last reading per
  // conversation summed to $50,487, and one lineage carried the identical
  // $22.16 across ~20 consecutive rows with 0 tool calls each.
  //
  // The shape mirrors what `setTaskGitStats` already does for branch-cumulative
  // git churn: keep every read query a flat SUM, and make the summed column
  // per-leg. `cumulative_*` holds the raw reading (never summed, only used as
  // the next leg's baseline); `total_*` becomes the delta against the highest
  // reading of a PRIOR leg of the same conversation.
  //
  // `conversation_id` is the session's `agent_session_id`, which tracks CLI
  // forks: both `reconcileResumeAgentSessionId` and the stale-ID recovery in
  // session-lifecycle.ts persist the agent-reported id, so a `/clear` fork
  // starts a new lineage whose first leg counts in full. A NULL
  // `conversation_id` (a row whose `sessions` row was deleted) means "its own
  // lineage" and keeps its value unchanged.
  //
  // The three ALTERs, the index and the backfill run in ONE transaction,
  // matching the `run_mode` migration below: the guard tests only for
  // `conversation_id`, so a crash between the first ALTER and the second would
  // leave that column present, the guard satisfied, and `cumulative_cost_usd` /
  // `cumulative_duration_ms` never created - after which every
  // `recordSessionUsage` INSERT fails on a missing column, permanently and with
  // no self-repair path. A crash inside the transaction rolls the whole thing
  // back instead, so the guard stays an accurate proxy for "this finished".
  const hasUsageHistoryConversationId = (db.pragma('table_info(usage_history)') as Array<{ name: string }>)
    .some((column) => column.name === 'conversation_id');
  if (!hasUsageHistoryConversationId) {
    const addLineageColumns = writeTransaction(db, () => {
      db.exec('ALTER TABLE usage_history ADD COLUMN conversation_id TEXT');
      db.exec('ALTER TABLE usage_history ADD COLUMN cumulative_cost_usd REAL');
      db.exec('ALTER TABLE usage_history ADD COLUMN cumulative_duration_ms INTEGER');
      // Created BEFORE the rewrite, not after it. The delta UPDATE below runs a
      // correlated per-row lookup keyed on exactly this (conversation_id,
      // session_started_at) pair, so without the index first the backfill scans
      // the whole table once per row.
      db.exec('CREATE INDEX IF NOT EXISTS idx_usage_history_conversation ON usage_history(conversation_id, session_started_at)');
      db.exec(`
        UPDATE usage_history SET conversation_id = (
          SELECT s.agent_session_id
            FROM sessions s
           WHERE s.id = usage_history.session_record_id
        )
      `);
      // Preserve the raw readings before rewriting the summable columns.
      db.exec(`
        UPDATE usage_history
           SET cumulative_cost_usd = total_cost_usd,
               cumulative_duration_ms = total_duration_ms
      `);
      // Per-leg deltas, using the same definition the write path applies on
      // every capture. A lineage-less row keeps its reading as its delta.
      db.exec(`
        UPDATE usage_history
           SET ${LINEAGE_DELTA_SET_SQL}
         WHERE conversation_id IS NOT NULL
      `);
    });
    addLineageColumns();
  }
  // Unconditional and idempotent, so the index still lands on a database that
  // reached this point by some other route than the block above. Serves the
  // per-leg baseline lookup in `recordSessionUsage`.
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_history_conversation ON usage_history(conversation_id, session_started_at)');

  // Migration: add per-task permission_mode override column. Mirrors
  // agent_override/model_override/effort_override: settable via the New Task
  // dialog's Advanced section and the task-detail edit form (pre-spawn or
  // suspended only, same lock as agent_override); takes precedence over the
  // swimlane's permission_mode and the project's default permission mode.
  // NULL means "inherit from the swimlane / project default".
  const hasTaskPermissionOverride = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'permission_mode');
  if (!hasTaskPermissionOverride) {
    db.exec('ALTER TABLE tasks ADD COLUMN permission_mode TEXT DEFAULT NULL');
  }

  // Migration: add per-task auto_command column. MCP-only: set via
  // kangentic_create_task's `autoCommand` param so a skill can mint a task
  // that runs an initial command (e.g. "/code-review") once the agent spawns.
  // Not surfaced in the New Task dialog or project settings. Takes
  // precedence over the swimlane's auto_command for this task only. NULL
  // means "inherit from the swimlane".
  const hasTaskAutoCommand = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'auto_command');
  if (!hasTaskAutoCommand) {
    db.exec('ALTER TABLE tasks ADD COLUMN auto_command TEXT DEFAULT NULL');
  }

  // Migration: record every message sent into a session via
  // kangentic_send_session_message - by another agent, or by a human steering
  // that session directly.
  //
  // The delivered text carries NO in-band marker: an attribution prefix costs
  // tokens on every send and, empirically (2026-07-25), reads to the receiving
  // agent as injected content asserting its own authority, which is the shape
  // of a prompt injection - it refused messages sent this way rather than
  // acting on them. So provenance lives here, out of the agent's context, where
  // it costs nothing and cannot be forged by anything the agent writes.
  // `message` is stored verbatim, which is exactly the transcript turn's
  // content now that nothing is prepended, so a consumer can match a turn to
  // the row that sent it.
  //
  // caller_session_id / caller_task_id are deliberately NOT foreign keys: a
  // cross-project send originates in a different project's database, so the
  // ids are not resolvable locally. They are null when a human sent the message
  // with no Kangentic session of their own.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_messages_sent (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      caller_session_id TEXT,
      caller_task_id TEXT,
      caller_project_id TEXT,
      message TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_messages_sent_session_id ON session_messages_sent(session_id)');

  // `error` was added after the table shipped: a row records every
  // ATTEMPT (delivered / queued / refused / failed), not just the ones that
  // landed, so "did my message go through?" always has an answer. Guarded so a
  // database created by the intermediate shape picks the column up.
  const hasSentMessageError = (db.pragma('table_info(session_messages_sent)') as Array<{ name: string }>)
    .some((col) => col.name === 'error');
  if (!hasSentMessageError) {
    db.exec('ALTER TABLE session_messages_sent ADD COLUMN error TEXT DEFAULT NULL');
  }

  // Migration: add per-task profile_id column. Points at a named Board Profile
  // in kangentic.json's `profiles` array, whose per-column strategy deltas this
  // task follows as it moves (e.g. Planning in Opus xhigh, Executing in Opus
  // high, Merge in Sonnet high). NULL means the synthetic "Default" profile -
  // the columns' own base settings - so existing tasks need no backfill and
  // behavior is unchanged until someone creates a profile.
  //
  // Deliberately NOT a foreign key: profiles live in a checked-in config file,
  // not this database, so a teammate deleting a profile must degrade to Default
  // rather than fail a write. Resolution is total (see resolveColumnStrategy).
  //
  // Mutually exclusive with agent_override / model_override / effort_override /
  // permission_mode, enforced in TaskRepository. That exclusivity is what keeps
  // lockAdvancedOverridesOnFirstSpawn from freezing a profile task's ladder at
  // its first column.
  const hasTaskProfileId = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((col) => col.name === 'profile_id');
  if (!hasTaskProfileId) {
    db.exec('ALTER TABLE tasks ADD COLUMN profile_id TEXT DEFAULT NULL');
  }

  // Migration: add per-task run_mode column. Which of the two dialog branches
  // ("Column Settings" vs "Agent Override") the user chose, persisted instead of
  // derived. It has to be stored, because "Agent Override with all four fields
  // left on inherit" writes exactly the same five nulls as "Column Settings"
  // while meaning the opposite: the first locks agent/model/effort/permission at
  // first spawn, the second follows the columns forever. Deriving it silently
  // dropped the user's choice on every save.
  //
  // The backfill reproduces the old `hasAnyOverrideSet` derivation exactly, so
  // every existing row keeps its current behavior: any of the four pins set means
  // the task was authored in override mode. auto_command is deliberately excluded
  // (it is an MCP escape hatch, not an Advanced pin - see ADVANCED_PIN_FIELDS in
  // task-repository.ts). The `profile_id IS NULL` clause is belt-and-braces: a
  // profile task cannot carry a pin (TaskRepository has enforced that since
  // profile_id shipped), so the clause changes no row today - but it makes the
  // backfill correct by construction rather than by trusting an invariant
  // enforced in another file, and a row claiming both a profile and override
  // mode is exactly what the first-spawn lock must never see.
  //
  // ALTER + backfill run in ONE transaction because the guard above tests only
  // for the column's existence. A crash between the two would leave the column
  // present and the guard satisfied, so the backfill would never run again and
  // every already-pinned task on that database would be stuck reporting
  // 'column_settings' forever.
  const hasTaskRunMode = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((column) => column.name === 'run_mode');
  if (!hasTaskRunMode) {
    const addRunModeTransaction = writeTransaction(db, () => {
      db.exec("ALTER TABLE tasks ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'column_settings'");
      db.exec(`UPDATE tasks SET run_mode = 'agent_override'
        WHERE profile_id IS NULL
          AND (agent_override IS NOT NULL OR model_override IS NOT NULL
            OR effort_override IS NOT NULL OR permission_mode IS NOT NULL)`);
    });
    addRunModeTransaction();
  }

  // Migration: add auto_command_mode to swimlanes. Controls WHEN a column's
  // auto_command fires: 'immediate' (inject on arrival, interrupting a live
  // turn) or 'deferred' (hold until the current turn genuinely finishes).
  // Defaults to 'immediate', which is exactly the behavior every existing
  // column already had, so no backfill is needed.
  const hasAutoCommandMode = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((column) => column.name === 'auto_command_mode');
  if (!hasAutoCommandMode) {
    db.exec("ALTER TABLE swimlanes ADD COLUMN auto_command_mode TEXT NOT NULL DEFAULT 'immediate'");
  }

  // Migration: add plan_approval to swimlanes. Who answers a plan column's plan
  // approval prompt: 'manual' (the user, in the agent's terminal) or 'automatic'
  // (Kangentic, through the agent's approval hook). Defaults to 'manual', which is
  // what every existing column already does, so no backfill is needed.
  const hasPlanApproval = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((column) => column.name === 'plan_approval');
  if (!hasPlanApproval) {
    db.exec("ALTER TABLE swimlanes ADD COLUMN plan_approval TEXT NOT NULL DEFAULT 'manual'");
  }

  // Migration: add max_agents to swimlanes. How many agents run in the column at
  // once. NULL means no limit, which is what every existing column already does,
  // so no backfill is needed. A number rather than a flag, though the UI only
  // offers 1, so a later choice of limit needs no migration.
  const hasMaxAgents = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>)
    .some((column) => column.name === 'max_agents');
  if (!hasMaxAgents) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN max_agents INTEGER DEFAULT NULL');
  }

  // Migration: the column's built-in "Send first message" row (#965). On, with
  // the default message (NULL), is what a task's first agent got before the row
  // existed, so every existing column keeps its behavior with no backfill.
  const firstMessageColumns = new Set((db.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((column) => column.name));
  if (!firstMessageColumns.has('first_message_enabled')) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN first_message_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!firstMessageColumns.has('first_message')) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN first_message TEXT DEFAULT NULL');
  }

  // Migration: record the outcome of a task's most recent auto_command
  // injection, so a failure is observable instead of being a console warning
  // nobody sees. Written by the injection reporter; read by the renderer to
  // raise a notice.
  //
  // `auto_command_state` is one of 'confirmed' | 'unconfirmed' | 'escalated' |
  // 'failed' | 'cancelled' (the `AutoCommandState` union). `unconfirmed` is NOT
  // a failure: most agents expose no transcript verifier at all, so their
  // deliveries can only ever land there, and conflating the two would make the
  // field meaningless off Claude.
  //
  // These columns are the durable audit trail, queryable after the fact. They
  // are NOT the renderer's read path: the `task:autoCommandResult` notice is
  // built from the in-memory report at push time (see `auto-command-outcome.ts`,
  // "two sinks"), so nothing reads these back to raise it.
  const taskInjectionColumns = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .map((column) => column.name);
  if (!taskInjectionColumns.includes('auto_command_state')) {
    db.exec('ALTER TABLE tasks ADD COLUMN auto_command_state TEXT DEFAULT NULL');
  }
  if (!taskInjectionColumns.includes('auto_command_text')) {
    db.exec('ALTER TABLE tasks ADD COLUMN auto_command_text TEXT DEFAULT NULL');
  }
  if (!taskInjectionColumns.includes('auto_command_error')) {
    db.exec('ALTER TABLE tasks ADD COLUMN auto_command_error TEXT DEFAULT NULL');
  }
  if (!taskInjectionColumns.includes('auto_command_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN auto_command_at TEXT DEFAULT NULL');
  }

  // Migration: record WHY a task's last spawn ran without a worktree (the
  // `WorktreeSkipReason` union: 'disabled' | 'not-a-repo' | 'nested-worktree' |
  // 'no-commits' | 'remote-agent' | 'worktree-missing'). Null while the task has
  // a worktree or no spawn has decided yet. `WorktreeManager.ensureWorktree`
  // used to collapse every guard into one silent null, so nothing could tell
  // the user their agent was running in the shared project checkout. It is the
  // ground truth for saying so, but has no renderer reader yet: the 12px card
  // glyph that drew it was reviewed out as too small to tell apart, so the card
  // and the detail header still read `worktree_path`.
  // Written by `TaskRepository.setWorktreeSkipReason` (no
  // `updated_at` bump: it is spawn telemetry, not a user edit) and cleared by
  // `recordWorktree`. No backfill: NULL correctly means "never evaluated".
  if (!taskInjectionColumns.includes('worktree_skip_reason')) {
    db.exec('ALTER TABLE tasks ADD COLUMN worktree_skip_reason TEXT DEFAULT NULL');
  }

  // Migration: add 'pr_merge_readiness' - the normalized merge-readiness verdict
  // of the linked PR (the `PRMergeReadiness` union, `PR_MERGE_READINESS_VALUES`
  // in src/shared/types.ts: 'ready' | 'failing' | 'blocked' | 'conflicting' |
  // 'queued' | 'running' | 'unknown'), computed inside each PR connector from its own
  // platform's mergeability fields. Plain TEXT with no CHECK constraint, so a
  // widened union needs no migration. Orthogonal to `pr_state`, which stays the
  // gate for the terminal short-circuits. NULL means never judged (no PR, or a
  // link that predates this column); 'unknown' means the platform was asked and
  // has no verdict yet. Preserved by a resolve whose tier cannot judge it,
  // cleared with the other three PR columns on the confident-not-found clear.
  // Unlike `pr_state`, the value is VIEWER-RELATIVE: with
  // `git.prBypassCountsAsReady` on, the GitHub connector folds the resolving
  // user's own merge bypass into 'ready', so the same PR can legitimately read
  // 'ready' on one machine and 'blocked' on another.
  if (!taskInjectionColumns.includes('pr_merge_readiness')) {
    db.exec('ALTER TABLE tasks ADD COLUMN pr_merge_readiness TEXT DEFAULT NULL');
  }

  // Persistent cache of remote board items for the Import dialog, keyed by
  // (source, repository, external_id). Lets the dialog paint instantly on open
  // and reconcile only items changed since the cache's high-water mark
  // (MAX(remote_updated_at)). Living here makes it per-project and survives app
  // restart and project switch. Timestamps are UTC ISO 8601 via toISOString();
  // never DEFAULT CURRENT_TIMESTAMP. The composite PK bounds the
  // (external_source, repository) prefix scan and the MAX(remote_updated_at)
  // watermark to one source's rows, so no separate index is needed at these sizes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_item_cache (
      external_source   TEXT NOT NULL,
      repository        TEXT NOT NULL,
      external_id       TEXT NOT NULL,
      remote_updated_at TEXT NOT NULL,
      state_category    TEXT NOT NULL,
      payload           TEXT NOT NULL,
      fetched_at        TEXT NOT NULL,
      PRIMARY KEY (external_source, repository, external_id)
    );
  `);

  // Seed default swimlanes if empty (must run after all ALTER TABLE migrations)
  const laneCount = db.prepare('SELECT COUNT(*) as c FROM swimlanes').get() as { c: number };
  if (laneCount.c === 0) {
    seedDefaultSwimlanes(db);
  }
  migrateBoards(db);

  // Nothing seeds actions or transitions any more. Every seeded row was either
  // a no-op (`* -> Planning: Kill Session` suspends a session the task does not
  // have at Priority 4) or a duplicate of the fallback spawn (`Start Planning
  // Agent` carries the very template the fallback uses). A fresh board now
  // starts with no automations at all, which is also what it behaved like.

  // === Column automations ===
  //
  // A key/value table for data-migration flags. The automations migration is
  // one-way and leaves its source rows in place for an older build to read, so
  // "have I run" cannot be answered from the data itself.
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  // A real foreign key with a cascade, unlike `swimlane_transitions`, whose FK
  // on `from_swimlane_id` had to be dropped to allow the `'*'` wildcard source.
  // An automation belongs to exactly one column and there is no wildcard, so
  // the constraint is genuine (and `foreign_keys = ON` is set in database.ts).
  // The repository cascades too, explicitly, rather than resting on a pragma.
  //
  // `config_json` is a blob rather than a column per field on purpose: a type
  // declares its own fields in AUTOMATION_MANIFEST, so a typed column would
  // fight the registry and turn every new type into a migration.
  db.exec(`
    CREATE TABLE IF NOT EXISTS column_automations (
      id TEXT PRIMARY KEY,
      swimlane_id TEXT NOT NULL REFERENCES swimlanes(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      trigger TEXT NOT NULL DEFAULT 'enter',
      position INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_column_automations_lookup ON column_automations(swimlane_id, trigger, position)',
  );

  // The durable record of every execution. `automation_name` and `type` are
  // denormalized and there is deliberately NO foreign key to
  // `column_automations`: a run log that empties itself when you rename or
  // delete the automation is not a log.
  db.exec(`
    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      automation_id TEXT NOT NULL,
      automation_name TEXT NOT NULL,
      type TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      swimlane_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      finished_at TEXT
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_automation_runs_task ON automation_runs(task_id, started_at DESC)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_automation_runs_automation ON automation_runs(automation_id, started_at DESC)',
  );

  // Runs BEFORE the unique name index below, because it is what makes names
  // unique per column in the first place: a board with two actions of the same
  // name on one destination would fail the index outright.
  runAutomationsMigration(db);

  // NOCASE folds ASCII only, while the dialog's own check folds with
  // JavaScript's `toLowerCase`, so the dialog rejects a superset of what this
  // rejects. That is the safe direction: the index can never refuse a name the
  // UI accepted.
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_column_automations_name ON column_automations(swimlane_id, name COLLATE NOCASE)',
  );

  // Migration: an automation's Condition (prose an agent judges at each run,
  // NULL = always runs) and Frequency (the most times it may run on one task
  // since a person last moved it or it last left Done, NULL = no limit; see
  // `AutomationRunRepository.countRuns`). Nullable with no default, so
  // every automation that exists keeps running exactly as it did, and a build
  // from before these columns that shares the database still inserts.
  const automationColumnNames = new Set(
    (db.pragma('table_info(column_automations)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!automationColumnNames.has('condition')) {
    db.exec('ALTER TABLE column_automations ADD COLUMN condition TEXT DEFAULT NULL');
  }
  if (!automationColumnNames.has('max_runs')) {
    db.exec('ALTER TABLE column_automations ADD COLUMN max_runs INTEGER DEFAULT NULL');
  }

  // Migration: what the Automation agent answered for a run's Condition (1 yes,
  // 0 no, NULL when the row has none) and its one-line reason. A no is recorded
  // as a skipped run with these filled in, so "why didn't it run" has an answer.
  const runColumnNames = new Set(
    (db.pragma('table_info(automation_runs)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!runColumnNames.has('condition_met')) {
    db.exec('ALTER TABLE automation_runs ADD COLUMN condition_met INTEGER DEFAULT NULL');
  }
  if (!runColumnNames.has('condition_reason')) {
    db.exec('ALTER TABLE automation_runs ADD COLUMN condition_reason TEXT DEFAULT NULL');
  }

  // Migration: one row per column a task entered. The visit boundary for
  // automations ("has this row run since the task arrived here"), a workflow
  // task's step history, and the counts `{{columns}}` reports. Written by
  // TaskRepository inside the same transaction as the move itself, so a move
  // that bypasses `handleTaskMove` (a rollback, an unarchive, a create) is still
  // recorded. No foreign key to swimlanes: a deleted column must not erase the
  // history of the tasks that passed through it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_moves (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      from_swimlane_id TEXT,
      to_swimlane_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      reason TEXT,
      at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_moves_task ON task_moves(task_id, at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_moves_to_column ON task_moves(to_swimlane_id, at DESC)');

  runWorkflowsMigration(db);
  // After the workflows step, which adds the artifact columns it reads.
  foldStoredArtifacts(db);

  // Migration: one row per headless agent call Kangentic makes on the user's
  // behalf (a Condition check, a workflow step check, a task summary batch, a
  // task title, a Command Terminal name, a git draft) with what the CLI reported it cost.
  // Its own table rather than usage_history, whose every aggregate reads as
  // session usage. No foreign key to tasks: spend outlives a deleted task, as
  // usage_history's does. Token and cost columns are NULL, never 0, for an
  // agent whose CLI reports no usage.
  db.exec(`
    CREATE TABLE IF NOT EXISTS background_calls (
      id TEXT PRIMARY KEY,
      job TEXT NOT NULL,
      task_id TEXT,
      swimlane_id TEXT,
      agent TEXT NOT NULL,
      requested_model TEXT,
      model TEXT,
      effort TEXT,
      input_tokens INTEGER,
      cache_creation_input_tokens INTEGER,
      cache_read_input_tokens INTEGER,
      output_tokens INTEGER,
      cost_usd REAL,
      duration_ms INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      detail TEXT,
      started_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_background_calls_started ON background_calls(started_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_background_calls_task ON background_calls(task_id, started_at DESC)');

  // Migration: the background call that answered a run's Condition, so a run
  // can name the model and tokens of its check. One call answers every row of
  // a batched check, so several runs share an id. The table stays small (it is
  // pruned on project open), so its index is built here.
  const runColumnsWithCall = new Set(
    (db.pragma('table_info(automation_runs)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!runColumnsWithCall.has('background_call_id')) {
    db.exec('ALTER TABLE automation_runs ADD COLUMN background_call_id TEXT DEFAULT NULL');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_automation_runs_background_call ON automation_runs(background_call_id)');

  // Migration: Text match, the Condition kind checked in code against the
  // agent's last line. The row's pattern, and what a run's check decided. The
  // run's answer has columns of its own rather than `condition_met`: no agent
  // was asked, and the task report lists `condition_met` rows as paid calls.
  const automationColumnsWithFinalLine = new Set(
    (db.pragma('table_info(column_automations)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!automationColumnsWithFinalLine.has('final_line')) {
    db.exec('ALTER TABLE column_automations ADD COLUMN final_line TEXT DEFAULT NULL');
  }
  const runColumnsWithFinalLine = new Set(
    (db.pragma('table_info(automation_runs)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!runColumnsWithFinalLine.has('final_line_met')) {
    db.exec('ALTER TABLE automation_runs ADD COLUMN final_line_met INTEGER DEFAULT NULL');
  }
  if (!runColumnsWithFinalLine.has('final_line_reason')) {
    db.exec('ALTER TABLE automation_runs ADD COLUMN final_line_reason TEXT DEFAULT NULL');
  }

  // Migration: whose message a Text match reads (#1078). NULL is the agent's
  // last line, every row written before; 'user' is the user's messages in the
  // turn. No backfill: NULL already means what those rows always meant.
  const automationColumnsWithSource = new Set(
    (db.pragma('table_info(column_automations)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!automationColumnsWithSource.has('text_match_source')) {
    db.exec('ALTER TABLE column_automations ADD COLUMN text_match_source TEXT DEFAULT NULL');
  }

  // Migration: a row's Condition Task lines (#872), `{ priorities, labels }`
  // as JSON. NULL is no Task lines, which every row written before has, so no
  // backfill. An older build ignores the column and runs the row for every
  // task, which `kangentic.json`'s format version 2 keeps from reaching a
  // teammate's older build through the file.
  if (!automationColumnsWithSource.has('filter_json')) {
    db.exec('ALTER TABLE column_automations ADD COLUMN filter_json TEXT DEFAULT NULL');
  }

  // Migration: the saved source an imported item came from (#872), as the
  // source's `repository` (a GitHub owner/repo, a repository folder's path),
  // on the backlog item and on the task it is promoted to. The "already
  // imported" check matches by it, so two sources of one provider (two
  // repository folders each holding an `add-dark-mode`, two GitHub repos each
  // with an issue 12) no longer mark each other's items imported. NULL on
  // every row imported before, which still matches by provider alone, as it did.
  const backlogColumnsWithRepository = new Set(
    (db.pragma('table_info(backlog_tasks)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!backlogColumnsWithRepository.has('external_repository')) {
    db.exec('ALTER TABLE backlog_tasks ADD COLUMN external_repository TEXT DEFAULT NULL');
  }
  const taskColumnsWithRepository = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!taskColumnsWithRepository.has('external_repository')) {
    db.exec('ALTER TABLE tasks ADD COLUMN external_repository TEXT DEFAULT NULL');
  }

  // Migration: what Kangentic itself typed into a session (#1078), so a Text
  // match on the user's message never reads Kangentic's own words as theirs.
  // A hash of the whole normalized text, never the text: the record answers
  // "did Kangentic type this", nothing more. Kept per session and pruned to
  // its newest rows on insert (`SessionTypedMessageRepository`).
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_typed_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      text_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_typed_messages_session ON session_typed_messages(session_id, created_at)');

  // Migration: the transcript path the agent reported for a session (Claude's
  // status line). The resume check reads it to prove a conversation's file is
  // gone, and the session's own folder cannot hold that proof: a quit or a
  // removal deletes the folder. NULL = never reported.
  const sessionColumnsWithTranscript = new Set(
    (db.pragma('table_info(sessions)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!sessionColumnsWithTranscript.has('transcript_path')) {
    db.exec('ALTER TABLE sessions ADD COLUMN transcript_path TEXT DEFAULT NULL');
  }

  // Migration: the structured transcript archive. The parsed conversation of
  // each session, Brotli-compressed, so it stays readable after the agent CLI
  // deletes its own file. Read and written only by the retrieval worker. Kept
  // apart from memory_index_state so a Rebuild or a corpus purge never resets
  // it. A row is the entries of one walked window of the source file, from
  // byte `row_start` to `source_end`; its payload is split into pieces so each
  // write fits the worker's per-transaction budget. The state row says where
  // the next walk resumes (the newest row's start, re-read each time) and what
  // the source looked like then.
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_archive_state (
      agent_session_id TEXT PRIMARY KEY,
      session_id TEXT,
      source_path TEXT,
      resume_offset INTEGER NOT NULL DEFAULT 0,
      check_hash TEXT,
      carry TEXT,
      source_size INTEGER,
      source_mtime_ms REAL,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_archive_rows (
      agent_session_id TEXT NOT NULL,
      row_start INTEGER NOT NULL,
      piece INTEGER NOT NULL,
      piece_count INTEGER NOT NULL,
      source_end INTEGER NOT NULL,
      entry_count INTEGER NOT NULL,
      payload BLOB NOT NULL,
      PRIMARY KEY (agent_session_id, row_start, piece)
    )
  `);

  // Migration: a per-task switch that disables every column automation for the
  // task (#827). 0 for every existing task, which is today's behavior, so a
  // single statement with no backfill. Joining a workflow clears it
  // (TaskRepository.setWorkflowMembership).
  const hasTaskAutomationsDisabled = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((column) => column.name === 'automations_disabled');
  if (!hasTaskAutomationsDisabled) {
    db.exec('ALTER TABLE tasks ADD COLUMN automations_disabled INTEGER NOT NULL DEFAULT 0');
  }
  releaseWorkflowTaskHolds(db);

  // Migration: add 'fork_point_sha' column - the commit a task's branch was cut
  // from, read when its worktree is created (#881). A completed task's view
  // diffs its branch from here when the branch never merged, which survives a
  // base history rewrite that moves the merge-base back. Main-only: rowToTask
  // strips it, so it never rides the shared Task type over IPC. NULL for
  // existing tasks, which fall back to the merge-base.
  const hasForkPointShaColumn = (db.pragma('table_info(tasks)') as Array<{ name: string }>)
    .some((column) => column.name === 'fork_point_sha');
  if (!hasForkPointShaColumn) {
    db.exec('ALTER TABLE tasks ADD COLUMN fork_point_sha TEXT DEFAULT NULL');
  }

  // Table: command_terminal_history - the conversations Command Terminals
  // held, so the panel's Earlier list can resume one after its terminal ended.
  // A Command Terminal has no `sessions` row (its task_id is a foreign key to
  // tasks), so it keeps its own. One row per agent conversation, keyed by the
  // agent's session id. A row is listed only once someone used the terminal
  // (`touched_at`), so an untouched terminal leaves nothing behind. No backfill:
  // terminals before this kept no record. `first_prompt` is the first thing
  // typed into the conversation, one line, which names its Earlier row when no
  // Automation agent named the terminal.
  db.exec(`
    CREATE TABLE IF NOT EXISTS command_terminal_history (
      agent_session_id TEXT PRIMARY KEY,
      agent_name TEXT NOT NULL,
      label TEXT,
      first_prompt TEXT,
      cwd TEXT NOT NULL,
      started_at TEXT NOT NULL,
      touched_at TEXT,
      ended_at TEXT,
      updated_at TEXT NOT NULL
    )
  `);
  // A table an earlier build of this migration created has no `first_prompt`,
  // and CREATE TABLE IF NOT EXISTS never reshapes one. NULL for those rows,
  // which keep the "Untitled conversation" fallback.
  const hasFirstPromptColumn = (db.pragma('table_info(command_terminal_history)') as Array<{ name: string }>)
    .some((column) => column.name === 'first_prompt');
  if (!hasFirstPromptColumn) {
    db.exec('ALTER TABLE command_terminal_history ADD COLUMN first_prompt TEXT DEFAULT NULL');
  }
  // Only the 50-row prune read this index, and the prune is gone.
  db.exec('DROP INDEX IF EXISTS idx_command_terminal_history_ended');

  // Migration: where a session's agent CLI ran when it was not this machine
  // (#286), as JSON (`StoredCliTarget`): the WSL distro a CLI installed there
  // ran in, and its home paths. Its transcripts and rollouts live in that
  // distro's home, and its leftovers are reaped there, which a reader and the
  // reap need after the session ends. A Command Terminal's conversations keep
  // it the same way, so the Earlier list finds a distro conversation's file.
  // NULL = this machine, which every existing row is, so no backfill.
  for (const table of ['sessions', 'command_terminal_history'] as const) {
    const hasCliTarget = (db.pragma(`table_info(${table})`) as Array<{ name: string }>)
      .some((column) => column.name === 'cli_target');
    if (!hasCliTarget) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN cli_target TEXT DEFAULT NULL`);
    }
  }

  // Migration: held messages (GitHub #452). A message for a task whose agent is
  // not running is held against the TASK and goes to its next agent, so the
  // sent-messages log keys on the task: `task_id`, and a `session_id` that is
  // NULL while the message waits (the task may have no session at all, and a
  // To Do move deletes its sessions). The held row is the hold itself; its
  // status moves from `held` to `delivered_from_hold`, `cleared` or `failed`.
  // `task_id` cascades, so a deleted or demoted task takes its log with it.
  //
  // SQLite cannot drop a NOT NULL with ALTER, so the table is rebuilt, its rows
  // copied in rowid order (the log's tie-break for rows in one millisecond)
  // with `task_id` taken from each row's session.
  const hasSentMessageTaskId = (db.pragma('table_info(session_messages_sent)') as Array<{ name: string }>)
    .some((column) => column.name === 'task_id');
  if (!hasSentMessageTaskId) {
    writeTransaction(db, () => {
      const countRows = (): number => (db.prepare('SELECT COUNT(*) AS count FROM session_messages_sent').get() as { count: number }).count;
      const rowsBefore = countRows();
      db.exec(`
        CREATE TABLE session_messages_sent_new (
          id TEXT PRIMARY KEY,
          session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          caller_session_id TEXT,
          caller_task_id TEXT,
          caller_project_id TEXT,
          message TEXT NOT NULL,
          status TEXT NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO session_messages_sent_new
          (id, session_id, task_id, caller_session_id, caller_task_id, caller_project_id, message, status, error, created_at)
        SELECT messages.id, messages.session_id, sessions.task_id, messages.caller_session_id, messages.caller_task_id,
          messages.caller_project_id, messages.message, messages.status, messages.error, messages.created_at
        FROM session_messages_sent messages
        JOIN sessions ON sessions.id = messages.session_id
        JOIN tasks ON tasks.id = sessions.task_id
        ORDER BY messages.rowid;
        DROP TABLE session_messages_sent;
        ALTER TABLE session_messages_sent_new RENAME TO session_messages_sent;
      `);
      // A row whose session or task is gone has no task to key on, so the copy
      // leaves it behind. Foreign keys make that rare; say so when it happens.
      const rowsDropped = rowsBefore - countRows();
      if (rowsDropped > 0) {
        console.warn(`[migrations] session_messages_sent rebuild left out ${rowsDropped} row(s) whose session or task no longer exists`);
      }
    })();
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_messages_sent_session_id ON session_messages_sent(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_messages_sent_task_status ON session_messages_sent(task_id, status)');

  // Task #952: the worktree HEAD an isolated column's session started on. When
  // the task returns to its main conversation, the commits since the first
  // such session began are what that conversation never saw (Code Review's own
  // commits, read by Testing). NULL for a main session, and for every row
  // written before this column existed.
  const hasStartHeadSha = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((column) => column.name === 'start_head_sha');
  if (!hasStartHeadSha) {
    db.exec('ALTER TABLE sessions ADD COLUMN start_head_sha TEXT DEFAULT NULL');
  }

  // Whether a user chose this conversation's name, or cleared it, so a resumed
  // terminal keeps the namer off even when the row holds no name. 0 for every
  // existing row: its name, if any, still seeds the terminal, which is what
  // those rows already did.
  const hasNamedByUser = (db.pragma('table_info(command_terminal_history)') as Array<{ name: string }>)
    .some((column) => column.name === 'named_by_user');
  if (!hasNamedByUser) {
    db.exec('ALTER TABLE command_terminal_history ADD COLUMN named_by_user INTEGER NOT NULL DEFAULT 0');
  }

  // What a terminal running at a quit or a pty host crash needs to come back as
  // itself: its slot, its process tag (`KANGENTIC_TASK_ID`, so its Stop still
  // reaches what it left running), the grid its agent composed at, and the model
  // and effort its context bar set. All NULL for an existing row: a restored
  // terminal then takes the lowest free slot, a new tag, the default grid and
  // the project's model and effort.
  const commandTerminalRestoreColumns = [
    ['slot', 'TEXT'],
    ['task_tag', 'TEXT'],
    ['last_pty_cols', 'INTEGER'],
    ['last_pty_rows', 'INTEGER'],
    ['model', 'TEXT'],
    ['effort', 'TEXT'],
  ] as const;
  const commandTerminalHistoryColumns = new Set(
    (db.pragma('table_info(command_terminal_history)') as Array<{ name: string }>).map((column) => column.name),
  );
  for (const [name, type] of commandTerminalRestoreColumns) {
    if (!commandTerminalHistoryColumns.has(name)) {
      db.exec(`ALTER TABLE command_terminal_history ADD COLUMN ${name} ${type} DEFAULT NULL`);
    }
  }

  // Migration: what kept a session in an interval's state, the activity
  // reason's kind when it opened (`tool`, `subagent`, `background-shell`,
  // `turn-active`, `idle`, `permission`). A thinking span splits where its
  // reason crosses into or out of `background-shell`, so a turn that ended
  // with a hung command reads as a turn row and a held row. `events.jsonl` was
  // already empty for one session held nine hours, and nothing durable named
  // the holder. NULL on rows written before this column.
  const intervalColumnNames = new Set(
    (db.pragma('table_info(session_activity_intervals)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!intervalColumnNames.has('reason_kind')) {
    db.exec('ALTER TABLE session_activity_intervals ADD COLUMN reason_kind TEXT DEFAULT NULL');
  }
  // Migration: which of a task's agents an interval is (#1497). A Design agent
  // runs transient and was never recorded; its rows now carry its real task id
  // and 'design', so the task report and the Usage page's Avg Active read
  // 'task' rows only, as design_agent_usage keeps its tokens off the task.
  // Every existing row is a task agent's.
  if (!intervalColumnNames.has('agent')) {
    db.exec("ALTER TABLE session_activity_intervals ADD COLUMN agent TEXT NOT NULL DEFAULT 'task'");
  }

  // Migration: an agent's move made in a turn the owner started (#1100). The
  // owner typed into the session and the agent moved the task, so the move
  // starts a row's Frequency over as a drag would (`countRuns`). Main sets it
  // from the turn's transcript, and since #1150 for any Command Terminal's move
  // or one from a client outside Kangentic, never from anything the agent
  // passes. 0 for every existing row, which is what each of them already
  // counted as.
  const taskMoveColumns = new Set(
    (db.pragma('table_info(task_moves)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!taskMoveColumns.has('owner_requested')) {
    db.exec('ALTER TABLE task_moves ADD COLUMN owner_requested INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: where a session's open turn began in its transcript, and the
  // interrupted turn a recovery resume carried in. A restart that cuts a turn
  // off before its Stop loses the in-memory anchor, so the next turn end could
  // not read the owner's message that turn held. `open_turn` is the live turn's
  // start, cleared at its turn end; `carried_owner_turn` is the one a recovery
  // resume handed this record, taken by its first turn-end pass. Both JSON
  // positions, never the owner's words. NULL on every existing row.
  const sessionTurnColumns = new Set(
    (db.pragma('table_info(sessions)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!sessionTurnColumns.has('open_turn')) {
    db.exec('ALTER TABLE sessions ADD COLUMN open_turn TEXT DEFAULT NULL');
  }
  if (!sessionTurnColumns.has('carried_owner_turn')) {
    db.exec('ALTER TABLE sessions ADD COLUMN carried_owner_turn TEXT DEFAULT NULL');
  }

  // Migration: when the fresh launch that minted a session's agent id ended
  // with its CLI never run (Sentry DESKTOP-2M). No conversation exists under
  // that id, so a resume of it starts fresh. NULL on every existing row, which
  // resumes as before.
  if (!sessionTurnColumns.has('agent_never_ran_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN agent_never_ran_at TEXT DEFAULT NULL');
  }

  // Migration: the column a queued resume still owes its prompt in. Its command
  // carries the column's message and has not run, so a quit, a crash or a pause
  // before its promotion would otherwise resume it with nothing to do. NULL on
  // every existing row, which resumes as before.
  if (!sessionTurnColumns.has('prompt_owed_swimlane_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN prompt_owed_swimlane_id TEXT DEFAULT NULL');
  }

  // Migration: the column messages a queued start still has to type at its
  // agent, and the column that sent them, as JSON. They were held in memory
  // alone, so a pause or a quit before the agent started lost them. NULL on
  // every existing row, which owes none.
  if (!sessionTurnColumns.has('owed_messages')) {
    db.exec('ALTER TABLE sessions ADD COLUMN owed_messages TEXT DEFAULT NULL');
  }

  // Migration: when a start that still waits for its turn was queued. A quit
  // and a crash overwrite the status that said so, and the next launch starts
  // the agents that were running ahead of the ones that only waited. NULL on
  // every existing row, which starts in its column's order.
  if (!sessionTurnColumns.has('queued_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN queued_at TEXT DEFAULT NULL');
  }

  // Migration: when a resume's CLI said its conversation does not exist while
  // the recorded transcript was confirmed missing (Sentry DESKTOP-7D). The next
  // resume starts fresh with a recap instead of running the same command. NULL
  // on every existing row, which resumes as before.
  if (!sessionTurnColumns.has('conversation_missing_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN conversation_missing_at TEXT DEFAULT NULL');
  }

  stripLegacyTextMatchNot(db);

  createIssueLinksTable(db);

  // Migration: the Condition on a column's built-in "Send first message" row
  // (#1303). Task lines as filter JSON and an Agent evaluation's text, NULL for
  // none, which sends to every task as before.
  const firstMessageConditionColumns = new Set((db.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((column) => column.name));
  if (!firstMessageConditionColumns.has('first_message_filter')) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN first_message_filter TEXT DEFAULT NULL');
  }
  if (!firstMessageConditionColumns.has('first_message_condition')) {
    db.exec('ALTER TABLE swimlanes ADD COLUMN first_message_condition TEXT DEFAULT NULL');
  }

  rewriteTaskFiltersToTwoLists(db);

  // Migration: a held saved prompt (#1403). A saved prompt may hold task
  // template variables, which resolve against the agent that gets it, so a held
  // one is stored as written and marked. 0 on every other row, whose text
  // arrives exactly as it was sent.
  const sentMessageColumns = new Set((db.pragma('table_info(session_messages_sent)') as Array<{ name: string }>).map((column) => column.name));
  if (!sentMessageColumns.has('template')) {
    db.exec('ALTER TABLE session_messages_sent ADD COLUMN template INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: which of the task's agents a message was for (#1449). A task's
  // Design agent has no `sessions` row, so a message sent to it is keyed on the
  // task with no session, and this column is what tells it from a message held
  // for the task's own agent. 'task' on every row that predates it.
  if (!sentMessageColumns.has('agent')) {
    db.exec("ALTER TABLE session_messages_sent ADD COLUMN agent TEXT NOT NULL DEFAULT 'task'");
  }

  // Migration: Done cards by archive time (#1521). Every board load reads their
  // count, the newest few and all their labels (`listArchivedPreview`), and
  // without an index each of the three scanned every task, descriptions
  // included. It holds `id` and `labels` so the label read stays in the index.
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(archived_at, id, labels) WHERE archived_at IS NOT NULL');
  // The newest Done cards and their count for one board, in a project with several (#1075).
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_archived_by_column ON tasks(swimlane_id, archived_at, id) WHERE archived_at IS NOT NULL');
}

/**
 * Migration: a filter kind is `{ with, without }` now (#1303), and the database
 * holds that one shape. Rewrites every row's `filter_json` from the bare lists
 * builds before wrote (`{"priorities":[1],"labels":["bug"]}` becomes
 * `{"priorities":{"with":[1],"without":[]},"labels":{"with":["bug"],"without":[]}}`).
 * The row matches the same tasks after: a bare list is With.
 *
 * Once per database, through `schema_meta`. The reader still takes a bare list,
 * so a repeat run would change nothing, but the flag keeps it from reading
 * every row on every open. The shapes are written out here rather than
 * imported from `automation-filter.ts`, so this step keeps its meaning if that
 * module changes.
 */
function rewriteTaskFiltersToTwoLists(db: Database.Database): void {
  const rewritten = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(TASK_FILTERS_TWO_LISTS_FLAG);
  if (rewritten !== undefined) return;
  const toTwoLists = (value: unknown): { with: unknown[]; without: unknown[] } => {
    if (Array.isArray(value)) return { with: value, without: [] };
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return {
        with: Array.isArray(record.with) ? record.with : [],
        without: Array.isArray(record.without) ? record.without : [],
      };
    }
    return { with: [], without: [] };
  };
  writeTransaction(db, () => {
    const rows = db.prepare('SELECT id, filter_json FROM column_automations WHERE filter_json IS NOT NULL')
      .all() as Array<{ id: string; filter_json: string }>;
    const update = db.prepare('UPDATE column_automations SET filter_json = ? WHERE id = ?');
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.filter_json);
      } catch {
        // report-ok: a malformed blob already reads as no Task lines; it is left as it is
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      const filter = { priorities: toTwoLists(record.priorities), labels: toTwoLists(record.labels) };
      const empty = [filter.priorities, filter.labels].every((list) => list.with.length === 0 && list.without.length === 0);
      // An empty filter is stored as null, as the repository writes one.
      update.run(empty ? null : JSON.stringify(filter), row.id);
    }
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(TASK_FILTERS_TWO_LISTS_FLAG, new Date().toISOString());
  })();
}

/**
 * Migration: the tracker issues a task or a Backlog item is linked to (#1317).
 * Not `task_links`, which holds a workflow's blocker edges. Exactly one of
 * `task_id` and `backlog_task_id` is set, and neither is a foreign key: like
 * `task_links`, the repositories remove a task's rows when they delete it.
 *
 * The table is seeded from `external_url` in the run that creates it, and
 * only then: an imported item shows its issue from the first open, and a link
 * a person takes off later stays off, though `external_url` still names it.
 * `external_*` stays as the import's origin, which import dedup reads.
 */
function createIssueLinksTable(db: Database.Database): void {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_issue_links'").get() !== undefined;
  writeTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_issue_links (
        id TEXT PRIMARY KEY,
        task_id TEXT DEFAULT NULL,
        backlog_task_id TEXT DEFAULT NULL,
        tracker TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        display_id TEXT NOT NULL,
        repository TEXT DEFAULT NULL,
        url TEXT NOT NULL,
        title TEXT DEFAULT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_task_issue_links_task ON task_issue_links(task_id, url) WHERE task_id IS NOT NULL');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_task_issue_links_backlog ON task_issue_links(backlog_task_id, url) WHERE backlog_task_id IS NOT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_issue_links_issue ON task_issue_links(tracker, issue_id)');
    // The statements above run every open, so a lost index comes back; the seed
    // runs only with the table's creation, so a link taken off stays off.
    if (exists) return;

    const insert = db.prepare(`
      INSERT OR IGNORE INTO task_issue_links (id, task_id, backlog_task_id, tracker, issue_id, display_id, repository, url, title, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    const now = new Date().toISOString();
    const seed = (rows: Array<{ id: string; external_url: string }>, owner: 'task' | 'backlog'): void => {
      for (const row of rows) {
        // No sign-ins are read while migrations run, so only the trackers' own
        // hosts seed; this ran once, on installs from before #1317.
        const link = parseIssueLink(row.external_url, NO_CONNECTED_SERVERS);
        if (!link) continue;
        insert.run(
          uuidv4(),
          owner === 'task' ? row.id : null,
          owner === 'backlog' ? row.id : null,
          link.tracker, link.issueId, link.displayId, link.repository, link.url,
          // No title: the item's own may have been renamed since its import, and
          // a stored title is never looked up again. The pass on project open
          // asks the tracker (`issue-link-refresh.ts`).
          null,
          now,
        );
      }
    };
    seed(db.prepare("SELECT id, external_url FROM tasks WHERE external_url LIKE 'http%'").all() as Array<{ id: string; external_url: string }>, 'task');
    seed(db.prepare("SELECT id, external_url FROM backlog_tasks WHERE external_url LIKE 'http%'").all() as Array<{ id: string; external_url: string }>, 'backlog');
  })();
}

/**
 * Migration: a leading `!` on a Text match now means "not"
 * (`src/shared/automations/final-line-match.ts`). Before, punctuation was ignored, so a
 * saved `!Ready` meant `Ready`; this takes that `!` (and any spaces after it)
 * off every saved pattern so the row keeps doing what it did. A pattern that
 * is nothing but `!` is left as written: it never ran, and it still cannot.
 *
 * Once per database, through `schema_meta`: after it, a leading `!` is one the
 * user typed meaning "not", and a repeat run would strip it.
 *
 * The strip is done in JS, not with SQLite's `ltrim`, so it takes off the same
 * characters the new reader reads as part of the `!` (any JS whitespace,
 * a pasted non-breaking space included). An `ltrim` of only spaces and tabs
 * would leave `!` + U+00A0 + `Ready` reading as "not Ready". The pattern is
 * written out here rather than imported from `legacyTextMatch`, so this
 * one-time step keeps its meaning if that helper ever changes.
 */
function stripLegacyTextMatchNot(db: Database.Database): void {
  const stripped = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(TEXT_MATCH_NOT_STRIPPED_FLAG);
  if (stripped !== undefined) return;
  writeTransaction(db, () => {
    const rows = db.prepare("SELECT id, final_line FROM column_automations WHERE final_line LIKE '!%'")
      .all() as Array<{ id: string; final_line: string }>;
    const update = db.prepare('UPDATE column_automations SET final_line = ? WHERE id = ?');
    for (const row of rows) {
      const withoutNot = row.final_line.replace(/^[!\s]+/, '');
      if (withoutNot.trim() !== '') update.run(withoutNot, row.id);
    }
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(TEXT_MATCH_NOT_STRIPPED_FLAG, new Date().toISOString());
  })();
}

/**
 * Migration: a workflow task cannot pause its automations (owner's decision,
 * 2026-11-05), so a card held before that has no switch left. Clears it on every
 * workflow task not yet in Done. It reads no `workflows` row, because a task's
 * workflow can live in another project's database. Its plan stays a person's to
 * review: a hold read an Automatic plan approval as Manual, and lifting it alone
 * would have Kangentic approve what a person meant to read.
 *
 * Once per database, through `schema_meta`, and not on every open: a task whose
 * workflow is gone or finished is ordinary again and may be held, and a repeat
 * run could not tell that hold from the old kind.
 */
function releaseWorkflowTaskHolds(db: Database.Database): void {
  const released = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(WORKFLOW_HOLDS_RELEASED_FLAG);
  if (released !== undefined) return;
  writeTransaction(db, () => {
    db.prepare(`
      UPDATE tasks SET automations_disabled = 0, plan_approval = 'manual'
      WHERE automations_disabled = 1 AND workflow_id IS NOT NULL AND archived_at IS NULL
        AND swimlane_id NOT IN (SELECT id FROM swimlanes WHERE role = 'done')
    `).run();
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(WORKFLOW_HOLDS_RELEASED_FLAG, new Date().toISOString());
  })();
}

/**
 * Workflows: a set of linked tasks with its own agent.
 *
 * The workflow and its links live in its HOME project's database; its tasks
 * live on their own boards and carry the workflow's id and home project id.
 * Every task column is nullable with no default, so every existing task reads
 * as an ordinary one and a build from before these columns still inserts.
 *
 * `task_links` has no foreign key to tasks: either end can be a task in another
 * project's database, so a task delete removes its links in code
 * (`TaskRepository.delete`). It does cascade from its workflow, which is always
 * in this database.
 *
 * One transaction, like the `run_mode` and usage-lineage migrations. The
 * workflow engine's probe (`probeWorkflowProject`) checks only for the
 * `workflows` table before it reads `tasks.workflow_id`, so the table and the
 * column must land together. A run that failed between them used to leave a
 * board the probe could not read until the next open finished the migration.
 */
function runWorkflowsMigration(db: Database.Database): void {
  writeTransaction(db, () => migrateWorkflows(db))();
}

function migrateWorkflows(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      brief TEXT,
      source_task_id TEXT,
      state TEXT NOT NULL DEFAULT 'draft',
      draft_json TEXT,
      color_slot INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_workflows_state ON workflows(state)');

  // The workflow agent's conversation: which agent holds it and the id it
  // resumes by. On the workflow, not in `sessions`, whose `task_id` is a foreign
  // key to tasks; the agent is no task.
  const workflowColumnNames = new Set(
    (db.pragma('table_info(workflows)') as Array<{ name: string }>).map((column) => column.name),
  );
  // `agent_cwd` is the checkout the conversation ran in, which is where the
  // agent CLI keeps its history (Claude keys the file by it).
  for (const columnName of ['agent_name', 'agent_session_id', 'agent_cwd']) {
    if (!workflowColumnNames.has(columnName)) {
      db.exec(`ALTER TABLE workflows ADD COLUMN ${columnName} TEXT DEFAULT NULL`);
    }
  }
  // Where the agent's CLI ran when it was not this machine (#286), as JSON
  // (`StoredCliTarget`), as `sessions.cli_target` keeps it for a task: the
  // conversation is in that WSL distro's home, where the transcript readers
  // find it after the agent stops. NULL = this machine, as every existing row is.
  if (!workflowColumnNames.has('agent_cli_target')) {
    db.exec('ALTER TABLE workflows ADD COLUMN agent_cli_target TEXT DEFAULT NULL');
  }
  // The other registered projects the workflow agent asked to read, a JSON
  // array of project ids, so a resume grants them again.
  if (!workflowColumnNames.has('agent_read_project_ids')) {
    db.exec("ALTER TABLE workflows ADD COLUMN agent_read_project_ids TEXT NOT NULL DEFAULT '[]'");
  }
  // The workflow agent's last PTY grid, what a task session keeps in
  // `sessions.last_pty_cols/rows`, so a start after a restart draws its first
  // frame at the pane's size instead of the spawn default.
  for (const columnName of ['agent_pty_cols', 'agent_pty_rows']) {
    if (!workflowColumnNames.has(columnName)) {
      db.exec(`ALTER TABLE workflows ADD COLUMN ${columnName} INTEGER DEFAULT NULL`);
    }
  }

  const taskColumnNames = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((column) => column.name),
  );
  const workflowTaskColumns: Array<[string, string]> = [
    ['workflow_id', 'TEXT'],
    ['workflow_project_id', 'TEXT'],
    ['route_start_swimlane_id', 'TEXT'],
    ['route_last_swimlane_id', 'TEXT'],
    ['skipped_swimlane_ids', 'TEXT'],
    // The task's Asked Waits, a JSON list of column ids; NULL is none.
    ['wait_swimlane_ids', 'TEXT'],
    ['canvas_x', 'REAL'],
    ['canvas_y', 'REAL'],
    // A workflow task's own plan approval; NULL follows its plan columns.
    ['plan_approval', 'TEXT'],
  ];
  for (const [columnName, columnType] of workflowTaskColumns) {
    if (!taskColumnNames.has(columnName)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${columnName} ${columnType} DEFAULT NULL`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_workflow ON tasks(workflow_id)');

  db.exec(`
    CREATE TABLE IF NOT EXISTS task_links (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      blocker_project_id TEXT NOT NULL,
      blocker_task_id TEXT NOT NULL,
      blocked_project_id TEXT NOT NULL,
      blocked_task_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_links_workflow ON task_links(workflow_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_links_blocker ON task_links(blocker_task_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_links_blocked ON task_links(blocked_task_id)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_task_links_pair ON task_links(blocker_task_id, blocked_task_id)');

  // When a paused workflow was paused, for the picker's "Paused yesterday
  // 18:20". Written on Pause, cleared on Resume. A workflow paused before this
  // column existed reads as paused with no time.
  if (!workflowColumnNames.has('paused_at')) {
    db.exec('ALTER TABLE workflows ADD COLUMN paused_at TEXT DEFAULT NULL');
  }
  // The tasks a person reopened out of Done, which paused the workflow, and when
  // (#1334): a JSON array of `{ taskId, reopenedAt }`. The workflow resumes once
  // each is back in Done after its time. NULL for a pause that was no reopen's;
  // cleared by any state change but to paused.
  if (!workflowColumnNames.has('reopened_tasks')) {
    db.exec('ALTER TABLE workflows ADD COLUMN reopened_tasks TEXT DEFAULT NULL');
  }

  // Legacy: the whole-workflow plan approval older versions picked. Nothing
  // writes it now; `adoptLegacyPlanApproval` copies a value left here onto the
  // workflow's tasks (`tasks.plan_approval`) and clears it.
  if (!workflowColumnNames.has('plan_approval')) {
    db.exec('ALTER TABLE workflows ADD COLUMN plan_approval TEXT DEFAULT NULL');
  }

  // When a fresh launch was found never to have started, so a Resume starts it
  // fresh with its own prompt instead of `--resume` on a conversation the agent
  // never wrote. NULL for every other session.
  const sessionHasLaunchFailedAt = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((column) => column.name === 'launch_failed_at');
  if (!sessionHasLaunchFailedAt) {
    db.exec('ALTER TABLE sessions ADD COLUMN launch_failed_at TEXT DEFAULT NULL');
  }

  // Why a start never reached an agent, so a card can say so after a restart too.
  // NULL for every session that started.
  const sessionHasStartBlockedReason = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((column) => column.name === 'start_blocked_reason');
  if (!sessionHasStartBlockedReason) {
    db.exec('ALTER TABLE sessions ADD COLUMN start_blocked_reason TEXT DEFAULT NULL');
  }

  // Which agent account a session ran on (task #1057): the `agent_accounts.id` in the global
  // database. NULL = the agent's own login, which every existing row is, so no backfill.
  const sessionHasAccountId = (db.pragma('table_info(sessions)') as Array<{ name: string }>)
    .some((column) => column.name === 'account_id');
  if (!sessionHasAccountId) {
    db.exec('ALTER TABLE sessions ADD COLUMN account_id TEXT DEFAULT NULL');
  }

  // A task's artifacts (task #1056): links to its designs, diagrams and documents,
  // as a JSON array like `labels`, and the links a person took off it, so
  // detection never puts one back. Empty for every existing row, so no backfill.
  const taskArtifactColumns = new Set(
    (db.pragma('table_info(tasks)') as Array<{ name: string }>).map((column) => column.name),
  );
  if (!taskArtifactColumns.has('artifacts')) {
    db.exec("ALTER TABLE tasks ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'");
  }
  if (!taskArtifactColumns.has('dismissed_artifacts')) {
    db.exec("ALTER TABLE tasks ADD COLUMN dismissed_artifacts TEXT NOT NULL DEFAULT '[]'");
  }

  // The linked PR's head (task #1397): its commit, branch, fork repository and whether the
  // viewer may push there, so work pushed to a fork by URL reads as pushed. NULL until the
  // next PR refresh fills them, which every open PR gets, so no backfill.
  const prHeadColumns: Array<[string, string]> = [
    ['pr_head_sha', 'TEXT'],
    ['pr_head_branch', 'TEXT'],
    ['pr_head_repository', 'TEXT'],
    ['pr_maintainer_can_push', 'INTEGER'],
    ['pr_head_local_sha', 'TEXT'],
  ];
  for (const [columnName, columnType] of prHeadColumns) {
    if (!taskArtifactColumns.has(columnName)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${columnName} ${columnType} DEFAULT NULL`);
    }
  }

  // A remote Command Terminal can survive desktop quit before the CLI reports a conversation id.
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_command_terminals (
      session_id TEXT NOT NULL PRIMARY KEY,
      host_id TEXT NOT NULL,
      task_tag TEXT NOT NULL,
      slot TEXT NOT NULL UNIQUE,
      cwd TEXT NOT NULL,
      host_cwd TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      agent_session_id TEXT,
      branch TEXT,
      permission_mode TEXT,
      used INTEGER NOT NULL,
      cols INTEGER,
      rows INTEGER
    )
  `);

  // A task's local artifacts (task #1370): an index of the folders under
  // `.kangentic/artifacts/<taskId>/`, as a JSON array of `LocalArtifactSummary`.
  // The files are the truth; main rewrites this on every save and delete. Empty
  // for every existing row, so no backfill.
  if (!taskArtifactColumns.has('local_artifacts')) {
    db.exec("ALTER TABLE tasks ADD COLUMN local_artifacts TEXT NOT NULL DEFAULT '[]'");
  }

  // The conversation a task's Design agent is in (task #1370), as JSON, so the
  // next one carries it on after a restart. Null until one has been messaged,
  // and main-only (`src/main/artifacts/design-agent-conversation.ts`).
  if (!taskArtifactColumns.has('design_agent_conversation')) {
    db.exec('ALTER TABLE tasks ADD COLUMN design_agent_conversation TEXT DEFAULT NULL');
  }

  // Which agent conversations have the design guide (task #1370), so a restart
  // does not paste it again into a conversation that carries on. Keyed by the
  // agent's own conversation id, since a resumed one runs in a new session row.
  // `guide_hash` is written for 0.73.x, which compares it; nothing here reads it.
  // A compaction drops the row (`design-guide-delivery.ts`), and rows past 30
  // days are pruned on insert.
  db.exec(`
    CREATE TABLE IF NOT EXISTS design_guide_deliveries (
      conversation_id TEXT PRIMARY KEY,
      guide_hash TEXT NOT NULL,
      sent_at TEXT NOT NULL
    )
  `);

  // What each Design agent session spent (#1449), one row per session, keyed by
  // its PTY session id. A Design agent has no `sessions` row, so nothing else
  // records its cost. Its own table rather than usage_history, whose every
  // aggregate reads as the task's session usage: nothing reads these rows into
  // a total yet. The cost and duration are the CLI's own running readings for
  // the conversation, as reported, so a reader takes the highest per
  // conversation. No foreign key to tasks: spend outlives a deleted task.
  db.exec(`
    CREATE TABLE IF NOT EXISTS design_agent_usage (
      session_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      conversation_id TEXT,
      agent TEXT,
      model_id TEXT,
      model_display_name TEXT,
      effort TEXT,
      session_started_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      cumulative_cost_usd REAL NOT NULL,
      cumulative_duration_ms INTEGER,
      context_input_tokens INTEGER NOT NULL,
      context_output_tokens INTEGER NOT NULL,
      tool_call_count INTEGER NOT NULL,
      compaction_count INTEGER NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_design_agent_usage_task ON design_agent_usage(task_id, session_started_at)');

  backfillDesignAgentLedger(db);
}

/**
 * Puts the Design agent sessions captured before #1453 into `usage_history`,
 * which every Usage figure reads. The capture writes both tables from then on
 * (`captureDesignAgentUsage`), keyed by the same PTY session id, so a session
 * already in the ledger is left alone and the pass is idempotent. A session
 * with no conversation stays out, as the capture keeps it out: with no lineage
 * it would book the whole conversation again. Then every Design agent
 * conversation is measured again, so each leg holds only its own share of the
 * running cost. The session type is the agent's, which this row never stored:
 * null, as a `usage_history` row whose session is gone has.
 *
 * It runs on every open, not once: a capture whose ledger write failed after
 * its `design_agent_usage` write is repaired at the next open. Do not gate it
 * behind a `schema_meta` flag. With nothing missing it is one small SELECT.
 */
function backfillDesignAgentLedger(db: Database.Database): void {
  writeTransaction(db, () => {
    const missing = db.prepare(`
      SELECT session_id FROM design_agent_usage d
       WHERE d.conversation_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM usage_history h WHERE h.session_record_id = d.session_id)
    `).all() as Array<{ session_id: string }>;
    if (missing.length === 0) return;
    const insertLeg = db.prepare(`
      INSERT INTO usage_history
        (id, session_record_id, recorded_at, session_started_at, session_type,
         conversation_id, cumulative_cost_usd, cumulative_duration_ms,
         total_cost_usd, total_input_tokens, total_output_tokens,
         total_duration_ms, tool_call_count, model_id, model_display_name,
         compaction_count, agent, effort)
      SELECT ?, d.session_id, d.recorded_at, d.session_started_at, NULL,
             d.conversation_id, d.cumulative_cost_usd, d.cumulative_duration_ms,
             d.cumulative_cost_usd, d.context_input_tokens, d.context_output_tokens,
             d.cumulative_duration_ms, d.tool_call_count, d.model_id, d.model_display_name,
             d.compaction_count, d.agent, d.effort
        FROM design_agent_usage d
       WHERE d.session_id = ?
    `);
    for (const row of missing) insertLeg.run(uuidv4(), row.session_id);
    db.exec(`
      UPDATE usage_history
         SET ${LINEAGE_DELTA_SET_SQL}
       WHERE conversation_id IN (SELECT conversation_id FROM design_agent_usage WHERE conversation_id IS NOT NULL)
    `);
  })();
}

/**
 * Folds the artifact rows stored before a Claude link's fragment stopped being
 * part of its key (`fragmentIsAnchor`): one canvas linked as several
 * `#page-...` / `#artboard-...` rows becomes one row, and dismissed links are
 * re-keyed the same way. Then each nameless row takes the name another task in
 * the project gives the same link, as a link arriving now does
 * (`TaskRepository.withBorrowedNames`).
 *
 * Once per database, through `schema_meta`: a later change to the key rules
 * gets its own flag, and the name pass need not scan every task on each open.
 */
function foldStoredArtifacts(db: Database.Database): void {
  const folded = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(ARTIFACTS_FOLDED_FLAG);
  if (folded !== undefined) return;
  writeTransaction(db, () => {
    const rows = db.prepare(`
      SELECT id, artifacts, dismissed_artifacts FROM tasks
      WHERE artifacts <> '[]' OR dismissed_artifacts <> '[]'
      ORDER BY created_at, id
    `).all() as Array<{ id: string; artifacts: string; dismissed_artifacts: string }>;

    const states = rows.map((row) => {
      const fold = foldArtifacts({ artifacts: parseStoredArtifacts(row.artifacts), dismissed: parseStringList(row.dismissed_artifacts) });
      return { id: row.id, ...fold };
    });

    const nameless = new Set<string>();
    for (const state of states) {
      for (const artifact of state.artifacts) {
        if (artifact.name === null) nameless.add(artifactKey(artifact.url));
      }
    }
    const names = artifactNamesByKey(states.map((state) => state.artifacts), nameless);

    const update = db.prepare('UPDATE tasks SET artifacts = ?, dismissed_artifacts = ? WHERE id = ?');
    for (const state of states) {
      const artifacts = borrowArtifactNames(state.artifacts, names);
      if (!state.changed && artifacts === state.artifacts) continue;
      update.run(JSON.stringify(artifacts), JSON.stringify(state.dismissed), state.id);
    }
    // OR REPLACE: another process opening the same database may have folded
    // it between the read above and this transaction's lock. The fold is
    // idempotent, so a second run is harmless; a key clash would fail the open.
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(ARTIFACTS_FOLDED_FLAG, new Date().toISOString());
  })();
}
