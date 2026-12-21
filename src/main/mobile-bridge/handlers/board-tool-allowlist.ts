/**
 * The `tool` field a phone's `board-tool-read`/`board-tool-write` request
 * names is the INTERNAL command-registry key from
 * src/main/agent/commands/index.ts (`commandHandlers`, e.g. 'create_task',
 * 'update_task'), not a public MCP tool name. Despite the "tool"/"params"
 * shape, this is NOT the MCP protocol - no agent, LLM, or JSON-RPC
 * round-trip is involved anywhere in this path. It routes straight into
 * `commandHandlers`, reusing the exact same handlers + board-mutation
 * side-effect fan-out the actual MCP server also happens to dispatch into,
 * without re-deriving the `register*Tools` layer's zod schemas, defaulting,
 * rate limiting, or LLM-facing prose formatting - the same kind of direct
 * reuse read-board/move-task/etc. do against their own repositories/
 * handleTaskMove. This exists for the long tail of task/backlog CRUD
 * (create, edit, delete, link PR, ...) that does not warrant a bespoke
 * verb each.
 *
 * Deliberately excluded rather than reachable-by-omission:
 * - `move_task`, `reorder_tasks`, `list_tasks`, `list_columns`, `list_backlog` -
 *   NOT unsafe, but duplicates: the dedicated `move-task` and `read-board` verbs
 *   already cover moving a task and listing tasks/columns/backlog, with a
 *   cleaner contract (swimlaneId not column-name resolution; full Task/
 *   Swimlane objects, not LLM-prose-oriented summaries) and, for
 *   read-board, a live subscription these one-shot tools do not have.
 *   `move-task` carries a `targetPosition`, so within-column placement is
 *   already a phone capability through it; `reorder_tasks` would be a second
 *   contract for that same action, differing only in doing a whole column at
 *   once. If bulk re-sequencing from a phone is ever wanted, it belongs in
 *   `move-task`'s verb family with a real schema, not reached by omission here.
 *   Keeping them reachable through BOTH paths would mean two different
 *   contracts for the same action with no reason to prefer one - excluding
 *   them here keeps exactly one path per capability.
 * - `query_db` (raw SQL escape hatch - the research doc's explicit
 *   "minus code-execution verbs (no devtools/browser/raw-query_db)").
 * - `create_column` / `delete_column` - board STRUCTURE, not task CRUD, which is
 *   what this path exists for. Both are also the worst fit for a path that
 *   skips the `register*Tools` zod layer: `board-tool.ts` validates only that
 *   `params` is an object, so `delete_column`'s `params.column as string` and
 *   `create_column`'s 13 `String()`/`Number()`/`Boolean()` coercions would take
 *   arbitrary JSON with no narrowing. Reshaping a board from a phone is not a
 *   capability anyone has asked for; if it is ever wanted, give it a bespoke
 *   verb with its own schema rather than reaching it by omission here.
 * - Everything NOT in `commandHandlers` at all: the `kangentic_browser_*`
 *   family and the dev-only `kangentic_devtools_*` family are registered
 *   through entirely separate registries, never through `commandHandlers` -
 *   so building this allowlist FROM `commandHandlers`'s keys excludes them
 *   for free, with no separate name-matching needed. The same is true of
 *   the diagnostics tools (`tail_logs`, `get_recent_crashes`,
 *   `get_process_metrics`, `get_ipc_log`, `list_worktrees`) and the
 *   remaining cross-project tools (`list_projects`, unified `search`,
 *   `move_task_to_project`) - none of them are `commandHandlers` entries,
 *   so none of them are reachable here.
 */
import { BOARD_TOOL_READ_NAMES, BOARD_TOOL_WRITE_NAMES } from '@kangentic/protocol';
import { commandHandlers } from '../../agent/commands';

export type BoardToolAccess = 'read' | 'mutate';

/**
 * Every `commandHandlers` key EXCEPT the excluded set below, classified
 * read vs mutate. The classification itself is the protocol package's
 * BOARD_TOOL_READ_NAMES / BOARD_TOOL_WRITE_NAMES tuples (the phone types
 * its `tool` field from the same source), so the two sides cannot drift;
 * `board-tool-allowlist.test.ts` fails if a new `commandHandlers` entry is
 * added without a classification (or exclusion), or if the protocol tuples
 * drift from `commandHandlers`'s actual key set.
 */
export const MOBILE_BOARD_TOOL_ACCESS: Readonly<Record<string, BoardToolAccess>> = Object.fromEntries([
  ...BOARD_TOOL_READ_NAMES.map((name): [string, BoardToolAccess] => [name, 'read']),
  ...BOARD_TOOL_WRITE_NAMES.map((name): [string, BoardToolAccess] => [name, 'mutate']),
]);

/** query_db is unsafe; create_column/delete_column are unvalidated board-structure edits; the four prompt tools and the four automation tools are desktop configuration with no phone surface; move_task/reorder_tasks/list_tasks/list_columns/list_backlog are safe but duplicate the dedicated move-task/read-board verbs - see the module doc comment. */
export const MOBILE_EXCLUDED_BOARD_TOOLS: ReadonlySet<string> = new Set([
  'query_db',
  'create_column',
  'delete_column',
  'move_task',
  'reorder_tasks',
  'list_tasks',
  'list_columns',
  'list_backlog',
  // Dev-server port reservations are about processes on the DEVELOPER'S
  // machine: an agent asks for ports it is about to bind, and the answer is
  // only meaningful next to the dev servers themselves. There is nothing for a
  // phone to do with one, and reserving from a phone would take a port out of
  // the pool with nothing ever binding it. Excluded rather than classified, so
  // neither name has to enter the published protocol tuples.
  'reserve_dev_ports',
  'check_dev_ports',
  // An agent moving its OWN session to another account: it acts on the caller's task, which a
  // phone call has none of. A person switches accounts in Settings > Accounts.
  'switch_account',
  // Linking a task to its tracker issue is a manual step in the edit form or an agent's call
  // (#1089). Nothing on a phone offers it, and a phone cannot ask a tracker whether the issue
  // exists, so there is no surface to give it. Excluded rather than classified, so the name
  // stays out of the published protocol tuples and needs no protocol release.
  'link_issue',
  // Saved prompts are project settings the desktop edits in Settings > Prompts and sends from its
  // own menus. Nothing on a phone shows them, and a phone call skips the tools' zod layer, so all
  // four stay off, and out of the published protocol tuples.
  'list_prompts',
  'create_prompt',
  'update_prompt',
  'delete_prompt',
  // A column's automations are board CONFIGURATION, the same class as
  // create_column / delete_column above, and `run_automation` is a bare
  // execute verb on top of it. Two separate reasons to keep both off this
  // path. `set_automations` authors a `run_script` row, which is a script the
  // DESKTOP runs on the next move into that column, so writing one from a
  // phone is the code-execution line this path already refuses at `query_db`,
  // with a delay in front of it. `run_automation` takes the task lock and
  // executes one immediately; a phone CAN already trigger a column's scripts
  // by moving a card there through the `move-task` verb, but that runs what
  // the user authored on the desktop, at a moment the board explains.
  //
  // The two reads come off with them rather than being classified, because
  // nothing on a phone renders an automation: this whole feature's surface is
  // the desktop Column Manager. Excluding them also keeps four names out of
  // the published protocol tuples, the same call `reserve_dev_ports` made. A
  // phone automations view, if anyone ever wants one, gets a bespoke verb with
  // a real schema rather than arriving by omission here.
  'list_automations',
  'set_automations',
  'get_automation_runs',
  'run_automation',
  // Workflows. The phone reads them (list_workflows, get_workflow) and pauses
  // or resumes one (classified in the protocol tuples); everything else stays
  // on the desktop. Planning one (save, add task, link, unlink, routes,
  // remove, the project access its agent asks for) is the workflow agent's
  // job beside the canvas, where the plan can be seen whole. A phone sends a
  // paused workflow's card back to To Do by dragging it (`move-task`), so the
  // send-back tool stays off too. Start is the
  // plan's approval, made where the plan is on screen, and delete cannot be
  // undone: both stay with the desktop's Workflows view and its confirms.
  // Rename is an agent's fix to its own workflow's name; a phone has no rename
  // control, and classifying it would put a new name in the protocol tuples.
  'save_workflow',
  'rename_workflow',
  'start_workflow',
  'add_workflow_task',
  'link_workflow_tasks',
  'unlink_workflow_tasks',
  'set_task_route',
  'remove_from_workflow',
  'send_workflow_task_to_todo',
  'request_project_access',
  'delete_workflow',
  // Local artifacts (#1370). A save names a file where the agent runs, and a
  // list or read answers with folders there, none of which a phone can open.
  // A picture is a file written there too, an open moves a desktop window's
  // view, and a rename or delete acts on artifacts a phone has no screen for.
  // A kit capture reads the desktop's Browser pane and writes into the drawing folder.
  // A notes relay is the task's own agent passing the owner's words on, and a
  // phone is never that agent.
  'artifact_save',
  'artifact_original',
  'artifact_kit',
  'artifact_list',
  'artifact_read',
  'artifact_picture',
  'artifact_rename',
  'artifact_delete',
  'artifact_open',
  'artifact_notes',
  // A rule needs the owner's note or message as its source, which a phone's call has no session to show.
  'design_guide',
]);

/** True only for a `commandHandlers` key that is both classified here and not on the exclusion list. */
export function isKnownMobileBoardTool(tool: string): boolean {
  return tool in commandHandlers && !MOBILE_EXCLUDED_BOARD_TOOLS.has(tool) && tool in MOBILE_BOARD_TOOL_ACCESS;
}

/** Deny-by-default: an unknown tool, or a known tool whose access class does not match the requested verb, is refused. */
export function isBoardToolAllowedForVerb(tool: string, verb: 'board-tool-read' | 'board-tool-write'): boolean {
  if (!isKnownMobileBoardTool(tool)) return false;
  const access = MOBILE_BOARD_TOOL_ACCESS[tool];
  return verb === 'board-tool-read' ? access === 'read' : access === 'mutate';
}
