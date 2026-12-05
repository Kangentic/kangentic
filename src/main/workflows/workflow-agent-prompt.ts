import type { IpcContext } from '../ipc/ipc-context';
import type { AutomationTrigger, ColumnAutomation, Swimlane, Workflow } from '../../shared/types';
import type { TaskTemplateVarName } from '../../shared/task-template-vars';
import { getProjectDb } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';
import { TaskMoveRepository } from '../db/repositories/task-move-repository';
import { AutomationRepository } from '../db/repositories/automation-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { buildBriefXml, escapeXml } from '../agent/shared/prompt-xml';
import { INLINE_PROMPT_BUDGET, commandLineLength } from '../agent/shared/prompt-budget';
import { interpolateTaskTemplate } from '../agent/shared/template-utils';
import { resolveProjectDefaultBaseBranch } from '../ipc/helpers/default-base-branch';
import { resolveProjectRoot } from '../../shared/git-utils';
import { doneColumn, routeCandidates } from '../../shared/workflow-route';
import { isExpectedFailure } from '../analytics/handled-report';
import { formatWorkflow } from './workflow-format';
import { workflowEngineReporter } from './workflow-report';
import { forwardMoveRowNames } from './workflow-step-condition';
import { PERSON_GATE_LINE, boardWaitColumnIds } from './workflow-wait';

/**
 * The first message a workflow's own agent gets, resolved from its template
 * (`DEFAULT_WORKFLOW_AGENT_PROMPT`, or the user's own from Settings). The
 * template's own text goes in raw, since its tags are structure the agent reads,
 * and every value is escaped, as a column prompt's are.
 */

/** How many recently finished tasks `{{columns}}` counts. */
const RECENT_FINISHED_TASKS = 10;

const TRIGGER_PHRASES: Record<AutomationTrigger, string> = {
  enter: 'when a task enters',
  turn_end: 'when its agent ends a turn',
  exit: 'when a task leaves',
};

function describeRun(lane: Swimlane): string {
  if (!lane.auto_spawn) return 'No agent starts here.';
  // Who approves the plan is what decides whether a workflow task waits here,
  // so the agent planning one is told; `planApproval` on a save_workflow task
  // overrides it for that task.
  const agent = lane.permission_mode === 'plan'
    ? `An agent in plan mode, whose plan ${lane.plan_approval === 'automatic' ? 'Kangentic approves' : 'the user approves'} unless a task sets its own planApproval`
    : 'An agent';
  const session = lane.session_target === 'isolated' ? ' in a session of its own' : '';
  const command = lane.auto_command?.trim() ? `, which runs ${escapeXml(lane.auto_command.trim())}` : '';
  return `${agent}${session}${command}.`;
}

/**
 * `{{columns}}`'s Wait clause (#1333): on for a Board Wait, else off unless the
 * user asks, with what decides when a card leaves. The planning prompt's Wait
 * rule reads these words.
 */
function describeWait(lane: Swimlane, lanes: readonly Swimlane[], boardWait: boolean, turnEndRows: readonly ColumnAutomation[]): string {
  if (boardWait) return 'Wait: on.';
  // A plan step's Wait is the task's plan approval (#1352).
  if (lane.permission_mode === 'plan') return 'Wait: its plan approval. In wait, it means the user approves the plan, the same as planApproval "manual".';
  const [row] = forwardMoveRowNames(turnEndRows, lanes, lane, null);
  return row === undefined
    ? 'Wait: off unless the user asks. No automation moves a card out of it.'
    : `Wait: off unless the user asks. Its ${escapeXml(row)} automation decides when a card leaves.`;
}

/**
 * `{{columns}}`: one line per column a task can visit (those between To Do and
 * Done), in board order, with what it runs, whether only a person moves a card
 * out of it, its purpose, its automations, and how many of the last finished
 * tasks went through it. The counts are left out until any task
 * has finished, so a new board says nothing it cannot back.
 */
export function describeColumnsForPlanning(projectId: string): string {
  let lanes: Swimlane[];
  try {
    lanes = new SwimlaneRepository(getProjectDb(projectId)).list();
  } catch (error) {
    // The workflow agent's first message then lists no columns, so it plans routes
    // against a board it was told nothing about.
    workflowEngineReporter.report(error, { tags: { stage: 'columns_read' } });
    return '';
  }
  // The route's own helpers: Done is the board's archive lane (`is_archived`),
  // so a filter on that flag would lose it, and with it every count.
  const doneLane = doneColumn(lanes);
  const routeLanes = routeCandidates(lanes);
  let finished = 0;
  let visits = new Map<string, number>();
  const automationsByLane = new Map<string, string[]>();
  const turnEndRowsByLane = new Map<string, ColumnAutomation[]>();
  let personGates = new Set<string>();
  let readRows = false;
  try {
    const database = getProjectDb(projectId);
    if (doneLane) ({ finished, visits } = new TaskMoveRepository(database).recentFinishedColumnVisits(doneLane.id, RECENT_FINISHED_TASKS));
    const automationRepository = new AutomationRepository(database);
    for (const lane of routeLanes) {
      const enabled = automationRepository.listForColumn(lane.id).filter((automation) => automation.enabled);
      automationsByLane.set(lane.id, enabled.map((automation) => `${escapeXml(automation.name)} (${TRIGGER_PHRASES[automation.trigger] ?? automation.trigger})`));
      turnEndRowsByLane.set(lane.id, enabled.filter((automation) => automation.trigger === 'turn_end'));
    }
    // A person's gate (a Board Wait): a workflow never moves a card out of
    // it (`stepExitVerdict`), so a route through it stops there for the owner.
    // Read as the step reads it, on the board's order, since no task has a
    // route yet.
    personGates = boardWaitColumnIds(lanes, (laneId) => turnEndRowsByLane.get(laneId) ?? [], null);
    readRows = true;
  } catch (error) {
    // A database that cannot be read leaves the lines without counts, automations or
    // person gates, so the agent can plan a route through a column only a person moves
    // a card out of. Logged too, since the agent then plans without the board's history.
    workflowEngineReporter.report(error, { tags: { stage: 'columns_history_read' } });
    console.warn('[WORKFLOW-AGENT] Could not read the board history for {{columns}}:', error);
  }
  return routeLanes.map((lane, index) => {
    const parts = [`${index + 1}. ${escapeXml(lane.name)}: ${describeRun(lane)}`];
    if (personGates.has(lane.id)) parts.push(PERSON_GATE_LINE);
    // Collapsed to one line: `{{columns}}` is one line per column, and the
    // description field is a textarea.
    const purpose = lane.description?.replace(/\s+/g, ' ').trim();
    if (purpose) parts.push(`Its purpose: ${escapeXml(purpose)}`);
    const automations = automationsByLane.get(lane.id) ?? [];
    if (automations.length > 0) parts.push(`Automations: ${automations.join(', ')}.`);
    if (finished > 0) parts.push(`${visits.get(lane.id) ?? 0} of the last ${finished} finished tasks went through it.`);
    if (readRows) parts.push(describeWait(lane, lanes, personGates.has(lane.id), turnEndRowsByLane.get(lane.id) ?? []));
    return parts.join(' ');
  }).join('\n');
}

/**
 * `{{brief_xml}}`: what the workflow was made from, or nothing for one made from
 * nothing. The brief is stored once as the source task's title, a blank line,
 * and its description, so its first line is the title.
 */
export function briefXmlOf(homeProjectId: string, workflow: Workflow): string {
  const brief = workflow.brief?.trim();
  if (!brief) return '';
  const newline = brief.indexOf('\n');
  const title = newline === -1 ? brief : brief.slice(0, newline).trim();
  const description = newline === -1 ? '' : brief.slice(newline + 1).trim();
  let sourceTaskNumber: number | null = null;
  if (workflow.source_task_id) {
    try {
      sourceTaskNumber = new TaskRepository(getProjectDb(homeProjectId)).getById(workflow.source_task_id)?.display_id ?? null;
    } catch (error) {
      // The number is a nicety the brief stands without: the agent is told what the
      // workflow was made from, but not which task number it was.
      workflowEngineReporter.report(error, { tags: { stage: 'brief_source_read' } });
    }
  }
  return buildBriefXml({ sourceTaskNumber, title, description });
}

/**
 * Every variable the first message offers (`templateVarsFor('workflow')`),
 * each filled below; `workflow-agent-prompt.test.ts` holds the two lists equal.
 */
export const WORKFLOW_AGENT_VARIABLE_NAMES = [
  'projectName',
  'projectPath',
  'baseBranch',
  'columns',
  'brief_xml',
] as const satisfies readonly TaskTemplateVarName[];

/** The workflow agent's first message, from `template` with its variables filled in. */
export function buildWorkflowAgentFirstMessage(
  context: IpcContext,
  homeProjectId: string,
  workflow: Workflow,
  template: string,
): string {
  const project = context.projectRepo.getById(homeProjectId);
  const projectPath = project ? resolveProjectRoot(project.path) : '';
  const variables: Record<(typeof WORKFLOW_AGENT_VARIABLE_NAMES)[number], string> = {
    projectName: escapeXml(project?.name ?? ''),
    // The agent runs on a remote project's host, where the row's path is an empty stand-in on another machine.
    projectPath: escapeXml(project?.remote?.path ?? projectPath),
    baseBranch: escapeXml(projectPath ? resolveProjectDefaultBaseBranch(context, projectPath) : 'main'),
    columns: describeColumnsForPlanning(homeProjectId),
    brief_xml: briefXmlOf(homeProjectId, workflow),
  };
  return interpolateTaskTemplate(template, variables);
}

/**
 * Why a new conversation starts on a plan that is already saved: its agent's
 * earlier conversation cannot be resumed (`not-resumed`: its id was never
 * captured, or the CLI could not find it), or no agent of the workflow has seen
 * the plan (`saved-elsewhere`: another session saved it over MCP, or the user
 * planned by hand while the agent could not start).
 */
export type WorkflowAgentContinueReason = 'not-resumed' | 'saved-elsewhere';

/**
 * Where the saved plan came from, as the message tells the agent. The
 * `saved-elsewhere` line holds for every origin that reason covers, so it
 * names none of them.
 */
const CONTINUE_ORIGINS: Record<WorkflowAgentContinueReason, string> = {
  'not-resumed': 'from an earlier conversation that could not be resumed',
  'saved-elsewhere': 'saved outside this conversation',
};

/**
 * The first message of a new conversation for a workflow that already has a
 * plan (`WorkflowAgentContinueReason`). The template's message, then the saved
 * plan and what to do with it, so the agent builds on the plan rather than
 * planning from the brief again: a save replaces the whole plan, so a fresh plan
 * saved over it would lose every task the user already shaped.
 *
 * Null when nothing is saved yet: there is nothing to continue, and the caller
 * sends the first message as for a new workflow. Not a template variable, so a
 * customized template gets it too. A plan that could not be read is not "nothing
 * saved": the agent is told to read it with its own tool before it saves.
 */
export async function buildWorkflowAgentContinueMessage(
  context: IpcContext,
  homeProjectId: string,
  workflow: Workflow,
  template: string,
  reason: WorkflowAgentContinueReason,
): Promise<string | null> {
  // Loaded on use: the service ends workflow agents, so a static import here
  // would close a cycle through `workflow-agent.ts`.
  const { readWorkflow } = await import('./workflow-service');
  let savedPlan: string;
  try {
    const view = readWorkflow(context, homeProjectId, workflow.id);
    if (view.tasks.length === 0) return null;
    savedPlan = escapeXml(formatWorkflow(view));
  } catch (error) {
    workflowEngineReporter.report(error, { tags: { stage: 'plan_read' } });
    console.warn('[WORKFLOW-AGENT] Could not read the saved plan for a new conversation:', error);
    // A workflow that is gone has no plan to protect, and its start is refused elsewhere.
    if (isExpectedFailure(error)) return null;
    // The read failed, so whether a plan is saved is not known. Answering "none" gave the
    // agent the first message of a new workflow: it planned from the brief again, and its
    // save replaced every task the user had shaped. So it is told to read the plan itself
    // before it saves anything.
    return [
      buildWorkflowAgentFirstMessage(context, homeProjectId, workflow, template),
      '',
      `This workflow may already have a saved plan, ${CONTINUE_ORIGINS[reason]}, and it could not be read for this message. Read it first with kangentic_get_workflow, and save nothing until you have: saving replaces the whole plan, so keep every task you are not changing. If it cannot be read, tell the user and stop.`,
    ].join('\n');
  }
  const firstMessage = buildWorkflowAgentFirstMessage(context, homeProjectId, workflow, template);
  const origin = CONTINUE_ORIGINS[reason];
  const toBuildOn = 'Build on it instead of planning again: saving replaces the whole plan, so keep every task you are not changing. Reply in one line that you have the plan, and ask what the user wants to change.';
  const inlineMessage = [
    firstMessage,
    '',
    '<saved_plan>',
    savedPlan,
    '</saved_plan>',
    `This workflow already has the plan in <saved_plan>, ${origin}. ${toBuildOn}`,
  ].join('\n');
  // The message rides the command line, 8,191 characters under a cmd.exe
  // shell, and a long plan would leave the start that continues it unable to
  // start. The first message counts too: a board with many columns or a long
  // custom template fills much of that line by itself. Measured as the command
  // line carries it, where a cmd host writes each `%` as four characters. Past
  // the budget the agent reads the plan itself; `kangentic_get_workflow`
  // answers with its own workflow's.
  if (commandLineLength(inlineMessage) > INLINE_PROMPT_BUDGET) {
    return [
      firstMessage,
      '',
      `This workflow already has a saved plan, ${origin}. Read it first with kangentic_get_workflow. ${toBuildOn}`,
    ].join('\n');
  }
  return inlineMessage;
}
