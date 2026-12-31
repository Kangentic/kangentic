import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { callHandler, withProject, PROJECT_SELECTOR_DESCRIPTION } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import type { RequestResolver } from './project-resolver';
import type { CommandContext } from '../commands/types';
import { TASK_DESCRIPTION_MAX_LENGTH } from '../../../shared/board/task-description-limit';
import { PERMISSION_MODES, RUN_MODES } from '../../../shared/workflows/workflow-run-settings';
import { MAX_WORKFLOW_TASKS } from '../../workflows/workflow-limits';
import { LABEL_ENTRY_GUIDE, LABEL_ENTRY_SCHEMA, PRIORITY_GUIDE, PRIORITY_SCHEMA } from './label-priority-schema';
import { WORKFLOW_ROUTE_RULE_FOR_TOOLS } from '../../../shared/workflows/workflow-route-rule';

/**
 * The workflow tools (#732): a workflow is a set of linked tasks that run
 * through their boards on their own. Each task has a route (the columns it
 * visits) and starts when every task it waits for reaches Done.
 *
 * A workflow is planned as a whole (`kangentic_save_workflow`, whole-list
 * replace, like `kangentic_set_automations`), started by the user, and then
 * changed piece by piece. Every handler validates what it is given and refuses
 * with what to fix, writing nothing.
 */

const WORKFLOW_DESCRIPTION = 'The workflow\'s id, or its exact title (case-insensitive). List them with kangentic_list_workflows.';
const TASK_SELECTOR_DESCRIPTION = 'Task number (e.g. "42") or full id.';
const TASK_PROJECT_DESCRIPTION = 'The project the task is on, when it is not this workflow\'s project (name or id).';
const COLUMN_NAME_DESCRIPTION = 'A column name on that task\'s board, between To Do and Done.';

/**
 * A task's run settings, as a task on the board has them, for both
 * kangentic_save_workflow's planned tasks and kangentic_add_workflow_task. The
 * handlers check each again, since a command handler can be reached without
 * these schemas.
 */
const RUN_SETTINGS_SHAPE = {
  baseBranch: z.string().max(250).optional().describe('The branch its worktree is cut from, on its own board. Omit for the board\'s base branch.'),
  useWorktree: z.boolean().optional().describe('true: its own worktree and branch. false: the project folder, on whatever branch is checked out there. Omit for the project\'s setting.'),
  runMode: z.enum(RUN_MODES).optional().describe('"column_settings" (the default): each column the task moves through applies its own agent, model and effort. "agent_override": one agent, model, effort and permission for the whole task. A pin below implies "agent_override".'),
  profile: z.string().optional().describe('A Board Profile on its board (name or id), an alternate set of per-column settings. Column Settings only, so not with the pins below. Omit for Default.'),
  agentOverride: z.string().optional().describe('Pin an agent for the whole task (e.g. "claude", "codex"). An unknown one is refused with the valid names.'),
  modelOverride: z.string().max(200).optional().describe('Pin a model (e.g. "opus", "claude-opus-4-8", or "Opus 4.8"), checked against what that agent offers.'),
  effortOverride: z.string().max(50).optional().describe('Pin an effort level (e.g. "high"), checked against that agent\'s levels.'),
  permissionMode: z.enum(PERMISSION_MODES).optional().describe('Pin a permission mode for the whole task.'),
};

/**
 * A task's own plan approval, for kangentic_save_workflow's planned tasks and
 * kangentic_add_workflow_task. Not a run setting: a task taken in with
 * existingTask may carry it too.
 */
const TASK_PLAN_APPROVAL_SHAPE = {
  planApproval: z.enum(['automatic', 'manual']).nullable().optional().describe(
    '"automatic" or "manual" sets who approves this task\'s plan: "automatic" has Kangentic approve it so the task moves on by itself (a question the agent asks the user still waits), "manual" waits for the user. '
    + 'Omit it, or pass null, and the task follows its plan column: Automatic only when every plan column on its route is Automatic and runs an agent that can approve plans. '
    + 'Setting the column\'s own value is the same as leaving it unset. Set it only when the user asks.',
  ),
};

/**
 * The `wait` field's description on every tool that takes it, as signed off in
 * #1333, with #1352's sentence on plan-mode columns.
 */
const WAIT_DESCRIPTION = 'Columns on this task\'s board where the card stops for the user once that column\'s agent is done. '
  + 'Set one only when the user asked to approve, review or move the card there, or the project\'s instructions say a person moves cards out of it. '
  + 'Never ask the user, and never decide from a column\'s name. Columns that only a person moves cards out of always wait; leave them out. '
  + 'A column that runs in plan mode in this list means the user approves the plan there, the same as planApproval "manual".';

/**
 * A planned or added task's `skip`, with the routing rule the in-app planner
 * reads (`WORKFLOW_ROUTE_RULE`). A task's own agent plans from these fields
 * alone, so the rule has to be here, not only in the planner's first message.
 */
const SKIP_DESCRIPTION = `Columns inside its route it skips. ${WORKFLOW_ROUTE_RULE_FOR_TOOLS}`;

/** What a left-out routeStart does: every column stays on the route, so the skip rule decides. */
const ROUTE_START_DEFAULT = 'Omit to start in the first column after To Do, which keeps every column on its route unless skip or routeLast leaves it out.';

const PLANNED_TASK_SCHEMA = z.object({
  key: z.string().max(60).describe('A short key for this task, unique in the plan, used by links ("api", "ui").'),
  title: z.string().max(300).describe('The task\'s title.'),
  description: z.string().max(TASK_DESCRIPTION_MAX_LENGTH).optional().describe(`What the task's agent should do. Write the plan into it: the agent reads it as its brief. At most ${TASK_DESCRIPTION_MAX_LENGTH} characters: it rides the agent's command line.`),
  project: z.string().optional().describe('Put the task on another registered project\'s board (name or id) when its work is in that repository. Omit for this project. Use only projects the user named.'),
  board: z.string().optional().describe('The board of that project it goes on (name or id). Needed when the project has several.'),
  existingTask: z.string().optional().describe('Take in a task already on that board (its number or id) instead of creating one: in To Do or already started, not in Done or another workflow. It joins where it is, and links name it by this key. Use it to wait on work already in flight. A started one can also be the task that waits: starting the workflow then resets it to To Do, and the user approves that first.'),
  routeStart: z.string().optional().describe(`The first column it visits. ${COLUMN_NAME_DESCRIPTION} ${ROUTE_START_DEFAULT}`),
  routeLast: z.string().optional().describe(`The last column it visits before Done. ${COLUMN_NAME_DESCRIPTION} Omit to visit through the column before Done. A Move to column automation that names a column past it moves the task to the next column on its route instead, which is Done from this column.`),
  skip: z.array(z.string()).optional().describe(SKIP_DESCRIPTION),
  wait: z.array(z.string()).optional().describe(`${WAIT_DESCRIPTION} Omit for none.`),
  labels: z.array(LABEL_ENTRY_SCHEMA).optional().describe(`The task's labels. ${LABEL_ENTRY_GUIDE}`),
  priority: PRIORITY_SCHEMA.optional().describe(`The task's priority. ${PRIORITY_GUIDE} A task on another project's board takes that board's scale.`),
  ...RUN_SETTINGS_SHAPE,
  ...TASK_PLAN_APPROVAL_SHAPE,
});

export function registerWorkflowTools(
  server: McpServer,
  resolver: RequestResolver,
  // The calling agent's task and session, from the request's caller segment,
  // or null for a caller with neither. A pause that would end the caller's own
  // session ends it once the caller's turn does, and one that resets running
  // tasks asks the caller's owner first.
  caller: { taskId: string | null; sessionId: string | null } = { taskId: null, sessionId: null },
): void {
  /** The context of a call the running-work guard judges. */
  const asAgent = (ctx: CommandContext): CommandContext =>
    ({ ...ctx, callerKind: 'agent', callerTaskId: caller.taskId, callerSessionId: caller.sessionId });

  server.registerTool(
    'kangentic_list_workflows',
    {
      description: 'List this project\'s workflows with their state (not started, running, paused) and progress. Finished workflows are left out unless includeFinished is set.',
      inputSchema: z.object({
        includeFinished: z.boolean().optional().describe('Include workflows whose tasks are all in Done.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ includeFinished, project }) => withProject(resolver, project, (ctx) => callHandler('list_workflows', { includeFinished: includeFinished ?? false }, ctx, 'Failed to list workflows')),
  );

  server.registerTool(
    'kangentic_get_workflow',
    {
      description: 'Read one workflow: its state, its revision (pass it back to kangentic_save_workflow), and each task with its column, its board when that is another project\'s, route, where it waits for the user (its own wait list, and the columns that always wait), what it waits for, its plan approval and where that comes from, and, before Start, any settings that are not the default (project, board, base branch, worktree, profile, agent override or planApproval) in kangentic_save_workflow\'s own names.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ workflow, project }) => withProject(resolver, project, (ctx) => callHandler('get_workflow', { workflow }, ctx, 'Failed to read the workflow')),
  );

  server.registerTool(
    'kangentic_save_workflow',
    {
      description: 'Save the plan of a workflow that has not started: its title, every planned task, and the links between them. Replaces the whole plan, so read it first with kangentic_get_workflow and send it back with your change, passing the revision you read; a save over a newer revision is refused so the user\'s own edits win. Omit `workflow` to create a new one. Nothing appears on any board until the user starts it. Each task can carry the settings a task on the board has: baseBranch, useWorktree, and Column Settings (optionally a profile) or an agent override; left out, it runs on Column Settings from the board\'s base branch, and the user can change any of them until Start. Each task can also carry its own planApproval; left out, it follows its plan column. Since a save replaces the plan, send back every setting kangentic_get_workflow listed for a task you keep. Choose each task\'s route from its board\'s column purposes (kangentic_list_columns): a task with no routeStart or skip visits every column, including one only a person moves a card out of. Plan as few tasks as the work allows (one capable agent finishing a larger task costs less than several sharing it); link a task to another only when it needs that task\'s code merged first, and let everything else run side by side.',
      inputSchema: z.object({
        workflow: z.string().optional().describe(`${WORKFLOW_DESCRIPTION} Omit to create a new workflow.`),
        title: z.string().max(200).optional().describe('The workflow\'s name. Give a new workflow one when you first save it.'),
        brief: z.string().max(40_000).optional().describe('For a new workflow only: what it was made from.'),
        tasks: z.array(PLANNED_TASK_SCHEMA).max(MAX_WORKFLOW_TASKS).describe(`Every planned task (at most ${MAX_WORKFLOW_TASKS}), in run order for tasks that can start together.`),
        links: z.array(z.object({
          blocker: z.string().describe('The key of the task that must reach Done first.'),
          blocked: z.string().describe('The key of the task that waits for it.'),
        })).optional().describe('"blocked waits for blocker to reach Done". No loops.'),
        revision: z.number().int().optional().describe('The revision kangentic_get_workflow reported. Required when saving an existing workflow you read.'),
        // Kept in the schema so a sender is refused with what to do instead,
        // rather than having zod strip it silently.
        planApproval: z.unknown().optional().describe('Removed: plan approval is set per task now. Put planApproval on each task entry instead.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, title, brief, tasks, links, revision, planApproval, project }) => withProject(resolver, project, (ctx) => callHandler(
      'save_workflow',
      { workflow: workflow ?? null, title: title ?? null, brief: brief ?? null, tasks, links: links ?? [], revision: revision ?? null, planApproval },
      ctx,
      'Failed to save the workflow',
    )),
  );

  server.registerTool(
    'kangentic_start_workflow',
    {
      description: 'Start a planned workflow: its tasks appear in To Do on their boards, and each starts on its own once every task it waits for is in Done, as agent slots allow. The task it was made from moves to Done. A task taken in that has already started and waits for another is reset to To Do, which loses its progress. The first call changes nothing and says what to ask the user, and Kangentic reads their answer. Start only when the user asks to.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, project }) => withProject(resolver, project, (ctx) => callHandler('start_workflow', { workflow }, asAgent(ctx), 'Failed to start the workflow')),
  );

  server.registerTool(
    'kangentic_pause_workflow',
    {
      description: 'Pause a running workflow: every task\'s agent pauses at once, and the workflow starts, judges and moves nothing until it is resumed. A person may move a card by hand meanwhile. A paused agent stays paused through any move: the column\'s automations that need no agent run, and the ones that need the agent run when it is resumed there. The reply counts the agents paused and names any it could not pause.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    // The caller rides the context, never the params (see `CommandContext.callerTaskId`).
    async ({ workflow, project }) => withProject(resolver, project, (ctx) => callHandler('pause_workflow', { workflow }, { ...ctx, callerTaskId: caller.taskId, callerSessionId: caller.sessionId }, 'Failed to pause the workflow')),
  );

  server.registerTool(
    'kangentic_resume_workflow',
    {
      description: 'Resume a paused workflow: each paused agent resumes in the column its task is in now, a task in an agent column with no agent gets one started, and waiting tasks start again as their blockers finish. A task waiting in a column that starts no agent keeps waiting, unless a pause stopped its agent. A task moved into a column while paused starts there as the move would have: a fresh session in a column that always starts new, then that column\'s automations that need the agent. An agent already running is left alone.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, project }) => withProject(resolver, project, (ctx) => callHandler('resume_workflow', { workflow }, ctx, 'Failed to resume the workflow')),
  );

  server.registerTool(
    'kangentic_rename_workflow',
    {
      description: 'Rename a workflow in any state: not started, running, paused or finished. The board and the Workflows view show the new name at once. Afterwards, name it by its new title or its id in other workflow tools. A name another workflow here has is refused.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        title: z.string().max(200).describe('The workflow\'s new name.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, title, project }) => withProject(resolver, project, (ctx) => callHandler('rename_workflow', { workflow, title }, ctx, 'Failed to rename the workflow')),
  );

  server.registerTool(
    'kangentic_add_workflow_task',
    {
      description: 'Add a task to a started workflow. It lands in To Do and starts once nothing it waits for is left and an agent slot is free. It can carry the settings kangentic_save_workflow\'s tasks take, checked the same way: baseBranch, useWorktree, and Column Settings (optionally a profile on its board) or an agent override; left out, it runs on Column Settings from its board\'s base branch.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        title: z.string().max(300),
        description: z.string().max(TASK_DESCRIPTION_MAX_LENGTH).optional(),
        taskProject: z.string().optional().describe('Put it on another project\'s board (name or id). Omit for this workflow\'s project.'),
        board: z.string().optional().describe('The board of that project it goes on (name or id). Needed when the project has several.'),
        routeStart: z.string().optional().describe(`${COLUMN_NAME_DESCRIPTION} ${ROUTE_START_DEFAULT}`),
        routeLast: z.string().optional().describe(COLUMN_NAME_DESCRIPTION),
        skip: z.array(z.string()).optional().describe(SKIP_DESCRIPTION),
        wait: z.array(z.string()).optional().describe(`${WAIT_DESCRIPTION} Omit for none.`),
        waitsFor: z.array(z.union([
          z.string(),
          z.object({ task: z.string().describe('Its number or id.'), project: z.string().optional().describe(TASK_PROJECT_DESCRIPTION) }),
        ])).optional().describe('Tasks it waits for: a number on the workflow\'s own board, an id on any board, or { task, project } for a number on another board. A task outside this workflow joins it where it is (started or not; not one in Done or in another workflow). One of this workflow already in Done is left out.'),
        ...RUN_SETTINGS_SHAPE,
        ...TASK_PLAN_APPROVAL_SHAPE,
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, title, description, taskProject, board, routeStart, routeLast, skip, wait, waitsFor, project, ...runSettings }) => withProject(resolver, project, (ctx) => callHandler(
      'add_workflow_task',
      {
        workflow, title, description: description ?? null, taskProject: taskProject ?? null, board: board ?? null, routeStart: routeStart ?? null,
        routeLast: routeLast ?? null, skip: skip ?? null, wait: wait ?? null, waitsFor: waitsFor ?? null,
        // The run settings as given; an absent one stays absent, which the handler reads as its default.
        ...runSettings,
      },
      ctx,
      'Failed to add the task',
    )),
  );

  const LINK_SCHEMA = z.object({
    workflow: z.string().describe(WORKFLOW_DESCRIPTION),
    blocker: z.string().describe(`The task that must reach Done first. ${TASK_SELECTOR_DESCRIPTION}`),
    blockerProject: z.string().optional().describe(TASK_PROJECT_DESCRIPTION),
    blocked: z.string().describe(`The task that waits. ${TASK_SELECTOR_DESCRIPTION}`),
    blockedProject: z.string().optional().describe(TASK_PROJECT_DESCRIPTION),
    project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
  });

  server.registerTool(
    'kangentic_link_workflow_tasks',
    {
      description: 'Make one task in a started workflow wait for another to reach Done. Only a task still in To Do can wait, and only for one not yet done; a link that would close a loop is refused. An end not in the workflow joins it where it is, started or not, so a workflow task can wait on work already in flight on any board; one in Done or in another workflow is refused.',
      inputSchema: LINK_SCHEMA,
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, blocker, blockerProject, blocked, blockedProject, project }) => withProject(resolver, project, (ctx) => callHandler(
      'link_workflow_tasks',
      { workflow, blocker, blockerProject: blockerProject ?? null, blocked, blockedProject: blockedProject ?? null },
      ctx,
      'Failed to link the tasks',
    )),
  );

  server.registerTool(
    'kangentic_unlink_workflow_tasks',
    {
      description: 'Remove a link in a started workflow. A task in To Do whose last blocker this was starts as soon as an agent slot is free.',
      inputSchema: LINK_SCHEMA,
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, blocker, blockerProject, blocked, blockedProject, project }) => withProject(resolver, project, (ctx) => callHandler(
      'unlink_workflow_tasks',
      { workflow, blocker, blockerProject: blockerProject ?? null, blocked, blockedProject: blockedProject ?? null },
      ctx,
      'Failed to unlink the tasks',
    )),
  );

  server.registerTool(
    'kangentic_set_task_route',
    {
      description: 'Change which columns a task in a started workflow visits, and where it waits for the user. A task in To Do can take any route; one that has started can only change the columns after the one it is in. Pass only what changes.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        task: z.string().describe(TASK_SELECTOR_DESCRIPTION),
        taskProject: z.string().optional().describe(TASK_PROJECT_DESCRIPTION),
        routeStart: z.string().nullable().optional().describe(`${COLUMN_NAME_DESCRIPTION} null for the first column after To Do.`),
        routeLast: z.string().nullable().optional().describe(`${COLUMN_NAME_DESCRIPTION} null for the column before Done.`),
        skip: z.array(z.string()).optional().describe('The complete list of columns to skip; an empty list skips none. Choose it from the columns\' purposes, as kangentic_save_workflow\'s skip says.'),
        wait: z.array(z.string()).optional().describe(`${WAIT_DESCRIPTION} The complete list; an empty list clears every wait you set, and leaving it out keeps them. Only columns the task has not reached can change.`),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, task, taskProject, routeStart, routeLast, skip, wait, project }) => withProject(resolver, project, (ctx) => {
      const params: Record<string, unknown> = { workflow, task, taskProject: taskProject ?? null };
      if (routeStart !== undefined) params.routeStart = routeStart;
      if (routeLast !== undefined) params.routeLast = routeLast;
      if (skip !== undefined) params.skip = skip;
      if (wait !== undefined) params.wait = wait;
      return callHandler('set_task_route', params, ctx, 'Failed to set the route');
    }),
  );

  server.registerTool(
    'kangentic_send_workflow_task_to_todo',
    {
      description: 'Send a started task of a paused workflow back to To Do, keeping its links. Its agent\'s session ends and its worktree is removed, as a move to To Do does, and it starts again once every task it waits for is in Done and the workflow runs. Refused while the workflow runs: pause it first with kangentic_pause_workflow. For a task with running work, the first call changes nothing and says what to ask the user, and Kangentic reads their answer. The reply names what it still waits for.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        task: z.string().describe(TASK_SELECTOR_DESCRIPTION),
        taskProject: z.string().optional().describe(TASK_PROJECT_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, task, taskProject, project }) => withProject(resolver, project, (ctx) => callHandler(
      'send_workflow_task_to_todo',
      { workflow, task, taskProject: taskProject ?? null },
      asAgent(ctx),
      'Failed to send the task back to To Do',
    )),
  );

  server.registerTool(
    'kangentic_remove_from_workflow',
    {
      description: 'Take a task out of its workflow. It stays where it is, as an ordinary task, and its links are removed, so a task in To Do that waited only on it no longer waits; the reply names those. To send a task back to To Do and keep its links, use kangentic_send_workflow_task_to_todo instead. A task in Done stays with its workflow.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        task: z.string().describe(TASK_SELECTOR_DESCRIPTION),
        taskProject: z.string().optional().describe(TASK_PROJECT_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, task, taskProject, project }) => withProject(resolver, project, (ctx) => callHandler(
      'remove_from_workflow',
      { workflow, task, taskProject: taskProject ?? null },
      ctx,
      'Failed to remove the task',
    )),
  );

  server.registerTool(
    'kangentic_request_project_access',
    {
      description: 'Read another registered project\'s code while planning a workflow: call this instead of searching the disk when a task\'s work is in a project your workflow has no task on yet. Granted at once, with no approval. Your session restarts on this conversation when your turn ends, with that project\'s checkout readable, and you are told where; end your turn after calling this. Projects your workflow\'s tasks are on are readable already.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        readProject: z.string().describe('The project to read: its name or id, as kangentic_list_projects shows it.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, readProject, project }) => withProject(resolver, project, (ctx) => callHandler(
      'request_project_access',
      { workflow, readProject },
      ctx,
      'Failed to grant access to the project',
    )),
  );

  server.registerTool(
    'kangentic_delete_workflow',
    {
      description: 'Delete a workflow. One not started loses its plan and nothing else changes. A started one\'s unfinished tasks stay where they are as ordinary tasks, unless deleteNeverStarted also deletes the ones that never started; its tasks in Done stay in Done. The reply names the tasks kept and deleted. Delete only when the user asks to.',
      inputSchema: z.object({
        workflow: z.string().describe(WORKFLOW_DESCRIPTION),
        deleteNeverStarted: z.boolean().optional().describe('Also delete its tasks that never started: still in To Do, with no session ever and no worktree. A task that has run stays. Off by default.'),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ workflow, deleteNeverStarted, project }) => withProject(resolver, project, (ctx) => callHandler(
      'delete_workflow',
      { workflow, deleteNeverStarted },
      ctx,
      'Failed to delete the workflow',
    )),
  );
}
