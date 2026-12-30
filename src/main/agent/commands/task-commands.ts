import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { TaskRepository } from '../../db/repositories/task-repository';
import { AttachmentRepository } from '../../db/repositories/attachment-repository';
import { BacklogAttachmentRepository } from '../../db/repositories/backlog-attachment-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { TaskMoveRepository } from '../../db/repositories/task-move-repository';
import {
  addPreparedAttachments,
  attachmentFailureNote,
  attachmentsOfCall,
  fetchHostAttachments,
  requestedAttachmentCount,
  withHostAttachments,
  type PreparedAttachments,
} from './attachment-input';
import { resolveForceFresh, resolveSessionTarget } from '../../transition-engine/session-isolation';
import { boardNameOf } from '../../../shared/board/project-boards';
import { boardIdOfTask, onBoardNote, requireBoard } from './board-resolver';
import { isBoardColumn, resolveColumn } from './column-resolver';
import { resolveTask } from './task-resolver';
import { MOVE_MESSAGE_MAX_CHARS } from './move-message-limit';
import { buildTaskEditNote, editNoteFailedReply, editNoteReply, type DescriptionChange } from './task-edit-note';
import { mcpCommandReporter } from '../mcp-http/tool-reporting';
import { resolveMoveTarget, routeOf } from '../../automations/move-target';
import { checkWorkflowMoveForAgent, taskHoldRefusal } from '../../workflows/workflow-lock-check';
import { isInWorkflow } from '../../workflows/workflow-home';
import { removeTaskArtifacts } from '../../artifacts/local/local-artifact-service';
// Not workflow-service.ts: the MCP server loads this module, and that service
// imports the session handlers.
import { setTaskPlanApproval } from '../../workflows/workflow-task-plan-approval';
import { requireWorkflowRuntimeContext } from '../../workflows/workflow-runtime';
import { isPlanApproval } from '../../../shared/workflows/plan-approval';
import { NO_PR_HEAD } from '../../../shared/git/git-work-state';
import { WORKFLOW_REFUSALS } from '../../../shared/workflows/workflow-refusals';
import {
  clampSlot,
  computeIdsWithTaskAtSlot,
  computeReorderedIds,
  resolveRawPosition,
} from './task-ordering';
import { columnTasksInOrder, runGroupsForColumn } from './column-task-order';
import { anchorToRawPosition, idsWithTaskAtAnchor, runDropAt } from '../../../shared/sessions/column-run-order';
import { approveRunningWork, needsRunningWorkCheck, refuseRunningWork, teardownOfColumn } from './running-work-guard';
import { handleCreateBacklogTask, BACKLOG_DESCRIPTION_MAX_LENGTH } from './backlog-commands';
import { isLabelListOrAbsent, LABELS_NOT_A_LIST, priorityScaleError, priorityScaleOf, splitLabelEntries } from './label-and-priority';
import { resolveProfileSelector } from './profile-commands';
import { applyArtifactChanges, cleanArtifactName } from '../../../shared/artifacts/task-artifacts';
import {
  alreadyLinkedNotes,
  artifactRoomRefusal,
  formatArtifactLines,
  parseArtifactInputs,
  parseArtifactRenames,
  parseArtifactUrls,
  unknownArtifactUrls,
} from './artifact-params';
import { linkPRForTask } from '../../pr/pr-linking';
import { isConnectorPullRequestUrl } from '../../pr/pr-registry';
import { prReadinessNote } from '../../pr/pr-readiness-note';
import { prNumberFromUrl, pullRequestUrlWithoutSuffix } from '../../../shared/git/pr-url';
import { WorktreeManager } from '../../git/worktree-manager';
import { isProjectGitRepo } from '../../git/git-checks';
import { RemoteGitUnavailableError } from '../../git/remote-git';
import { isSafeBranchName } from '../../git/push-command';
import type { CommandContext, CommandHandler, CommandResponse } from './types';
import { NEVER_AUTO_SPAWN_ROLES, type Task, type TaskIssueLink, type TaskUpdateInput, type PermissionMode, type PlanApproval, type TaskRunMode, type Swimlane } from '../../../shared/types';
import { isSamePullRequest, issueLinkKey, parseIssueLink } from '../../../shared/issue-links/issue-reference';
import { readyIssueLinkServers } from '../../issue-links/issue-link-servers';
import { resolveIssueLink } from '../../issue-links/resolve-issue-link';
import { TASK_DESCRIPTION_MAX_LENGTH, taskDescriptionOverage, taskDescriptionRefusal } from '../../../shared/board/task-description-limit';

// For `task-tools.ts` and the tests that mock this module in its place.
export { TASK_DESCRIPTION_MAX_LENGTH };

export interface DescriptionEdit {
  find: string;
  replace: string;
}

export type DescriptionEditResult =
  | { success: true; text: string }
  | { success: false; error: string };

/**
 * Render a `find` value for an error message without echoing a huge string
 * back to the caller (which would defeat the token-saving point of the edit
 * modes). Long values are truncated with their full length reported.
 */
function describeFindValue(find: string): string {
  const maxEchoLength = 200;
  if (find.length <= maxEchoLength) return JSON.stringify(find);
  return `${JSON.stringify(find.slice(0, maxEchoLength))} (truncated, ${find.length} chars total)`;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Apply Edit-tool-style exact-string replacements to a description, then an
 * optional append, mirroring the file Edit tool's failure semantics: a `find`
 * that is absent or not unique fails the whole call rather than a silent
 * no-op or partial write. Edits apply sequentially against the evolving text.
 */
export function computeUpdatedDescription(
  current: string,
  options: { edits?: DescriptionEdit[] | null; append?: string | null },
): DescriptionEditResult {
  let text = current;
  const edits = options.edits ?? [];
  for (let index = 0; index < edits.length; index += 1) {
    const { find, replace } = edits[index];
    const occurrences = countOccurrences(text, find);
    if (occurrences === 0) {
      return { success: false, error: `descriptionEdits[${index}]: text to find was not present in the description: ${describeFindValue(find)}` };
    }
    if (occurrences > 1) {
      return { success: false, error: `descriptionEdits[${index}]: text to find appears ${occurrences} times in the description; it must be unique: ${describeFindValue(find)}` };
    }
    text = text.split(find).join(replace);
  }
  if (options.append) {
    text = text + options.append;
  }
  if (taskDescriptionOverage(text, current) > 0) {
    return { success: false, error: `Resulting description would be ${text.length} characters, over the ${TASK_DESCRIPTION_MAX_LENGTH} character limit.` };
  }
  return { success: true, text };
}

/**
 * The PR number a PR URL names, or null when the URL carries none.
 *
 * `pr_url` and `pr_number` must always name the SAME PR: the linker writes the
 * three PR columns atomically, and Tier 1 of the confidence ladder treats
 * `pr_number` as authoritative. A caller naturally passes `prUrl` alone (the URL
 * already encodes the number), which would otherwise leave the OLD number in the
 * row - the next non-force resolve then resolves that stale number and silently
 * overwrites the URL back to the previous PR. Deriving it here keeps the two in
 * agreement, and mirrors `buildPrFields` in the task-detail edit form, which
 * derives the number from the URL through the same shared helper.
 *
 * The implementation lives in `src/shared/git/pr-url.ts` so this and the renderer's
 * `buildPrFields` cannot drift apart: they used to carry separate `/pull/(\d+)`
 * regexes, which silently produced a null number for every Azure DevOps
 * `/pullrequest/<id>` URL.
 */

/**
 * Resolve a just-written PR link so its state lands immediately, instead of
 * waiting for the background sweep or the next auto-link trigger (both non-force,
 * so both are subject to the 60s per-task throttle - exactly the window a
 * PR-creating flow lands in). Without this, `create_task` / `update_task` leave
 * `pr_state` null and the board card shows a bare PR pill with no state chip.
 *
 * Fire-and-forget: `linkPRForTask` takes the task lock itself, and its `onLinked`
 * routes through `context.onTaskPrLinkChanged`, which pushes TASK_PR_LINK_CHANGED
 * and a board-changed event (see `mcp-project-context.ts`), so the card repaints
 * without the tool call awaiting a `gh` round-trip. `preserveLinkOnNotFound`
 * because a resolve fired BY a link write must never undo that write; an
 * explicit `link_pr` deliberately does not set it.
 *
 * The QUIET channel, not `onTaskUpdated`: this resolve exists only because the
 * caller just wrote a link, and that write already toasted. Routing it through
 * the loud channel meant one `update_task` produced two "Task updated by agent"
 * toasts, the second announcing a state the first had just cleared.
 */
export function scheduleLinkTimeResolve(
  taskId: string,
  taskRepo: TaskRepository,
  context: CommandContext,
): void {
  void linkPRForTask(taskId, {
    tasks: taskRepo,
    // host-value-ok: gitAt maps this folder to the host
    projectPath: context.getProjectPath(),
    defaultBaseBranch: context.getDefaultBaseBranch?.(),
    // Fire and forget after the agent's own write, so a failed read reaches nobody.
    resolveOptions: { ...context.getPrResolveOptions?.(), lookupCaller: 'link_pass' },
    // `/pull-request` links its PR here and then waits on CI inside one turn,
    // so no idle arrives to start the in-flight re-poll; this write has to.
    repollInFlightVerdict: context.getPrRepollInFlight?.(),
    force: true,
    preserveLinkOnNotFound: true,
    onLinked: (linked) => context.onTaskPrLinkChanged?.(linked),
  }).catch((error) => {
    console.error(`[pr-linking] link-time resolve failed for task ${taskId.slice(0, 8)}:`, error);
  });
}

/**
 * Refuse a create whose `branchName` git already has checked out somewhere,
 * returning the refusal message, or null when the branch is free.
 *
 * Git allows a branch in only ONE working tree at a time, so a task naming a
 * held branch can never build its worktree: `ensureTaskWorktree` throws, and
 * because `onTaskCreated` fires auto-spawn fire-and-forget the tool response has
 * already been sent by then. What is left is a card with a null session and a
 * null worktree, indistinguishable from a healthy one (task #538).
 *
 * This is the only point that can still tell the CALLER, which for an MCP create
 * is usually an agent in another project that will never see a desktop toast.
 * So the message has to be self-contained: what is wrong, WHERE the branch is
 * held, that nothing was created, and - because the holder is typically the
 * user's own checkout, which the calling agent cannot touch - an explicit
 * terminal state rather than a retry that would just loop.
 *
 * Two things it deliberately never suggests: dropping `branchName` (the caller
 * named that branch because the commits are on it, so an auto-generated name
 * would build a worktree disconnected from the work), and `useWorktree: false`
 * (which this same guard rejects, so it is a guaranteed loop).
 *
 * Fails OPEN. A probe that throws (git missing, corrupt repo) must never block a
 * create it cannot reason about. A remote project's agent is told so: its host going
 * quiet is a reason the check did not run, and the create still stands.
 */
async function describeBranchConflict(
  projectPath: string,
  branchName: string,
): Promise<{ conflict: string | null; unchecked: string | null }> {
  if (!isProjectGitRepo(projectPath)) return { conflict: null, unchecked: null };

  let holdingPath: string | null;
  try {
    holdingPath = await new WorktreeManager(projectPath).findWorktreeHoldingBranch(branchName);
  } catch (error) {
    console.warn(`[create_task] Could not check whether branch "${branchName}" is in use:`, error);
    const unchecked = error instanceof RemoteGitUnavailableError
      ? ` Branch '${branchName}' was not checked against the host's worktrees: ${error.message}`
      : null;
    return { conflict: null, unchecked };
  }
  if (!holdingPath) return { conflict: null, unchecked: null };

  return { conflict: branchConflictMessage(branchName, holdingPath), unchecked: null };
}

function branchConflictMessage(branchName: string, holdingPath: string): string {
  return `Cannot create this task: branch '${branchName}' is already checked out at ${holdingPath}. `
    + `Git allows a branch in only one working tree at a time, so this task's worktree could not be `
    + `created and its agent would never start. No task was created. Retrying this same call will `
    + `fail identically: if you can free that branch, check out a different branch in ${holdingPath} `
    + `and re-run, otherwise stop and tell the user that ${holdingPath} is holding '${branchName}' `
    + `and has to move off it before this task can run. Use a different branchName only if this `
    + `task's work is not actually on that branch.`;
}

const AUTOMATIONS_DISABLED_PARAM_ERROR = 'automationsDisabled must be true or false.';

/**
 * The automations switch parameter, or null when omitted. Checked here rather
 * than trusted to zod: the mobile bridge hands raw wire params straight to the
 * handler, and a truthy string must not disable a task's automations.
 */
function readAutomationsDisabledParam(value: unknown): boolean | null | 'invalid' {
  if (value === undefined || value === null) return null;
  return typeof value === 'boolean' ? value : 'invalid';
}

export const handleCreateTask: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
) => {
  const title = String(params.title ?? '').slice(0, 200);
  const description = String(params.description ?? '');
  const columnName = params.column as string | null;
  const branchName = params.branchName as string | null;
  const baseBranch = params.baseBranch as string | null;
  const useWorktree = params.useWorktree as boolean | null;
  const attachments = params.attachments as Array<{ filePath: string; filename?: string }> | null;
  const priority = params.priority as number | null;
  const rawLabels = params.labels;
  if (!isLabelListOrAbsent(rawLabels)) return { success: false, error: LABELS_NOT_A_LIST };
  const agentOverride = params.agentOverride as string | null;
  const modelOverride = params.modelOverride as string | null;
  const effortOverride = params.effortOverride as string | null;
  const permissionMode = params.permissionMode as PermissionMode | null;
  const autoCommand = params.autoCommand as string | null;
  const profileSelector = params.profile as string | null;
  const runMode = params.runMode as TaskRunMode | null;
  // Normalized to null so an omitted key reads the same as the explicit `null`
  // the MCP tool layer forwards - a direct handler call passes neither.
  const prUrl = (params.prUrl as string | null | undefined) ?? null;
  const prNumber = (params.prNumber as number | null | undefined) ?? null;
  const automationsDisabled = readAutomationsDisabledParam(params.automationsDisabled);
  if (automationsDisabled === 'invalid') return { success: false, error: AUTOMATIONS_DISABLED_PARAM_ERROR };
  // Refused before the row is written, so a bad link leaves no task behind.
  const artifacts = parseArtifactInputs(params.artifacts, 'artifacts');
  if (artifacts !== null && 'error' in artifacts) return { success: false, error: artifacts.error };

  // Observability for the "labels dropped on a large description" bug
  // (task #229). Logs what `labels` actually reached the handler. If it is
  // null/absent here while the description is large, the drop is upstream of
  // Kangentic (the MCP client never sent it). The decisive raw-byte capture
  // lives in mcp-http-server.ts.
  console.log('[create_task] received args:', {
    descriptionLength: description.length,
    labels: rawLabels,
  });

  if (!title.trim()) {
    return { success: false, error: 'Task title is required' };
  }

  // Backlog routing: column="Backlog" (case-insensitive) creates a backlog
  // item instead of a board task. The default (no column) always goes to the
  // To Do column on the active board, never the backlog.
  if (columnName && columnName.trim().toLowerCase() === 'backlog') {
    // The create_task Zod cap (TASK_DESCRIPTION_MAX_LENGTH) covers board tasks;
    // backlog items keep the lower BACKLOG_DESCRIPTION_MAX_LENGTH. Enforce it
    // here so an over-cap backlog description fails loudly rather than being
    // silently truncated by handleCreateBacklogTask's slice.
    const backlogDescriptionLength = String(params.description ?? '').length;
    if (backlogDescriptionLength > BACKLOG_DESCRIPTION_MAX_LENGTH) {
      return {
        success: false,
        error: `Backlog item description is ${backlogDescriptionLength} characters, over the ${BACKLOG_DESCRIPTION_MAX_LENGTH} character limit for backlog items (board tasks allow up to ${TASK_DESCRIPTION_MAX_LENGTH}).`,
      };
    }
    return handleCreateBacklogTask({ ...params, priority: priority ?? 0 }, context);
  }

  // First, before anything is checked against a column or fetched from a host.
  const db = context.getProjectDb();
  const onBoard = requireBoard(db, context, params.board, 'No task was created.');
  if ('error' in onBoard) return { success: false, error: onBoard.error };

  // Refused, not cut: a path past the Zod schema reaches this, and a task with
  // the end of its prompt missing starts as if nothing happened.
  const descriptionRefusal = taskDescriptionRefusal(description, null);
  if (descriptionRefusal !== null) return { success: false, error: descriptionRefusal };

  // Names go to the row, colors to the project's label colors.
  const { names: labelNames, colors: labelColorMap } = splitLabelEntries(rawLabels);

  if (priority !== null && priority !== undefined) {
    const priorityRefusal = priorityScaleError(priority, priorityScaleOf(context));
    if (priorityRefusal !== null) return { success: false, error: priorityRefusal };
  }

  // Resolved BEFORE the row is written: a typoed profile name must fail the
  // create outright rather than leave a task silently running Default.
  let profileId: string | null = null;
  if (profileSelector) {
    const resolvedProfile = resolveProfileSelector(context, profileSelector);
    if (!resolvedProfile.ok) return { success: false, error: resolvedProfile.error };
    profileId = resolvedProfile.profileId;
  }

  // Same slot, same reason as the profile check above: refuse BEFORE the row is
  // written, so a branch that can never build a worktree leaves no task behind.
  //
  // NOT gated on the destination column's `auto_spawn`. The conflict bites the
  // moment the task reaches any spawning column, so one unconditional rule is
  // both simpler and correct for a task filed into a quiet column today and
  // dragged into a spawning one tomorrow. Runs after the Backlog early-return
  // above, which ignores `branchName` entirely.
  let branchNote = '';
  if (branchName) {
    // host-value-ok: gitAt maps this folder to the host
    const { conflict, unchecked } = await describeBranchConflict(context.getProjectPath(), branchName);
    if (conflict) return { success: false, error: conflict };
    branchNote = unchecked ?? '';
  }

  const taskRepo = new TaskRepository(db);

  const resolution = resolveColumn(db, columnName, onBoard.board.id, 'todo', {
    refuseDone: 'a task cannot be created there',
  });
  if ('error' in resolution) {
    return { success: false, error: resolution.error };
  }
  const { swimlane: targetSwimlane } = resolution;

  // Fetched before the row exists: a host's files take a moment, and the board shows nothing half made meanwhile.
  const prepared = attachmentsOfCall(
    attachments,
    attachments && attachments.length > 0 ? await fetchHostAttachments(attachments, context) : null,
    context,
  );

  const task = taskRepo.create({
    title,
    description,
    swimlane_id: targetSwimlane.id,
    ...(baseBranch ? { baseBranch } : {}),
    ...(useWorktree !== null ? { useWorktree } : {}),
    ...(branchName ? { customBranchName: branchName } : {}),
    ...(labelNames.length > 0 ? { labels: labelNames } : {}),
    ...(priority !== null && priority !== undefined ? { priority } : {}),
    ...(agentOverride ? { agent_override: agentOverride } : {}),
    ...(modelOverride ? { model_override: modelOverride } : {}),
    ...(effortOverride ? { effort_override: effortOverride } : {}),
    ...(permissionMode ? { permission_mode: permissionMode } : {}),
    ...(autoCommand ? { auto_command: autoCommand } : {}),
    ...(profileId ? { profile_id: profileId } : {}),
    ...(runMode ? { run_mode: runMode } : {}),
    ...(automationsDisabled === true ? { automations_disabled: true } : {}),
    ...(artifacts !== null && artifacts.length > 0 ? { artifacts, artifactSource: 'agent' as const } : {}),
  });

  // A review task names the PR it is about up front, so the linker's pr_number
  // tier resolves it (a PR URL in the DESCRIPTION is deliberately not an anchor -
  // see the ladder comment in pr-linking.ts). Applied as a follow-up update
  // rather than through TaskCreateInput on purpose: `TaskRepository.create`
  // always writes the three PR columns null, and keeping that invariant means
  // the create path has exactly one shape. pr_state stays null here and the
  // link-time resolve fired after `onTaskCreated` below fills it in.
  let createdTask = task;
  let linksPR = false;
  if (prUrl !== null || prNumber !== null) {
    // An explicit prNumber wins; otherwise derive it from the URL, so a caller
    // passing prUrl alone still lands on Tier 1 instead of producing a row that
    // shows a PR badge but has no anchor to ever resolve it.
    const linkedPrNumber = prNumber !== null ? Number(prNumber) : prNumberFromUrl(String(prUrl));
    createdTask = taskRepo.update({
      id: task.id,
      ...(prUrl !== null ? { pr_url: String(prUrl) } : {}),
      ...(linkedPrNumber !== null ? { pr_number: linkedPrNumber } : {}),
    });
    linksPR = (prUrl !== null && String(prUrl).trim() !== '') || Number.isFinite(linkedPrNumber);
  }

  // Persist label colors to config if any were provided
  if (Object.keys(labelColorMap).length > 0) {
    context.onLabelColorsChanged(labelColorMap);
  }

  // Process file attachments if provided
  let attachmentNote = '';
  if (prepared) {
    const attachmentRepo = new AttachmentRepository(db);
    // host-value-ok: the attachment store is on this computer
    const projectPath = context.getProjectPath();
    const { failures } = addPreparedAttachments(
      prepared,
      (file) => attachmentRepo.add(projectPath, task.id, file.filename, file.base64Data, file.mediaType),
      'create_task',
    );
    attachmentNote = attachmentFailureNote(failures);
  }

  context.onTaskCreated(createdTask, targetSwimlane.name, targetSwimlane.id);

  // After `onTaskCreated`, not inside the PR block above: `onTaskCreated` kicks
  // `autoSpawnForTask`, which takes the same per-task lock the resolve does, so
  // resolving first would park the spawn behind a `gh` round-trip.
  if (linksPR) scheduleLinkTimeResolve(createdTask.id, taskRepo, context);

  return {
    success: true,
    data: {
      taskId: createdTask.id,
      displayId: createdTask.display_id,
      title: createdTask.title,
      column: targetSwimlane.name,
      ...(onBoard.several ? { board: boardNameOf(onBoard.board) } : {}),
      automationsDisabled: createdTask.automations_disabled,
      ...(task.artifacts.length > 0 ? { artifacts: task.artifacts } : {}),
    },
    message: `Created task "${createdTask.title}" in ${targetSwimlane.name} column${onBoardNote(onBoard)} (#${createdTask.display_id}, id: ${createdTask.id})`
      + (createdTask.automations_disabled ? '. Its column automations are paused.' : '')
      // Counted off the created row, so a link the description carried shows too.
      + (task.artifacts.length > 0 ? `. It has ${task.artifacts.length} ${task.artifacts.length === 1 ? 'artifact' : 'artifacts'}.` : '')
      + branchNote
      + attachmentNote,
  };
};

/**
 * Tell the task's own agent that another agent changed its description or
 * attachments, and say so in the update's answer (#1501). Nothing for the
 * task's own agent, a person's call, or an edit that touched neither.
 */
function notifyTaskAgentOfOthersEdit(
  context: CommandContext,
  before: Task,
  updated: Task,
  change: { description: DescriptionChange | null; attachmentsAdded: number },
): string | null {
  if (change.description === null && change.attachmentsAdded === 0) return null;
  if (context.callerKind !== 'agent' || context.callerTaskId === before.id) return null;
  if (!context.notifyTaskAgentOfEdit) return null;
  const taskRepository = new TaskRepository(context.getProjectDb());
  const editorTask = context.callerTaskId ? taskRepository.getById(context.callerTaskId) : undefined;
  const note = buildTaskEditNote({
    displayId: updated.display_id,
    description: change.description,
    attachmentsAdded: change.attachmentsAdded,
    editorTaskDisplayId: editorTask?.display_id ?? null,
  });
  // The edit is already written, so a failed note must not turn the update into an
  // error: a retried appendDescription would append twice. The caller sends it instead.
  try {
    const state = context.notifyTaskAgentOfEdit(updated, note);
    const column = new SwimlaneRepository(context.getProjectDb()).getById(updated.swimlane_id)?.name ?? 'its column';
    return editNoteReply(state, column);
  } catch (error) {
    // report-warning: the edit landed and the caller is told to send the note itself, so the owner sees no failure
    mcpCommandReporter.report(error, { tags: { command: 'update_task', stage: 'edit_note' }, level: 'warning' });
    return editNoteFailedReply(updated.display_id);
  }
}

export const handleUpdateTask: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse | Promise<CommandResponse> => withHostAttachments(params.attachments, context, (prepared) => applyTaskUpdate(params, context, prepared));

function applyTaskUpdate(
  params: Record<string, unknown>,
  context: CommandContext,
  hostAttachments: PreparedAttachments | null,
): CommandResponse {
  const taskId = params.taskId as string;
  // Every field gated on `!== null` below is normalized to null, so an omitted
  // key reads the same as the explicit `null` the MCP tool layer forwards,
  // matching handleCreateTask. A caller that omits one (a direct handler call,
  // a devtools command, a mobile-bridge payload) otherwise passes the gate as
  // `undefined`: the title became the string 'undefined', and an omitted
  // priority wrote NaN, which SQLite stores as NULL and the NOT NULL column
  // refuses, failing the whole update.
  const newTitle = (params.title as string | null | undefined) ?? null;
  const newDescription = (params.description as string | null | undefined) ?? null;
  const newDescriptionEdits = (params.descriptionEdits ?? null) as DescriptionEdit[] | null;
  const newAppendDescription = (params.appendDescription ?? null) as string | null;
  const newPrUrl = (params.prUrl as string | null | undefined) ?? null;
  const newPrNumber = (params.prNumber as number | null | undefined) ?? null;
  const newAgent = (params.agent as string | null | undefined) ?? null;
  const newPriority = (params.priority as number | null | undefined) ?? null;
  const rawNewLabels = params.labels ?? null;
  if (!isLabelListOrAbsent(rawNewLabels)) return { success: false, error: LABELS_NOT_A_LIST };
  // The colors are saved after the row is written (below), so a refused update colors nothing.
  const splitNewLabels = rawNewLabels === null ? null : splitLabelEntries(rawNewLabels);
  const newLabels = splitNewLabels?.names ?? null;
  const newBaseBranch = (params.baseBranch as string | null | undefined) ?? null;
  const newUseWorktree = (params.useWorktree as boolean | null | undefined) ?? null;
  const newModel = params.model as string | null | undefined;
  const newEffort = params.effort as string | null | undefined;
  const newPermissionMode = params.permissionMode as PermissionMode | null | undefined;
  const newProfileSelector = params.profile as string | null | undefined;
  const newRunMode = params.runMode as TaskRunMode | undefined;
  const newAttachments = params.attachments as Array<{ filePath: string; filename?: string }> | null;
  const newAutomationsDisabled = readAutomationsDisabledParam(params.automationsDisabled);
  if (newAutomationsDisabled === 'invalid') return { success: false, error: AUTOMATIONS_DISABLED_PARAM_ERROR };
  // Tri-state: absent leaves it, null follows the task's plan columns, a value
  // sets it. Narrowed here too: the mobile bridge reaches this with no schema.
  const rawPlanApproval = params.planApproval;
  if (rawPlanApproval !== undefined && rawPlanApproval !== null && !isPlanApproval(rawPlanApproval)) {
    return { success: false, error: WORKFLOW_REFUSALS.planApprovalValue };
  }
  const newPlanApproval: PlanApproval | null | undefined = rawPlanApproval;
  const addArtifacts = parseArtifactInputs(params.addArtifacts, 'addArtifacts');
  if (addArtifacts !== null && 'error' in addArtifacts) return { success: false, error: `${addArtifacts.error} The task was not updated.` };
  const removeArtifacts = parseArtifactUrls(params.removeArtifacts, 'removeArtifacts');
  if (removeArtifacts !== null && 'error' in removeArtifacts) return { success: false, error: `${removeArtifacts.error} The task was not updated.` };
  const renameArtifacts = parseArtifactRenames(params.renameArtifacts, 'renameArtifacts');
  if (renameArtifacts !== null && 'error' in renameArtifacts) return { success: false, error: `${renameArtifacts.error} The task was not updated.` };

  // Observability for the "labels dropped on a large description" bug
  // (task #229). See the matching note in handleCreateTask.
  console.log('[update_task] received args:', {
    descriptionLength: typeof newDescription === 'string' ? newDescription.length : null,
    descriptionEditsCount: newDescriptionEdits?.length ?? null,
    appendLength: typeof newAppendDescription === 'string' ? newAppendDescription.length : null,
    labels: newLabels,
  });

  if (!taskId) {
    return { success: false, error: 'taskId is required' };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const task = resolveTask(taskRepo, taskId);
  if (!task) {
    return { success: false, error: `Task "${taskId}" not found` };
  }

  if (newAutomationsDisabled === true) {
    const refusal = taskHoldRefusal(task, context.projectId);
    if (refusal) return { success: false, error: `${refusal} The task was not updated.` };
  }

  if (newPriority !== null) {
    const priorityRefusal = priorityScaleError(newPriority, priorityScaleOf(context));
    if (priorityRefusal !== null) return { success: false, error: `${priorityRefusal} The task was not updated.` };
  }

  const updates: Record<string, unknown> = { id: task.id };
  if (newTitle !== null) updates.title = String(newTitle).slice(0, 200);

  // `description` (full replace) is mutually exclusive with `descriptionEdits`
  // / `appendDescription`; the tool layer (task-tools.ts) rejects the two
  // together, so this if/else never sees both from the MCP path.
  let descriptionChanged = false;
  if (newDescription !== null) {
    const replacement = String(newDescription);
    const descriptionRefusal = taskDescriptionRefusal(replacement, task.description);
    if (descriptionRefusal !== null) return { success: false, error: descriptionRefusal };
    updates.description = replacement;
    descriptionChanged = true;
  } else if (newDescriptionEdits !== null || newAppendDescription !== null) {
    const editResult = computeUpdatedDescription(task.description, {
      edits: newDescriptionEdits,
      append: newAppendDescription,
    });
    if (!editResult.success) {
      return { success: false, error: editResult.error };
    }
    // Only treat this as a change when the text actually moved. An empty
    // `appendDescription` or a no-op edit (e.g. find === replace) otherwise
    // triggers a spurious DB write, an updated_at bump, and a misleading
    // "description" in changedFields.
    if (editResult.text !== task.description) {
      updates.description = editResult.text;
      descriptionChanged = true;
    }
  }

  if (newPrUrl !== null) updates.pr_url = String(newPrUrl);
  // An explicit prNumber wins; otherwise derive it from the URL. Writing the URL
  // alone would leave the OLD number behind, and the next resolve would take that
  // stale number as authoritative and revert the URL to the previous PR.
  if (newPrNumber !== null) updates.pr_number = Number(newPrNumber);
  else if (newPrUrl !== null) updates.pr_number = prNumberFromUrl(String(newPrUrl));
  // Re-pointing the link invalidates any state carried over from the old PR. The
  // four PR fields must always agree (the linker writes them atomically), and a
  // stale terminal `merged`/`closed` would otherwise short-circuit every
  // non-force resolve, freezing the task on a PR it no longer points at. The
  // link-time resolve scheduled below refills them.
  //
  // Unless the write re-points nothing. A `/pull-request` flow routinely writes
  // the link a sweep or auto-link already discovered, and nulling `pr_state`
  // there blanked the card's PR chip until a forced `gh` round-trip put back the
  // value it just cleared. `prLinkUnchanged` must PROVE equality rather than
  // infer it from an omitted field: a `prNumber`-only write naming a DIFFERENT
  // PR leaves `updates.pr_url` unset, and treating absent as "matches" would
  // keep the old PR's state and skip the resolve - worse than the churn. So it
  // requires both fields present and equal, plus a state actually worth
  // preserving (a link with a null state, e.g. from a `preserveLinkOnNotFound`,
  // still needs its resolve).
  const effectivePrNumber = updates.pr_number;
  const prLinkUnchanged =
    typeof updates.pr_url === 'string'
    && updates.pr_url === task.pr_url
    && typeof effectivePrNumber === 'number'
    && effectivePrNumber === task.pr_number
    && task.pr_state != null;
  if ((newPrUrl !== null || newPrNumber !== null) && !prLinkUnchanged) {
    updates.pr_state = null;
    updates.pr_merge_readiness = null;
    Object.assign(updates, NO_PR_HEAD);
  }
  if (newAgent !== null) updates.agent = newAgent;
  if (newPriority !== null) updates.priority = Number(newPriority);
  if (newLabels !== null) updates.labels = newLabels;
  if (newBaseBranch !== null) updates.base_branch = newBaseBranch;
  if (newUseWorktree !== null) updates.use_worktree = newUseWorktree ? 1 : 0;
  // model/effort/permissionMode distinguish "not provided" (undefined - leave
  // untouched) from "explicitly cleared" (null, from an empty-string param at
  // the tool layer) from "set" (a concrete value) - unlike the sibling fields
  // above, which collapse "omitted" and "clear" onto the same null sentinel.
  if (newModel !== undefined) updates.model_override = newModel;
  if (newEffort !== undefined) updates.effort_override = newEffort;
  if (newPermissionMode !== undefined) updates.permission_mode = newPermissionMode;
  // Same tri-state, plus a name-to-id resolution. An unknown name fails the
  // whole update rather than clearing the task's profile, which is what `null`
  // would otherwise mean here.
  if (newProfileSelector !== undefined) {
    if (newProfileSelector === null) {
      updates.profile_id = null;
    } else {
      const resolvedProfile = resolveProfileSelector(context, newProfileSelector);
      if (!resolvedProfile.ok) return { success: false, error: resolvedProfile.error };
      updates.profile_id = resolvedProfile.profileId;
    }
  }
  // No "clear" state: the mode is one of two values, so omitted simply means
  // "leave it alone". A pin or profile in this same write still implies a mode
  // via applyProfileExclusivity.
  if (newRunMode !== undefined) updates.run_mode = newRunMode;
  if (newAutomationsDisabled !== null) updates.automations_disabled = newAutomationsDisabled;

  // A removal or a rename that names a link the task does not hold is refused,
  // with the links it does hold: left silent, the agent would report a change
  // that never happened.
  const hasArtifactAdds = addArtifacts !== null && addArtifacts.length > 0;
  const hasArtifactRemovals = removeArtifacts !== null && removeArtifacts.length > 0;
  const hasArtifactRenames = renameArtifacts !== null && renameArtifacts.length > 0;
  const unknownLinkRefusal = (parameter: string, urls: readonly string[]): string | null => {
    const unknown = unknownArtifactUrls(task.artifacts, urls);
    if (unknown.length === 0) return null;
    const held = formatArtifactLines(task.artifacts);
    return `${parameter} names ${unknown.length === 1 ? 'a link' : 'links'} this task does not have: ${unknown.join(', ')}. `
      + (held.length > 0 ? `Its artifacts are:\n${held.join('\n')}\n` : 'It has no artifacts. ')
      + 'The task was not updated.';
  };
  if (hasArtifactRemovals) {
    const refusal = unknownLinkRefusal('removeArtifacts', removeArtifacts);
    if (refusal) return { success: false, error: refusal };
  }
  if (hasArtifactRenames) {
    const refusal = unknownLinkRefusal('renameArtifacts', renameArtifacts.map((rename) => rename.url));
    if (refusal) return { success: false, error: refusal };
  }
  if (hasArtifactAdds) {
    const roomRefusal = artifactRoomRefusal(task.artifacts, addArtifacts, removeArtifacts ?? []);
    if (roomRefusal) return { success: false, error: `${roomRefusal} The task was not updated.` };
  }
  // Read off the task before the write: the links it already held (less the
  // ones this call removes first), and whether the change does anything at all.
  // The merge itself answers that on the task's list, so a re-add of a named
  // link or a rename to the name a link already has reports nothing updated.
  const artifactNotes = hasArtifactAdds ? alreadyLinkedNotes(task.artifacts, addArtifacts, removeArtifacts ?? []) : [];
  const artifactChanges = {
    ...(hasArtifactAdds ? { add: addArtifacts } : {}),
    ...(hasArtifactRemovals ? { remove: removeArtifacts } : {}),
    ...(hasArtifactRenames ? { rename: renameArtifacts } : {}),
    source: 'agent' as const,
  };
  const artifactsChanged = (hasArtifactAdds || hasArtifactRemovals || hasArtifactRenames)
    && applyArtifactChanges({ artifacts: task.artifacts, dismissed: [] }, artifactChanges, '').changed;
  if (artifactsChanged) updates.artifactChanges = artifactChanges;
  // A rename that changed nothing: the link already carried that name, chosen.
  const renameNotes = hasArtifactRenames && !artifactsChanged
    ? renameArtifacts.map((rename) => {
      const name = cleanArtifactName(rename.name);
      return name === null ? `- ${rename.url} already has no name.` : `- ${rename.url} is already named "${name}".`;
    })
    : [];

  // A workflow task's own plan approval goes through the workflow's setter, so
  // the inspector and an agent are held to one rule. Written before the other
  // fields, so its refusal (a task past its plan column) leaves the task as it was.
  let planApprovalTask: Task | null = null;
  if (newPlanApproval !== undefined) {
    if (!task.workflow_id) {
      return { success: false, error: `${WORKFLOW_REFUSALS.notInWorkflow(`#${task.display_id}`)} The task was not updated.` };
    }
    try {
      planApprovalTask = setTaskPlanApproval(
        requireWorkflowRuntimeContext(),
        task.workflow_project_id ?? context.projectId,
        task.workflow_id,
        { taskId: task.id, projectId: context.projectId },
        newPlanApproval,
      );
    } catch (error) {
      return { success: false, error: `${error instanceof Error ? error.message : String(error)} The task was not updated.` };
    }
  }
  const planApprovalChanged = planApprovalTask !== null;

  const hasScalarChange = Object.keys(updates).length > 1;
  // The setter returns the row as it wrote it; a scalar update reads it back anyway.
  let updated = hasScalarChange ? taskRepo.update(updates as unknown as TaskUpdateInput) : planApprovalTask ?? task;

  // Attach files if provided (additive - existing attachments are untouched).
  let attachmentsAdded = 0;
  let attachmentNote = '';
  const toAttach = attachmentsOfCall(newAttachments, hostAttachments, context);
  if (toAttach) {
    const attachmentRepo = new AttachmentRepository(db);
    // host-value-ok: the attachment store is on this computer
    const projectPath = context.getProjectPath();
    const { added, failures } = addPreparedAttachments(
      toAttach,
      (file) => attachmentRepo.add(projectPath, task.id, file.filename, file.base64Data, file.mediaType),
      'update_task',
    );
    attachmentsAdded = added;
    attachmentNote = attachmentFailureNote(failures);
    // Re-fetch so the response and onTaskUpdated carry the fresh derived attachment_count.
    updated = taskRepo.getById(task.id) ?? updated;
  }

  // If nothing actually changed (no scalar field set, and every requested
  // attachment failed to read), surface a structured failure instead of a
  // misleading success with an empty "Updated  for ..." message. Mirrors the
  // equivalent guard in handleUpdateBacklogItem. Reachable only via attachments,
  // since the tool layer forwards attachments past its "at least one field"
  // gate while attachments contribute to changedFields only when one succeeds.
  // Also reached by addArtifacts that only re-add links the task already holds
  // under a name, and by renameArtifacts that give links the names they have:
  // nothing to write, and the agent is told what the links are called.
  if (!hasScalarChange && attachmentsAdded === 0 && !planApprovalChanged) {
    const attachmentsRequested = requestedAttachmentCount(toAttach);
    if (attachmentsRequested > 0) {
      return { success: false, error: `Failed to attach any of the ${attachmentsRequested} requested file(s); no other fields were updated.${attachmentNote}` };
    }
    const unchangedNotes = [...artifactNotes, ...renameNotes];
    if (unchangedNotes.length > 0) {
      return { success: true, message: `Nothing to update for "${task.title}":\n${unchangedNotes.join('\n')}` };
    }
    return { success: false, error: 'No fields provided to update' };
  }

  // After the row is written, as on create: a refused update saves no color.
  if (splitNewLabels && Object.keys(splitNewLabels.colors).length > 0) {
    context.onLabelColorsChanged(splitNewLabels.colors);
  }

  context.onTaskUpdated(updated);

  // Another agent's edit to what this task asks for reaches the task's own
  // agent (#1501): a resume never sends the description again, so an agent
  // that already read it would plan from the old one. Only an agent's MCP call:
  // a person's edit (the phone) is the owner's to mention.
  const editNoteLine = notifyTaskAgentOfOthersEdit(context, task, updated, {
    description: descriptionChanged
      ? {
        replaced: newDescription !== null,
        editedSpans: newDescription === null ? (newDescriptionEdits ?? []).map((edit) => edit.replace) : [],
        appended: newDescription === null ? newAppendDescription : null,
      }
      : null,
    attachmentsAdded,
  });

  // A write that moves the task's model or effort target reaches a running
  // session, as a ContextBar pick does. Compared on the stored row, so a write
  // that re-sends a value the task already holds restarts nothing: the apply
  // reads a changed field's source from the live session, and a manual
  // `/effort` would read as drift to undo. A profile or run-mode switch counts
  // for both fields, since each changes the column values the targets fold
  // through, and a pin clears the profile.
  const profileOrRunModeMoved = updated.profile_id !== task.profile_id || updated.run_mode !== task.run_mode;
  const settingsMoved = {
    model: updated.model_override !== task.model_override || profileOrRunModeMoved,
    effort: updated.effort_override !== task.effort_override || profileOrRunModeMoved,
  };
  const settingsChanged = settingsMoved.model || settingsMoved.effort;
  if (settingsChanged) context.onTaskSettingsChanged?.(updated, settingsMoved);

  // Gated on what THIS call wrote, not on the post-write row: `updated` falls
  // back to the untouched task when nothing scalar changed, so reading its
  // fields would make a title-only edit on an already-linked task re-resolve.
  // The trim also rejects an empty prUrl, which the `!== null` gate above lets
  // through, and `isFinite` rejects the NaN a non-numeric `prNumber` produces
  // (the mobile bridge hands raw wire params to the handler, unlike the MCP
  // tool layer, whose zod schema has already validated a positive int).
  //
  // `prLinkUnchanged` also skips it: the row already holds this exact link AND a
  // non-null state, so there is nothing for a forced `gh` round-trip to refill.
  const linkedUrl = typeof updates.pr_url === 'string' ? updates.pr_url.trim() : '';
  if (!prLinkUnchanged && (linkedUrl !== '' || Number.isFinite(updates.pr_number))) {
    scheduleLinkTimeResolve(updated.id, taskRepo, context);
  }

  const changedFields: string[] = [];
  if (newTitle !== null) changedFields.push('title');
  if (descriptionChanged) changedFields.push('description');
  if (newPrUrl !== null) changedFields.push('prUrl');
  if (newPrNumber !== null) changedFields.push('prNumber');
  if (newAgent !== null) changedFields.push('agent');
  if (newPriority !== null) changedFields.push('priority');
  if (newLabels !== null) changedFields.push('labels');
  if (newBaseBranch !== null) changedFields.push('baseBranch');
  if (newUseWorktree !== null) changedFields.push('useWorktree');
  if (newModel !== undefined) changedFields.push('model');
  if (newEffort !== undefined) changedFields.push('effort');
  if (newPermissionMode !== undefined) changedFields.push('permissionMode');
  if (newProfileSelector !== undefined) changedFields.push('profile');
  if (newRunMode !== undefined) changedFields.push('runMode');
  if (newAutomationsDisabled !== null) changedFields.push('automationsDisabled');
  if (planApprovalChanged) changedFields.push('planApproval');
  if (attachmentsAdded > 0) changedFields.push('attachments');
  if (artifactsChanged) changedFields.push('artifacts');

  return {
    success: true,
    // The restart cuts the session's turn, which is the caller's own turn when
    // an agent updates its own task, so say so rather than leave it a surprise.
    message: `Updated ${changedFields.join(', ')} for "${updated.title}".`
      + (settingsChanged && updated.session_id
        ? ' A running session restarts if it is not already on these settings, which ends its current turn.'
          + ' A queued session starts with them.'
        : '')
      + attachmentNote
      + (artifactNotes.length > 0 ? `\nAlready on the task:\n${artifactNotes.join('\n')}` : '')
      + (editNoteLine ? `\n${editNoteLine}` : ''),
    data: {
      id: updated.id,
      displayId: updated.display_id,
      title: updated.title,
      description: updated.description,
      prUrl: updated.pr_url,
      prNumber: updated.pr_number,
      agent: updated.agent,
      priority: updated.priority,
      labels: updated.labels,
      baseBranch: updated.base_branch,
      useWorktree: updated.use_worktree,
      modelOverride: updated.model_override,
      effortOverride: updated.effort_override,
      permissionMode: updated.permission_mode,
      profileId: updated.profile_id,
      // Reported like its exclusivity siblings above: a pin or a profile in
      // this write can flip the mode without the caller naming it, so the
      // resulting mode has to be visible in the response.
      runMode: updated.run_mode,
      automationsDisabled: updated.automations_disabled,
      ...(planApprovalChanged ? { planApproval: updated.plan_approval } : {}),
      ...(newAttachments !== null || toAttach !== null ? { attachmentCount: updated.attachment_count, attachmentsAdded } : {}),
      // The list as it now stands, so the caller sees a link already present was not added twice.
      ...(hasArtifactAdds || hasArtifactRemovals ? { artifacts: updated.artifacts } : {}),
    },
  };
}

/**
 * The anchors the ladder searched for a task, for a not-found message that
 * reads differently from "nothing to search by".
 */
function describeSearchedAnchors(task: Task): string {
  const anchors: string[] = [];
  if (task.pr_number != null) anchors.push(`PR #${task.pr_number}`);
  // host-value-ok: only whether the row has one
  if (task.worktree_path) anchors.push('its worktree branch');
  else if (task.branch_name) anchors.push(`branch "${task.branch_name}"`);
  if (task.pushed_branch) anchors.push(`pushed branch "${task.pushed_branch}"`);
  if (task.head_sha) anchors.push(`commit ${task.head_sha.slice(0, 7)}`);
  return anchors.join(', ');
}

/**
 * Authoritatively resolve and link the PR for a task via the confidence ladder
 * (PR number -> worktree branch -> commit SHA -> stored branch -> pushed
 * branch -> remote tip). Works without a live session, picks up human/web-UI-
 * created PRs the scraper misses, and refreshes the linked PR's state
 * (open/draft/merged/closed) and merge readiness on re-run.
 *
 * `branch` (optional) is the remote branch the work was pushed to. It is
 * recorded as the task's `pushed_branch` before the ladder runs, which is how
 * an agent anchors a task that has no worktree and nothing else recorded.
 *
 * `prUrl` (optional) makes that pull request the task's own. One in another
 * repository than the project's is pinned: the linker reads it by its URL and
 * never replaces or clears it (#1369).
 */
export const handleLinkPr: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> => {
  const taskId = params.taskId as string;
  if (!taskId) {
    return { success: false, error: 'taskId is required' };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  let task = resolveTask(taskRepo, taskId);
  if (!task) {
    return { success: false, error: `Task "${taskId}" not found` };
  }

  const branch = typeof params.branch === 'string' ? params.branch.trim() : '';
  if (params.branch != null && params.branch !== '' && !isSafeBranchName(branch)) {
    return {
      success: false,
      error: `branch ${JSON.stringify(params.branch)} is not a valid git branch name. Pass the remote branch the work was pushed to, for example "feature/my-change".`,
    };
  }
  // Refused for the same name the automatic capture refuses, and for the same
  // reason: a merge-back's `git push origin HEAD:develop` would otherwise make
  // Tier 5 answer with the base branch's own PR. A refusal rather than a silent
  // skip, because the caller named this branch explicitly and can correct it.
  const effectiveBase = task.base_branch || task.resolved_base_branch || context.getDefaultBaseBranch?.();
  if (branch && branch === effectiveBase) {
    return {
      success: false,
      error: `branch "${branch}" is this task's base branch, not a PR source branch. Pass the branch the work was pushed to, or omit branch to resolve from what is already recorded.`,
    };
  }
  if (branch && branch !== task.branch_name && branch !== task.pushed_branch) {
    task = taskRepo.update({ id: task.id, pushed_branch: branch });
  }

  // A pull request named by its URL becomes the task's own, in this repository
  // or another (#1369). It is recorded first, so the resolve below reads it: one
  // in this repository through Tier 1, one in another by its URL alone.
  // Stored cut after its number, so a link copied from the PR's files tab or a
  // comment is the PR itself even when the resolve below cannot reach the host.
  const prUrl = typeof params.prUrl === 'string' ? pullRequestUrlWithoutSuffix(params.prUrl.trim()) : '';
  // Whether the write below changed what the card draws, and whether the
  // resolve announced the row since. The resolve announces only a PR it changed
  // or cleared, so a not-found, a failure or a same-PR answer would otherwise
  // leave the board and a paired phone on the old PR and issue rows.
  let wroteLink = false;
  let announced = false;
  if (prUrl) {
    const prNumber = prNumberFromUrl(prUrl);
    if (prNumber == null || !isConnectorPullRequestUrl(prUrl)) {
      return {
        success: false,
        error: `prUrl ${JSON.stringify(params.prUrl)} is not a pull request link Kangentic can read. Pass a GitHub, GitLab, Azure DevOps or Bitbucket pull request URL, such as https://github.com/owner/repo/pull/123.`,
      };
    }
    if (prUrl !== task.pr_url || prNumber !== task.pr_number) {
      // The PR becomes the task's own, so a link to it among the issue links
      // would show it twice: once as a link row, once as the PR pill.
      const servers = await readyIssueLinkServers();
      const sameAsLink = (task.issue_links ?? []).filter((link) => isSamePullRequest(link.url, prUrl, servers)).map((link) => link.url);
      task = taskRepo.update({
        id: task.id, pr_url: prUrl, pr_number: prNumber, pr_state: null, pr_merge_readiness: null, ...NO_PR_HEAD,
        ...(sameAsLink.length > 0 ? { issueLinkChanges: { remove: sameAsLink } } : {}),
      });
      wroteLink = true;
    }
  }

  let result: Awaited<ReturnType<typeof linkPRForTask>> | undefined;
  try {
    result = await linkPRForTask(task.id, {
      tasks: taskRepo,
      // host-value-ok: gitAt maps this folder to the host
      projectPath: context.getProjectPath(),
      defaultBaseBranch: context.getDefaultBaseBranch?.(),
      // The agent's `link_pr` call waits on this answer.
      resolveOptions: { ...context.getPrResolveOptions?.(), lookupCaller: 'agent' },
      repollInFlightVerdict: context.getPrRepollInFlight?.(),
      force: true,
      // A PR the caller just named is kept when the host finds nothing, as a
      // `kangentic_update_task` prUrl is: the resolve must not undo the write that
      // asked for it. The reply below says it was not found.
      ...(prUrl ? { preserveLinkOnNotFound: true } : {}),
      onLinked: (linked) => {
        announced = true;
        context.onTaskUpdated(linked);
      },
      // The agent's call is announced above; a re-poll flipping the verdict
      // when CI settles is the app's own reconcile and goes out quietly.
      onRepollLinked: context.onTaskPrLinkChanged,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `PR resolution failed: ${message}` };
  } finally {
    // Once, never beside the resolve's own announce: one toast per call.
    if (wroteLink && !announced) context.onTaskUpdated(result?.task ?? task);
  }

  const linkedTask = result.task;
  // The linker's own suffix, so the two stay in step: none on a merged or closed PR.
  const readinessNote = prReadinessNote(linkedTask?.pr_state, linkedTask?.pr_merge_readiness);
  switch (result.status) {
    case 'linked':
    case 'unchanged':
      return {
        success: true,
        message: `PR #${linkedTask?.pr_number} (${linkedTask?.pr_state ?? 'open'}${readinessNote}) linked to "${task.title}".`,
        data: {
          id: linkedTask?.id,
          displayId: linkedTask?.display_id,
          prUrl: linkedTask?.pr_url,
          prNumber: linkedTask?.pr_number,
          prState: linkedTask?.pr_state,
          prMergeReadiness: linkedTask?.pr_merge_readiness,
        },
      };
    case 'resolver-unavailable':
      return { success: false, error: result.message ?? 'No PR resolver available for this repository' };
    case 'transient-error':
      return { success: false, error: result.message ?? 'Temporary error while resolving the PR - try again.' };
    case 'no-anchor':
      // A refusal, not a pass: nothing was searched. `isError` lets the agent
      // self-correct instead of reading "linked: false" as "no PR exists".
      return {
        success: false,
        error: `"${task.title}" has nothing recorded to search by: no pull request number, worktree, branch, commit, or pushed branch. Pass branch (the remote branch the work was pushed to) to kangentic_link_pr, or set prUrl or prNumber with kangentic_update_task, then call kangentic_link_pr again.`,
      };
    case 'not-found':
    default: {
      if (prUrl) {
        return {
          success: false,
          error: `No pull request was found at ${prUrl}. It is kept as "${task.title}"'s pull request; pass the right prUrl to replace it, or clear it with kangentic_update_task.`,
        };
      }
      const searched = describeSearchedAnchors(linkedTask ?? task);
      return {
        success: true,
        message: `No PR found for "${task.title}"${searched ? ` (searched by ${searched})` : ''}.`,
        data: { id: task.id, linked: false },
      };
    }
  }
};

function describeIssueLinks(links: readonly TaskIssueLink[]): string {
  return links.length === 0 ? 'none' : links.map((link) => link.display_id).join(', ');
}

/**
 * Link a tracker issue to a task, or take one off it (#1317). `issue` is an
 * issue URL or `#n`, which resolves against the project's primary remote. A
 * tracker that cannot be asked still links, with no title; only a tracker that
 * says the issue does not exist refuses. A pull request that is not the task's
 * own links the same way (#1369); the task's own is refused, since its PR pill
 * shows it. Writes nothing to any tracker.
 */
export const handleLinkIssue: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> => {
  const taskId = typeof params.taskId === 'string' ? params.taskId : '';
  const issue = typeof params.issue === 'string' ? params.issue.trim() : '';
  if (!taskId) return { success: false, error: 'taskId is required' };
  if (!issue) return { success: false, error: 'issue is required: an issue URL or #number.' };

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const task = resolveTask(taskRepo, taskId);
  if (!task) return { success: false, error: `Task "${taskId}" not found` };

  if (params.remove === true) {
    const canonicalUrl = parseIssueLink(issue, await readyIssueLinkServers(), { pullRequests: true })?.url;
    const canonicalKey = canonicalUrl ? issueLinkKey(canonicalUrl) : null;
    // The url itself first: a task linked before `issueLinkKey` may hold one issue under two urls.
    const byUrl = task.issue_links.find((link) => link.url === issue || link.url === canonicalUrl)
      ?? task.issue_links.find((link) => issueLinkKey(link.url) === canonicalKey);
    // `#12` can name an issue in two repositories at once: refuse rather than pick one.
    const byDisplayId = byUrl ? [] : task.issue_links.filter((link) => link.display_id === issue);
    if (byDisplayId.length > 1) {
      const choices = byDisplayId.map((link) => `${link.display_id} in ${link.repository ?? link.tracker}: ${link.url}`).join('; ');
      return {
        success: false,
        error: `"${task.title}" has more than one issue ${issue} (${choices}). Pass the URL of the one to remove.`,
      };
    }
    const target = byUrl ?? byDisplayId[0];
    if (!target) {
      return {
        success: false,
        error: `"${task.title}" has no issue link matching ${JSON.stringify(issue)}. Its issues: ${describeIssueLinks(task.issue_links)}. Pass one of those, or its URL.`,
      };
    }
    const updated = taskRepo.update({ id: task.id, issueLinkChanges: { remove: [target.url] } });
    context.onTaskUpdated(updated);
    return {
      success: true,
      message: `Removed issue ${target.display_id} from "${task.title}". Its issues: ${describeIssueLinks(updated.issue_links)}.`,
      data: { id: updated.id, displayId: updated.display_id, issueLinks: updated.issue_links },
    };
  }

  // host-value-ok: read for the project's git remote, as the PR linker reads it; no path reaches the agent
  const resolved = await resolveIssueLink(issue, context.getProjectPath(), {}, { ownPullRequestUrl: task.pr_url });
  if (!resolved.ok) return { success: false, error: resolved.message };
  const link = resolved.link;
  // The lookup asked a tracker: the task may have been deleted, or linked, meanwhile.
  const current = taskRepo.getById(task.id);
  if (!current) return { success: false, error: `Task "${taskId}" was deleted while its issue was looked up.` };
  if (current.issue_links.some((existing) => issueLinkKey(existing.url) === issueLinkKey(link.url))) {
    return {
      success: true,
      message: `${link.display_id} is already linked to "${current.title}".`,
      data: { id: current.id, displayId: current.display_id, issueLinks: current.issue_links },
    };
  }
  const updated = taskRepo.update({ id: current.id, issueLinkChanges: { add: [link] } });
  context.onTaskUpdated(updated);
  const titleNote = link.title ? ` (${link.title})` : ' (its title could not be read yet; it fills in later)';
  return {
    success: true,
    message: `Linked ${link.display_id}${titleNote} to "${current.title}": ${link.url}`,
    data: { id: updated.id, displayId: updated.display_id, issueLinks: updated.issue_links },
  };
};

/**
 * Parse the optional `position` argument shared by `move_task`. Returns null
 * when omitted, so the caller keeps its existing append placement, and mirrors
 * `handleCreateColumn`'s rejection wording for a bad value.
 */
function parseSlotParam(value: unknown): { slot: number } | { error: string } | null {
  if (value === undefined || value === null) return null;
  // Not `Number(value)`: that coerces '', [], and '   ' to 0 and `true` to 1,
  // so a junk argument would silently become a real slot instead of an error.
  // The MCP schema already guarantees a number here, but the dev-only devtools
  // proxy forwards raw JSON straight into `commandHandlers` and does not.
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return {
      error: `Invalid position "${String(value)}". Provide a whole number >= 0, or omit it to place the task at the end of the column.`,
    };
  }
  return { slot: value };
}

export const handleMoveTask: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse | Promise<CommandResponse> => {
  const taskIdParam = params.taskId as string | null;
  let columnName = params.column as string | null;
  const namesBoard = params.board !== undefined && params.board !== null && params.board !== '';

  if (!taskIdParam) {
    return { success: false, error: 'taskId is required' };
  }
  if (!columnName && !namesBoard) {
    return { success: false, error: 'column is required' };
  }

  const parsedSlot = parseSlotParam(params.position);
  if (parsedSlot && 'error' in parsedSlot) {
    return { success: false, error: parsedSlot.error };
  }

  // Validated here, not only in zod: the phone's board-tool path calls this
  // handler with no schema in front of it.
  const rawMessage = params.message;
  if (rawMessage !== undefined && rawMessage !== null && typeof rawMessage !== 'string') {
    return { success: false, error: 'message must be a string.' };
  }
  const message = typeof rawMessage === 'string' && rawMessage.trim() ? rawMessage : null;
  if (message && message.length > MOVE_MESSAGE_MAX_CHARS) {
    return { success: false, error: `message is ${message.length} characters; the limit is ${MOVE_MESSAGE_MAX_CHARS}.` };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const task = resolveTask(taskRepo, taskIdParam);
  if (!task) {
    return { success: false, error: `Task "${taskIdParam}" not found` };
  }

  // The task's own agent (its main session or an isolated column's).
  const moverIsTaskAgent = context.callerTaskId === task.id;

  // A column is one of the task's own board unless the call names another.
  const ownBoardId = boardIdOfTask(db, task);
  let boardId = ownBoardId;
  let boardNote = '';
  if (namesBoard) {
    const onBoard = requireBoard(db, context, params.board, 'The task did not move.');
    if ('error' in onBoard) return { success: false, error: onBoard.error };
    boardId = onBoard.board.id;
    if (boardId !== ownBoardId) boardNote = onBoardNote(onBoard);
  }
  if (!columnName) {
    // Only the board: the column that does there what the task's own does here.
    // Never a default column, since a board's To Do would reset a started task.
    const counterpart = boardId === ownBoardId ? null : counterpartColumn(db, task, boardId);
    if (counterpart === null) return { success: false, error: 'column is required' };
    if ('error' in counterpart) return { success: false, error: counterpart.error };
    columnName = counterpart.column.name;
  }

  // A column named exactly "next" wins; otherwise "next" means the next column
  // after the task's own, the same answer a Move to column row gets.
  let resolution = resolveColumn(db, columnName, boardId, 'todo', { includeArchivedDone: true });
  if ('error' in resolution && columnName.trim().toLowerCase() === 'next') {
    if (boardId !== ownBoardId) {
      return { success: false, error: `"next" is a column of the task's own board, and this names another. Pass the column's name. ${resolution.error}` };
    }
    const allSwimlanes = new SwimlaneRepository(db).listAll();
    const stale = moverIsTaskAgent ? staleNextRefusal(db, context, task, allSwimlanes) : null;
    if (stale) return { success: false, error: stale };
    // A workflow task's next column is the next one on its route.
    const next = resolveMoveTarget(allSwimlanes, task.swimlane_id, null, routeOf(task));
    if (!next.ok) return { success: false, error: next.reason };
    resolution = { swimlane: next.column, allSwimlanes };
  }
  if ('error' in resolution) {
    return { success: false, error: resolution.error };
  }
  const { swimlane: targetSwimlane } = resolution;

  // A message for a move that goes nowhere is refused, except from the task's
  // own agent: that is a move it already made, repeated, and the repeat must
  // be harmless, so it gets the no-op below.
  if (message && task.swimlane_id === targetSwimlane.id && !moverIsTaskAgent) {
    return {
      success: false,
      error: `Task "${task.title}" is already in ${targetSwimlane.name}, so there is no agent to hand the message to on arrival. To message the agent working on it, use kangentic_send_session_message.`,
    };
  }

  if (task.swimlane_id === targetSwimlane.id) {
    const unsentMessage = message ? ' Nothing moved, so the message was not sent.' : '';
    // Already here, and no slot named: the long-standing no-op.
    if (!parsedSlot) {
      return {
        success: true,
        message: `Task "${task.title}" is already in ${targetSwimlane.name}.${unsentMessage}`,
        data: { id: task.id, displayId: task.display_id, column: targetSwimlane.name },
      };
    }

    // Already here WITH a slot: a reposition, and deliberately not routed
    // through `onTaskMove`. `handleTaskMove` aborts any in-flight move for this
    // task before it takes the lock, so an agent nudging a card inside To Do
    // would kill a user's concurrent cross-column drag of that same card along
    // with the spawn it was about to run. Nothing is lost by bypassing it:
    // `handleTaskMove` returns for a same-lane move before every one of its
    // lifecycle branches, so a within-column drag already spawns nothing,
    // suspends nothing, and runs no transition action. Only the WRITE differs,
    // and deliberately - `handleTaskMove` reaches `move()`, a sparse two-shift
    // update, where this path does a dense, gap-healing, position-only rewrite.
    const laneIds = taskRepo.list(targetSwimlane.id).map((laneTask) => laneTask.id);
    // An ARCHIVED task still reports the column it was archived from, and Done
    // resolves by name via includeArchivedDone - but `list()` filters archived
    // rows out, so the task has no slot to take. Reject instead of renumbering
    // the live cards around a card that is not on the board and then reporting a
    // position it does not have.
    if (!laneIds.includes(task.id)) {
      return {
        success: false,
        error: `Task "${task.title}" (#${task.display_id}) is archived, so it has no position in ${targetSwimlane.name}.`,
      };
    }
    // Slot is evaluated against the column WITHOUT this task, so the last legal
    // slot is one less than the column's length.
    let slot = clampSlot(parsedSlot.slot, laneIds.length - 1);
    let orderedIds: string[];
    const runGroupOf = runGroupsForColumn(context, targetSwimlane);
    if (runGroupOf) {
      // The slot is one the board draws, where the running agents are on top.
      // It is written into the position order, the column's line, so nothing
      // but this task changes place.
      const drawn = columnTasksInOrder(context, taskRepo, targetSwimlane);
      const others = drawn.filter((laneTask) => laneTask.id !== task.id);
      const drop = runDropAt(others, runGroupOf, slot, runGroupOf(task.id));
      slot = drop.slot;
      const unmoved = drawn.findIndex((laneTask) => laneTask.id === task.id) === slot;
      orderedIds = unmoved ? laneIds : idsWithTaskAtAnchor(laneIds, task.id, drop.anchor);
    } else {
      orderedIds = computeIdsWithTaskAtSlot(laneIds, task.id, slot);
    }
    taskRepo.reorderWithinSwimlane(targetSwimlane.id, orderedIds);
    context.onTasksReordered(targetSwimlane, orderedIds);

    return {
      success: true,
      message: `Moved "${task.title}" (#${task.display_id}) to position ${slot} of ${targetSwimlane.name}.${unsentMessage}`,
      data: { id: task.id, displayId: task.display_id, column: targetSwimlane.name, position: slot },
    };
  }

  // A workflow task's lock, asked here because the move below fires and
  // forgets: a refusal inside it would never reach the agent. The task's own
  // agent may move it; any other caller may not while its workflow runs.
  const refusal = checkWorkflowMoveForAgent(context.projectId, task, targetSwimlane.id, moverIsTaskAgent);
  if (refusal) {
    return { success: false, error: refusal };
  }

  const startMove = (movingTask: Task): CommandResponse => {
    // Cross-column. The task is not in the target lane yet, so its length is a
    // legal (appending) slot. An ordinal has to be translated into a RAW position
    // before it reaches the repository: the two diverge as soon as archiving has
    // left the lane's positions gapped. See `resolveRawPosition`.
    const targetTasks = columnTasksInOrder(context, taskRepo, targetSwimlane);
    let slot = parsedSlot ? clampSlot(parsedSlot.slot, targetTasks.length) : targetTasks.length;
    let targetPosition: number | undefined;
    const runGroupOf = runGroupsForColumn(context, targetSwimlane);
    if (runGroupOf) {
      const drop = runDropAt(targetTasks, runGroupOf, slot, 'inLine');
      slot = drop.slot;
      targetPosition = anchorToRawPosition(targetTasks, drop.anchor, null);
    } else {
      targetPosition = resolveRawPosition(
        targetTasks.map((laneTask) => laneTask.position),
        slot,
        taskRepo.nextPositionInSwimlane(targetSwimlane.id),
      );
    }

    // The calling session, when it is the task's live one. A move that ends it
    // waits for this turn to end first, so the call and this reply reach the
    // agent's own conversation (ended at once, Claude exits without writing
    // them, and a later resume of that conversation makes the move again).
    const moverSessionId = moverIsTaskAgent && context.callerSessionId && movingTask.session_id === context.callerSessionId
      ? context.callerSessionId
      : null;

    // Fire-and-forget the async move (transition engine, agent spawn/suspend, worktree management).
    // The MCP response confirms intent; the LLM should re-query to verify state if needed.
    const moveInput = { taskId: movingTask.id, targetSwimlaneId: targetSwimlane.id, targetPosition };
    // Any calling session, not only the task's own: main decides from it
    // whether the owner asked for the move. A Command Terminal's move is the
    // owner's, and any other session's is read from its current turn
    // (`turnStartedByOwner`).
    const moveOptions = {
      ...(message ? { message } : {}),
      ...(moverIsTaskAgent ? { moverIsTaskAgent: true } : {}),
      ...(moverSessionId ? { moverSessionId } : {}),
      ...(context.callerSessionId ? { callerSessionId: context.callerSessionId } : {}),
    };
    const moving = Object.keys(moveOptions).length > 0
      ? context.onTaskMove(moveInput, moveOptions)
      : context.onTaskMove(moveInput);
    void moving.catch((error) => {
      console.error(`[move_task] Failed for task ${movingTask.id.slice(0, 8)}:`, error);
    });

    const placement = parsedSlot ? ` at position ${slot}` : '';
    // Where the column runs no agent, the message is held for the task's next one
    // (src/main/held-messages); Done holds nothing.
    let handOff = '';
    if (message && targetSwimlane.role === 'done') {
      handOff = ' Done runs no agent and holds no messages, so your message is not delivered.';
    } else if (message && targetSwimlane.auto_spawn === false) {
      handOff = ` No agent runs in ${targetSwimlane.name}, so your message is held for the task's next agent.`;
    } else if (message) {
      handOff = ' Its agent there gets your message once it is ready.';
    }
    return {
      success: true,
      message: `Moving "${movingTask.title}" (#${movingTask.display_id}) to ${targetSwimlane.name}${boardNote}${placement}.${handOff}${ownSessionNote(moverSessionId, targetSwimlane)}`,
      data: { id: movingTask.id, displayId: movingTask.display_id, column: targetSwimlane.name, position: slot },
    };
  };

  // Asked before the move fires, like the lock above: a refusal inside the
  // fire-and-forget would never reach the agent. A task's own agent skips it.
  const teardown = teardownOfColumn(targetSwimlane, new SwimlaneRepository(db).getById(task.swimlane_id));
  if (teardown && needsRunningWorkCheck(context, task)) {
    return approveRunningWork(context, task, teardown).then((workRefusal) => {
      if (workRefusal) return { success: false, error: workRefusal };
      // Read again: the guard's git reads gave the task time to go, or a workflow
      // time to take it.
      const currentTask = taskRepo.getById(task.id);
      if (!currentTask) return { success: false, error: `Task "${taskIdParam}" not found` };
      const lockRefusal = checkWorkflowMoveForAgent(context.projectId, currentTask, targetSwimlane.id, moverIsTaskAgent);
      return lockRefusal ? { success: false, error: lockRefusal } : startMove(currentTask);
    });
  }
  return startMove(task);
};

/**
 * The column of another board that stands for the one a task is in: the same
 * name, else the same role, since either board's To Do or Done may be renamed.
 */
function counterpartColumn(db: Database.Database, task: Task, boardId: string): { column: Swimlane } | { error: string } {
  const swimlanes = new SwimlaneRepository(db);
  const current = swimlanes.getById(task.swimlane_id);
  const columns = swimlanes.listForBoard(boardId).filter(isBoardColumn);
  const column = columns.find((candidate) => candidate.name.toLowerCase() === current?.name.toLowerCase())
    ?? (current?.role ? columns.find((candidate) => candidate.role === current.role) : undefined);
  if (column) return { column };
  return {
    error: `That board has no "${current?.name ?? 'matching'}" column, so say which one to use. Its columns: ${columns.map((candidate) => candidate.name).join(', ')}. The task did not move.`,
  };
}

/**
 * A "next" from the task's own agent, refused when the task has left the
 * column the agent's current turn began in. The agent judged that column's
 * work done, and "next" read from where the task sits now would skip a column:
 * a plan exit moved #919 on to Executing mid-turn, and the same turn's "next"
 * landed it in Code Review. Null when the turn's start or its column is not
 * known, so the move resolves as it always did.
 */
function staleNextRefusal(
  db: Database.Database,
  context: CommandContext,
  task: Task,
  columns: Swimlane[],
): string | null {
  const sessionId = context.callerSessionId;
  if (!sessionId || !context.getSessionTurnStartedAt) return null;
  const turnStartedAt = context.getSessionTurnStartedAt(sessionId);
  if (turnStartedAt === null) return null;
  const turnColumnId = new TaskMoveRepository(db).columnAt(task.id, new Date(turnStartedAt).toISOString());
  if (!turnColumnId || turnColumnId === task.swimlane_id) return null;

  const nameOf = (columnId: string): string => columns.find((column) => column.id === columnId)?.name ?? 'another column';
  const current = columns.find((column) => column.id === task.swimlane_id) ?? null;
  const moved = `#${task.display_id} already moved from ${nameOf(turnColumnId)} to ${nameOf(task.swimlane_id)}`;
  if (!current || !carriesSessionOn(current)) return `${moved}. Your session ends when this turn does.`;

  const next = resolveMoveTarget(columns, current.id, null, routeOf(task));
  const moveIt = next.ok ? `move it with column "${next.column.name}"` : null;
  const stepNow = `${moved}, so this turn is doing ${current.name}'s step now.`;
  if (task.workflow_id) {
    const orMoveIt = moveIt ? `, or ${moveIt}` : '';
    return `${stepNow} When that work is done, end your turn and the workflow moves it on${orMoveIt}.`;
  }
  return moveIt ? `${stepNow} When that work is done, ${moveIt}.` : stepNow;
}

/**
 * Whether a task's session goes on in this column rather than ending: a column
 * that runs an agent on the main track and resumes it. To Do and Done end it,
 * as does a column with no agent, an isolated one, or one that starts every
 * entry fresh.
 */
function carriesSessionOn(lane: Swimlane): boolean {
  if ((lane.role !== null && NEVER_AUTO_SPAWN_ROLES.has(lane.role)) || !lane.auto_spawn) return false;
  return resolveSessionTarget(lane) === 'main' && !resolveForceFresh(lane);
}

/**
 * What a self-move does to the caller's own session, so it ends its turn
 * rather than start work the session will not live to finish. Done and a
 * column with no agent always end it; another column ends it only when it runs
 * a session of its own, which the handler cannot see from here. To Do says
 * nothing: its reset ends the session at once and starts the next run fresh.
 */
function ownSessionNote(moverSessionId: string | null, target: Swimlane): string {
  if (!moverSessionId || target.role === 'todo') return '';
  if (target.role === 'done' || !target.auto_spawn) return ' Your session ends when this turn does.';
  return ` If ${target.name} starts a session of its own, yours ends when this turn does.`;
}

/** Cap on how many tasks a reorder echoes back before truncating. */
const REORDER_ECHO_LIMIT = 25;

/**
 * Re-sequence tasks within a single column.
 *
 * It never changes a task's column, session, or worktree, which is exactly why
 * it does not go anywhere near `onTaskMove`. In a column with an agent limit it
 * changes which waiting task starts next. See
 * `computeReorderedIds` for the prefix semantics and
 * `TaskRepository.reorderWithinSwimlane` for why the write is a dense rewrite
 * and why it is not under `withTaskLock`.
 */
export const handleReorderTasks: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const columnName = params.column as string | null;
  const requestedIdParams = params.taskIds;

  if (!columnName) {
    return { success: false, error: 'column is required' };
  }
  if (!Array.isArray(requestedIdParams) || requestedIdParams.length === 0) {
    return { success: false, error: 'taskIds is required and must list at least one task.' };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);

  // With no board named, the first task says which one, since two boards can
  // have a column of this name.
  const firstTask = resolveTask(taskRepo, String(requestedIdParams[0]));
  if (!firstTask) return { success: false, error: `Task "${String(requestedIdParams[0])}" not found` };
  const onBoard = requireBoard(db, context, params.board ?? boardIdOfTask(db, firstTask), 'Nothing was reordered.');
  if ('error' in onBoard) return { success: false, error: onBoard.error };
  const resolution = resolveColumn(db, columnName, onBoard.board.id, 'todo', { includeArchivedDone: true });
  if ('error' in resolution) {
    return { success: false, error: resolution.error };
  }
  const { swimlane } = resolution;

  const laneTasks = taskRepo.list(swimlane.id);
  const laneIds = laneTasks.map((laneTask) => laneTask.id);
  const laneTaskById = new Map(laneTasks.map((laneTask) => [laneTask.id, laneTask]));

  // Resolve every id to a UUID BEFORE testing membership: `resolveTask` accepts
  // a numeric display ID, and the lane holds UUIDs, so comparing the raw input
  // would reject every "#42"-style id the agent is most likely to send.
  const requestedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const requestedIdParam of requestedIdParams) {
    const idParam = String(requestedIdParam);
    const requestedTask = resolveTask(taskRepo, idParam);
    if (!requestedTask) {
      return { success: false, error: `Task "${idParam}" not found` };
    }
    if (!laneTaskById.has(requestedTask.id)) {
      // An ARCHIVED task still reports the column it was archived from, and Done
      // resolves by name via includeArchivedDone, so a task can name this very
      // column and still be absent from `list()`. Say THAT, rather than the
      // wrong-column message below, which would be flatly false. Mirrors the
      // same guard on `handleMoveTask`'s reposition path.
      if (requestedTask.swimlane_id === swimlane.id) {
        return {
          success: false,
          error: `Task "${idParam}" (#${requestedTask.display_id}) is archived, so it has no position in ${swimlane.name}.`,
        };
      }
      return {
        success: false,
        error: `Task "${idParam}" (#${requestedTask.display_id}) is not in ${swimlane.name}. Reordering never moves a task between columns - use kangentic_move_task for that.`,
      };
    }
    if (seenIds.has(requestedTask.id)) {
      return {
        success: false,
        error: `Task "${idParam}" (#${requestedTask.display_id}) is listed more than once in taskIds.`,
      };
    }
    seenIds.add(requestedTask.id);
    requestedIds.push(requestedTask.id);
  }

  const orderedIds = computeReorderedIds(laneIds, requestedIds);
  taskRepo.reorderWithinSwimlane(swimlane.id, orderedIds);
  context.onTasksReordered(swimlane, orderedIds);

  // The order the board draws, which in a column with an agent limit puts the
  // running agents on top and the tasks with none at the bottom.
  const shownTasks = columnTasksInOrder(context, taskRepo, swimlane);
  const displayOrder = shownTasks.map((shownTask) => `#${shownTask.display_id}`);
  const echoed = displayOrder.slice(0, REORDER_ECHO_LIMIT).join(', ');
  const overflowSuffix = displayOrder.length > REORDER_ECHO_LIMIT
    ? `, and ${displayOrder.length - REORDER_ECHO_LIMIT} more`
    : '';

  return {
    success: true,
    message: `Reordered ${swimlane.name}. New order: ${echoed}${overflowSuffix}.`,
    data: {
      column: swimlane.name,
      order: shownTasks.map((shownTask, index) => ({
        id: shownTask.id,
        displayId: shownTask.display_id,
        position: index,
      })),
    },
  };
};

/**
 * Relocate a To Do task to a different project's board: creates an equivalent
 * task in the target project's DB (preserving title, description, labels,
 * priority, creation time, attachments, and the automations switch) then deletes the original from
 * the source project's DB. Takes two `CommandContext`s (source and target)
 * because it operates on two separate per-project SQLite databases at once -
 * unlike every other command handler, which is dispatched through the
 * single-context `commandHandlers` registry. Not registered there; called
 * directly by the `kangentic_move_task_to_project` tool.
 *
 * Scoped to To Do because entering a `role: 'todo'` column already resets a
 * task's live state (session killed, worktree removed, branch deleted - see
 * handleTaskMove's Priority 1 branch), so a To Do task is a pure metadata +
 * attachment relocation with no live git/PTY state that would need to cross
 * the project boundary. A task outside To Do may still hold a live session or
 * worktree that cannot be moved, so the move is rejected.
 */
export function handleMoveTaskToProject(
  params: { taskId: string; column?: string | null; board?: string | null },
  source: CommandContext,
  target: CommandContext,
): CommandResponse {
  const taskId = params.taskId;
  if (!taskId) {
    return { success: false, error: 'taskId is required' };
  }

  const sourceDb = source.getProjectDb();
  const sourceTaskRepo = new TaskRepository(sourceDb);
  const task = resolveTask(sourceTaskRepo, taskId);
  if (!task) {
    return { success: false, error: `Task "${taskId}" not found` };
  }
  // A relocation makes a NEW task (new id, new number), which would orphan the
  // task's workflow links. A workflow already puts a task on any board it needs.
  if (isInWorkflow(task, source.projectId)) {
    return {
      success: false,
      error: `Task #${task.display_id} is in a workflow and cannot be moved to another project. Remove it from the workflow first (kangentic_remove_from_workflow).`,
    };
  }

  const sourceSwimlane = new SwimlaneRepository(sourceDb).getById(task.swimlane_id);
  if (!sourceSwimlane || sourceSwimlane.role !== 'todo') {
    return {
      success: false,
      error: `Only tasks in a To Do column can be moved to another project. Task #${task.display_id} is in "${sourceSwimlane?.name ?? 'an unknown column'}". Move it to To Do first.`,
    };
  }
  if (task.session_id) {
    return { success: false, error: `Task #${task.display_id} has an active session and cannot be moved to another project.` };
  }
  // host-value-ok: a stand-in exists exactly while its worktree does on the host
  if (task.worktree_path && fs.existsSync(task.worktree_path)) {
    return { success: false, error: `Task #${task.display_id} still has a worktree on disk and cannot be moved to another project.` };
  }
  // Its local artifacts live in this project's folder, keyed by this task's id, and the move makes a new task.
  if ((task.local_artifacts ?? []).length > 0) {
    return { success: false, error: `Task #${task.display_id} has local artifacts, which cannot move to another project. Keep the task here, or ask the owner to delete its artifacts first.` };
  }

  const targetDb = target.getProjectDb();
  const onBoard = requireBoard(targetDb, target, params.board, 'The task did not move.');
  if ('error' in onBoard) return { success: false, error: onBoard.error };
  const resolution = resolveColumn(targetDb, params.column ?? null, onBoard.board.id, 'todo', {
    refuseDone: 'a relocated task cannot land there',
  });
  if ('error' in resolution) {
    return { success: false, error: resolution.error };
  }
  const { swimlane: targetSwimlane } = resolution;

  const targetTaskRepo = new TaskRepository(targetDb);
  const newTask = targetTaskRepo.create({
    title: task.title,
    description: task.description,
    swimlane_id: targetSwimlane.id,
    labels: task.labels,
    priority: task.priority,
    // The task's links go with it. Who added each is not carried: the new row
    // records them as the user's, which is who asked for the move. Where a name
    // came from is, so a publish title or a borrowed name still gives way to the
    // next publish there. So is the account a link was published from (task
    // #1248), which still names who can open it. The links taken off it go too,
    // or the description's own would be detected back.
    ...(task.artifacts.length > 0
      ? {
        artifacts: task.artifacts.map((artifact) => ({
          url: artifact.url,
          name: artifact.name,
          ...(artifact.name_from ? { nameFrom: artifact.name_from } : {}),
          ...(artifact.account_id ? { accountId: artifact.account_id } : {}),
        })),
      }
      : {}),
    dismissedArtifacts: sourceTaskRepo.getDismissedArtifacts(task.id),
    // Its issue links go with it, as its artifacts do.
    issueLinks: task.issue_links,
    createdAt: task.created_at,
    // A user setting, like the labels: a relocated task is still held. Only a
    // To Do task moves, so this never carries a Done task's switch along.
    automations_disabled: task.automations_disabled,
  });

  const sourceAttachmentRepo = new AttachmentRepository(sourceDb);
  const targetAttachmentRepo = new AttachmentRepository(targetDb);
  // host-value-ok: the attachment store is on this computer
  const targetProjectPath = target.getProjectPath();
  const failedAttachments: string[] = [];
  for (const attachment of sourceAttachmentRepo.list(task.id)) {
    try {
      const base64Data = fs.readFileSync(attachment.file_path).toString('base64');
      targetAttachmentRepo.add(targetProjectPath, newTask.id, attachment.filename, base64Data, attachment.media_type);
    } catch (error) {
      console.error(`[move_task_to_project] Failed to copy attachment "${attachment.filename}":`, error);
      failedAttachments.push(attachment.filename);
    }
  }

  // If any attachment failed to copy, roll back the just-created target task
  // (and its copied attachments) and leave the source untouched. Without this,
  // the unconditional source delete below would destroy the attachments that
  // never reached the target - silent, unrecoverable data loss.
  if (failedAttachments.length > 0) {
    targetAttachmentRepo.deleteByTaskId(newTask.id);
    targetTaskRepo.delete(newTask.id);
    return {
      success: false,
      error: `Failed to copy ${failedAttachments.length} attachment(s) (${failedAttachments.join(', ')}) to the target project. Move aborted; task #${task.display_id} stays in the source project.`,
    };
  }

  // Delete the source task in FK-safe order (attachments, sessions, then the
  // task row), mirroring handleDeleteTask.
  sourceAttachmentRepo.deleteByTaskId(task.id);
  const sourceSessionRepo = new SessionRepository(sourceDb);
  const sessionIds = sourceSessionRepo.listIdsForTask(task.id);
  sourceSessionRepo.deleteByTaskId(task.id);
  source.onTaskDeleted(task, sessionIds);
  sourceTaskRepo.delete(task.id);

  target.onTaskCreated(newTask, targetSwimlane.name, targetSwimlane.id);

  return {
    success: true,
    message: `Moved "${task.title}" (was #${task.display_id}) to the ${targetSwimlane.name} column${onBoardNote(onBoard)} (now #${newTask.display_id}, id: ${newTask.id}).`,
    data: {
      sourceTaskId: task.id,
      sourceDisplayId: task.display_id,
      newTaskId: newTask.id,
      newDisplayId: newTask.display_id,
      title: newTask.title,
      column: targetSwimlane.name,
    },
  };
}

export const handleDeleteTask: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse | Promise<CommandResponse> => {
  const taskId = params.taskId as string;

  if (!taskId) {
    return { success: false, error: 'taskId is required' };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const task = resolveTask(taskRepo, taskId);
  const notFound: CommandResponse = { success: false, error: `Task "${taskId}" not found` };
  if (!task) return notFound;

  const deleteTask = (taskToDelete: Task): CommandResponse => {
    const attachmentRepo = new AttachmentRepository(db);
    const sessionRepo = new SessionRepository(db);

    // Delete attachments and session records before task (FK constraints)
    attachmentRepo.deleteByTaskId(taskToDelete.id);
    const sessionIds = sessionRepo.listIdsForTask(taskToDelete.id);
    sessionRepo.deleteByTaskId(taskToDelete.id);

    // Fire-and-forget async cleanup (PTY kill, session folder and worktree removal, renderer notification)
    context.onTaskDeleted(taskToDelete, sessionIds);

    // Delete the task from DB
    taskRepo.delete(taskToDelete.id);
    // Its local artifacts go with it (#1370), on the host for a remote project. Never rejects.
    // Here, not in onTaskDeleted: a move to another project runs that callback and keeps nothing it removes.
    // host-value-ok: removeTaskArtifacts maps the project to its host folder itself
    void removeTaskArtifacts(context.getProjectPath(), taskToDelete.id);

    return {
      success: true,
      message: `Deleted task "${taskToDelete.title}" (#${taskToDelete.display_id}).`,
      data: { id: taskToDelete.id, displayId: taskToDelete.display_id, title: taskToDelete.title },
    };
  };

  if (needsRunningWorkCheck(context, task)) {
    return refuseRunningWork(context, task, { kind: 'delete' }).then((refusal) => {
      if (refusal) return { success: false, error: refusal };
      // Read again: the guard's git reads gave the task time to change or go.
      const currentTask = taskRepo.getById(task.id);
      return currentTask ? deleteTask(currentTask) : notFound;
    });
  }
  return deleteTask(task);
};

/**
 * Remove a single attachment by ID from either surface. Tries the board
 * `task_attachments` table first, then falls back to backlog
 * `backlog_attachments` - the attachment UUID alone determines which surface
 * owns it, so there is no separate board/backlog parameter to get wrong.
 */
export const handleRemoveAttachment: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const attachmentId = params.attachmentId as string;

  if (!attachmentId) {
    return { success: false, error: 'attachmentId is required' };
  }

  const db = context.getProjectDb();

  const attachmentRepo = new AttachmentRepository(db);
  const boardAttachment = attachmentRepo.getById(attachmentId);
  if (boardAttachment) {
    attachmentRepo.remove(attachmentId);
    const taskRepo = new TaskRepository(db);
    const task = taskRepo.getById(boardAttachment.task_id);
    if (task) {
      context.onTaskUpdated(task);
    }
    return {
      success: true,
      message: `Removed attachment "${boardAttachment.filename}" from task ${task ? `"${task.title}" (#${task.display_id})` : boardAttachment.task_id}.`,
      data: { attachmentId, taskId: boardAttachment.task_id, filename: boardAttachment.filename },
    };
  }

  const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
  const backlogAttachment = backlogAttachmentRepo.getById(attachmentId);
  if (backlogAttachment) {
    backlogAttachmentRepo.remove(attachmentId);
    context.onBacklogChanged();
    return {
      success: true,
      message: `Removed attachment "${backlogAttachment.filename}" from backlog item ${backlogAttachment.backlog_task_id}.`,
      data: { attachmentId, backlogItemId: backlogAttachment.backlog_task_id, filename: backlogAttachment.filename },
    };
  }

  return { success: false, error: `Attachment "${attachmentId}" not found` };
};
