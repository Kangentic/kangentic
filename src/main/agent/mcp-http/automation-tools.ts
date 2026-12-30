import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { callHandler, withProject, BOARD_SELECTOR_DESCRIPTION, PROJECT_SELECTOR_DESCRIPTION } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import {
  AUTOMATION_MANIFEST,
  AUTOMATION_TRIGGERS,
  DEFAULT_SCRIPT_TIMEOUT_MINUTES,
  stableAutomationTypes,
} from '../../../shared/automations/automation-manifest';
import {
  AGENT_CONDITION_MAX_LENGTH,
  TEXT_MATCH_MAX_PATTERNS,
  TEXT_MATCH_MAX_PATTERN_LENGTH,
} from '../../../shared/automations/final-line-match';
import type { RequestResolver } from './project-resolver';

/** The manifest's own bounds for the script budget, so this tool cannot drift from the dialog. */
const SCRIPT_TIMEOUT_FIELD = AUTOMATION_MANIFEST.run_script.fields
  .find((field) => field.key === 'timeoutMinutes') ?? { min: 1, max: 120 };

/**
 * The types an agent may write. Built from the manifest rather than restated,
 * so a new adapter is offered the day it registers and a retired one stops
 * being offered the day it is removed. `send_command` rides along as the one
 * accepted alias: it was this type's id before its field became `message`, and
 * an older skill still spells it that way.
 */
const [FIRST_STABLE_TYPE, ...OTHER_STABLE_TYPES] = stableAutomationTypes();
const AUTOMATION_TYPE_VALUES: [string, ...string[]] = [FIRST_STABLE_TYPE, ...OTHER_STABLE_TYPES, 'send_command'];

/**
 * One automation row, in the shape `kangentic.json` uses: the reserved keys
 * (`name`, `type`, `on`, `enabled`) plus the type's own fields flat on the
 * object. Flat rather than nested under a `with` key because a row usually has
 * one field, and `{"type": "webhook", "url": "..."}` reads better than wrapping
 * it. The reserved keys are pinned by a parity test, so an adapter cannot
 * declare a field that collides with one.
 */
const AUTOMATION_ROW_SCHEMA = z.object({
  id: z.string().optional().describe('Existing automation id, to keep this row\'s identity and run history across the write. Read it from the row\'s line in kangentic_list_automations. Omit it for a new row.'),
  name: z.string().max(200).describe('Label for this automation, unique on its column ignoring case. Shown in the Column Manager and in the run log.'),
  type: z.enum(AUTOMATION_TYPE_VALUES).describe('What this automation does. send_message types a message at the column\'s agent; run_script runs a shell script in the task\'s worktree; webhook calls a URL; notify raises a desktop notification; move_to_column (on "turn_end" only) moves the task to another column with a message for the agent there, and ends the list.'),
  on: z.enum(AUTOMATION_TRIGGERS).optional().describe('When it runs: "enter" as a task ENTERS this column, "turn_end" each time the column\'s agent FINISHES A TURN there, "exit" as the task LEAVES. Defaults to "enter". On enter, To Do runs only notify and webhook, and Done runs those plus run_script, in the project checkout after the worktree is removed. Neither runs "turn_end" rows, and a row either can never run is refused.'),
  enabled: z.boolean().optional().describe('Defaults to true. A switched-off automation stays in the list and is skipped.'),
  // The schema takes a sentence or an object and refuses anything else (a list,
  // a number) in zod's words. What is inside the object is checked in the
  // handler, so that refusal names the field and the fix in our own words, and
  // the mobile bridge, which skips zod, gets the same check.
  condition: z.union([z.string().max(AGENT_CONDITION_MAX_LENGTH), z.record(z.string(), z.unknown())]).nullable().optional().describe(
    'When the row runs: a Text match, an Agent evaluation, or both in one object ({ "text": ..., "agent": ... }), and every kind given must hold. The Text match is checked first, so a miss costs no agent call. A no is not a run: the row is checked again next time. Omit or null to always run.\n'
    + '- { "agent": "the review found work the implementer can do" }: Agent evaluation, a sentence the Automation agent judges before the row runs. Needs an Automation agent set up in Settings > Workflows.\n'
    + '- { "text": "Ready for *" } or { "text": ["Ready for *", "!Ready for review"] }: Text match, checked in code with no agent call, against the last line the agent writes when its turn ends. "turn_end" rows only. Any case, punctuation and markdown ignored; * matches any text, and without one a pattern must match the whole line; a leading ! means not. The row runs when the line matches any plain pattern and no ! pattern; with only ! patterns, on any line but those. '
    + `Up to ${TEXT_MATCH_MAX_PATTERNS} patterns of ${TEXT_MATCH_MAX_PATTERN_LENGTH} characters.\n`
    + '- { "text": { "from": "user", "patterns": ["signed off*", "!*not signed off*"] } }: Text match on the messages the user sent in the turn instead of the agent\'s line, same patterns. Start the plain pattern with the phrase, because "*signed off*" also matches a question that mentions it. Each message is judged on its own, and the newest one that matches any pattern decides. Messages Kangentic typed never count. A forward row of this kind makes the column a person\'s gate: the agent never moves the card out of it. "from": "agent" is the same as the short form.\n'
    + 'A plain string is still read as { "agent": ... }.',
  ),
  // Its contents are checked in the handler, as condition's are, so the
  // refusal names the field and the mobile bridge, which skips zod, gets it.
  filter: z.record(z.string(), z.unknown()).nullable().optional().describe(
    'Which tasks the row runs for, checked in code before anything else: { "priorities": ["High", "Urgent"], "labels": ["openspec"] }. '
    + 'priorities are this project\'s priority level names (any case); labels are task labels. Each list matches any of its values, either may be left out, and both must match when both are given. '
    + 'A kind may instead be { "with": [...], "without": [...] }: with matches any of its values, without matches a task that has none of them ({ "labels": { "without": ["bug"] } } runs for every task not labeled bug). '
    + 'A task that does not match leaves no run behind. Omit or null for every task.',
  ),
  finalLine: z.string().max(TEXT_MATCH_MAX_PATTERN_LENGTH).nullable().optional().describe('Legacy: the old key for condition: { "text": ... }, one pattern, a leading ! ignored as it was then. Prefer condition.text. Give this or condition, not both.'),
  maxRuns: z.number().int().min(1).nullable().optional().describe('Frequency: the most times this row may run on one task, counted across every visit to the column since a person last moved the task to another column (a drag on the board, a move from the phone) or it last left Done. A move an agent makes, kangentic_move_task included, or an automation or workflow makes keeps the count, which is what holds a review loop to its round-trip limit. Omit or null for no limit.'),

  // The per-type fields. Every type's keys live on one object because the row
  // shape is flat; a key belonging to another type is dropped on write rather
  // than stored, so a copied row cannot smuggle a stale field through.
  message: z.string().max(4000).optional().describe('send_message: the text typed at the agent. move_to_column: the message for the agent in the column the task moves to (optional). Supports template variables ({{title}}, {{taskNumber}}, {{baseBranch}}, {{fromColumn}}, {{toColumn}}, and on "turn_end" {{agentReply}}, the agent\'s final message of its turn).'),
  targetColumn: z.string().max(200).optional().describe('move_to_column: the destination column\'s name. Omit for the next column (on the task\'s route in a workflow, else on the board). On a workflow task, a column ahead of the task that its route does not visit, skipped or past its last column, moves it to the next column on its route instead. From the route\'s last column that is Done.'),
  mode: z.enum(['immediate', 'deferred']).optional().describe('send_message: "immediate" types it as soon as the agent is ready, "deferred" waits for the agent to finish its current turn.'),
  script: z.string().max(8000).optional().describe('run_script: the script body, run in the task\'s worktree (or the project checkout when it has none, and always on Done\'s "enter"). Every template variable is also exported as a KANGENTIC_* environment variable, which is the quoting-safe way to read one.'),
  // Bounds copied from the manifest field rather than restated, so an agent can
  // set exactly what a human can in the Column Manager. They were 1..60 here
  // against the manifest's 1..120, which made the tool refuse a value the UI
  // accepts, with nothing in either place pointing at the other.
  timeoutMinutes: z.number().int()
    .min(SCRIPT_TIMEOUT_FIELD.min ?? 1)
    .max(SCRIPT_TIMEOUT_FIELD.max ?? 120)
    .optional()
    .describe(`run_script: give up after this many minutes. Defaults to ${DEFAULT_SCRIPT_TIMEOUT_MINUTES}.`),
  url: z.string().max(2000).optional().describe('webhook: the URL to call.'),
  method: z.enum(['GET', 'POST', 'PUT']).optional().describe('webhook: defaults to POST.'),
  body: z.string().max(8000).optional().describe('webhook: request body. Empty sends the default JSON envelope.'),
  headers: z.string().max(4000).optional().describe('webhook: one per line, as "Name: Value".'),
  title: z.string().max(200).optional().describe('notify: the notification title. Defaults to {{title}}.'),
  promptTemplate: z.string().max(8000).optional().describe('spawn_agent (legacy, cannot be created): the prompt a legacy Start agent row spawns with.'),
}).describe('One automation. The type\'s own fields sit flat on this object beside name/type/on/enabled.');

/**
 * Register the column automation tools.
 *
 * A column's behavior used to be two swimlane fields (`auto_command` and its
 * mode) and a table of named actions nothing could edit. It is now an ordered
 * list of typed rows per column, split into On task enter, On agent turn end
 * and On task exit. These tools
 * are how an agent reads and writes that list; `kangentic_update_column`'s
 * `autoCommand` still works and writes the first send_message enter row, which
 * covers the common case in one argument.
 */
export function registerAutomationTools(
  server: McpServer,
  resolver: RequestResolver,
  // The task whose agent is calling, resolved from the request's caller
  // segment; null for a caller with no task.
  callerTaskId: string | null = null,
): void {
  // --- kangentic_list_automations ---
  server.registerTool(
    'kangentic_list_automations',
    {
      description: 'Read what happens when a task enters a column, each time its agent finishes a turn there, and when it leaves: the ordered On task enter, On agent turn end and On task exit automations, their types, settings, Conditions (an agent\'s judgment, or a Text match on the agent\'s final line) and Frequency limits, whether each one can actually run, and each row\'s id. Omit `column` to read the whole board, which is the right first call for "what does this board do". Pair with kangentic_set_automations to change them.',
      inputSchema: z.object({
        column: z.string().optional().describe('Column name (case-insensitive, e.g. "Code Review"). Omit to read every column.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ column, board, project }) => withProject(resolver, project, (ctx) => callHandler('list_automations', {
      column: column ?? null,
      board,
    }, ctx, 'Failed to list automations')),
  );

  // --- kangentic_set_automations ---
  server.registerTool(
    'kangentic_set_automations',
    {
      description: 'Replace one column\'s automations WHOLESALE. The array you pass becomes that column\'s entire list, in order, so read the current rows with kangentic_list_automations first and send them back with your change applied. Pass [] to remove them all. Array order is the run order within each trigger group. Carry each existing row\'s `id` through so it keeps its identity and run history, which is what Frequency limits count. A row with no id keeps the identity of the row with the same name ignoring case, type and "on", or is created fresh. So carry the id when you rename a row or change its type or "on". Names must be unique within the column, ignoring case.',
      inputSchema: z.object({
        column: z.string().describe('Column name (case-insensitive) whose automations to replace.'),
        automations: z.array(AUTOMATION_ROW_SCHEMA).max(50).describe('The column\'s complete new list, in run order. This REPLACES what is there.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ column, automations, board, project }) => withProject(resolver, project, (ctx) => callHandler('set_automations', {
      column,
      board,
      automations,
    }, ctx, 'Failed to set automations')),
  );

  // --- kangentic_get_automation_runs ---
  server.registerTool(
    'kangentic_get_automation_runs',
    {
      description: 'Read the automation run log: what ran, when, whether it succeeded, and why it did not. This is how to answer "did my automation work" and how to see a failure\'s detail after the fact. Ask by task (everything that ran for one card) or by column (every run of that column\'s automations). A run left "interrupted" was in flight when Kangentic last quit; the shutdown path is synchronous, so it could not be finished, and nothing is retried automatically. An On task enter message reads "interrupted" too when a later move cancelled it before it was sent, and "failed" when its delivery failed after it was recorded as sent.',
      inputSchema: z.object({
        task: z.string().optional().describe('Task id or #number. Returns every automation run recorded for that task, newest first.'),
        column: z.string().optional().describe('Column name. Returns runs of the automations that column holds now, newest first.'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum runs to return. Defaults to 50.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ task, column, limit, board, project }) => withProject(resolver, project, (ctx) => callHandler('get_automation_runs', {
      task: task ?? null,
      column: column ?? null,
      board,
      limit,
    }, ctx, 'Failed to read automation runs')),
  );

  // --- kangentic_run_automation ---
  server.registerTool(
    'kangentic_run_automation',
    {
      description: 'Run ONE automation now, against the named task\'s CURRENT state. Use it to retry a failed automation or to test one you just wrote. Current state, not the state of the move that first ran it: the task may have moved since, and template variables such as {{toColumn}} resolve against where it is now, while {{fromColumn}} and {{trigger}} resolve empty because there is no move. It writes a fresh run row either way. It will NOT start an agent, so a send_message automation on a task with no live session is recorded skipped rather than spawning one. An On task exit send_message automation is refused: it was for the agent the task left that column with, and the task\'s session now belongs to the column it moved to. A move_to_column automation moves the task, but only while the task is still in that automation\'s column. A move_to_column automation aimed at To Do or Done, run on another task, is refused when that task holds running work, as kangentic_move_task refuses it. The error names what would be lost, and you ask the user.',
      inputSchema: z.object({
        column: z.string().describe('Column name the automation belongs to.'),
        automation: z.string().describe('Automation name on that column (case-insensitive). Read the names from kangentic_list_automations.'),
        task: z.string().describe('Task id or #number to run it against.'),
        board: z.string().optional().describe(BOARD_SELECTOR_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    // The caller rides the context, never the params (see `CommandContext.callerKind`).
    async ({ column, automation, task, board, project }) => withProject(resolver, project, (ctx) => callHandler('run_automation', {
      column,
      board,
      automation,
      task,
    }, { ...ctx, callerKind: 'agent', callerTaskId }, 'Failed to run the automation')),
  );
}
