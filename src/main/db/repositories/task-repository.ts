import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { LocalArtifactSummary, Task, TaskArtifact, TaskArtifactChanges, TaskCreateInput, TaskUpdateInput, TaskMoveInput, TaskMoveProvenance, TaskWorkflowMembership, ArchivedTasksPreview, BoardArchivedPreview, AutoCommandState, WorktreeSkipReason, PlanApproval } from '../../../shared/types';
import { artifactKey, findNamedArtifactLinks, parseArtifactUrl } from '../../../shared/artifacts/artifact-platforms';
import {
  applyArtifactChanges,
  artifactNamesByKey,
  borrowArtifactNames,
  MAX_DISMISSED_ARTIFACTS,
  parseStoredArtifacts,
  type ArtifactMergeResult,
} from '../../../shared/artifacts/task-artifacts';
import { worktreeFolderUnderRoot } from '../../git/worktree-folder';
import { parseLocalArtifactSummaries } from '../../../shared/artifacts/local-artifacts';
import { tallyLabelUsage } from '../../../shared/board/label-usage';
import { devPortRepository } from './dev-port-repository';
import { writeTransaction } from '../transaction';
import { bindableColumns, type ColumnBinding } from '../bindable-columns';
import { cachedStatement } from '../statement-cache';
import { parseStringList } from '../string-list';
import { removeLinksInWorkflowHome } from './workflow-home-links';
import { isPlanApproval } from '../../../shared/workflows/plan-approval';
import { TaskMoveRepository, type CappedColumnTask } from './task-move-repository';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { NO_PR_HEAD } from '../../../shared/git/git-work-state';
import { IssueLinkRepository, ISSUE_LINKS_SELECT_COLUMN, parseIssueLinksColumn } from './issue-link-repository';

/**
 * Raw row from SQLite - labels and skipped columns stored as JSON strings, the
 * switch as 0/1, plus the main-only columns `rowToTask` strips.
 */
interface TaskRow extends Omit<Task, 'labels' | 'skipped_swimlane_ids' | 'wait_swimlane_ids' | 'automations_disabled' | 'artifacts' | 'local_artifacts' | 'issue_links' | 'pr_maintainer_can_push'> {
  /** A JSON array of `LocalArtifactSummary`. Absent on a row read before the column existed. */
  local_artifacts?: string | null;
  labels: string;
  /** 0/1, or null when the host does not say. Absent on a row read before the column existed. */
  pr_maintainer_can_push?: number | null;
  /** The task's issue links as a JSON array (`ISSUE_LINKS_SELECT_COLUMN`). */
  issue_links_json?: string | null;
  skipped_swimlane_ids: string | null;
  /** Absent on a row read before the column existed. */
  wait_swimlane_ids?: string | null;
  automations_disabled: number;
  /** A JSON array of `TaskArtifact`. Absent on a row read before the column existed. */
  artifacts?: string | null;
  /** Main-only: the links taken off the task, read by the artifact writes. */
  dismissed_artifacts?: string | null;
  /** Main-only: read through `getForkPointSha`, never sent over IPC on a Task. */
  fork_point_sha?: string | null;
  design_agent_conversation?: string | null;
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function rowToTask(row: TaskRow): Task {
  // The spread below copies every column, so a main-only one is dropped here
  // or it rides every Task over IPC.
  const { fork_point_sha: _forkPointSha, dismissed_artifacts: _dismissedArtifacts, issue_links_json: _issueLinksJson, design_agent_conversation: _designAgentConversation, ...columns } = row;
  return {
    ...columns,
    labels: parseStringList(row.labels),
    artifacts: parseStoredArtifacts(row.artifacts),
    local_artifacts: parseLocalArtifactSummaries(row.local_artifacts),
    issue_links: parseIssueLinksColumn(row.issue_links_json),
    // A row from before the workflow columns reads as an ordinary task.
    workflow_id: row.workflow_id ?? null,
    workflow_project_id: row.workflow_project_id ?? null,
    route_start_swimlane_id: row.route_start_swimlane_id ?? null,
    route_last_swimlane_id: row.route_last_swimlane_id ?? null,
    skipped_swimlane_ids: parseStringList(row.skipped_swimlane_ids),
    wait_swimlane_ids: parseStringList(row.wait_swimlane_ids),
    canvas_x: row.canvas_x ?? null,
    canvas_y: row.canvas_y ?? null,
    plan_approval: isPlanApproval(row.plan_approval) ? row.plan_approval : null,
    automations_disabled: Boolean(row.automations_disabled),
    pr_head_sha: row.pr_head_sha ?? null,
    pr_head_branch: row.pr_head_branch ?? null,
    pr_head_repository: row.pr_head_repository ?? null,
    pr_maintainer_can_push: row.pr_maintainer_can_push === null || row.pr_maintainer_can_push === undefined
      ? null
      : Boolean(row.pr_maintainer_can_push),
    pr_head_local_sha: row.pr_head_local_sha ?? null,
  };
}

function storedFlag(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

/** The columns `update` can write: every field of its input but the id, the JSON labels and the two change lists. */
type UpdatedTaskColumn = Exclude<keyof TaskUpdateInput, 'id' | 'labels' | 'artifactChanges' | 'issueLinkChanges'>;

/**
 * The task columns `create`, `update` and `updateOverrides` bind from what a caller passed.
 * `labels` is left out, since it is bound as JSON. So are the workflow columns, which
 * `writeWorkflowColumns` binds in a statement of its own. `UpdatedTaskColumn` makes a field
 * added to `TaskUpdateInput` fail to compile until it is named here.
 */
const TASK_COLUMN_BINDINGS = {
  title: 'value',
  description: 'value',
  swimlane_id: 'value',
  position: 'value',
  agent: 'value',
  session_id: 'value',
  worktree_path: 'value',
  branch_name: 'value',
  pr_number: 'value',
  pr_url: 'value',
  pr_state: 'value',
  pr_merge_readiness: 'value',
  pr_head_sha: 'value',
  pr_head_branch: 'value',
  pr_head_repository: 'value',
  pr_maintainer_can_push: 'boolean',
  pr_head_local_sha: 'value',
  head_sha: 'value',
  pushed_branch: 'value',
  external_id: 'value',
  external_source: 'value',
  external_url: 'value',
  external_repository: 'value',
  base_branch: 'value',
  resolved_base_branch: 'value',
  use_worktree: 'flag',
  priority: 'value',
  model_override: 'value',
  effort_override: 'value',
  agent_override: 'value',
  permission_mode: 'value',
  auto_command: 'value',
  profile_id: 'value',
  run_mode: 'value',
  automations_disabled: 'boolean',
  created_at: 'value',
} as const satisfies Partial<Record<keyof Task, ColumnBinding>> & Record<UpdatedTaskColumn, ColumnBinding>;

/**
 * The four "Advanced pin" fields. A task either pins these for its whole life OR
 * rides a Board Profile's per-column ladder - never both.
 *
 * `auto_command` is deliberately absent: it is an MCP-only escape hatch rather
 * than an Advanced pin, so a task may carry it alongside a profile. It likewise
 * never implies `run_mode: 'agent_override'`, which is why an MCP-set
 * auto-command does not trip the first-spawn lock.
 */
const ADVANCED_PIN_FIELDS = ['agent_override', 'model_override', 'effort_override', 'permission_mode'] as const;

type AdvancedPinFields = Pick<Task, typeof ADVANCED_PIN_FIELDS[number]>;
export type ExclusiveFields = AdvancedPinFields & Pick<Task, 'profile_id' | 'run_mode'>;

const CLEARED_PINS = {
  agent_override: null,
  model_override: null,
  effort_override: null,
  permission_mode: null,
} as const;

/**
 * Enforce profile-vs-pin mutual exclusivity and keep `run_mode` consistent with
 * it, deciding by what the CALLER asked for rather than by the merged result.
 *
 * This is the single write-time chokepoint for the invariant, so IPC, MCP, the
 * mobile bridge, and every other caller inherit it rather than each remembering
 * the rule. It is load-bearing beyond tidiness:
 * `lockAdvancedOverridesOnFirstSpawn` fires on `run_mode === 'agent_override'`,
 * so a profile task that also claimed override mode would get all four fields
 * frozen to its first column's values and its ladder would silently flatten.
 *
 * `requested` must contain only the fields the caller explicitly provided
 * (`undefined` = untouched). Reading intent from `requested` rather than from the
 * merged `next` is what makes "pin a model on a task that currently rides a
 * profile" do the obvious thing - switch it to Custom - instead of the merged
 * view seeing a non-null profile_id and throwing the new pin away.
 *
 * Precedence, highest first:
 *   1. A profile assignment wins outright: it is the more specific intent, and
 *      it is how the UI expresses "switch this task off its Custom pins onto a
 *      ladder". It clears the pins AND forces `'column_settings'`.
 *   2. Pinning any of the four, or asking for `'agent_override'` explicitly,
 *      means override mode and detaches from the profile. The explicit mode
 *      matters on its own: "Agent Override with everything left on inherit"
 *      pins nothing, and is exactly the state the derived-mode approach lost.
 *   3. Asking for `'column_settings'` clears the pins, mirroring what the
 *      dialog's Column Settings card does locally.
 * A write touching none of them leaves all three alone.
 *
 * Exported for a workflow's planned task, which holds the same fields before
 * the task exists, so its draft never holds a state `create` would rewrite.
 */
export function applyProfileExclusivity(next: ExclusiveFields, requested: Partial<ExclusiveFields>): ExclusiveFields {
  if (requested.profile_id != null) {
    return { ...next, ...CLEARED_PINS, run_mode: 'column_settings' };
  }
  const pinsAnyField = ADVANCED_PIN_FIELDS.some((field) => requested[field] != null);
  if (pinsAnyField || requested.run_mode === 'agent_override') {
    return { ...next, profile_id: null, run_mode: 'agent_override' };
  }
  if (requested.run_mode === 'column_settings') {
    return { ...next, ...CLEARED_PINS, run_mode: 'column_settings' };
  }
  return next;
}

/**
 * The columns a workflow membership writes, in the order `writeWorkflowColumns`
 * binds them. A release clears this same list, so a column added here is
 * cleared by a project delete too, and a bind list out of step with it fails
 * every write (better-sqlite3 refuses a parameter count that does not match).
 */
const WORKFLOW_COLUMNS = [
  'workflow_id', 'workflow_project_id', 'route_start_swimlane_id',
  'route_last_swimlane_id', 'skipped_swimlane_ids', 'wait_swimlane_ids', 'canvas_x', 'canvas_y', 'plan_approval',
] as const;

/** What a release writes: every workflow column, cleared. No `updated_at`, as for membership. */
const CLEAR_WORKFLOW_COLUMNS = `UPDATE tasks SET ${WORKFLOW_COLUMNS.map((column) => `${column} = NULL`).join(', ')}`;

export class TaskRepository {
  constructor(private db: Database.Database) {}

  private static readonly SELECT_WITH_COUNT = `
    SELECT t.*, COALESCE(ac.cnt, 0) as attachment_count, ${ISSUE_LINKS_SELECT_COLUMN}
    FROM tasks t
    LEFT JOIN (
      SELECT task_id, COUNT(*) as cnt
      FROM task_attachments
      GROUP BY task_id
    ) ac ON ac.task_id = t.id`;

  list(swimlaneId?: string): Task[] {
    if (swimlaneId) {
      const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
        WHERE t.swimlane_id = ? AND t.archived_at IS NULL
        ORDER BY t.position ASC`).all(swimlaneId) as TaskRow[];
      return rows.map(rowToTask);
    }
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.archived_at IS NULL
      ORDER BY t.swimlane_id, t.position ASC`).all() as TaskRow[];
    return rows.map(rowToTask);
  }

  getById(id: string): Task | undefined {
    const row = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.id = ?`).get(id) as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  getByDisplayId(displayId: number): Task | undefined {
    const row = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.display_id = ?`).get(displayId) as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  getBySessionId(sessionId: string): Task | undefined {
    const row = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.session_id = ? AND t.archived_at IS NULL
      LIMIT 1`).get(sessionId) as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  /**
   * Find the active (non-archived) task owning a git branch. Used by PR linking
   * to map a branch->PR result back to a task without a live session. Branch
   * names are effectively unique per task; picks the most recently updated to be
   * safe if duplicates ever exist.
   */
  getByBranchName(branchName: string): Task | undefined {
    const row = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.branch_name = ? AND t.archived_at IS NULL
      ORDER BY t.updated_at DESC
      LIMIT 1`).get(branchName) as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  /**
   * Every task, archived included, whose linked PR is `prNumber`, newest
   * `updated_at` first. The PR linker's inferred tiers use it to refuse a PR
   * another task on this board already holds; archived rows count because a
   * Done task keeps its link. No `archived_at` filter, unlike `getByBranchName`.
   */
  listByPRNumber(prNumber: number): Task[] {
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.pr_number = ?
      ORDER BY t.updated_at DESC`).all(prNumber) as TaskRow[];
    return rows.map(rowToTask);
  }

  /**
   * Every task, archived included, that holds `branchName` as its local
   * `branch_name` or as the `pushed_branch` its work went to, newest
   * `updated_at` first. The PR linker's remote-tip tier uses it to refuse a
   * branch another task on this board owns, before any PR exists for it.
   */
  listByBranchOrPushedBranch(branchName: string): Task[] {
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE (t.branch_name = ? OR t.pushed_branch = ?)
      ORDER BY t.updated_at DESC`).all(branchName, branchName) as TaskRow[];
    return rows.map(rowToTask);
  }

  /**
   * Allocate the next display_id. MONOTONIC: the high-water mark in
   * `project_meta` only moves forward, so deleting the highest-numbered task
   * never hands its number to the next one created. That matters because a
   * task's worktree directory is named after its display_id, and a recycled
   * number could adopt a leftover directory belonging to the deleted task.
   *
   * `MAX(display_id)` stays in the calculation so the counter self-heals if the
   * meta row is lost or the database is restored from an older copy.
   *
   * Callers must already be inside a transaction.
   */
  private allocateDisplayId(): number {
    const storedHighWater = this.db
      .prepare("SELECT value FROM project_meta WHERE key = 'display_id_high_water'")
      .get() as { value: string } | undefined;
    const parsedHighWater = storedHighWater ? Number.parseInt(storedHighWater.value, 10) : 0;
    const highWater = Number.isFinite(parsedHighWater) ? parsedHighWater : 0;

    const maxDisplayId = this.db
      .prepare('SELECT COALESCE(MAX(display_id), 0) as max FROM tasks')
      .get() as { max: number };

    const displayId = Math.max(highWater, maxDisplayId.max) + 1;
    this.db.prepare(`INSERT INTO project_meta (key, value) VALUES ('display_id_high_water', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(displayId));
    return displayId;
  }

  /**
   * Record a task's worktree directory name. Write-once: the `worktree_folder IS
   * NULL` guard means a second call with a different value is a no-op, so a
   * task's worktree can never be relocated by a later write. See the JSDoc on
   * `Task.worktree_folder`.
   */
  setWorktreeFolder(id: string, folder: string): void {
    this.db
      .prepare('UPDATE tasks SET worktree_folder = ? WHERE id = ? AND worktree_folder IS NULL')
      .run(folder, id);
  }

  /**
   * Forget a task's worktree directory name, for a full reset of a task on an SSH host (#1194), whose next
   * start may need another folder than the one it had. Only with no worktree on the row: a task that still
   * names its worktree keeps the folder's name. Never for a task that keeps its conversations, which are
   * filed under the folder's path.
   */
  clearWorktreeFolder(id: string): void {
    this.db
      .prepare('UPDATE tasks SET worktree_folder = NULL WHERE id = ? AND worktree_path IS NULL')
      .run(id);
  }

  /**
   * Persist a freshly created worktree: its path, its branch, the directory
   * name that must never change again, and the base it was actually cut from.
   *
   * Atomic on purpose. Written as two statements, a crash in between would leave
   * `worktree_path` set with `worktree_folder` still null; the
   * `basename(worktree_path)` fallback would mask that until the task reached
   * Done, which nulls the path and would lose the folder permanently.
   *
   * `resolvedBaseBranch` is the observed base, not the user's choice, and is the
   * only point that can record it: by the time any consumer asks, the resolution
   * is gone. It goes to `resolved_base_branch`, never `base_branch` - see
   * `Task.resolved_base_branch` for why backfilling that one changes spawn
   * behavior.
   */
  recordWorktree(
    id: string,
    worktreePath: string,
    branchName: string,
    worktreeFolder: string,
    resolvedBaseBranch?: string | null,
    forkPointSha?: string | null,
  ): void {
    writeTransaction(this.db, () => {
      const previousBranchName = this.getById(id)?.branch_name ?? null;
      this.update({
        id,
        worktree_path: worktreePath,
        branch_name: branchName,
        // Omitted rather than nulled when absent, so a caller that cannot supply
        // it never erases a base an earlier creation did record.
        ...(resolvedBaseBranch ? { resolved_base_branch: resolvedBaseBranch } : {}),
      });
      // Same rule as the base: an attach to an existing branch reads no fork
      // point, and must not erase the one its first creation recorded. An
      // attach to a DIFFERENT branch does: that point was another branch's.
      if (forkPointSha) this.setForkPointSha(id, forkPointSha);
      else if (previousBranchName !== branchName) this.setForkPointSha(id, null);
      this.setWorktreeFolder(id, worktreeFolder);
      // A task that once fell back to the shared checkout and now has a
      // worktree must not keep claiming otherwise. Inside the transaction so
      // the path and the reason can never disagree.
      this.setWorktreeSkipReason(id, null);
    })();
  }

  /**
   * Persist why the task's last spawn ran WITHOUT a worktree (see
   * `WorktreeSkipReason`), or null once it has one again. Deliberately does NOT
   * bump `updated_at`: this is spawn telemetry, not a user edit, and a spawn that
   * skips a worktree must not reorder the board or trip "recently updated". The
   * generic `update()` column list omits the column for the same reason
   * `worktree_folder` is omitted, so a normal task edit never clobbers it.
   */
  setWorktreeSkipReason(taskId: string, reason: WorktreeSkipReason | null): void {
    this.db.prepare('UPDATE tasks SET worktree_skip_reason = ? WHERE id = ?').run(reason, taskId);
  }

  /**
   * The commit the task's branch was cut from, recorded at worktree creation,
   * or null (not recorded yet, an attached branch, or cleared with the branch).
   * Main-only: it is not on the shared Task type, so it is read here rather
   * than off a Task. A completed task's Changes view diffs an unmerged branch
   * from it.
   */
  getForkPointSha(taskId: string): string | null {
    const row = this.db.prepare('SELECT fork_point_sha FROM tasks WHERE id = ?').get(taskId) as { fork_point_sha: string | null } | undefined;
    return row?.fork_point_sha ?? null;
  }

  /**
   * Record or clear the fork point. Lives exactly as long as `branch_name`: it
   * is set at creation and nulled wherever the branch is forgotten. Like the
   * skip reason, no `updated_at` bump: it is git bookkeeping, not a user edit.
   */
  setForkPointSha(taskId: string, sha: string | null): void {
    this.db.prepare('UPDATE tasks SET fork_point_sha = ? WHERE id = ?').run(sha, taskId);
  }

  /**
   * Recover, and persist, the worktree directory name a task used BEFORE the
   * numeric scheme, for a task whose `worktree_path` has already been cleared.
   * Returns null when there is nothing to recover, in which case the task takes
   * the numeric name on its next creation.
   *
   * This exists because a Done move nulls `worktree_path`, so a pre-existing
   * task moved back out is a fresh creation with no record of where it used to
   * live. `sessions.cwd` is that record: it holds the exact historical worktree
   * path for every task that ever ran an agent, and survives Done cleanup (the
   * only `DELETE FROM sessions` is `deleteByTaskId`, called from full-reset
   * paths whose tasks correctly fall through to the numeric name here).
   *
   * The `worktreesRoot` anchor is what makes this safe. Kangentic can be opened
   * AT a worktree path (an opened worktree, or a /preview ephemeral project), in
   * which case the project root itself contains `.kangentic/worktrees/` and a
   * bare marker search would hand a task that never had a worktree the enclosing
   * worktree's folder name - permanently, since the column is write-once. Only a
   * direct child of this project's own worktrees root counts.
   */
  recoverLegacyWorktreeFolder(taskId: string, worktreesRoot: string): string | null {
    const latestSession = this.db
      .prepare('SELECT cwd FROM sessions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(taskId) as { cwd: string } | undefined;
    const folder = worktreeFolderUnderRoot(worktreesRoot, latestSession?.cwd);
    if (folder) this.setWorktreeFolder(taskId, folder);
    return folder;
  }

  create(input: TaskCreateInput): Task {
    return writeTransaction(this.db, () => this.createWithinTransaction(input))();
  }

  /**
   * The raw `position` that appends past everything currently in a swimlane.
   *
   * Counts ARCHIVED rows too, unlike `list()`. That asymmetry is deliberate and
   * long-standing: archiving leaves `position` untouched, so an append that
   * ignored archived rows could reuse a position an archived task still holds.
   * Callers placing a task by ordinal slot need this as their append anchor -
   * see `resolveRawPosition` in `agent/commands/task-ordering.ts`.
   */
  nextPositionInSwimlane(swimlaneId: string): number {
    const maxPosition = this.db.prepare('SELECT COALESCE(MAX(position), -1) as max FROM tasks WHERE swimlane_id = ?').get(swimlaneId) as { max: number };
    return maxPosition.max + 1;
  }

  private createWithinTransaction(input: TaskCreateInput): Task {
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const id = uuidv4();
    // The position lookup binds the column before the row below is checked.
    const { swimlane_id: swimlaneId } = bindableColumns({ swimlane_id: input.swimlane_id }, TASK_COLUMN_BINDINGS);
    const position = this.nextPositionInSwimlane(swimlaneId);

    const displayId = this.allocateDisplayId();

    const labels = input.labels ?? [];
    const priority = input.priority ?? 0;

    const exclusive = applyProfileExclusivity({
      agent_override: input.agent_override ?? null,
      model_override: input.model_override ?? null,
      effort_override: input.effort_override ?? null,
      permission_mode: input.permission_mode ?? null,
      profile_id: input.profile_id ?? null,
      run_mode: input.run_mode ?? 'column_settings',
    }, input);

    const task: Task = bindableColumns<Task>({
      id,
      display_id: displayId,
      title: input.title,
      description: input.description,
      swimlane_id: input.swimlane_id,
      position,
      agent: null,
      session_id: null,
      worktree_path: null,
      worktree_folder: null,
      worktree_skip_reason: null,
      branch_name: input.customBranchName?.trim() || null,
      pr_number: null,
      pr_url: null,
      pr_state: null,
      pr_merge_readiness: null,
      // Left to the columns' NULL default by the INSERT below.
      ...NO_PR_HEAD,
      head_sha: null,
      pushed_branch: null,
      external_id: input.externalId ?? null,
      external_source: input.externalSource ?? null,
      external_url: input.externalUrl ?? null,
      external_repository: input.externalRepository ?? null,
      base_branch: input.baseBranch || null,
      resolved_base_branch: null,
      use_worktree: input.useWorktree != null ? (input.useWorktree ? 1 : 0) : null,
      labels,
      priority,
      model_override: exclusive.model_override,
      effort_override: exclusive.effort_override,
      agent_override: exclusive.agent_override,
      permission_mode: exclusive.permission_mode,
      auto_command: input.auto_command ?? null,
      profile_id: exclusive.profile_id,
      run_mode: exclusive.run_mode,
      automations_disabled: input.automations_disabled ?? false,
      workflow_id: input.workflow?.workflow_id ?? null,
      workflow_project_id: input.workflow?.workflow_project_id ?? null,
      route_start_swimlane_id: input.workflow?.route_start_swimlane_id ?? null,
      route_last_swimlane_id: input.workflow?.route_last_swimlane_id ?? null,
      skipped_swimlane_ids: input.workflow?.skipped_swimlane_ids ?? [],
      wait_swimlane_ids: input.workflow?.wait_swimlane_ids ?? [],
      canvas_x: input.workflow?.canvas_x ?? null,
      canvas_y: input.workflow?.canvas_y ?? null,
      plan_approval: input.workflow?.plan_approval ?? null,
      artifacts: [],
      issue_links: [],
      attachment_count: 0,
      // A brand-new task has never run an auto_command. These four columns are
      // written only by `recordAutoCommandOutcome`, never by create/update.
      auto_command_state: null,
      auto_command_text: null,
      auto_command_error: null,
      auto_command_at: null,
      detail_view_state: null,
      archived_at: null,
      created_at: createdAt,
      updated_at: now,
    }, TASK_COLUMN_BINDINGS);

    this.db.prepare(`
      INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, agent, session_id, worktree_path, branch_name, pr_number, pr_url, pr_state, pr_merge_readiness, head_sha, external_id, external_source, external_url, external_repository, base_branch, use_worktree, labels, priority, model_override, effort_override, agent_override, permission_mode, auto_command, profile_id, run_mode, automations_disabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(task.id, task.display_id, task.title, task.description, task.swimlane_id, task.position, task.agent, task.session_id, task.worktree_path, task.branch_name, task.pr_number, task.pr_url, task.pr_state, task.pr_merge_readiness, task.head_sha, task.external_id, task.external_source, task.external_url, task.external_repository ?? null, task.base_branch, task.use_worktree, JSON.stringify(labels), task.priority, task.model_override, task.effort_override, task.agent_override, task.permission_mode, task.auto_command, task.profile_id, task.run_mode, task.automations_disabled ? 1 : 0, task.created_at, task.updated_at);

    // Only a workflow's Start passes membership, so an ordinary create costs
    // no second statement.
    if (input.workflow) this.writeWorkflowColumns(task.id, input.workflow);

    // A task born into a column has entered it: its first visit starts here.
    this.recordMove(task.id, null, task.swimlane_id, { origin: 'create' });

    // The links a moved task had taken off it, before detection reads the
    // description: a removed link still written there must stay removed.
    const dismissedArtifacts = (input.dismissedArtifacts ?? []).slice(-MAX_DISMISSED_ARTIFACTS);
    if (dismissedArtifacts.length > 0) {
      this.db.prepare('UPDATE tasks SET dismissed_artifacts = ? WHERE id = ?').run(JSON.stringify(dismissedArtifacts), task.id);
    }

    // The artifacts it was given, then any its description links to.
    const given = (input.artifacts ?? []).length > 0
      ? this.writeArtifactChanges(task.id, { add: input.artifacts, source: input.artifactSource ?? 'user' }, now)
      : null;
    const detected = this.detectDescriptionArtifacts(task.id, task.description, now);
    task.artifacts = (detected ?? given)?.artifacts ?? [];

    // The issues it was linked to (a promoted Backlog item's, a task moved from another project).
    if (input.issueLinks && input.issueLinks.length > 0) {
      const issueLinks = new IssueLinkRepository(this.db);
      issueLinks.add({ taskId: task.id }, input.issueLinks);
      task.issue_links = issueLinks.list({ taskId: task.id });
    }

    return task;
  }

  /**
   * Add, remove or rename a task's artifacts (see `Task.artifacts`) in one
   * read-merge-write, and report what changed so a caller announces only a real
   * change. Does NOT bump `updated_at`: a link an agent publishes mid-run must
   * not reorder the board or trip "recently updated", and a lane pin's drop
   * rule keys on that column. Returns null when the task is gone.
   */
  applyArtifactChanges(taskId: string, changes: TaskArtifactChanges): ArtifactMergeResult | null {
    return writeTransaction(this.db, () => this.writeArtifactChanges(taskId, changes, new Date().toISOString()))();
  }

  /**
   * Replace a task's local artifact index (`Task.local_artifacts`, #1370) with
   * what is on disk. Like a detected link, it does not bump `updated_at`: an
   * agent saving a canvas mid-run must not reorder the board. Returns whether
   * the stored index changed; false too when the task is gone.
   */
  setLocalArtifacts(taskId: string, summaries: readonly LocalArtifactSummary[]): boolean {
    const next = JSON.stringify(summaries);
    // Cached: every save, delete and Artifacts view open runs both.
    const row = cachedStatement(this.db, 'SELECT local_artifacts FROM tasks WHERE id = ?').get(taskId) as { local_artifacts: string | null } | undefined;
    if (!row || row.local_artifacts === next) return false;
    cachedStatement(this.db, 'UPDATE tasks SET local_artifacts = ? WHERE id = ?').run(next, taskId);
    return true;
  }

  /** The conversation the task's Design agent is in (#1370), as stored. Main-only, like the fork point. */
  getDesignAgentConversation(taskId: string): string | null {
    const row = cachedStatement(this.db, 'SELECT design_agent_conversation FROM tasks WHERE id = ?').get(taskId) as { design_agent_conversation: string | null } | undefined;
    return row?.design_agent_conversation ?? null;
  }

  /** Store it, or null to forget it. Does not bump `updated_at`: an agent's own id must not reorder the board. */
  setDesignAgentConversation(taskId: string, conversation: string | null): void {
    cachedStatement(this.db, 'UPDATE tasks SET design_agent_conversation = ? WHERE id = ?').run(conversation, taskId);
  }

  /** Every task's stored Design agent conversation, to find the task one belongs to. */
  listDesignAgentConversations(): { taskId: string; conversation: string }[] {
    return this.db
      .prepare('SELECT id AS taskId, design_agent_conversation AS conversation FROM tasks WHERE design_agent_conversation IS NOT NULL')
      .all() as { taskId: string; conversation: string }[];
  }

  /** The links taken off a task, which detection never adds back. Main-only, like the fork point. */
  getDismissedArtifacts(taskId: string): string[] {
    const row = this.db.prepare('SELECT dismissed_artifacts FROM tasks WHERE id = ?').get(taskId) as { dismissed_artifacts: string | null } | undefined;
    return parseStringList(row?.dismissed_artifacts);
  }

  private writeArtifactChanges(taskId: string, changes: TaskArtifactChanges, now: string): ArtifactMergeResult | null {
    const row = this.db.prepare('SELECT artifacts, dismissed_artifacts FROM tasks WHERE id = ?').get(taskId) as
      { artifacts: string | null; dismissed_artifacts: string | null } | undefined;
    if (!row) return null;
    const result = this.withBorrowedNames(taskId, applyArtifactChanges(
      { artifacts: parseStoredArtifacts(row.artifacts), dismissed: parseStringList(row.dismissed_artifacts) },
      changes,
      now,
    ));
    if (result.changed) {
      this.db.prepare('UPDATE tasks SET artifacts = ?, dismissed_artifacts = ? WHERE id = ?')
        .run(JSON.stringify(result.artifacts), JSON.stringify(result.dismissed), taskId);
    }
    return result;
  }

  /**
   * `result` with each nameless row it added named the way another task in the
   * project already names that link, so a canvas one task called "Jira import
   * design" is not a bare link on the next. Only rows the merge added: a link
   * the task already held keeps its own name or none, and a dismissed link or
   * one past the cap was never added, so it costs no lookup. Every write comes
   * through here (an edit, MCP, a publish, detection in messages and in the
   * description), so the lookup lives in the write and not in one caller.
   */
  private withBorrowedNames(taskId: string, result: ArtifactMergeResult): ArtifactMergeResult {
    const wanted = new Set(result.added.filter((artifact) => artifact.name === null).map((artifact) => artifactKey(artifact.url)));
    if (wanted.size === 0) return result;
    const added = borrowArtifactNames(result.added, this.projectArtifactNames(taskId, wanted));
    if (added === result.added) return result;
    const replacements = new Map<TaskArtifact, TaskArtifact>(result.added.map((artifact, position) => [artifact, added[position]]));
    return { ...result, added, artifacts: result.artifacts.map((artifact) => replacements.get(artifact) ?? artifact) };
  }

  /**
   * The names other tasks give `keys`, the oldest task's first (then by id, so
   * the pick matches the migration's). SQL keeps only the rows whose stored list
   * contains the link's path (or its host, for a path too short to tell links
   * apart), so a link no other task holds parses nothing. The match ignores case
   * and tries the decoded path too, because a stored link is kept as written
   * while the URL parser lowercases the host and percent-encodes the path. It is
   * only a prefilter: `artifactKey` confirms each match.
   */
  private projectArtifactNames(taskId: string, keys: ReadonlySet<string>): Map<string, string> {
    const needles = new Set<string>();
    for (const key of keys) {
      const url = parseArtifactUrl(key);
      if (!url) continue;
      const path = url.pathname.replace(/\/+$/, '');
      if (path.length < 8) {
        needles.add(url.hostname.toLowerCase());
        continue;
      }
      needles.add(path.toLowerCase());
      try {
        needles.add(decodeURI(path).toLowerCase());
      } catch {
        // report-ok: a path that does not decode was written encoded, and the encoded needle covers it
      }
    }
    const rowsById = new Map<string, { id: string; created_at: string; artifacts: string }>();
    const statement = cachedStatement(
      this.db,
      "SELECT id, created_at, artifacts FROM tasks WHERE id <> ? AND artifacts <> '[]' AND instr(lower(artifacts), ?) > 0",
    );
    for (const needle of needles) {
      for (const row of statement.all(taskId, needle) as Array<{ id: string; created_at: string; artifacts: string }>) {
        rowsById.set(row.id, row);
      }
    }
    const lists = [...rowsById.values()]
      // Compared without a locale, as SQLite compares text, so the pick matches the migration's ORDER BY.
      .sort((left, right) => compareText(left.created_at, right.created_at) || compareText(left.id, right.id))
      .map((row) => parseStoredArtifacts(row.artifacts));
    return artifactNamesByKey(lists, keys);
  }

  /**
   * The artifact links a description carries, added as detected. Documents
   * count here: a link written into a task's description is about the task.
   * Runs inside the write that set the description, so every way a description
   * changes (the dialog, MCP, an import, a promote) is covered by one place.
   */
  private detectDescriptionArtifacts(taskId: string, description: string, now: string): ArtifactMergeResult | null {
    const links = findNamedArtifactLinks(description ?? '', { documents: true });
    if (links.length === 0) return null;
    return this.writeArtifactChanges(taskId, { add: links, source: 'detected' }, now);
  }

  /**
   * Put a task in a workflow, or take it out (`null`), with its route. A task
   * taken out keeps nothing: it is an ordinary task again, on the auto layout.
   * Does not bump `updated_at`: membership is not an edit the board orders by.
   * Joining resumes the task's automations: a workflow task cannot pause them
   * (`taskHoldRefusal`), and a run must not start on a hold carried into it.
   */
  setWorkflowMembership(taskId: string, membership: TaskWorkflowMembership | null): void {
    const join = writeTransaction(this.db, () => {
      this.writeWorkflowColumns(taskId, membership);
      if (membership) {
        this.db.prepare('UPDATE tasks SET automations_disabled = 0 WHERE id = ? AND automations_disabled = 1').run(taskId);
      }
    });
    join();
  }

  /** Change a workflow task's route. Same no-`updated_at` reasoning as membership. */
  setRoute(
    taskId: string,
    route: Pick<TaskWorkflowMembership, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'>,
  ): void {
    this.db.prepare(
      'UPDATE tasks SET route_start_swimlane_id = ?, route_last_swimlane_id = ?, skipped_swimlane_ids = ? WHERE id = ?',
    ).run(
      route.route_start_swimlane_id,
      route.route_last_swimlane_id,
      route.skipped_swimlane_ids.length > 0 ? JSON.stringify(route.skipped_swimlane_ids) : null,
      taskId,
    );
  }

  /** A workflow task's Asked Waits. Same no-`updated_at` reasoning as the route. */
  setWaits(taskId: string, waitSwimlaneIds: string[]): void {
    this.db.prepare('UPDATE tasks SET wait_swimlane_ids = ? WHERE id = ?').run(
      waitSwimlaneIds.length > 0 ? JSON.stringify(waitSwimlaneIds) : null,
      taskId,
    );
  }

  /**
   * Where a hand placed the card on the Workflows canvas (null, null for the
   * auto layout). Never bumps `updated_at`: the retrieval worker re-indexes a
   * task whenever it changes, and a card drag must not cost a re-index.
   */
  setCanvasPosition(taskId: string, canvasX: number | null, canvasY: number | null): void {
    this.db.prepare('UPDATE tasks SET canvas_x = ?, canvas_y = ? WHERE id = ?').run(canvasX, canvasY, taskId);
  }

  /**
   * A workflow task's own plan approval, or null to follow its plan columns.
   * Same no-`updated_at` reasoning as the route: it is workflow state, not an edit.
   */
  setPlanApproval(taskId: string, planApproval: PlanApproval | null): void {
    this.db.prepare('UPDATE tasks SET plan_approval = ? WHERE id = ?').run(planApproval, taskId);
  }

  /**
   * Every workflow a task on this board belongs to, archived tasks included,
   * as one covering read of `idx_tasks_workflow`. The engine asks it before
   * `listByWorkflow`, whose attachment count groups the whole attachments
   * table, so only a board holding a running workflow's tasks pays for that.
   * Its statement is prepared once per connection, since the engine asks it of
   * every open board on every pass while a workflow runs.
   */
  workflowIdsOnBoard(): Set<string> {
    const rows = cachedStatement(this.db, 'SELECT DISTINCT workflow_id FROM tasks WHERE workflow_id IS NOT NULL').all() as Array<{ workflow_id: string }>;
    return new Set(rows.map((row) => row.workflow_id));
  }

  /** Every task in a workflow on this board, archived (Done) included, by display id. */
  listByWorkflow(workflowId: string): Task[] {
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.workflow_id = ?
      ORDER BY t.display_id ASC`).all(workflowId) as TaskRow[];
    return rows.map(rowToTask);
  }

  /** Which workflows this board's tasks are in, and each one's home, archived tasks included. */
  listWorkflowMemberships(): Array<{ workflow_id: string; workflow_project_id: string | null }> {
    return this.db.prepare(
      'SELECT DISTINCT workflow_id, workflow_project_id FROM tasks WHERE workflow_id IS NOT NULL',
    ).all() as Array<{ workflow_id: string; workflow_project_id: string | null }>;
  }

  /**
   * Take every task on this board out of its workflow, as `setWorkflowMembership(id, null)`
   * does for one. For a project delete: no workflow pass starts one of its tasks
   * while its sessions are killed. Returns how many it released.
   */
  releaseAllWorkflowMembers(): number {
    return this.db.prepare(`${CLEAR_WORKFLOW_COLUMNS} WHERE workflow_id IS NOT NULL`).run().changes;
  }

  /**
   * Take this board's tasks out of every workflow homed in `homeProjectId`, Done
   * and archived ones included. For a project delete: the workflow goes with its
   * home, and nothing could show it again. Returns how many it released.
   */
  releaseMembersOfHome(homeProjectId: string): number {
    return this.db.prepare(`${CLEAR_WORKFLOW_COLUMNS} WHERE workflow_project_id = ?`).run(homeProjectId).changes;
  }

  private writeWorkflowColumns(taskId: string, membership: TaskWorkflowMembership | null): void {
    this.db.prepare(
      `UPDATE tasks SET ${WORKFLOW_COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
    ).run(
      membership?.workflow_id ?? null,
      membership?.workflow_project_id ?? null,
      membership?.route_start_swimlane_id ?? null,
      membership?.route_last_swimlane_id ?? null,
      membership && membership.skipped_swimlane_ids.length > 0 ? JSON.stringify(membership.skipped_swimlane_ids) : null,
      membership?.wait_swimlane_ids && membership.wait_swimlane_ids.length > 0 ? JSON.stringify(membership.wait_swimlane_ids) : null,
      membership?.canvas_x ?? null,
      membership?.canvas_y ?? null,
      membership?.plan_approval ?? null,
      taskId,
    );
  }

  update(input: TaskUpdateInput): Task {
    return writeTransaction(this.db, () => this.updateWithinTransaction(input))();
  }

  private updateWithinTransaction(input: TaskUpdateInput): Task {
    const existing = this.getById(input.id);
    if (!existing) throw new RefusalError(`Task ${input.id} not found`);

    // Artifacts are not a column of the generic write below: they have their
    // own read-merge-write, run after it in this same transaction.
    const { artifactChanges, issueLinkChanges, ...callerColumns } = input;
    const columnInput = bindableColumns(callerColumns, TASK_COLUMN_BINDINGS);
    const merged: Task = {
      ...existing,
      ...Object.fromEntries(Object.entries(columnInput).filter(([, value]) => value !== undefined)),
      updated_at: new Date().toISOString(),
    };
    // Decide exclusivity from `input` (what the caller asked to change), not
    // `merged` - otherwise pinning a model on a task that currently rides a
    // profile would see the inherited profile_id and discard the new pin.
    const updated: Task = {
      ...merged,
      ...applyProfileExclusivity(merged, input),
    };

    // The fork point lives exactly as long as the branch it describes, so a
    // write that forgets the branch forgets it too, in the same statement so a
    // crash cannot leave one without the other. Here rather than at each
    // caller: every path that drops a branch (a To Do reset, the startup
    // cleanup, a vanished worktree) writes through this one method. A rename
    // keeps it, since the commit the branch was cut at has not changed.
    const forgetsBranch = input.branch_name === null ? 1 : 0;
    this.db.prepare(`
      UPDATE tasks SET title = ?, description = ?, swimlane_id = ?, position = ?, agent = ?, session_id = ?, worktree_path = ?, branch_name = ?, pr_number = ?, pr_url = ?, pr_state = ?, pr_merge_readiness = ?, pr_head_sha = ?, pr_head_branch = ?, pr_head_repository = ?, pr_maintainer_can_push = ?, pr_head_local_sha = ?, head_sha = ?, pushed_branch = ?, base_branch = ?, resolved_base_branch = ?, use_worktree = ?, labels = ?, priority = ?, model_override = ?, effort_override = ?, agent_override = ?, permission_mode = ?, profile_id = ?, run_mode = ?, automations_disabled = ?, updated_at = ?,
        fork_point_sha = CASE WHEN ? = 1 THEN NULL ELSE fork_point_sha END
      WHERE id = ?
    `).run(updated.title, updated.description, updated.swimlane_id, updated.position, updated.agent, updated.session_id, updated.worktree_path, updated.branch_name, updated.pr_number, updated.pr_url, updated.pr_state, updated.pr_merge_readiness, updated.pr_head_sha, updated.pr_head_branch, updated.pr_head_repository, storedFlag(updated.pr_maintainer_can_push), updated.pr_head_local_sha, updated.head_sha, updated.pushed_branch, updated.base_branch, updated.resolved_base_branch, updated.use_worktree, JSON.stringify(updated.labels), updated.priority, updated.model_override, updated.effort_override, updated.agent_override, updated.permission_mode, updated.profile_id, updated.run_mode, updated.automations_disabled ? 1 : 0, updated.updated_at, forgetsBranch, updated.id);

    let artifacts: TaskArtifact[] = existing.artifacts;
    if (artifactChanges) {
      artifacts = this.writeArtifactChanges(updated.id, artifactChanges, updated.updated_at)?.artifacts ?? artifacts;
    }
    // A description that changed may link to something new. After the caller's
    // own changes, so a link removed in this same write is already dismissed.
    if (input.description !== undefined && input.description !== existing.description) {
      artifacts = this.detectDescriptionArtifacts(updated.id, updated.description, updated.updated_at)?.artifacts ?? artifacts;
    }

    let issueLinks = existing.issue_links;
    if (issueLinkChanges) {
      const repository = new IssueLinkRepository(this.db);
      if (repository.apply({ taskId: updated.id }, issueLinkChanges)) issueLinks = repository.list({ taskId: updated.id });
    }

    return { ...updated, artifacts, issue_links: issueLinks };
  }

  /**
   * Update only the model/effort override fields on a task. Any field omitted
   * from `patch` is left untouched; passing `null` clears that override.
   * Used by the ContextBar popover (`task:setRuntimeOverride` IPC) so that
   * we don't have to load the full task and re-write every column.
   *
   * Pinning a value here is a pin like any other, so it clears `profile_id` and
   * switches `run_mode` to `'agent_override'` via the same exclusivity rule.
   * Both columns are in the SET list below for that reason - deriving the mode
   * and then not writing it would throw the switch away. This DOES fire in
   * practice: `ModelEffortPicker`
   * (the ContextBar / PreSpawnContextBar model and effort pills) has no
   * awareness of `profile_id`, so picking a concrete model or effort on a task
   * riding a profile detaches it from the ladder here, with no confirmation in
   * the UI. Clearing a value to null is not a pin and leaves `profile_id`
   * intact. Gating the picker on `profile_id` is a deliberate open question
   * (block, warn, or allow); until it is answered this repository is the only
   * enforcement point, which is why the rule lives here rather than in the UI.
   */
  updateOverrides(taskId: string, overrides: { model_override?: string | null; effort_override?: string | null }): void {
    const existing = this.getById(taskId);
    if (!existing) throw new RefusalError(`Task ${taskId} not found`);
    const patch = bindableColumns(overrides, TASK_COLUMN_BINDINGS);
    const newModel = patch.model_override !== undefined ? patch.model_override : existing.model_override;
    const newEffort = patch.effort_override !== undefined ? patch.effort_override : existing.effort_override;
    const exclusive = applyProfileExclusivity(
      { ...existing, model_override: newModel, effort_override: newEffort },
      patch,
    );
    this.db.prepare(
      'UPDATE tasks SET model_override = ?, effort_override = ?, profile_id = ?, run_mode = ?, updated_at = ? WHERE id = ?',
    ).run(exclusive.model_override, exclusive.effort_override, exclusive.profile_id, exclusive.run_mode, new Date().toISOString(), taskId);
  }

  /**
   * Persist the task-detail dialog's layout blob (serialized
   * `TaskDetailViewState`, or null to clear). Deliberately does NOT bump
   * `updated_at`: view-state churn (every divider drag) must not reorder the
   * board or trip "recently updated". The generic `update()` column list
   * omits `detail_view_state`, so a normal task edit never clobbers it.
   */
  setDetailViewState(taskId: string, detailViewState: string | null): void {
    this.db.prepare('UPDATE tasks SET detail_view_state = ? WHERE id = ?').run(detailViewState, taskId);
  }

  /**
   * Move a task, and record the move in `task_moves` in the same transaction.
   *
   * `provenance` is required so no caller can move a task without saying who
   * moved it: the record is the visit boundary column automations count from
   * and a workflow task's step history, and a move it missed would let a
   * turn-end row run twice in one visit. A reorder within the column records
   * nothing, since the task did not enter a column.
   *
   * With no `targetPosition` the task goes to the end of the column. A caller
   * never works the end out from a task count: positions have gaps, so a count
   * can name a place mid-column, which in a column with an agent limit is a
   * place in line.
   */
  move(input: TaskMoveInput, provenance: TaskMoveProvenance): void {
    const { taskId, targetSwimlaneId } = input;
    const task = this.getById(taskId);
    if (!task) throw new RefusalError(`Task ${taskId} not found`);

    const tx = writeTransaction(this.db, () => {
      // Read before the shifts below: the end is past every row, so they cannot lower it into one.
      const targetPosition = input.targetPosition ?? this.nextPositionInSwimlane(targetSwimlaneId);

      // Remove from old position - shift down tasks above in old swimlane
      this.db.prepare('UPDATE tasks SET position = position - 1 WHERE swimlane_id = ? AND position > ?')
        .run(task.swimlane_id, task.position);

      // Make room in new position - shift up tasks at and above target position
      this.db.prepare('UPDATE tasks SET position = position + 1 WHERE swimlane_id = ? AND position >= ?')
        .run(targetSwimlaneId, targetPosition);

      // Move the task
      this.db.prepare('UPDATE tasks SET swimlane_id = ?, position = ?, updated_at = ? WHERE id = ?')
        .run(targetSwimlaneId, targetPosition, new Date().toISOString(), taskId);

      if (task.swimlane_id !== targetSwimlaneId) {
        this.recordMove(taskId, task.swimlane_id, targetSwimlaneId, provenance);
      }
    });
    tx();
  }

  /** Every live task in a column with an agent limit (see `TaskMoveRepository`). */
  listCappedColumnTasks(): CappedColumnTask[] {
    return new TaskMoveRepository(this.db).listCappedColumnTasks();
  }

  /** One `task_moves` row. Called inside the transaction that made the move. */
  private recordMove(taskId: string, fromSwimlaneId: string | null, toSwimlaneId: string, provenance: TaskMoveProvenance): void {
    this.db.prepare(
      'INSERT INTO task_moves (id, task_id, from_swimlane_id, to_swimlane_id, origin, reason, owner_requested, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      uuidv4(),
      taskId,
      fromSwimlaneId,
      toSwimlaneId,
      provenance.origin,
      provenance.reason ?? null,
      // Only an agent's move carries it: every other origin is either a
      // person's already or the board's own, which never starts a count over.
      provenance.origin === 'agent' && provenance.ownerRequested === true ? 1 : 0,
      new Date().toISOString(),
    );
  }

  /**
   * Rewrite a column's task order as dense positions (0..n-1) in one
   * transaction. This is the write behind the MCP placement surface:
   * `kangentic_reorder_tasks`, and `kangentic_move_task`'s same-column
   * `position`.
   *
   * A dense rewrite rather than a sequence of `move()` calls, for three
   * reasons. It is atomic. It is immune to the ordinal-vs-raw hazard `move()`
   * inherits from gapped positions (`archive()` leaves `position` untouched and
   * `create` takes `MAX(position) + 1` over archived rows, so a column's live
   * cards can sit at 0, 5, 9). And it HEALS those gaps, in any column where
   * every id passed is a member of that column - which is what both callers
   * guarantee. A stray id consumes its slot as a no-op (the `swimlane_id`
   * guard), so a caller that skipped that check would leave the column gapped
   * rather than dense.
   *
   * It writes `position` and NOTHING ELSE - deliberately, and this is
   * load-bearing rather than an omission. `move()` bumps `updated_at` only on
   * the row that actually moved; its two position-shift UPDATEs leave siblings
   * alone. `lane-pins.ts` builds on exactly that: a lane pin holds while the
   * server keeps telling the pre-move story, and it drops the moment a payload
   * differs in {presence, lane, `updated_at`}, so a sibling merely shifting
   * position must not carry a fresh stamp or it spuriously drops a pin and the
   * user's in-flight card snaps back mid-drag. Stamping every reordered row
   * would break that. The board still repaints, because
   * `structural-sharing.ts` compares `position` field-by-field rather than
   * keying off `updated_at`. The `position != ?` guard keeps re-issuing the
   * same order a no-write, and the `swimlane_id` guard makes an id from another
   * column a no-op rather than a cross-column corruption.
   *
   * Deliberately NOT wrapped in `withTaskLock`
   * (`.claude/rules/task-lifecycle-lock.md`, which is path-scoped to
   * `src/main/ipc/**` and so does not auto-load at the call sites): that lock is
   * per-task and documented non-reentrant, so there is no correct way to hold it
   * for the N tasks a reorder mutates. The rule's own carve-out covers this
   * instead - the whole rewrite is synchronous, so it cannot interleave with
   * anything and there is no race to serialize. Two accepted residuals, each a
   * card one place off (in a column with an agent limit, a place in line) and
   * each put right by the next drag or reorder:
   * `handleTaskMove` captures a task's `originalPosition` before its unlocked
   * git I/O and restores it on rollback, so a reorder landing inside that window
   * makes the rollback restore a stale position; and `handleMoveTask`'s
   * CROSS-column path resolves an ordinal to a raw anchor synchronously but
   * hands it to a fire-and-forget `onTaskMove`, so a reorder of the destination
   * lane before that write lands leaves the incoming card beside a different
   * neighbour than the one the anchor named.
   */
  reorderWithinSwimlane(swimlaneId: string, orderedTaskIds: string[]): void {
    const updatePositionStatement = this.db.prepare(
      'UPDATE tasks SET position = ? WHERE id = ? AND swimlane_id = ? AND position != ?',
    );
    const tx = writeTransaction(this.db, () => {
      orderedTaskIds.forEach((taskId, index) => {
        updatePositionStatement.run(index, taskId, swimlaneId, index);
      });
    });
    tx();
  }

  archive(id: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  }

  /**
   * Clear the archive flag WITHOUT moving the task, the exact inverse of
   * `archive()`.
   *
   * `unarchive()` below also rewrites swimlane_id and position, which suits the
   * restore-from-the-Completed-list flow that picks a destination. A task move
   * has already placed the row by the time it needs this, so re-running the
   * placement there would fight `move()`'s own sibling reordering.
   */
  clearArchived(id: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE tasks SET archived_at = NULL, updated_at = ? WHERE id = ?').run(now, id);
  }

  /**
   * Record the outcome of this task's most recent auto_command delivery.
   *
   * Deliberately NOT part of `update()`: this is engine telemetry, not a user
   * edit, so it must not bump `updated_at` and trip the board's
   * something-changed paths on every column move.
   */
  recordAutoCommandOutcome(
    id: string,
    outcome: { state: AutoCommandState; command: string; error: string | null },
  ): void {
    this.db.prepare(
      'UPDATE tasks SET auto_command_state = ?, auto_command_text = ?, auto_command_error = ?, auto_command_at = ? WHERE id = ?',
    ).run(outcome.state, outcome.command, outcome.error, new Date().toISOString(), id);
  }

  unarchive(id: string, targetSwimlaneId: string, position: number): Task {
    const before = this.getById(id);
    const now = new Date().toISOString();
    writeTransaction(this.db, () => {
      this.db.prepare('UPDATE tasks SET archived_at = NULL, swimlane_id = ?, position = ?, updated_at = ? WHERE id = ?')
        .run(targetSwimlaneId, position, now, id);
      // Entering a column out of the archive is a visit like any other.
      if (before) {
        this.recordMove(id, before.swimlane_id, targetSwimlaneId, { origin: 'unarchive' });
      }
    })();
    return this.getById(id)!;
  }

  listArchived(): Task[] {
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.archived_at IS NOT NULL
      ORDER BY t.archived_at DESC`).all() as TaskRow[];
    return rows.map(rowToTask);
  }

  /**
   * Total task count, active plus archived, as a bare COUNT(*). For callers
   * that need only the number (board_snapshot's bucketed count): list() would
   * materialize every row plus the attachment-count join just to take .length.
   */
  countAll(): number {
    const { count } = this.db
      .prepare('SELECT COUNT(*) AS count FROM tasks')
      .get() as { count: number };
    return count;
  }

  /**
   * How many tasks are archived, as a bare COUNT(*). For a caller that needs
   * only the number: `listArchived()` materializes every archived row plus the
   * attachment-count join just to take `.length`, which on a mature board is
   * hundreds of rows carrying full descriptions. Mirrors `countAll()`.
   *
   * The MCP read tools substitute this project-wide count for the done lane's
   * OWN count. That holds only because every archiving path lands in that lane:
   * `archive()` has exactly one caller, `handleTaskMove`, which calls it in the
   * same tick it moves the task into a `role === 'done'` swimlane. If a second
   * archiving path is ever added, those callers need a swimlane_id filter
   * instead of this method.
   *
   * `boardId` counts one board's, for a project with several, each with a Done.
   */
  countArchived(boardId?: string): number {
    const { count } = (boardId === undefined
      ? this.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE archived_at IS NOT NULL').get()
      : this.db.prepare(`SELECT COUNT(*) AS count FROM tasks
          WHERE archived_at IS NOT NULL AND swimlane_id IN (SELECT id FROM swimlanes WHERE board_id = ?)`).get(boardId)
    ) as { count: number };
    return count;
  }

  /**
   * The newest `limit` archived tasks of each board plus the total archived count. Lets the
   * board hydrate the Done column's count + inline preview without fetching the
   * whole archive (which can be many MB once hundreds of tasks accumulate). The
   * full list is fetched via `listArchived` only when the Completed dialog opens.
   *
   * The archived tasks left out of the preview still count towards the board's
   * labels, so their labels come along as `olderLabelCounts`. The rows are
   * skipped by id, not by a second OFFSET query. Tasks archived in the same
   * millisecond have no order between them, so an OFFSET could count one twice.
   */
  listArchivedPreview(limit: number): BoardArchivedPreview {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const { count } = this.db
      .prepare('SELECT COUNT(*) AS count FROM tasks WHERE archived_at IS NOT NULL')
      .get() as { count: number };
    const laneIdsByBoard = new Map<string, string[]>();
    for (const lane of this.db.prepare('SELECT id, board_id FROM swimlanes').all() as Array<{ id: string; board_id: string }>) {
      const laneIds = laneIdsByBoard.get(lane.board_id);
      if (laneIds) laneIds.push(lane.id);
      else laneIdsByBoard.set(lane.board_id, [lane.id]);
    }
    const olderCountByBoard: Record<string, number> = {};
    let rows: TaskRow[];
    if (laneIdsByBoard.size <= 1) {
      rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
        WHERE t.archived_at IS NOT NULL
        ORDER BY t.archived_at DESC
        LIMIT ?`).all(boundedLimit) as TaskRow[];
      const [boardId] = laneIdsByBoard.keys();
      if (boardId !== undefined && count > boundedLimit) olderCountByBoard[boardId] = count - boundedLimit;
    } else {
      // Every board load runs this, so both reads per board stay inside `idx_tasks_archived_by_column`.
      const newestIds: string[] = [];
      for (const [boardId, laneIds] of laneIdsByBoard) {
        const onBoard = `FROM tasks WHERE swimlane_id IN (${laneIds.map(() => '?').join(', ')}) AND archived_at IS NOT NULL`;
        const { boardCount } = this.db.prepare(`SELECT COUNT(*) AS boardCount ${onBoard}`).get(...laneIds) as { boardCount: number };
        if (boardCount === 0) continue;
        if (boardCount > boundedLimit) olderCountByBoard[boardId] = boardCount - boundedLimit;
        const newest = this.db.prepare(`SELECT id ${onBoard} ORDER BY archived_at DESC LIMIT ?`).all(...laneIds, boundedLimit) as Array<{ id: string }>;
        newestIds.push(...newest.map((row) => row.id));
      }
      rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
        WHERE t.id IN (${newestIds.map(() => '?').join(', ')})
        ORDER BY t.archived_at DESC`).all(...newestIds) as TaskRow[];
    }
    const previewIds = new Set(rows.map((row) => row.id));
    return {
      totalCount: count,
      tasks: rows.map(rowToTask),
      olderLabelCounts: this.archivedLabelCounts(previewIds),
      olderCountByBoard,
    };
  }

  /** How many archived tasks carry each label, leaving out the tasks in `skippedIds`. */
  private archivedLabelCounts(skippedIds: ReadonlySet<string>): Array<[label: string, count: number]> {
    const rows = this.db
      .prepare('SELECT id, labels FROM tasks WHERE archived_at IS NOT NULL')
      .all() as Array<{ id: string; labels: string }>;
    const labelLists: string[][] = [];
    for (const row of rows) {
      if (!skippedIds.has(row.id)) labelLists.push(parseStringList(row.labels));
    }
    return [...tallyLabelUsage(labelLists).counts];
  }

  /**
   * One page of archived tasks, newest first, plus the total archived count.
   *
   * Sibling of `listArchivedPreview` for a caller that scrolls rather than
   * previews: the mobile bridge's Done column pages through the archive, and
   * neither existing method fits - `listArchivedPreview` has no offset, and
   * `listArchived` loads the whole archive (the exact cost that method's own
   * doc comment warns about) to serve one screenful.
   */
  listArchivedPage(limit: number, offset: number): ArchivedTasksPreview {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const boundedOffset = Math.max(0, Math.floor(offset));
    const { count } = this.db
      .prepare('SELECT COUNT(*) AS count FROM tasks WHERE archived_at IS NOT NULL')
      .get() as { count: number };
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.archived_at IS NOT NULL
      ORDER BY t.archived_at DESC
      LIMIT ? OFFSET ?`).all(boundedLimit, boundedOffset) as TaskRow[];
    return { totalCount: count, tasks: rows.map(rowToTask) };
  }

  /**
   * Tasks in a given swimlane, including archived ones. Used by resource
   * cleanup where `archived_at` is not relevant to disk-state reconciliation
   * (e.g. retrying worktree removal for Done-role tasks whose initial
   * deletion failed - those are archived immediately on move to Done).
   */
  listAllInSwimlane(swimlaneId: string): Task[] {
    const rows = this.db.prepare(`${TaskRepository.SELECT_WITH_COUNT}
      WHERE t.swimlane_id = ?
      ORDER BY t.position ASC`).all(swimlaneId) as TaskRow[];
    return rows.map(rowToTask);
  }

  /** Rename a label across all tasks. Returns count of modified tasks. */
  renameLabel(oldName: string, newName: string): number {
    const allRows = this.db.prepare('SELECT id, labels FROM tasks').all() as Array<{ id: string; labels: string }>;
    let modifiedCount = 0;
    const now = new Date().toISOString();
    const updateStatement = this.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?');

    writeTransaction(this.db, () => {
      for (const row of allRows) {
        let labels: string[];
        // report-ok: a row whose labels are not JSON, in a column only Kangentic writes, holds
        // no label to rename.
        try { labels = JSON.parse(row.labels); } catch { continue; }
        const index = labels.indexOf(oldName);
        if (index === -1) continue;
        labels[index] = newName;
        const unique = [...new Set(labels)];
        updateStatement.run(JSON.stringify(unique), now, row.id);
        modifiedCount++;
      }
    })();

    return modifiedCount;
  }

  /**
   * Remap task priorities with a mapping of old level -> new level, after the
   * project's priority list was edited (a level deleted or reordered). The
   * backlog's items take the same mapping (`BacklogRepository.remapPriorities`),
   * so a level means the same thing on a backlog item and on a board task.
   * Returns the count of modified tasks.
   */
  remapPriorities(mapping: Record<number, number>): number {
    const allRows = this.db.prepare('SELECT id, priority FROM tasks').all() as Array<{ id: string; priority: number }>;
    let modifiedCount = 0;
    const now = new Date().toISOString();
    const updateStatement = this.db.prepare('UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ?');

    writeTransaction(this.db, () => {
      for (const row of allRows) {
        const newPriority = mapping[row.priority];
        if (newPriority === undefined || newPriority === row.priority) continue;
        updateStatement.run(newPriority, now, row.id);
        modifiedCount++;
      }
    })();

    return modifiedCount;
  }

  /** Remove a label from all tasks. Returns count of modified tasks. */
  deleteLabel(name: string): number {
    const allRows = this.db.prepare('SELECT id, labels FROM tasks').all() as Array<{ id: string; labels: string }>;
    let modifiedCount = 0;
    const now = new Date().toISOString();
    const updateStatement = this.db.prepare('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?');

    writeTransaction(this.db, () => {
      for (const row of allRows) {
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

  delete(id: string): void {
    const task = this.getById(id);
    if (!task) return;

    const tx = writeTransaction(this.db, () => {
      // The task's sent-messages log, the messages still held for its next
      // agent included, goes with it. `task_id` cascades too; this does not
      // rely on the pragma, as the other child rows here do not. A Backlog
      // demote, a move to another project and every delete come through here.
      this.db.prepare('DELETE FROM session_messages_sent WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      // Its issue links too. A demote hands them to its Backlog item first.
      this.db.prepare('DELETE FROM task_issue_links WHERE task_id = ?').run(id);
      // Shift down tasks above the deleted one
      this.db.prepare('UPDATE tasks SET position = position - 1 WHERE swimlane_id = ? AND position > ?')
        .run(task.swimlane_id, task.position);
      // A deleted task's links go with it, so a task that waited for it stops
      // waiting. Here because every delete passes through this method.
      if (task.workflow_id !== null) {
        this.db.prepare('DELETE FROM task_links WHERE blocker_task_id = ? OR blocked_task_id = ?').run(id, id);
      }
    });
    tx();

    // Links live in the workflow's HOME database, so a task on another board
    // has none here: its home removes them, as a delete on the home board does.
    // After the transaction, because it writes another project's database.
    if (task.workflow_id !== null && task.workflow_project_id !== null) {
      try {
        removeLinksInWorkflowHome(task);
      } catch (error) {
        // report-ok: the workflow engine's next drop-links pass removes the links to a task
        // that is gone, so a miss here costs nothing. That pass reports through
        // workflowEngineReporter if it fails too.
        console.warn(`[TaskRepository] Could not remove the links of deleted task ${id.slice(0, 8)} in its workflow's home:`, error);
      }
    }

    // Return the task's dev-server ports to the pool.
    //
    // Deliberately here rather than at the five delete call sites: this is the
    // one place every task deletion passes through, so a reservation cannot be
    // leaked by a new caller that forgets. There is no background sweeper to
    // catch one that is - this path and ProjectRepository.delete are the only
    // two that release, by design (see dev-port-allocator.ts's header).
    //
    // Equally deliberately NOT in cleanupTaskResources, which also runs when a
    // task moves to Done. A reservation survives a Done round-trip so the task
    // keeps the same ports for its whole life: an agent that comes back to
    // restart its dev server should find the numbers it was already using.
    //
    // Outside the transaction because it writes the GLOBAL database, which the
    // project-scoped transaction above does not cover.
    devPortRepository.releaseByTaskId(id);
  }
}
