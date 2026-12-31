import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { callHandler, runHandler, withProject, appendNoticeLine, detectCrossProjectMention, sanitizeProjectName, BOARD_SELECTOR_DESCRIPTION, PROJECT_SELECTOR_DESCRIPTION, type TaskCounter, type McpToolResult } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import type { RequestResolver } from './project-resolver';
import type { BoardHit, BacklogHit, SearchScope } from '../commands/search-commands';
import { TASK_DESCRIPTION_MAX_LENGTH, handleMoveTaskToProject } from '../commands/task-commands';
import { describeProjectMove } from '../commands/project-move';
import type { CommandResponse } from '../commands/types';
import type { ApprovalDeed } from '../../running-work-approval/owner-approval';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { withOwnersYes } from './owner-deed';
import { MOVE_MESSAGE_MAX_CHARS } from '../commands/move-message-limit';
import type { ListedTask } from '../commands/inventory-commands';
import { columnWithAgentState } from '../commands/task-edit-note';
import { resolveSpacedModelName, resolveEffortSelector } from '../../../shared/agent/model-id';
import { taskDescriptionTooLong } from '../../../shared/board/task-description-limit';
import { MAX_TASK_ARTIFACTS } from '../../../shared/artifacts/task-artifacts';
import { validateSpawnOverrides } from './spawn-override-validation';
import { requireBoard } from '../commands/board-resolver';
import { resolveColumn } from '../commands/column-resolver';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { resolveTask } from '../commands/task-resolver';
import type { InspectedToolName, ToolArgumentNotices } from './tool-call-logging';
import type { CommandContext } from '../commands';
import type { PlanApproval } from '../../../shared/types';
import { AGENT_CONDITION_MAX_LENGTH } from '../../../shared/automations/final-line-match';
import { PERSON_GATE_LINE } from '../../workflows/workflow-wait';
import type { ProjectMention } from './project-mention';
import { LABEL_ENTRY_GUIDE, LABEL_ENTRY_SCHEMA, PRIORITY_GUIDE, PRIORITY_SCHEMA } from './label-priority-schema';

/** A plan-mode column's tag in kangentic_list_columns, one per stored value. */
const PLAN_APPROVAL_TAGS: Record<PlanApproval, string> = {
  manual: ' [plan approval: Manual]',
  automatic: ' [plan approval: Automatic]',
};

/** Says how far over, so an agent can shorten a description in one more call instead of guessing. */
function descriptionOverLimit(issue: { input?: unknown }): string {
  return taskDescriptionTooLong(String(issue.input ?? '').length - TASK_DESCRIPTION_MAX_LENGTH);
}

const PERMISSION_MODE_SCHEMA = z.enum(['default', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions', 'auto']);
/** Literals kept in lockstep with the shared `TaskRunMode` union by tests/unit/mcp-task-tools-run-mode-schema.test.ts. */
const RUN_MODE_SCHEMA = z.enum(['column_settings', 'agent_override']);

/**
 * The two session-track fields, shared by create_column and update_column.
 *
 * Neither is `.nullable()`, unlike the clearable fields beside them and unlike
 * the same two keys in profile-tools.ts. Both DB columns are NOT NULL, so there
 * is no "clear" state to express: going back to the default means passing
 * "main" / "create_or_resume". Literals are kept in lockstep with the shared
 * `SessionTarget` / `SessionSpawnStrategy` unions by
 * tests/unit/mcp-column-field-parity.test.ts.
 */
const SESSION_TARGET_SCHEMA = z.enum(['main', 'isolated']);
const SESSION_SPAWN_STRATEGY_SCHEMA = z.enum(['create_or_resume', 'always_spawn_new']);

/**
 * When the column's autoCommand reaches the agent. Same NOT NULL reasoning as
 * the two above, so not nullable: the default is expressed by passing
 * "immediate". Literals pinned by tests/unit/mcp-column-field-parity.test.ts.
 */
const AUTO_COMMAND_MODE_SCHEMA = z.enum(['immediate', 'deferred']);

/**
 * Who answers a plan column's plan approval prompt. NOT NULL like the three
 * above, so not nullable. Literals pinned by tests/unit/mcp-column-field-parity.test.ts.
 */
const PLAN_APPROVAL_SCHEMA = z.enum(['automatic', 'manual']);
const PLAN_APPROVAL_DESCRIPTION =
  'Who approves a plan when the agent in this column finishes planning. Only matters while permissionMode is "plan". '
  + '"manual" (default) waits for the user in the agent\'s terminal; "automatic" has Kangentic approve it, so the task '
  + 'moves on to planExitTargetColumn by itself. Only the plan prompt is answered: a question the agent asks the user '
  + 'still waits, and an agent that cannot have its plans approved stays manual. A workflow task can override it for '
  + 'itself (planApproval on the task).';

/** kangentic_update_task's planApproval: a workflow task's own, overriding its plan columns'. */
const TASK_PLAN_APPROVAL_DESCRIPTION =
  'For a task in a workflow: "automatic" or "manual" sets who approves its plan, overriding its plan column; null follows its plan column again. '
  + 'Refused once the task has passed its plan column, and for a task in no workflow, whose column\'s Plan approval decides (kangentic_update_column).';

/**
 * One artifact, shared by create_task and update_task. Only the shape is
 * checked here: the handler says what is wrong with a link in words an agent
 * can act on (`commands/artifact-params.ts`), and the phone reaches it with no
 * schema at all.
 */
const ARTIFACT_ENTRY_SCHEMA = z.object({
  url: z.string().describe('The link, http or https.'),
  name: z.string().max(200).optional().describe('What to call it, e.g. "Checkout flow". Omit it and the task shows the name in the link, or the link cut short.'),
});

/** What an artifact is and when to add one, so an agent adds the right things without being asked. */
const ARTIFACT_GUIDE =
  'An artifact is a link to something the task is built from or produces: a design (Figma, Penpot), a diagram '
  + '(Miro, Excalidraw, Mermaid), a requirements document (Google Docs, Notion, Confluence), a generated page or app '
  + '(a Claude artifact, v0, Lovable). The task shows them on its card and passes them to every agent that works it. '
  + 'Add one when you are handed such a link, or make one somewhere Kangentic does not see. A page published with a tool '
  + 'Kangentic watches (Claude\'s Artifact tool) is linked by itself under the title it was published with: check '
  + 'kangentic_get_current_task before adding it again. Name an artifact for what it is about ("Checkout flow"), not for '
  + 'what kind of thing it is ("Design canvas"). Not for a pull request (prUrl for the task\'s own, kangentic_link_issue '
  + 'for any other) or a local file (attachments). '
  + 'Any http or https link is accepted.';

/**
 * Written to lead a caller to the right answer rather than to name the enum. An
 * agent asked to "set up a Code Review column" has only this text to tell it
 * that a reviewer sharing the task's main session IS the agent that wrote the
 * code, which is the failure these fields exist to prevent.
 */
const SESSION_TARGET_DESCRIPTION =
  'Which session a task runs on in this column. "main" (default) continues the task\'s own conversation, '
  + 'so the agent here remembers everything earlier columns did. "isolated" gives the column its own separate '
  + 'conversation, keyed to the column, which is what makes a reviewer or tester independent of the agent that '
  + 'wrote the code. Choosing "isolated" also switches the column to a fresh session per entry unless '
  + 'sessionSpawnStrategy says otherwise.';
const SESSION_SPAWN_STRATEGY_DESCRIPTION =
  'What this column does with that session when a task enters it. "create_or_resume" (the default for a main-session '
  + 'column) picks the conversation back up; "always_spawn_new" (the default once sessionTarget is "isolated") retires '
  + 'the previous one and starts fresh, so each entry is an independent pass. Pass it explicitly only to break that '
  + 'pairing, e.g. an isolated column that should accumulate one long side conversation.';
/**
 * The task-level automations switch, shared by create and update so the two
 * cannot describe it differently. The text says plainly that the switch restarts
 * nothing, and it says what a workflow task uses instead: agents reached for it
 * to hold workflow tasks nobody asked to hold, which stopped a running workflow.
 */
const AUTOMATIONS_DISABLED_DESCRIPTION =
  'Pause (true) or resume (false) column automations for this task. While paused, no On task enter, On agent '
  + 'turn end or On task exit automation runs for it in any column, moving it types no column message, and Kangentic '
  + 'approves none of its plans (the user approves them), so the board stops advancing it; manual moves, the '
  + 'column\'s agent settings and Run again still work. A task in a running or paused workflow cannot be paused: to '
  + 'review its plan set planApproval to manual, to wait on something outside end a turn on the "Needs owner:" line, '
  + 'and to stop work pause the workflow. Setting it never restarts the session; resuming replays nothing that was '
  + 'skipped. Adding the task to a workflow resumes automations. Moving it out of Done keeps them paused. Board tasks only.';

/**
 * Where a default-project create lands, as far as the routing check cares:
 * To Do, where kangentic_move_task_to_project fixes a wrong guess in one call;
 * another board column, which may have started an agent, so that move
 * needs the user's yes; or the backlog, whose items no tool moves across projects.
 */
type RoutingDestination =
  | { kind: 'todo' }
  | { kind: 'column'; columnName: string }
  | { kind: 'backlog' };

/**
 * Classify the create's destination. An unresolvable column counts as To Do:
 * the handler refuses it with its own error, so the check has nothing to add.
 */
function routingDestination(context: CommandContext, columnName: string | undefined, boardId: string): RoutingDestination {
  if (!columnName) return { kind: 'todo' };
  try {
    const resolution = resolveColumn(context.getProjectDb(), columnName, boardId);
    if ('error' in resolution || resolution.swimlane.role === 'todo') return { kind: 'todo' };
    return { kind: 'column', columnName: resolution.swimlane.name };
  } catch { // report-ok: the create handler resolves the same column and reports its own failure; a miss here only softens a refusal to a notice
    return { kind: 'todo' };
  }
}

/** Strong mentions first, each in the order it was found. */
function orderMentions(mentions: readonly ProjectMention[]): ProjectMention[] {
  return [...mentions.filter((mention) => mention.strength === 'strong'), ...mentions.filter((mention) => mention.strength === 'weak')];
}

/** "the title names "X", the description mentions "Y"" for one or more mentions. */
function describeMentions(mentions: readonly ProjectMention[]): string {
  const parts = mentions.map((mention) => {
    const name = `"${sanitizeProjectName(mention.name)}"`;
    if (mention.where === 'title') return `the title names ${name}`;
    if (mention.where === 'phrase') return `the description targets ${name}`;
    return `the description mentions ${name}`;
  });
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * A project name as a quoted argument the caller can paste back: the full name
 * as registered, escaped, never truncated. `sanitizeProjectName` shortens a long
 * name for display, which would leave a selector that resolves to nothing.
 */
function selectorArgument(registeredName: string): string {
  return JSON.stringify(registeredName);
}

/**
 * The create_task routing-check refusal: a strong mention of another project
 * on a create headed for the backlog or a column other than To Do, where a
 * wrong guess cannot be fixed with one cheap move. Names a concrete re-run for
 * each option. Display names are sanitized for safe single-line display.
 */
function buildRoutingRefusal(
  activeName: string,
  mentions: readonly ProjectMention[],
  destination: Exclude<RoutingDestination, { kind: 'todo' }>,
): string {
  const safeActive = sanitizeProjectName(activeName);
  const ordered = orderMentions(mentions);
  let placement: string;
  let reason: string;
  switch (destination.kind) {
    case 'backlog':
      placement = 'in the backlog';
      reason = 'a backlog item cannot be moved to another project afterwards';
      break;
    case 'column':
      placement = `in the "${sanitizeProjectName(destination.columnName)}" column`;
      reason = 'the column may start an agent, and moving a started task to another project needs the user\'s yes';
      break;
  }
  return `Routing check: this task was about to be created ${placement} of the active project "${safeActive}", but ${describeMentions(ordered)}. No task was created, because ${reason}. Re-run kangentic_create_task with project: ${selectorArgument(ordered[0].registeredName)} to file it there, or with project: ${selectorArgument(activeName)} to confirm the active project.`;
}

/**
 * The line appended to a default-project create whose text names another
 * project. The task WAS created; the line says which project the text named
 * and gives the one call that relocates it, so a wrong guess costs one small
 * call rather than a resend of the whole create.
 */
function buildRoutingNotice(activeName: string, mentions: readonly ProjectMention[], destination: RoutingDestination): string {
  const safeActive = sanitizeProjectName(activeName);
  const ordered = orderMentions(mentions);
  const target = selectorArgument(ordered[0].registeredName);
  const tag = ordered[0].strength === 'strong' ? '[Routing check]' : '[Routing note]';
  const targetPhrase = ordered.length === 1 ? `"${sanitizeProjectName(ordered[0].name)}"` : 'one of them';
  let fix: string;
  switch (destination.kind) {
    case 'backlog':
      fix = `delete this item with kangentic_delete_backlog_item and create it again with project: ${target}`;
      break;
    case 'column':
    case 'todo':
      fix = `call kangentic_move_task_to_project with the task id shown above and targetProject: ${target}`;
      break;
  }
  return `${tag} Created in the active project "${safeActive}", but ${describeMentions(ordered)}. If ${targetPhrase} was the target, ${fix}. If "${safeActive}" was right, ignore this line.`;
}

/**
 * The `[a, b]` label suffix shared by every listing row - board rows in
 * list_tasks and search_tasks, and backlog rows in search_tasks - so the three
 * surfaces cannot drift into different shapes. Empty for an unlabelled item.
 */
function formatLabelSuffix(labels: readonly string[]): string {
  return labels.length > 0 ? ` [${labels.join(', ')}]` : '';
}

/** Case-insensitive test for the backlog pseudo-column, which never spawns. */
function isBacklogColumn(columnName: string | null | undefined): boolean {
  return (columnName ?? '').trim().toLowerCase() === 'backlog';
}

/**
 * Build the advisory line appended to a create/update whose raw arguments
 * carried no `labels` alongside a large description. Not an error: the write
 * succeeded and only the labels are missing, so this is a next step rather
 * than a refusal. `followUp` is the concrete next call, supplied by each tool
 * since only they know how to name the task without a lookup. `toolName`
 * picks the closing hint, because `labels: []` means different things: on a
 * create it only says "none", but on an update it REPLACES the list, so
 * pointing an agent that meant to keep the task's labels at [] would wipe them.
 */
function buildLabelsAbsentNotice(
  descriptionLength: number,
  toolName: InspectedToolName,
  followUp: string,
): string {
  const noLabelsHint = toolName === 'kangentic_create_task'
    ? 'If the task should have no labels, pass labels: [] on a call like this one and this line will not appear.'
    : 'To keep the task\'s labels, resend them with the description; labels: [] sets none. Either way this line will not appear.';
  return `[Labels not received] This call arrived with no 'labels' argument alongside a ${descriptionLength}-char `
    + 'description - the known large-payload drop upstream of Kangentic, in the MCP client\'s tool-call emission. '
    + `The write itself succeeded. If you meant to label this task, ${followUp} now. `
    + noLabelsHint;
}

/** A listed task's column, with its board in front when the listing covers several. */
function columnOnBoard(task: { column: string; board?: string }): string {
  return task.board === undefined ? task.column : `${task.board} > ${task.column}`;
}

/**
 * Append the labels-absent advisory when THIS request's raw arguments tripped
 * the large-description signature for `toolName`. A no-op otherwise, so a
 * caller who sent `labels`, `[]` included, never sees a line.
 */
function withLabelsAbsentNotice(
  result: McpToolResult,
  toolName: InspectedToolName,
  notices: ToolArgumentNotices | undefined,
  followUp: string,
): McpToolResult {
  const descriptionLength = notices?.labelsAbsentWithLargeDescription[toolName];
  if (descriptionLength === undefined) return result;
  return appendNoticeLine(result, buildLabelsAbsentNotice(descriptionLength, toolName, followUp));
}

/**
 * Resolve the `agent_override` on the column a create is destined for, the
 * second rung of the spawn ladder. Best-effort: an unresolvable column just
 * drops that rung, because the handler will produce its own error for it.
 */
function laneAgentOverrideForColumn(context: CommandContext, columnName: string | null, boardId: string): string | null {
  try {
    const resolution = resolveColumn(context.getProjectDb(), columnName, boardId);
    return 'error' in resolution ? null : resolution.swimlane.agent_override;
  } catch {
    return null;
  }
}

/**
 * The two ladder rungs an EXISTING task supplies: its own `agent_override`
 * (rung 1) and the one on the column it currently sits in (rung 2). Both
 * matter - `lockAdvancedOverridesOnFirstSpawn` writes the pins onto the task at
 * first spawn, so a task that has ever run usually carries its own agent, and
 * reading only the column would validate a model against the wrong agent.
 */
function agentLadderRungsForTask(
  context: CommandContext,
  taskId: string,
): { taskAgentOverride: string | null; laneAgentOverride: string | null } {
  try {
    const db = context.getProjectDb();
    const task = resolveTask(new TaskRepository(db), taskId);
    if (!task) return { taskAgentOverride: null, laneAgentOverride: null };
    return {
      taskAgentOverride: task.agent_override ?? null,
      laneAgentOverride: new SwimlaneRepository(db).getById(task.swimlane_id)?.agent_override ?? null,
    };
  } catch {
    return { taskAgentOverride: null, laneAgentOverride: null };
  }
}

/**
 * Register the board/task/column management tools on an McpServer.
 * These are the mutation-heavy tools - creating, moving, updating tasks
 * and columns - plus read-side helpers that are specifically about the
 * board (list_columns, find_task, etc.).
 *
 * Every tool accepts an optional `project` argument (except
 * `kangentic_get_current_task`, which is inherently scoped to the
 * running agent's CWD/branch and therefore to its own project). When
 * `project` is set, the tool resolves to a different project's board
 * before executing and annotates the response with the target
 * project's name so the caller can confirm where the action landed.
 *
 * create_task is rate-limited via `taskCounter` to cap runaway agents.
 */
export function registerTaskTools(
  server: McpServer,
  resolver: RequestResolver,
  taskCounter: TaskCounter,
  toolArgumentNotices?: ToolArgumentNotices,
  // The task whose agent is calling, resolved from the request's caller
  // segment; undefined for a caller with no task.
  callerTaskId?: string | null,
  // That caller segment itself: the calling agent's own session id.
  callerSessionId?: string | null,
): void {
  // --- kangentic_create_task ---
  server.registerTool(
    'kangentic_create_task',
    {
      description: 'Create a task on the Kangentic board or in the backlog. The only task-creation tool: use it for "create a task", "add a todo", "add to backlog" and the like. ATTACHMENTS RULE: when the prompt references local files by absolute path (handoffs, mockups, screenshots, specs, transcripts), pass them in `attachments` on this same call. Default to attaching; skip only files the user said are for context only. With no `column` the task lands in the active board\'s To Do, never the backlog; `column: "Backlog"` (case-insensitive) makes a backlog item, and any other column name lands it in that column. With worktrees on (the project default) a board task gets its own worktree and branch; with `useWorktree: false` the agent works in the project directory on the branch already checked out. When the prompt names a different Kangentic project, however it is phrased ("in X", "the X board", "X\'s backlog"), pass it as `project`. With `project` omitted, a create whose text names another project still lands here and the response gives the kangentic_move_task_to_project call that relocates it; a source mention ("ported from X") can be ignored. A create into the Backlog or a column other than To Do is refused instead when the title names an identifier-like project ("orbit-api") or a targeting phrase ("add it to X") names one, since such a task cannot be moved to another project afterwards. LABELS WITH A LONG DESCRIPTION: with a description of roughly 1KB or more, labels can be dropped before they reach the server, so create without them and set them in a labels-only kangentic_update_task call right after. Pass `labels: []` when the task should have none, so the server adds no note.',
      inputSchema: z.object({
        title: z.string().max(200).describe('Task title (max 200 characters)'),
        description: z.string().max(TASK_DESCRIPTION_MAX_LENGTH, { error: descriptionOverLimit }).optional().describe(`Task description. Supports markdown. At most ${TASK_DESCRIPTION_MAX_LENGTH} characters: it rides the agent's command line. Attach longer material as a file.`),
        column: z.string().optional().describe('Target column name. Defaults to the To Do column on the active board. Use kangentic_list_columns to see board columns. The done-role column is not a valid target here (creating a task there would archive it off the board immediately); create it on the board and move it with kangentic_move_task. Pass "Backlog" (case-insensitive) to create a backlog item instead of a board task. Only route to the backlog when the user explicitly asks for the backlog.'),
        priority: PRIORITY_SCHEMA.optional().describe(`Priority (default 0). ${PRIORITY_GUIDE} Applies to both board tasks and backlog items.`),
        labels: z.array(LABEL_ENTRY_SCHEMA).optional().describe(`Labels for categorization. Applies to both board tasks and backlog items. ${LABEL_ENTRY_GUIDE}`),
        branchName: z.string().optional().describe('Custom git branch name for the task (e.g. "bugfix/login-screen"). If omitted, a branch name is auto-generated from the title. Recorded on the task and checked out when its worktree is created; with `useWorktree: false` nothing is checked out, but the conflict check below still applies, since the task can gain a worktree later. Board tasks only - ignored for backlog. Git allows a branch in only one working tree at a time, so if this branch is already checked out anywhere (including the user\'s main checkout) the call is REJECTED and no task is created - the response names the path holding it.'),
        baseBranch: z.string().optional().describe('What to create the task branch from: a branch (e.g. "develop", "main"), a tag (e.g. "v2.4.0") or a commit SHA. A tag or commit needs a worktree or a branchName. Defaults to the project setting. Board tasks only - ignored for backlog.'),
        useWorktree: z.boolean().optional().describe('Whether to use a git worktree for isolation. Omit to get one whenever the project allows worktrees. Set true and the task gets its own worktree checked out on its own branch. Set false and nothing is checked out at all: no worktree is created, the user\'s working tree is untouched, and the agent runs in the project directory on whatever branch the repo currently has out. Ignored while the project has worktrees turned off in its Git settings. Board tasks only - ignored for backlog.'),
        attachments: z.array(z.object({
          filePath: z.string().describe('Absolute path to the file to attach'),
          filename: z.string().optional().describe('Override display filename'),
        })).optional().describe('File attachments. Always include here any local files the user referenced in the prompt by absolute path - reading a file for context does not replace attaching it. Each entry needs `filePath` (absolute) and may override the display `filename`. Skip only when the user explicitly said the file is "for context only, don\'t attach."'),
        agentOverride: z.string().optional().describe('Pin a specific agent for this task\'s entire lifetime (e.g. "claude", "codex"). Locks against column moves, same as the New Task dialog\'s Advanced section. Rejected at once if it is not a registered agent, with the valid names listed. Omit to resolve through the normal chain: column override -> project default -> app default.'),
        modelOverride: z.string().max(200).optional().describe('Model to spawn this task with (e.g. "opus", "claude-opus-4-8", or the friendly "Opus 4.8"). A friendly versioned name is converted to the CLI id, then checked against the models the resolved agent actually offers; an unknown one is rejected here with the valid list, rather than failing later at spawn. When that agent enumerates no models, the value is accepted as given and its CLI remains the final validator. Omit to resolve through the normal chain: column override -> project default -> agent default.'),
        effortOverride: z.string().max(50).optional().describe('Effort/reasoning level to spawn this task with (e.g. "xhigh", "high"). Valid values are agent-specific and are checked here against the resolved agent, so an unknown one is rejected with the valid list instead of failing later at spawn. An agent with no effort levels (several have none) accepts any value. Omit to resolve through the normal chain: column override -> project default -> agent default.'),
        permissionMode: PERMISSION_MODE_SCHEMA.optional().describe('Permission mode to spawn this task with. Omit to resolve through the normal chain: column override -> project default -> app default.'),
        autoCommand: z.string().max(4000).optional().describe('Slash command to run once the agent spawns for this task (e.g. "/code-review", "/release"). Overrides the destination column\'s auto_command for this task only. Not surfaced in the UI - MCP-only.'),
        profile: z.string().optional().describe('Board Profile this task rides (name or id) - an alternate set of per-column agent/model/effort settings, applied as the task moves. Mutually exclusive with the four *Override fields above: a profile changes per column, those pin one value for the task\'s whole life, so passing both is rejected. Omit for "Default" (every column uses its own settings). Use kangentic_list_board_profiles to see the board\'s profiles.'),
        runMode: RUN_MODE_SCHEMA.optional().describe('How this task gets its agent settings. "column_settings" (the default) follows each column the task moves through. "agent_override" pins agent/model/effort/permission for the task\'s whole life; any field you leave unset is resolved dynamically until the task first spawns, which then locks all four. Pass "agent_override" on its own to pin whatever the task would resolve to today. Passing any of the four *Override fields implies "agent_override", so you only need this to choose override mode without pinning anything - and pairing a pin with "column_settings" is rejected as a contradiction. Mutually exclusive with `profile`.'),
        prUrl: z.string().url().optional().describe('Pull request URL this task is about (e.g. https://github.com/owner/repo/pull/123). Set this when filing a review task for an existing PR - it is what links the task to that PR. Writing the URL into `description` instead does NOT link it. Board tasks only - ignored for backlog.'),
        prNumber: z.number().int().positive().optional().describe('Pull request number this task is about. Pass alongside `prUrl`. Board tasks only - ignored for backlog.'),
        artifacts: z.array(ARTIFACT_ENTRY_SCHEMA).max(MAX_TASK_ARTIFACTS).optional().describe(`Links the task starts with as artifacts. ${ARTIFACT_GUIDE} Board tasks only - ignored for backlog.`),
        automationsDisabled: z.boolean().optional().describe(AUTOMATIONS_DISABLED_DESCRIPTION),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ title, description, column, priority, labels, branchName, baseBranch, useWorktree, attachments, agentOverride, modelOverride, effortOverride, permissionMode, autoCommand, profile, runMode, prUrl, prNumber, artifacts, automationsDisabled, board, project }) => withProject(resolver, project, async (ctx, resolved) => {
      // Rejected rather than silently resolved: the repository enforces
      // exclusivity by clearing whichever side the write did not set, so
      // accepting both would quietly discard half of what the caller asked for.
      // `runMode: 'agent_override'` is the same claim as a pin - it is the one
      // way to select override mode without setting one - so it is rejected
      // beside them. `runMode: 'column_settings'` agrees with a profile and is
      // allowed through.
      if (profile !== undefined && (agentOverride !== undefined || modelOverride !== undefined || effortOverride !== undefined || permissionMode !== undefined || runMode === 'agent_override')) {
        return Promise.resolve({
          content: [{ type: 'text' as const, text: 'Pass either `profile` (per-column settings as the task moves) or the agentOverride/modelOverride/effortOverride/permissionMode pins, or runMode: "agent_override" (one set for the task\'s whole life), not both. No task was created.' }],
          isError: true,
        });
      }
      // The mirror image, and rejected for the same reason: setting a pin IS
      // asking for override mode, so pairing it with 'column_settings' is a
      // contradiction the repository would resolve silently in the pin's
      // favour, discarding the mode the caller actually named.
      if (runMode === 'column_settings' && (agentOverride !== undefined || modelOverride !== undefined || effortOverride !== undefined || permissionMode !== undefined)) {
        return Promise.resolve({
          content: [{ type: 'text' as const, text: 'Pass either the agentOverride/modelOverride/effortOverride/permissionMode pins (which already imply runMode: "agent_override") or runMode: "column_settings" (follow each column, pinning nothing), not both. No task was created.' }],
          isError: true,
        });
      }
      // Which board, before anything is checked against a column or reserved.
      // The handler asks again, for a caller that skips this layer.
      const onBoard = isBacklogColumn(column) ? null : requireBoard(ctx.getProjectDb(), ctx, board, 'No task was created.');
      if (onBoard && 'error' in onBoard) {
        return { content: [{ type: 'text' as const, text: onBoard.error }], isError: true };
      }
      // Routing check: when the caller defaulted to the active project (no
      // explicit selector) but the task text names a DIFFERENT registered
      // project, the task is created and the response says so, with the one
      // call that relocates it. A refusal would cost the caller a resend of
      // the whole create, often a long description, for what is usually a
      // source reference. It refuses only a STRONG mention (title, or a
      // targeting phrase) headed for the backlog or a column other than To
      // Do, where no cheap move undoes a wrong guess. That refusal runs
      // BEFORE tryReserve so it doesn't burn a quota slot. Only fires on the
      // default path; an explicit `project` selector is a deliberate choice
      // we honor. The raw `project` check is load-bearing, not redundant
      // with resolved.isDefault: resolveProject also returns isDefault=true
      // for an explicit selector that names the active project
      // (makeResolved short-circuits to the default context), so without
      // this clause an explicit self-targeting create would be flagged.
      let routingMentions: ProjectMention[] = [];
      let destination: RoutingDestination = { kind: 'todo' };
      if (resolved.isDefault && (project === undefined || project.trim() === '')) {
        routingMentions = detectCrossProjectMention(resolver, title, description ?? '');
        if (routingMentions.length > 0) {
          destination = onBoard ? routingDestination(ctx, column, onBoard.board.id) : { kind: 'backlog' };
          const hasStrongMention = routingMentions.some((mention) => mention.strength === 'strong');
          if (hasStrongMention && destination.kind !== 'todo') {
            return Promise.resolve({
              content: [{ type: 'text' as const, text: buildRoutingRefusal(resolved.projectName, routingMentions, destination) }],
              isError: true,
            });
          }
        }
      }
      // Validate the agent/model/effort pins against the live agent capability
      // surface BEFORE reserving quota, for the same reason as the routing
      // refusal above: a rejected call must not burn a slot. Skipped for the backlog,
      // whose items never spawn and carry no pins.
      // A friendly versioned name ("Opus 4.8") has a space, so it can never be a
      // raw id: it converts here, where the check below can validate it. A single
      // word ("Opus", a gateway's own "Workhorse") is stored as written, because
      // this tool does not know the task's agent; the Claude adapter converts it
      // at spawn only when Claude's picker listed it.
      const normalizedModel = modelOverride ? resolveSpacedModelName(modelOverride) : null;
      const normalizedEffort = effortOverride ? resolveEffortSelector(effortOverride) : null;
      // Gated on something actually being pinned, so an ordinary create - the
      // overwhelming majority - touches neither config nor the column lookup.
      if ((agentOverride || normalizedModel || normalizedEffort) && onBoard) {
        const agentConfig = resolver.getAgentValidationConfig();
        const rejection = await validateSpawnOverrides({
          agentOverride,
          modelOverride: normalizedModel,
          effortOverride: normalizedEffort,
          laneAgentOverride: laneAgentOverrideForColumn(ctx, column ?? null, onBoard.board.id),
          projectDefaultAgent: resolver.getProjectDefaultAgent(resolved.projectId),
          cliPathOverrides: agentConfig.cliPathOverrides,
          discoveredModelsByAgent: agentConfig.discoveredModelsByAgent,
        });
        if (rejection) {
          return { content: [{ type: 'text' as const, text: `${rejection} No task was created.` }], isError: true };
        }
      }
      // Atomic reserve AFTER project resolution so typoed project
      // selectors (which fail in resolveProject above) don't burn
      // quota slots meant to cap actual task creations.
      // No await between the check and the increment, so this can't race.
      if (!taskCounter.tryReserve()) {
        return Promise.resolve({
          content: [{ type: 'text' as const, text: `Task-creation limit reached: this Kangentic MCP server already created its maximum of ${taskCounter.limit()} tasks since the app launched (a runaway-loop safeguard). Restart Kangentic to reset.` }],
          isError: true,
        });
      }
      const result = await callHandler('create_task', {
        title,
        description: description ?? '',
        column: column ?? null,
        board,
        priority: priority ?? null,
        labels: labels ?? null,
        branchName: branchName ?? null,
        baseBranch: baseBranch ?? null,
        useWorktree: useWorktree ?? null,
        attachments: attachments ?? null,
        agentOverride: agentOverride ?? null,
        modelOverride: normalizedModel,
        effortOverride: normalizedEffort,
        permissionMode: permissionMode ?? null,
        autoCommand: autoCommand ?? null,
        profile: profile ?? null,
        runMode: runMode ?? null,
        prUrl: prUrl ?? null,
        prNumber: prNumber ?? null,
        artifacts: artifacts ?? null,
        automationsDisabled: automationsDisabled ?? null,
      }, ctx, 'Failed to create task');
      // The create message ends with the new row's id - `(#N, id: <uuid>)` for a
      // board task, `(priority: <p>, id: <uuid>)` for a backlog item - and the
      // notice is appended directly under it, so pointing at that line is enough
      // for the follow-up to be constructible with no extra lookup. The two
      // surfaces need DIFFERENT follow-up tools: kangentic_update_task resolves
      // only against the tasks table, so handing it a backlog id answers
      // `Task "<uuid>" not found` and the advisory would send the agent in a
      // circle.
      const labelled = withLabelsAbsentNotice(
        result,
        'kangentic_create_task',
        toolArgumentNotices,
        isBacklogColumn(column)
          ? 'send a labels-only kangentic_update_backlog_item for the backlog id shown above'
          : 'send a labels-only kangentic_update_task for the task id shown above',
      );
      // appendNoticeLine leaves an isError result alone, so a create that
      // failed never carries a routing line about a task that does not exist.
      return routingMentions.length > 0
        ? appendNoticeLine(labelled, buildRoutingNotice(resolved.projectName, routingMentions, destination))
        : labelled;
    }, { alwaysAnnotate: true }),
  );

  // --- kangentic_list_columns ---
  server.registerTool(
    'kangentic_list_columns',
    {
      description: 'List every column (swimlane) on the Kangentic board, in board order, with names, roles, and task counts. The `(done)` column is included and is where finished work goes - it reports a completed count rather than a live task count, because moving a task there archives it off the board. Never treat the last column in this list as the finish line; read the roles. A column marked `[isolated session]` runs tasks on its own conversation rather than the task\'s main one. A plan-mode column is marked with its plan approval: `[plan approval: Manual]` stops each plan for a person in the task\'s terminal, and `[plan approval: Automatic]` approves it and moves on, where the task\'s agent can approve plans. A column whose own automations make it a person\'s gate has the line "Only a person moves a card out of it." below: a workflow card always waits for the user there. A column with a description shows it on a `Purpose:` line below: what the column does and which work needs it, so a workflow task\'s route can skip a column its work does not need. Pass `project` to list columns from a different project.',
      inputSchema: z.object({
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ board, project }) => withProject(resolver, project, async (ctx) => {
      const response = await runHandler('list_columns', { board }, ctx);
      if (!response.success) {
        return { content: [{ type: 'text' as const, text: `Failed to list columns: ${response.error}` }], isError: true };
      }
      const columns = response.data as Array<{ name: string; board?: string; role: string | null; taskCount: number; completedCount?: number; sessionTarget?: 'isolated'; description?: string; planApproval?: PlanApproval; personGate?: true }>;
      const lines = columns.map((column, index) => {
        // Two boards can use the same column names, so each board's go under its name.
        const heading = column.board !== undefined && column.board !== columns[index - 1]?.board ? `Board "${column.board}":\n` : '';
        const roleTag = column.role ? ` (${column.role})` : '';
        // The done column breaks the "N task(s)" shape deliberately: its live
        // count is structurally zero, so printing it reads as an empty column.
        const count = column.completedCount !== undefined
          ? `${column.completedCount} completed`
          : `${column.taskCount} task(s)`;
        // Only isolated columns are marked. A main-session column is the norm
        // and tagging every one of them would bury the distinction.
        const isolationTag = column.sessionTarget === 'isolated' ? ' [isolated session]' : '';
        // Only plan-mode columns carry it. The column's setting, not a promise:
        // a task whose agent cannot approve plans still waits in an Automatic one.
        const planTag = column.planApproval === undefined ? '' : PLAN_APPROVAL_TAGS[column.planApproval];
        // The column's purpose, on the line below so the counts stay scannable.
        const purpose = column.description ? `\n  Purpose: ${column.description}` : '';
        // Its own rows make it a person's gate: a workflow card always waits there.
        const gate = column.personGate ? `\n  ${PERSON_GATE_LINE}` : '';
        return `${heading}- ${column.name}${roleTag}: ${count}${isolationTag}${planTag}${gate}${purpose}`;
      });
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }),
  );

  // --- kangentic_list_tasks ---
  server.registerTool(
    'kangentic_list_tasks',
    {
      description: 'List tasks on the Kangentic board, in board order (top to bottom within each column). Optionally filter by column name. Each task reports `position`, its zero-based ordinal slot within its own column - the same slot kangentic_move_task and kangentic_reorder_tasks accept, so a listing can be read and handed straight back. Pass `project` to list tasks from a different project.',
      inputSchema: z.object({
        column: z.string().optional().describe('Filter by column name. If omitted, returns all tasks.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ column, board, project }) => withProject(resolver, project, async (ctx) => {
      const response = await runHandler('list_tasks', { column: column ?? null, board }, ctx);
      if (!response.success) {
        return { content: [{ type: 'text' as const, text: `Failed to list tasks: ${response.error}` }], isError: true };
      }
      const tasks = response.data as ListedTask[];
      if (tasks.length === 0) {
        const filterNote = column ? ` in "${column}"` : '';
        return { content: [{ type: 'text' as const, text: `No tasks found${filterNote}.` }] };
      }
      const lines = tasks.map((task) => {
        const descriptionPreview = task.description
          ? ` - ${task.description.slice(0, 100)}${task.description.length > 100 ? '...' : ''}`
          : '';
        const labelString = formatLabelSuffix(task.labels);
        return `- [${columnWithAgentState(columnOnBoard(task), task.agentState)}] ${task.title}${labelString}${descriptionPreview} (#${task.displayId}, id: ${task.id}, position: ${task.position})`;
      });
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    }),
  );

  // --- kangentic_search_tasks ---
  server.registerTool(
    'kangentic_search_tasks',
    {
      description: 'Search by keyword across BOTH the board (active + completed/archived tasks) AND the backlog. This is the default tool to reach for when you want to find a task by title, description, or backlog label - it covers items regardless of whether they have been promoted from backlog to board. Use `scope` to narrow to one surface, and `status` to narrow board hits to active or completed. Pass `project` to search a different project.',
      inputSchema: z.object({
        query: z.string().describe('Search keyword or phrase to match against task titles and descriptions (case-insensitive). Backlog hits also match on labels. A "#<number>" query (e.g. "#42") is a ticket lookup instead of a text search: it matches board tasks whose display ID prefix-matches the number ("#4" matches #4, #40, #400) and returns no backlog hits, since backlog items have no display ID. A bare number with no "#" stays a text search; for an exact single-task lookup by number, kangentic_find_task with displayId is more direct.'),
        scope: z.enum(['board', 'backlog', 'both']).optional().describe('Which surface to search. "both" (default) covers board tasks and backlog items in one call. "board" restricts to the kanban board. "backlog" restricts to backlog items - note that pairing "backlog" with a "#<number>" ticket query always returns empty, since backlog items have no display ID; drop the "#" to text-search the backlog.'),
        status: z.enum(['active', 'completed', 'all']).optional().describe('Filter board hits by status. "active" = on the board, "completed" = in Done/archived. Ignored for backlog hits. Defaults to "all".'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ query, scope, status, board, project }) => withProject(resolver, project, async (ctx) => {
      const effectiveScope: SearchScope = scope ?? 'both';
      const response = await runHandler('search_tasks', {
        query,
        status: status ?? 'all',
        scope: effectiveScope,
        board,
      }, ctx);
      if (!response.success) {
        return { content: [{ type: 'text' as const, text: `Failed to search tasks: ${response.error}` }], isError: true };
      }
      const results = response.data as {
        tasks: BoardHit[];
        backlog: BacklogHit[];
        totalActive: number;
        totalCompleted: number;
        totalBacklog: number;
        scope: SearchScope;
      };

      const totalHits = results.tasks.length + results.backlog.length;
      if (totalHits === 0) {
        return { content: [{ type: 'text' as const, text: `No tasks matching "${query}" found (scope: ${results.scope}).` }] };
      }

      const sections: string[] = [];

      if (effectiveScope === 'both') {
        sections.push(`Found ${totalHits} item(s) matching "${query}" (${results.totalActive} active, ${results.totalCompleted} completed, ${results.totalBacklog} backlog):`);
      } else if (effectiveScope === 'board') {
        sections.push(`Found ${results.tasks.length} board task(s) matching "${query}" (${results.totalActive} active, ${results.totalCompleted} completed):`);
      } else {
        sections.push(`Found ${results.totalBacklog} backlog item(s) matching "${query}":`);
      }

      if (results.tasks.length > 0) {
        if (effectiveScope === 'both') sections.push(`\nBoard (${results.tasks.length}):`);
        const taskLines = results.tasks.map((task) => {
          const descriptionPreview = task.description
            ? ` - ${task.description.slice(0, 100)}${task.description.length > 100 ? '...' : ''}`
            : '';
          const statusTag = task.status === 'completed'
            ? (task.board === undefined ? ' [completed]' : ` [${task.board}, completed]`)
            : ` [${columnOnBoard(task)}]`;
          const labelString = formatLabelSuffix(task.labels);
          return `- ${task.title}${statusTag}${labelString}${descriptionPreview} (#${task.displayId}, id: ${task.id})`;
        });
        sections.push(taskLines.join('\n'));
      }

      if (results.backlog.length > 0) {
        if (effectiveScope === 'both') sections.push(`\nBacklog (${results.backlog.length}):`);
        const backlogLines = results.backlog.map((item) => {
          const labelString = formatLabelSuffix(item.labels);
          const descriptionPreview = item.description
            ? ` - ${item.description.slice(0, 100)}${item.description.length > 100 ? '...' : ''}`
            : '';
          return `- ${item.title} (${item.priorityLabel})${labelString}${descriptionPreview} (id: ${item.id})`;
        });
        sections.push(backlogLines.join('\n'));
      }

      return { content: [{ type: 'text' as const, text: sections.join('\n') }] };
    }),
  );

  // --- kangentic_get_task_stats ---
  server.registerTool(
    'kangentic_get_task_stats',
    {
      description: 'Get session metrics and statistics for tasks. Returns token usage, cost, duration, tool calls, and lines changed. For a specific taskId it also breaks the task down by subagent type (which Task-tool subagent burned what on a fan-out task such as a code review), whose cost is already inside the reported total. Can query a specific task or get a summary across all completed tasks, optionally filtered by keyword. Pass `project` to query a different project.',
      inputSchema: z.object({
        taskId: z.string().optional().describe('Task ID (numeric display ID like "42" or full UUID). If omitted, returns aggregate stats across completed tasks.'),
        query: z.string().optional().describe('Filter completed tasks by keyword in title/description before aggregating stats.'),
        sortBy: z.enum(['tokens', 'cost', 'duration', 'toolCalls', 'linesChanged']).optional().describe('Sort results by this metric (descending). Defaults to "tokens". Only applies when querying multiple tasks.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taskId, query, sortBy, project }) => withProject(resolver, project, (ctx) => callHandler('get_task_stats', {
      taskId: taskId ?? null,
      query: query ?? null,
      sortBy: sortBy ?? 'tokens',
    }, ctx, 'Failed to get task stats')),
  );

  // --- kangentic_find_task ---
  server.registerTool(
    'kangentic_find_task',
    {
      description: 'Find a task or backlog item by display ID (e.g. 24, the "#24" shown in the UI), UUID, branch name, title keyword, or PR number. Returns full board-task details (branch_name, worktree, PR info, column) and/or matching backlog items; a finished task also carries its summary (what it set out to do and did), the default-branch commits linked to it, and the files its sessions changed, so "what did #412 ship?" is one call. The `id` (UUID) and `title` filters span both board and backlog; `displayId`, `branch`, and `prNumber` are board-only since backlog items don\'t carry those fields. Use displayId for the fastest exact lookup when the user references a task by its "#N" identifier. Pass `project` to look up a task in a different project.',
      inputSchema: z.object({
        displayId: z.number().int().positive().optional().describe('Numeric task display ID shown in the UI (e.g. 24 for "#24"). Board-only, exact match.'),
        id: z.string().optional().describe('Full UUID. Matches against board-task UUIDs and backlog-item UUIDs.'),
        branch: z.string().optional().describe('Git branch name to search for (matches the tasks.branch_name column, exact or partial, e.g. "feature/92294"). Board-only.'),
        title: z.string().optional().describe('Keyword to search in titles (case-insensitive). Matches board tasks and backlog items.'),
        prNumber: z.number().optional().describe('Pull request number to search for. Board-only.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ displayId, id, branch, title, prNumber, project }) => {
      if (displayId === undefined && !id && !branch && !title && prNumber === undefined) {
        return {
          content: [{ type: 'text' as const, text: 'Provide at least one search parameter: displayId, id, branch, title, or prNumber.' }],
          isError: true,
        };
      }
      return withProject(resolver, project, (ctx) => callHandler('find_task', {
        displayId: displayId ?? null,
        id: id ?? null,
        branch: branch ?? null,
        title: title ?? null,
        prNumber: prNumber ?? null,
      }, ctx, 'Failed to find task'));
    },
  );

  // --- kangentic_get_task_report ---
  server.registerTool(
    'kangentic_get_task_report',
    {
      description: 'A task\'s completed-view report as JSON: its route (time and stays per column), start and end, its agent time split into active and waiting on you (`activity`, null for a task with no recorded activity), every commit linked to it, and each changed file with status and lines added and removed. Lists are capped and carry their full counts. Pass `project` to read a task in a different project.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID).'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taskId, project }) => withProject(resolver, project, (ctx) => callHandler('get_task_report', { taskId }, ctx, 'Failed to get task report')),
  );

  // --- kangentic_get_current_task ---
  // Intentionally does NOT accept `project`. This tool resolves the task
  // that owns the agent's own CWD/branch, which is by definition in the
  // project the agent is running inside. Cross-project lookup makes no
  // sense here.
  server.registerTool(
    'kangentic_get_current_task',
    {
      description: 'Resolve the Kangentic task that corresponds to the current working directory and/or git branch. Use this at the start of work in a worktree to confirm which task you are operating on (e.g. before commits, PRs, or merge-back). Pass the agent\'s CWD and/or current branch name, or neither to get your own task. Matches against tasks.worktree_path (full path or .kangentic/worktrees/<folder> segment) and tasks.branch_name, then falls back to your own task. On a remote project the worktree is the host\'s path. Returns the same details as kangentic_find_task: the branch, worktree and PR, and what the Knowledge Graph knows about the task. It does not report dev-server ports - use kangentic_check_dev_ports for those, which probes each port besides. Nothing is reserved automatically - use kangentic_reserve_dev_ports when you are about to start a dev server and the project\'s configured port might already be taken by a sibling task running at the same time.',
      inputSchema: z.object({
        cwd: z.string().optional().describe('Absolute working directory path. The tool extracts the worktree folder name from .kangentic/worktrees/<folder> and matches against tasks.worktree_path.'),
        branch: z.string().optional().describe('Current git branch name. Exact (case-insensitive) match against tasks.branch_name.'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ cwd, branch }) => {
      // Both are optional: the handler answers for the caller's own task, and says so when there is none.
      const defaultContext = resolver.defaultContextResolved().context;
      return callHandler('get_current_task', { cwd: cwd ?? null, branch: branch ?? null }, { ...defaultContext, callerTaskId }, 'Failed to get current task');
    },
  );

  // --- kangentic_board_summary ---
  server.registerTool(
    'kangentic_board_summary',
    {
      description: 'Get a high-level summary of the Kangentic board: task counts per column, the board\'s label vocabulary with use counts and colors, the label palette, the project\'s priority scale, active sessions, completed task count, and aggregate cost/token usage across all sessions. Call this before labelling a task or setting its priority to see what labels the board already uses (counted across active, completed, and backlog items) instead of inventing a near-duplicate, and what each priority number means on this project. Pass `project` to summarize a different project.',
      inputSchema: z.object({
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ board, project }) => withProject(resolver, project, (ctx) => callHandler('board_summary', { board }, ctx, 'Failed to get board summary')),
  );

  // --- kangentic_get_column_detail ---
  server.registerTool(
    'kangentic_get_column_detail',
    {
      description: 'Get detailed configuration for a board column: automation settings (auto-spawn, auto-command, permission mode), plan exit target, role, and visual settings. Also returns `taskOrder`, the column\'s tasks top to bottom with their zero-based ordinal `position`, which makes this a complete read-before-write call for kangentic_reorder_tasks. Pass `project` to inspect a column in a different project.',
      inputSchema: z.object({
        column: z.string().describe('Column name (case-insensitive).'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ column, board, project }) => withProject(resolver, project, (ctx) => callHandler('get_column_detail', { column, board }, ctx, 'Failed to get column detail')),
  );

  // --- kangentic_update_task ---
  server.registerTool(
    'kangentic_update_task',
    {
      description: 'Update an existing task. Supports title, description (full replace, in-place find/replace edits, or append), PR info, agent assignment, priority, labels, base branch, worktree toggle, disabling or enabling its column automations, a workflow task\'s own plan approval, attaching files, and adding or removing artifacts (links to its designs, diagrams, documents and published pages). To move a task between columns, use kangentic_move_task instead. Setting model, effort, profile, or runMode on a task with a running session restarts that session onto the new settings unless it already runs at them, which ends its current turn (your own turn, if it is your task). A queued session is not restarted. Its waiting command is rebuilt, so it keeps its place in line and starts on the new settings. Setting automationsDisabled never restarts anything. Find the task ID first with kangentic_find_task. Pass `project` to update a task in a different project.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID).'),
        title: z.string().max(200).optional().describe('New task title (max 200 characters).'),
        description: z.string().optional().describe(`New task description (markdown). Replaces the entire description. At most ${TASK_DESCRIPTION_MAX_LENGTH} characters, unless the task is already longer and this does not grow it. For an incremental change to a long description, prefer descriptionEdits or appendDescription instead - they cost far fewer tokens and cannot silently drop untouched sections. Mutually exclusive with descriptionEdits and appendDescription.`),
        descriptionEdits: z.array(z.object({
          find: z.string().min(1).max(TASK_DESCRIPTION_MAX_LENGTH).describe('Exact text to find in the current description. Must appear exactly once.'),
          replace: z.string().max(TASK_DESCRIPTION_MAX_LENGTH).describe('Text to replace it with.'),
        })).min(1).max(100).describe('Ordered exact-string replacements applied to the current description, like the file Edit tool. Each edit\'s `find` must be present and unique in the text as it stands after the prior edits in the list; a missing or non-unique `find` fails the entire call and writes nothing. Mutually exclusive with `description`; may be combined with `appendDescription` (edits apply first, then the append).').optional(),
        appendDescription: z.string().max(TASK_DESCRIPTION_MAX_LENGTH).optional().describe('Text appended to the end of the current description, exactly as given (no separator is inserted). Mutually exclusive with `description`; may be combined with `descriptionEdits` (edits apply first, then this append).'),
        prUrl: z.string().url().optional().describe('Pull request URL (e.g. https://github.com/owner/repo/pull/123).'),
        prNumber: z.number().int().positive().optional().describe('Pull request number.'),
        agent: z.string().optional().describe('Agent name to assign (e.g. "claude", "codex"). Rejected if it is not a registered agent, with the valid names listed. Pass empty string to clear.'),
        priority: PRIORITY_SCHEMA.optional().describe(`Task priority. ${PRIORITY_GUIDE}`),
        labels: z.array(LABEL_ENTRY_SCHEMA).optional().describe(`Replace the task's label list. Pass [] to clear all labels. ${LABEL_ENTRY_GUIDE} If this same call also sets a long description (roughly 1KB or more), set labels in a separate labels-only update instead, or they may be dropped before reaching the server. With a long description, omitted labels draw a "Labels not received" note. To avoid it, resend the current labels to keep them, or pass [] to clear them.`),
        baseBranch: z.string().optional().describe('What the task\'s worktree branches from: a branch (e.g. "main"), a tag or a commit SHA.'),
        useWorktree: z.boolean().optional().describe('Whether the task uses an isolated git worktree. Set false and nothing is checked out: no worktree is created, the user\'s working tree is untouched, and the agent runs in the project directory on whatever branch the repo currently has out. True is ignored while the project has worktrees turned off in its Git settings.'),
        model: z.string().max(200).optional().describe('Model override for this task (e.g. "opus", "claude-opus-4-8", or the friendly "Opus 4.8"). A friendly versioned name is converted to the CLI id, then checked against the models the resolved agent offers; an unknown one is rejected here with the valid list. When that agent enumerates no models, the value is accepted as given. Pass empty string to clear.'),
        effort: z.string().max(50).optional().describe('Effort/reasoning level override for this task (e.g. "xhigh"). Valid values are agent-specific and checked here against the resolved agent; an agent with no effort levels accepts any value. Pass empty string to clear.'),
        permissionMode: z.union([PERMISSION_MODE_SCHEMA, z.literal('')]).optional().describe('Permission mode override for this task. Pass empty string to clear.'),
        profile: z.string().optional().describe('Board Profile this task rides (name or id) - an alternate set of per-column agent/model/effort settings, applied as the task moves. Pass empty string to clear it back to "Default". Mutually exclusive with the model/effort/agent/permissionMode pins: setting a profile clears them and setting any of them clears the profile. Use kangentic_list_board_profiles to see the board\'s profiles.'),
        runMode: RUN_MODE_SCHEMA.optional().describe('How this task gets its agent settings. "column_settings" follows each column the task moves through, and clears the model/effort/permissionMode pins. "agent_override" pins them for the task\'s whole life and clears the profile; fields left unset resolve dynamically until the task first spawns, which then locks all four. Setting any pin implies "agent_override", so you only need this to switch modes without pinning anything - and setting a pin alongside "column_settings" is rejected as a contradiction (pass the pin as an empty string to clear it instead). Omit to leave the task\'s current mode alone.'),
        attachments: z.array(z.object({
          filePath: z.string().describe('Absolute path to the file to attach'),
          filename: z.string().optional().describe('Override display filename'),
        })).optional().describe('File attachments to ADD to the task. This is additive - existing attachments are kept, not replaced. Each entry needs `filePath` (absolute) and may override the display `filename`. Use kangentic_remove_task_attachment to remove one.'),
        addArtifacts: z.array(ARTIFACT_ENTRY_SCHEMA).max(MAX_TASK_ARTIFACTS).optional().describe(`Links to ADD to the task's artifacts. Additive: the rest stay. A link the task already has is not added twice and keeps its name: a "name" sent with it only fills an empty one, and the result says what the link is already called. Use renameArtifacts to rename. ${ARTIFACT_GUIDE}`),
        removeArtifacts: z.array(z.string()).max(MAX_TASK_ARTIFACTS).optional().describe('Links to take off the task\'s artifacts, each as kangentic_get_current_task or kangentic_find_task prints it. Refused when a link is not on the task. A removed link is not detected back onto the task.'),
        renameArtifacts: z.array(z.object({
          url: z.string().describe('The link, as kangentic_get_current_task or kangentic_find_task prints it.'),
          name: z.string().max(200).nullable().describe('The new name, e.g. "Checkout flow". null or "" clears it, and the task shows the name in the link, or the link cut short.'),
        })).max(MAX_TASK_ARTIFACTS).optional().describe('New names for links already on the task. Refused when a link is not on the task. A name set here is kept when the page is published again.'),
        automationsDisabled: z.boolean().optional().describe(AUTOMATIONS_DISABLED_DESCRIPTION),
        planApproval: PLAN_APPROVAL_SCHEMA.nullable().optional().describe(TASK_PLAN_APPROVAL_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ taskId, title, description, descriptionEdits, appendDescription, prUrl, prNumber, agent, priority, labels, baseBranch, useWorktree, model, effort, permissionMode, profile, runMode, attachments, addArtifacts, removeArtifacts, renameArtifacts, automationsDisabled, planApproval, project }) => {
      if (
        title === undefined && description === undefined && descriptionEdits === undefined && appendDescription === undefined &&
        prUrl === undefined && prNumber === undefined &&
        agent === undefined && priority === undefined && labels === undefined && baseBranch === undefined &&
        useWorktree === undefined && model === undefined && effort === undefined && permissionMode === undefined &&
        profile === undefined && runMode === undefined && attachments === undefined && automationsDisabled === undefined &&
        planApproval === undefined && addArtifacts === undefined && removeArtifacts === undefined && renameArtifacts === undefined
      ) {
        return { content: [{ type: 'text' as const, text: 'Provide at least one field to update.' }], isError: true };
      }
      if (description !== undefined && (descriptionEdits !== undefined || appendDescription !== undefined)) {
        return { content: [{ type: 'text' as const, text: 'Pass either `description` (full replace) or `descriptionEdits`/`appendDescription` (in-place edits), not both.' }], isError: true };
      }
      // Same reasoning as create_task: the repository clears whichever side this
      // write did not set, so accepting both would discard half the request.
      // `runMode: 'agent_override'` counts as a pin here - it is the one way to
      // claim override mode without setting one.
      if (profile && (model || effort || permissionMode || runMode === 'agent_override')) {
        return { content: [{ type: 'text' as const, text: 'Pass either `profile` (per-column settings as the task moves) or the model/effort/permissionMode pins, or runMode: "agent_override" (one set for the task\'s whole life), not both.' }], isError: true };
      }
      // The mirror image, and rejected for the same reason: setting a pin IS
      // asking for override mode, so pairing it with 'column_settings' is a
      // contradiction the repository would resolve silently in the pin's
      // favour. Truthiness, not `!== undefined`, so the empty-string CLEAR
      // sentinel still pairs legally with 'column_settings' - clearing a pin
      // and following the columns agree.
      if (runMode === 'column_settings' && (model || effort || permissionMode)) {
        return { content: [{ type: 'text' as const, text: 'Pass either the model/effort/permissionMode pins (which already imply runMode: "agent_override") or runMode: "column_settings" (follow each column, clearing the pins), not both.' }], isError: true };
      }
      return withProject(resolver, project, async (ctx, resolved) => {
        // Only the pins present on THIS call are validated. Re-checking the
        // task's stored values would make a labels-only follow-up start failing
        // on a task carrying a since-deprecated model pin - which is exactly
        // the follow-up the labels notice below asks for.
        const normalizedModel = model !== undefined ? (model ? resolveSpacedModelName(model) : null) : undefined;
        const normalizedEffort = effort !== undefined ? (effort ? resolveEffortSelector(effort) : null) : undefined;
        if (normalizedModel || normalizedEffort || agent) {
          const agentConfig = resolver.getAgentValidationConfig();
          const ladderRungs = agentLadderRungsForTask(ctx, taskId);
          // An explicit `agent: ""` CLEARS the task's pin, so the stored value is
          // about to disappear and must not anchor the ladder. Leaving it in
          // place would validate a model against the OLD agent on a call whose
          // whole point is to move off it, rejecting a value the post-write
          // resolution accepts - the false-rejection direction this module
          // promises never to take.
          const clearsAgentPin = agent === '';
          const rejection = await validateSpawnOverrides({
            agentOverride: agent || null,
            modelOverride: normalizedModel ?? null,
            effortOverride: normalizedEffort ?? null,
            taskAgentOverride: clearsAgentPin ? null : ladderRungs.taskAgentOverride,
            laneAgentOverride: ladderRungs.laneAgentOverride,
            projectDefaultAgent: resolver.getProjectDefaultAgent(resolved.projectId),
            cliPathOverrides: agentConfig.cliPathOverrides,
            discoveredModelsByAgent: agentConfig.discoveredModelsByAgent,
          });
          if (rejection) {
            return { content: [{ type: 'text' as const, text: `${rejection} The task was not updated.` }], isError: true };
          }
        }
        const result = await callHandler('update_task', {
          taskId,
          title: title ?? null,
          description: description ?? null,
          descriptionEdits: descriptionEdits ?? null,
          appendDescription: appendDescription ?? null,
          prUrl: prUrl ?? null,
          prNumber: prNumber ?? null,
          agent: agent ?? null,
          priority: priority ?? null,
          labels: labels ?? null,
          baseBranch: baseBranch ?? null,
          useWorktree: useWorktree ?? null,
          model: normalizedModel,
          effort: normalizedEffort,
          permissionMode: permissionMode !== undefined ? (permissionMode || null) : undefined,
          profile: profile !== undefined ? (profile || null) : undefined,
          runMode: runMode ?? undefined,
          attachments: attachments ?? null,
          addArtifacts: addArtifacts ?? null,
          removeArtifacts: removeArtifacts ?? null,
          renameArtifacts: renameArtifacts ?? null,
          automationsDisabled: automationsDisabled ?? null,
          // Tri-state, as the handler reads it: absent leaves it, null follows the columns.
          planApproval,
        },
        // Who is calling, so an edit by another agent reaches the task's own (#1501).
        { ...ctx, callerKind: 'agent', callerTaskId, callerSessionId },
        'Failed to update task');
        return withLabelsAbsentNotice(
          result,
          'kangentic_update_task',
          toolArgumentNotices,
          `send a labels-only kangentic_update_task for taskId "${taskId}"`,
        );
      });
    },
  );

  // --- kangentic_link_pr ---
  server.registerTool(
    'kangentic_link_pr',
    {
      description: 'Authoritatively resolve and link the pull request for a task through the repository\'s PR host (GitHub via gh, Azure DevOps via az, GitLab and Bitbucket through the sign-in saved in Backlog > Import Tasks), searching by the task\'s PR number, worktree branch, commit, stored branch, and pushed branch in that order. Unlike the terminal-scraping auto-linker, this finds PRs opened by a human, the web UI, `git push`, scripts, or the host API, and works even when the task has no live session. Re-running refreshes the linked PR\'s state (open/draft/merged/closed) and merge readiness (ready/failing/blocked/conflicting/queued/running/unknown; failing is a failed check or build, which an agent can fix). Use after opening a PR, or to backfill a task whose PR was never linked. A task with no worktree has nothing to search by until its push is recorded: pass `branch` (the remote branch the work was pushed to) and it is recorded first. Pass `prUrl` to make that pull request, in this repository or another, the task\'s own; a pull request in another repository is then read by its URL and kept. Any other pull request the task relates to is a link: kangentic_link_issue. Find the task ID first with kangentic_find_task. Pass `project` to target a different project.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID).'),
        branch: z.string().optional().describe('The remote branch the work was pushed to (the PR source branch). Recorded on the task before resolving; needed when the task has no worktree and nothing else recorded.'),
        prUrl: z.string().optional().describe('The pull request to make the task\'s own (e.g. https://github.com/owner/repo/pull/123), in this repository or another. Recorded on the task before resolving.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ taskId, branch, prUrl, project }) => withProject(resolver, project, (ctx) => callHandler('link_pr', { taskId, branch, prUrl }, ctx, 'Failed to resolve PR')),
  );

  // --- kangentic_link_issue ---
  server.registerTool(
    'kangentic_link_issue',
    {
      description: 'Link a tracker issue to a task, so the task card and task detail show it and /pull-request can write "Fixes #n". `issue` is an issue URL (GitHub, GitLab, Azure DevOps, Jira, Linear or Trello) or "#123", which resolves against the project\'s GitHub or Azure DevOps remote. It also takes a pull request (or merge request) URL that is not this task\'s own, from GitHub, GitLab, Azure DevOps or Bitbucket Cloud (bitbucket.org), such as one the task sent to another repository or one it depends on: the card shows it like an issue, with the host\'s logo and its title, and /pull-request never writes "Fixes" for it. The task\'s own pull request goes through kangentic_link_pr, and passing it here is refused. A task can have several. The issue\'s title is read with your own gh or az sign-in (or the site\'s saved sign-in for Jira, Linear, GitLab and Bitbucket); when it cannot be read the link is still saved and the title fills in later. An issue the tracker says does not exist is refused. Pass `remove: true` with the issue\'s URL or its id as shown ("#123", "ENG-12") to take a link off. Nothing is written to the tracker. kangentic_get_current_task and kangentic_find_task list a task\'s issues. Pass `project` to target a different project.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID).'),
        issue: z.string().describe('An issue URL, a pull request URL that is not this task\'s own, or "#123" for an issue in this project\'s GitHub or Azure DevOps repository. With remove, the linked issue\'s URL or its shown id.'),
        remove: z.boolean().optional().describe('Take this issue off the task instead of linking it.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ taskId, issue, remove, project }) => withProject(resolver, project, (ctx) => callHandler('link_issue', { taskId, issue, remove: remove === true }, ctx, 'Failed to link issue')),
  );

  // --- kangentic_move_task ---
  server.registerTool(
    'kangentic_move_task',
    {
      description: 'Move a task to a different column, optionally placing it at a chosen slot in that column, and optionally handing the agent there a message. Triggers the same lifecycle as a UI drag: spawning/suspending agents, creating/cleaning up worktrees, and running the columns\' automations. Moving to the Done column auto-archives the task. Moving to To Do kills the session, removes the worktree, and drops the PR link of a task that did its own work. Moving another task to To Do when it holds running work (a live agent, commits not on its base branch, uncommitted files, or a worktree that cannot be read) resets it, so ask the user first. The first call changes nothing and says what to ask, and Kangentic reads their answer from the conversation. It is refused when you may not ask. Moving it to Done is refused for a live agent, uncommitted files or an unreadable worktree, and only the user can do it. No parameter overrides either. Your own task is never refused. `column: "next"` moves to the column after the task\'s current one. From the task\'s own agent, "next" is refused once the task has left the column the agent\'s current turn began in (a plan approval moved it on, say), and the refusal names where it is now. `message` reaches the agent in the destination column once it is ready, after that column\'s own automations: use it to hand off context with the move ("back from review, fix these findings: ..."), since a separate send cannot reach a session the move is suspending or starting. Naming the task\'s CURRENT column together with `position` repositions it in place, which changes nothing but its order - no session, worktree, or lifecycle effects, except that in a column with an agent limit the order decides which waiting task starts next. To re-sequence several tasks at once, use kangentic_reorder_tasks. If the user\'s prompt names a different Kangentic project, pass that name as `project` to route the move to that project instead of the active default. The name counts however it is phrased: "move task #7 in X to Done", "on the X board", and "in X" all target project X.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID).'),
        column: z.string().optional().describe('Target column name (case-insensitive, e.g. "Review", "In Progress", "Done"), or "next" for the column after the task\'s current one (refused to the task\'s own agent once the task has left the column its current turn began in). Required unless `board` names another board, where omitting it means the column there with the same name.'),
        message: z.string().max(MOVE_MESSAGE_MAX_CHARS).optional().describe('Optional message for the agent in the destination column, delivered once it is ready (after that column\'s own On task enter automations). Kept whole, line breaks included. Where no agent runs in the destination, it is held for the task\'s next agent; a move into Done holds nothing.'),
        position: z.number().int().min(0).optional().describe('Zero-based ordinal slot among the column\'s tasks (not a raw stored position); the tasks at and below it shift down. Clamped to the column, so a value past the end lands last. Repositioning within the task\'s current column counts slots among the OTHER tasks there, so 0 is the top. In a column with an agent limit the order is its line: a waiting task is never placed above the running ones or below the paused ones, and the reply says where it landed. Omit to append to the end of the column, which is the default. Has no useful effect when moving into Done, which archives the task.'),
        board: z.string().optional().describe('Move the task to this board of its project (name or id). Its id, number, worktree and conversation stay. Omit to stay on its board.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    // The caller's task and session ride the context, never the params (see
    // `CommandContext.callerTaskId`).
    async ({ taskId, column, position, message, board, project }) => withProject(resolver, project, (ctx) => callHandler('move_task', { taskId, column, board, position: position ?? null, message: message ?? null }, { ...ctx, callerKind: 'agent', callerTaskId, callerSessionId }, 'Failed to move task')),
  );

  // --- kangentic_reorder_tasks ---
  server.registerTool(
    'kangentic_reorder_tasks',
    {
      description: 'Set the order of tasks within one column, top to bottom, in a single call. Use this to sequence a column by priority or execution order ("order To Do so the auth work comes first"). The listed tasks take the top slots in the order given; any task in the column you do not list keeps its relative order below them, so you can pass every task to set the full order or just a few to pin them to the top. Read the current order first with kangentic_list_tasks or kangentic_get_column_detail. This never moves a task between columns and never suspends or otherwise touches a session or worktree - use kangentic_move_task to change a task\'s column. In a column with an agent limit the order decides which waiting task starts next, running tasks stay on top, and the reply lists the order the board shows. Pass `project` to reorder a column in a different project.',
      inputSchema: z.object({
        column: z.string().describe('Column name whose tasks are being reordered (case-insensitive).'),
        taskIds: z.array(z.string()).min(1).describe('Task IDs (numeric display IDs like "42" or full UUIDs), in the order they should appear from the top of the column. Every ID must already be in that column.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ column, taskIds, board, project }) => withProject(resolver, project, (ctx) => callHandler('reorder_tasks', { column, taskIds, board }, ctx, 'Failed to reorder tasks')),
  );

  // --- kangentic_move_task_to_project ---
  server.registerTool(
    'kangentic_move_task_to_project',
    {
      description: 'Move a task to a different project. To move it between boards or columns of one project, use kangentic_move_task. It becomes a new task there, with a new ID and number, and the old one is deleted. Title, description, labels, priority, creation time, attachments and links go with it. An agent, its conversation and a worktree do not, so for a task that was started the user has to say yes first: the first call changes nothing and returns the question to ask them, and the same call after their yes moves it. Refused for a Done task, a workflow task, and the task you are working on. Lands in the target board\'s To Do column by default, or pass `column` to land in a different target column. Pass `board` when the target project has several. `targetProject` is required - use kangentic_list_projects to find valid names. `project` optionally selects the source project (defaults to the active one) the same way it does on other tools.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID) in the source project.'),
        targetProject: z.string().min(1, 'targetProject is required and must name a different project than the source.').describe('Destination project name (case-insensitive) or UUID. Must be a different project than the source.'),
        column: z.string().optional().describe('Target column on the destination board (case-insensitive). Defaults to the destination board\'s To Do column.'),
        board: z.string().optional().describe('Destination board (name or id), when the target project has several.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ taskId, targetProject, column, board, project }) => {
      const target = resolver.resolveProject(targetProject);
      if ('error' in target) {
        return { content: [{ type: 'text' as const, text: target.error }], isError: true };
      }
      const sourceResolved = resolver.resolveProject(project);
      if ('error' in sourceResolved) {
        return { content: [{ type: 'text' as const, text: sourceResolved.error }], isError: true };
      }
      if (sourceResolved.projectId === target.projectId) {
        return {
          content: [{ type: 'text' as const, text: 'Source and target are the same project. Use kangentic_move_task to move a task between columns or boards within a project.' }],
          isError: true,
        };
      }
      try {
        const describe = async (): Promise<ApprovalDeed | null> => {
          const described = await describeProjectMove(
            { taskId, column, board },
            resolver.withFolderIfNameShared(sourceResolved),
            resolver.withFolderIfNameShared(target),
            callerTaskId ?? null,
          );
          if ('error' in described) throw new RefusalError(described.error);
          return described.deed;
        };
        const move = (mayEndWork: boolean): CommandResponse =>
          handleMoveTaskToProject({ taskId, column, board, mayEndWork }, sourceResolved.context, target.context);
        const started = await describe();
        const response = started === null ? move(false) : await resolver.changePlaces((context) => withOwnersYes(
          context,
          callerSessionId ?? null,
          'Tell them they can ask for this move in a Command Terminal.',
          async () => {
            const deed = await describe();
            if (!deed) throw new RefusalError('The task changed, so it was not moved. Make the same call again.');
            return deed;
          },
          async () => move(true),
        ));
        return response.success
          ? { content: [{ type: 'text' as const, text: response.message ?? JSON.stringify(response.data ?? {}) }] }
          : { content: [{ type: 'text' as const, text: response.error ?? 'Failed to move task to project' }], isError: true };
      } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  const FIRST_MESSAGE_ENABLED_DESCRIPTION = 'Whether the column\'s built-in "Send first message" row is on. It is what a task\'s first agent in this column opens on (a task created or promoted into it, or moved in from To Do). Off, the column\'s own first On enter message opens instead, a slash command included. Not settable on To Do or Done.';
  const FIRST_MESSAGE_DESCRIPTION = 'The built-in row\'s message, with template variables (e.g. "/opsx-apply {{title}}"). Null restores the default, {{task_xml}}{{workflow_xml}}{{attachments}}: the task, a workflow task\'s instructions, and its attachments. Not settable on To Do or Done.';

  // A loose record, as kangentic_set_automations takes a row's filter: the
  // handler reads it whole and refuses a key it does not know, which a zod
  // object would strip before the handler saw it.
  const FIRST_MESSAGE_FILTER_SCHEMA = z.record(z.string(), z.unknown());
  const FIRST_MESSAGE_FILTER_DESCRIPTION = 'The built-in row\'s Condition Task lines: { "priorities": ..., "labels": ... }, each a list (the task has any of them) or { "with": [...], "without": [...] } (without: it has none of them). Priorities by level name. A task it misses gets no first message, so the column\'s first matching On enter message opens its agent instead. Null clears. Not settable on To Do or Done.';
  const FIRST_MESSAGE_CONDITION_DESCRIPTION = 'The built-in row\'s Agent evaluation: a statement the Automation agent judges before a task\'s first agent starts (e.g. "The task is a bug fix"), with template variables. A no is a miss, as for firstMessageFilter. Null clears. Not settable on To Do or Done.';

  // --- kangentic_update_column ---
  server.registerTool(
    'kangentic_update_column',
    {
      description: 'Update a swimlane (column) configuration. Supports renaming, setting a free-form description, recoloring, toggling auto-spawn, setting the message the column sends its agent and when it is delivered, overriding the agent for the column, changing permission mode, enabling handoff context, choosing whether the column runs on an isolated session, and setting a plan-exit target column. Use kangentic_get_column_detail to inspect current values first. Pass `project` to update a column in a different project.',
      inputSchema: z.object({
        column: z.string().describe('Column name to update (case-insensitive, e.g. "Review"). The role columns (To Do, Done) can be renamed and restyled here like any other; their role itself is structural and not settable.'),
        name: z.string().max(100).optional().describe('New column name.'),
        description: z.string().max(1000).nullable().optional().describe('What the column does and which work needs it, in a sentence or two. Shown as a header tooltip and shared with the team via kangentic.json. A workflow\'s planning agent reads it as the column\'s purpose when it chooses each task\'s route, and kangentic_list_columns prints it. Null to clear.'),
        color: z.string().optional().describe('Hex color (e.g. "#71717a").'),
        icon: z.string().nullable().optional().describe('Lucide icon name, or null to clear.'),
        autoSpawn: z.boolean().optional().describe('Whether moving a task into this column auto-spawns an agent.'),
        autoCommand: z.string().max(4000).nullable().optional().describe('The message this column sends its agent on entry (e.g. "/review --strict"). Supports template variables such as {{title}}, {{taskNumber}} and {{baseBranch}}. Writes the column\'s first send_message automation in its On enter group, creating one if it has none; null deletes it. For anything beyond that one message (scripts, webhooks, notifications, ordering, exit automations) use kangentic_set_automations.'),
        autoCommandMode: AUTO_COMMAND_MODE_SCHEMA.optional().describe('When the message is sent: "immediate" types it as soon as the agent is ready, "deferred" waits for the agent to finish its current turn. Defaults to the row\'s existing mode, then "immediate".'),
        agentOverride: z.string().nullable().optional().describe('Force a specific agent for this column (e.g. "codex"). Null to use project default.'),
        modelOverride: z.string().max(200).nullable().optional().describe('Adapter-specific model identifier passed at spawn time (e.g. Claude "opus", "sonnet", "claude-opus-4-7"). Null to inherit the agent default.'),
        effortOverride: z.string().max(50).nullable().optional().describe('Adapter-specific effort/reasoning level passed at spawn time (e.g. Claude "low", "medium", "high", "xhigh", "max"). Valid values are agent-specific. Null to inherit the agent default.'),
        permissionMode: PERMISSION_MODE_SCHEMA.nullable().optional().describe('Permission mode for agents spawned in this column. Null to use project default.'),
        handoffContext: z.boolean().optional().describe('Enable multi-agent handoff context preservation when entering this column.'),
        maxAgents: z.number().int().min(1).nullable().optional().describe('How many agents run in this column at once. Other tasks wait below the running ones and start from the top down. 1 runs one at a time. Null for no limit.'),
        firstMessageEnabled: z.boolean().optional().describe(FIRST_MESSAGE_ENABLED_DESCRIPTION),
        firstMessage: z.string().max(4000).nullable().optional().describe(FIRST_MESSAGE_DESCRIPTION),
        firstMessageFilter: FIRST_MESSAGE_FILTER_SCHEMA.nullable().optional().describe(FIRST_MESSAGE_FILTER_DESCRIPTION),
        firstMessageCondition: z.string().max(AGENT_CONDITION_MAX_LENGTH).nullable().optional().describe(FIRST_MESSAGE_CONDITION_DESCRIPTION),
        sessionTarget: SESSION_TARGET_SCHEMA.optional().describe(SESSION_TARGET_DESCRIPTION),
        sessionSpawnStrategy: SESSION_SPAWN_STRATEGY_SCHEMA.optional().describe(SESSION_SPAWN_STRATEGY_DESCRIPTION),
        planExitTargetColumn: z.string().nullable().optional().describe('Column to auto-move the task to when an agent in plan mode exits planning. Null to disable.'),
        planApproval: PLAN_APPROVAL_SCHEMA.optional().describe(PLAN_APPROVAL_DESCRIPTION),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ column, name, description, color, icon, autoSpawn, autoCommand, autoCommandMode, agentOverride, modelOverride, effortOverride, permissionMode, handoffContext, maxAgents, firstMessageEnabled, firstMessage, firstMessageFilter, firstMessageCondition, sessionTarget, sessionSpawnStrategy, planExitTargetColumn, planApproval, board, project }) => withProject(resolver, project, (ctx) => callHandler('update_column', {
      column,
      board,
      name: name ?? undefined,
      description: description === undefined ? undefined : description,
      color: color ?? undefined,
      icon: icon === undefined ? undefined : icon,
      autoSpawn: autoSpawn ?? undefined,
      autoCommand: autoCommand === undefined ? undefined : autoCommand,
      autoCommandMode,
      agentOverride: agentOverride === undefined ? undefined : agentOverride,
      modelOverride: modelOverride === undefined ? undefined : modelOverride,
      effortOverride: effortOverride === undefined ? undefined : effortOverride,
      permissionMode: permissionMode === undefined ? undefined : permissionMode,
      handoffContext: handoffContext ?? undefined,
      maxAgents,
      firstMessageEnabled,
      firstMessage: firstMessage === undefined ? undefined : firstMessage,
      firstMessageFilter: firstMessageFilter === undefined ? undefined : firstMessageFilter,
      firstMessageCondition: firstMessageCondition === undefined ? undefined : firstMessageCondition,
      sessionTarget: sessionTarget ?? undefined,
      sessionSpawnStrategy: sessionSpawnStrategy ?? undefined,
      planExitTargetColumn: planExitTargetColumn === undefined ? undefined : planExitTargetColumn,
      planApproval,
    }, ctx, 'Failed to update column')),
  );

  // --- kangentic_create_column ---
  server.registerTool(
    'kangentic_create_column',
    {
      description: 'Add a new swimlane (column) to the Kangentic board. By default it lands just before Done, which is where a new workflow stage almost always belongs. Column names must be unique (case-insensitive). Roles are structural and cannot be set: To Do and Done already exist on every board. A column that reviews, tests, or otherwise checks the work of an earlier column wants sessionTarget: "isolated", or its agent is the same one that did that work. Pass `project` to add a column to a different project.',
      inputSchema: z.object({
        name: z.string().max(100).describe('Column name, unique on this board (case-insensitive).'),
        description: z.string().max(1000).optional().describe('What the column does and which work needs it, in a sentence or two. Shown as a header tooltip and shared with the team via kangentic.json. A workflow\'s planning agent reads it as the column\'s purpose when it chooses each task\'s route, and kangentic_list_columns prints it.'),
        color: z.string().optional().describe('Hex color (e.g. "#71717a"). Defaults to blue.'),
        icon: z.string().optional().describe('Lucide icon name.'),
        autoSpawn: z.boolean().optional().describe('Whether moving a task into this column auto-spawns an agent. Defaults to true.'),
        autoCommand: z.string().max(4000).optional().describe('The message this column sends its agent on entry (e.g. "/review --strict"). Supports template variables such as {{title}}, {{taskNumber}} and {{baseBranch}}. Creates the column\'s first send_message automation in its On enter group. For anything more (scripts, webhooks, notifications, exit automations) use kangentic_set_automations afterwards.'),
        autoCommandMode: AUTO_COMMAND_MODE_SCHEMA.optional().describe('When the message is sent: "immediate" types it as soon as the agent is ready, "deferred" waits for the agent to finish its current turn. Defaults to "immediate".'),
        agentOverride: z.string().optional().describe('Force a specific agent for this column (e.g. "codex"). Omit to use the project default.'),
        modelOverride: z.string().max(200).optional().describe('Adapter-specific model identifier passed at spawn time (e.g. Claude "opus", "sonnet"). Omit to inherit the agent default.'),
        effortOverride: z.string().max(50).optional().describe('Adapter-specific effort/reasoning level passed at spawn time (e.g. Claude "low", "high", "xhigh"). Omit to inherit the agent default.'),
        permissionMode: PERMISSION_MODE_SCHEMA.optional().describe('Permission mode for agents spawned in this column. Omit to use the project default.'),
        handoffContext: z.boolean().optional().describe('Enable multi-agent handoff context preservation when entering this column.'),
        maxAgents: z.number().int().min(1).nullable().optional().describe('How many agents run in this column at once. Other tasks wait below the running ones and start from the top down. 1 runs one at a time. Null for no limit.'),
        firstMessageEnabled: z.boolean().optional().describe(FIRST_MESSAGE_ENABLED_DESCRIPTION),
        firstMessage: z.string().max(4000).nullable().optional().describe(FIRST_MESSAGE_DESCRIPTION),
        firstMessageFilter: FIRST_MESSAGE_FILTER_SCHEMA.nullable().optional().describe(FIRST_MESSAGE_FILTER_DESCRIPTION),
        firstMessageCondition: z.string().max(AGENT_CONDITION_MAX_LENGTH).nullable().optional().describe(FIRST_MESSAGE_CONDITION_DESCRIPTION),
        sessionTarget: SESSION_TARGET_SCHEMA.optional().describe(SESSION_TARGET_DESCRIPTION),
        sessionSpawnStrategy: SESSION_SPAWN_STRATEGY_SCHEMA.optional().describe(SESSION_SPAWN_STRATEGY_DESCRIPTION),
        planExitTargetColumn: z.string().optional().describe('Column to auto-move the task to when an agent in plan mode exits planning.'),
        planApproval: PLAN_APPROVAL_SCHEMA.optional().describe(PLAN_APPROVAL_DESCRIPTION),
        position: z.number().int().min(0).optional().describe('Zero-based ordinal slot among the board\'s columns (not a raw stored position); later columns shift right. Clamped between the role columns: a value below the lowest legal slot lands immediately after To Do, and a value at or past Done lands immediately before Done, never after it. Omit for the default placement just before Done.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ name, description, color, icon, autoSpawn, autoCommand, autoCommandMode, agentOverride, modelOverride, effortOverride, permissionMode, handoffContext, maxAgents, firstMessageEnabled, firstMessage, firstMessageFilter, firstMessageCondition, sessionTarget, sessionSpawnStrategy, planExitTargetColumn, planApproval, position, board, project }) => withProject(resolver, project, (ctx) => callHandler('create_column', {
      name,
      description,
      color,
      icon,
      autoSpawn,
      autoCommand,
      autoCommandMode,
      agentOverride,
      modelOverride,
      effortOverride,
      permissionMode,
      handoffContext,
      maxAgents,
      firstMessageEnabled,
      firstMessage: firstMessage === undefined ? undefined : firstMessage,
      firstMessageFilter: firstMessageFilter === undefined ? undefined : firstMessageFilter,
      firstMessageCondition: firstMessageCondition === undefined ? undefined : firstMessageCondition,
      sessionTarget,
      sessionSpawnStrategy,
      planExitTargetColumn,
      planApproval,
      position,
      board,
    }, ctx, 'Failed to create column'), { alwaysAnnotate: true }),
  );

  // --- kangentic_delete_column ---
  server.registerTool(
    'kangentic_delete_column',
    {
      description: 'Delete a swimlane (column) from the Kangentic board. Refused in two cases, deliberately: a column that still holds tasks (move them with kangentic_move_task first - this tool never touches a task), and a role column (To Do / Done), which the board depends on. Everything pointing at the deleted column is cleaned up in the same operation: lane transitions, other columns\' plan-exit targets, and Board Profile entries. The response reports what was cleaned. Pass `project` to delete a column from a different project.',
      inputSchema: z.object({
        column: z.string().describe('Column name to delete (case-insensitive, e.g. "Brand Review").'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ column, board, project }) => withProject(resolver, project, (ctx) => callHandler('delete_column', {
      column,
      board,
    }, ctx, 'Failed to delete column'), { alwaysAnnotate: true }),
  );

  // --- kangentic_delete_task ---
  server.registerTool(
    'kangentic_delete_task',
    {
      description: 'Permanently delete a task from the Kangentic board. This removes the task, its attachments, and session records. The associated worktree and branch may also be cleaned up. Deleting another task is refused when it holds running work (a live agent, commits not on its base branch, uncommitted files, or a worktree that cannot be read). The error names what would be lost. Ask the user. Only they can delete it, from the board, and no parameter overrides this. Your own task is never refused. Find the task ID first with kangentic_find_task or kangentic_search_tasks. Pass `project` to delete a task in a different project.',
      inputSchema: z.object({
        taskId: z.string().describe('Task ID (numeric display ID like "42" or full UUID).'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    // The caller rides the context, never the params (see `CommandContext.callerKind`).
    async ({ taskId, project }) => withProject(resolver, project, (ctx) => callHandler('delete_task', { taskId }, { ...ctx, callerKind: 'agent', callerTaskId, callerSessionId }, 'Failed to delete task')),
  );

  // --- kangentic_remove_task_attachment ---
  server.registerTool(
    'kangentic_remove_task_attachment',
    {
      description: 'Remove one attachment by its attachment ID, from a board task or a backlog item - the ID alone determines which. Find attachment IDs with kangentic_query_db (e.g. `SELECT id, filename, task_id FROM task_attachments` for board tasks, or `SELECT id, filename, backlog_task_id FROM backlog_attachments` for backlog items). Pass `project` to remove an attachment in a different project.',
      inputSchema: z.object({
        attachmentId: z.string().describe('Attachment UUID (board task_attachments.id or backlog backlog_attachments.id).'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ attachmentId, project }) => withProject(resolver, project, (ctx) => callHandler('remove_attachment', { attachmentId }, ctx, 'Failed to remove attachment')),
  );
}
