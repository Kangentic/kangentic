/**
 * Single source of truth for the user-facing MCP tool catalogue.
 *
 * The Kangentic MCP server registers tools across the `*-tools.ts` files in
 * `src/main/agent/mcp-http/`. Two surfaces enumerate those tools for humans:
 * the Settings -> MCP Server tool list (`McpServerTab.tsx`) and the
 * `docs/integrations/mcp-server/` concepts. Before this manifest existed both hardcoded their own
 * copies and drifted: the panel listed 10 of 46 registered tools.
 *
 * This manifest is the one list both the panel and the parity test read, so
 * the catalogue cannot silently drift from the registrations again. Every
 * registered tool MUST have an entry here, and every entry MUST name a real
 * registered tool. `tests/unit/mcp-tool-list-parity.test.ts` enforces both
 * directions plus a heading in one of the `docs/integrations/mcp-server/` concepts; the convention is
 * documented in `.claude/rules/mcp-tool-list-parity.md`.
 *
 * The panel renders every entry as a cell in its `category`'s group, in
 * `MCP_TOOL_CATEGORIES` order, so the complete tool catalogue is listed
 * (the dev-leaning diagnostics group sorts last and starts closed). The array below is ordered
 * to mirror that grouping; `category`, not array position, is what drives the
 * panel grouping.
 *
 * Each panel cell deep-links to its entry on the live docs page
 * (`MCP_SERVER_DOCS_URL`) via `mcpToolDocsUrl(tool.name)`; the docs page uses
 * one anchor per tool named after the registered tool, so the link is derived
 * from `name` with no per-tool hardcoding.
 */

import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { DOCS_URLS } from '../../../shared/docs-links';

export type McpToolCategoryId = 'tasks' | 'artifacts' | 'board' | 'workflows' | 'sessions' | 'browser' | 'diagnostics';

export interface McpToolManifestEntry {
  /** Registered tool name. MUST match a registerTool('...') literal under src/main/agent/mcp-http/*-tools.ts. */
  name: string;
  /** User-facing label shown in the settings panel, e.g. 'Create Task'. */
  label: string;
  /** One-line user-facing blurb. */
  blurb: string;
  /** Grouping for the panel and docs. */
  category: McpToolCategoryId;
}

export interface McpToolCategory {
  id: McpToolCategoryId;
  /** Sentence case, like every settings label. Resolved where the panel renders it. */
  label: MessageDescriptor;
  /** The panel shows this group closed on every visit: dev-leaning tools most users never open. */
  startsClosed?: boolean;
}

/** Categories in panel render order. The diagnostics group sorts last and starts closed. */
export const MCP_TOOL_CATEGORIES: McpToolCategory[] = [
  { id: 'tasks', label: msg`Tasks` },
  { id: 'artifacts', label: msg`Artifacts` },
  { id: 'board', label: msg`Board` },
  { id: 'workflows', label: msg`Workflows` },
  { id: 'sessions', label: msg`Sessions` },
  { id: 'browser', label: msg`Browser automation` },
  { id: 'diagnostics', label: msg`Diagnostics`, startsClosed: true },
];

export const MCP_TOOL_MANIFEST: McpToolManifestEntry[] = [
  // ── Tasks (task-tools.ts) - operations on individual tasks ──
  { name: 'kangentic_create_task', label: 'Create Task', blurb: 'add a task to any board column or the backlog', category: 'tasks' },
  { name: 'kangentic_list_tasks', label: 'List Tasks', blurb: 'browse tasks, optionally filtered by column', category: 'tasks' },
  { name: 'kangentic_search_tasks', label: 'Search Tasks', blurb: 'keyword search across board and backlog tasks', category: 'tasks' },
  { name: 'kangentic_find_task', label: 'Find Task', blurb: 'look up a task by ID, branch, title, or PR number, with its summary, linked commits, and changed files', category: 'tasks' },
  { name: 'kangentic_get_task_report', label: 'Task Report', blurb: 'a task\'s route through the columns, its span, every linked commit, and each changed file with its lines', category: 'tasks' },
  { name: 'kangentic_get_current_task', label: 'Current Task', blurb: 'resolve the task for the current directory or branch, with its branch, PR, and what the Knowledge Graph knows about it', category: 'tasks' },
  { name: 'kangentic_get_task_stats', label: 'Task Stats', blurb: 'token usage, cost, duration, lines changed, and the subagent-type breakdown per task', category: 'tasks' },
  { name: 'kangentic_update_task', label: 'Update Task', blurb: 'edit title, description (full, in-place find/replace, or append), PR info, agent, model, effort, permission mode, run mode, priority, labels, base branch, worktree, attachments, and whether column automations run for it', category: 'tasks' },
  { name: 'kangentic_move_task', label: 'Move Task', blurb: 'move a task between columns and place it at a slot, running the same lifecycle as a drag', category: 'tasks' },
  { name: 'kangentic_reorder_tasks', label: 'Reorder Tasks', blurb: 'set the top-to-bottom order of tasks within one column', category: 'tasks' },
  { name: 'kangentic_move_task_to_project', label: 'Move Task to Project', blurb: 'move a task to another project, once you say yes if it was started', category: 'tasks' },
  { name: 'kangentic_link_pr', label: 'Link PR', blurb: 'resolve and attach a task pull request by its URL, number, branch, commit, or pushed branch', category: 'tasks' },
  { name: 'kangentic_link_issue', label: 'Link Issue', blurb: 'link a tracker issue or another pull request to a task by its URL or #number, or take one off', category: 'tasks' },
  { name: 'kangentic_delete_task', label: 'Delete Task', blurb: 'permanently remove a task, its attachments, and session records', category: 'tasks' },
  { name: 'kangentic_remove_task_attachment', label: 'Remove Attachment', blurb: 'detach a file from a board task or backlog item by attachment ID', category: 'tasks' },
  // ── Artifacts (artifact-tools.ts) - a task's local pages and canvases ──
  { name: 'kangentic_artifact_save', label: 'Save Artifact', blurb: 'save an HTML page or a design canvas to the task as a new version, kept in the project and off the web', category: 'artifacts' },
  { name: 'kangentic_artifact_original', label: 'Save Original', blurb: 'save the page in the agent\'s browser, or a screenshot, as the Original a design starts from', category: 'artifacts' },
  { name: 'kangentic_artifact_kit', label: 'Capture Design Kit', blurb: 'keep the app\'s stylesheet and markup from the agent\'s browser as files a real drawing is built from', category: 'artifacts' },
  { name: 'kangentic_artifact_list', label: 'List Artifacts', blurb: 'a task\'s local artifacts with their versions and sizes', category: 'artifacts' },
  { name: 'kangentic_artifact_read', label: 'Read Artifact', blurb: 'where one version\'s files are, and the boards a canvas lists', category: 'artifacts' },
  { name: 'kangentic_artifact_picture', label: 'Artifact Picture', blurb: 'save a PNG of a board, saved or not yet, or one part of it, as Copy image grabs one', category: 'artifacts' },
  { name: 'kangentic_artifact_rename', label: 'Rename Artifact', blurb: 'change the title an artifact\'s card shows', category: 'artifacts' },
  { name: 'kangentic_artifact_delete', label: 'Delete Artifact', blurb: 'delete an artifact, one version, or every version before one', category: 'artifacts' },
  { name: 'kangentic_artifact_open', label: 'Show Artifact', blurb: 'switch the task\'s Artifacts view to an artifact and version, without opening a window', category: 'artifacts' },
  { name: 'kangentic_artifact_notes', label: 'Relay Notes', blurb: 'send the owner\'s pick or notes on a saved design version to the task\'s Design agent', category: 'artifacts' },
  { name: 'kangentic_design_guide', label: 'Design Guide', blurb: 'keep what you say about presenting designs as a rule in the design guide', category: 'artifacts' },

  // ── Board (columns from task-tools.ts, backlog from session-tools.ts, projects/search from project-tools.ts + search-tools.ts) ──
  { name: 'kangentic_list_columns', label: 'List Columns', blurb: 'see every board column with its task counts', category: 'board' },
  { name: 'kangentic_get_column_detail', label: 'Column Detail', blurb: 'automation, permission mode, and config for a column', category: 'board' },
  { name: 'kangentic_update_column', label: 'Update Column', blurb: 'rename, recolor, and configure a column automation', category: 'board' },
  { name: 'kangentic_create_column', label: 'Create Column', blurb: 'add a board column, placed before Done by default', category: 'board' },
  { name: 'kangentic_delete_column', label: 'Delete Column', blurb: 'remove an empty, non-role column and every reference to it', category: 'board' },
  { name: 'kangentic_list_automations', label: 'List Automations', blurb: 'what runs when a task enters or leaves each column, and whether it can', category: 'board' },
  { name: 'kangentic_set_automations', label: 'Set Automations', blurb: 'replace one column\'s ordered list of messages, scripts, webhooks, and notifications', category: 'board' },
  { name: 'kangentic_get_automation_runs', label: 'Automation Runs', blurb: 'the run log for a task or a column: what ran, when, and why it failed', category: 'board' },
  { name: 'kangentic_run_automation', label: 'Run Automation', blurb: 'run one automation now against a task\'s current state', category: 'board' },
  // ── Workflows (workflow-tools.ts) - linked tasks that run on their own ──
  { name: 'kangentic_list_workflows', label: 'List Workflows', blurb: 'this project\'s workflows with their state and progress', category: 'workflows' },
  { name: 'kangentic_get_workflow', label: 'Get Workflow', blurb: 'one workflow\'s tasks, routes, links and revision', category: 'workflows' },
  { name: 'kangentic_save_workflow', label: 'Save Workflow', blurb: 'create a workflow or replace its plan before it starts', category: 'workflows' },
  { name: 'kangentic_start_workflow', label: 'Start Workflow', blurb: 'create its tasks and let them start as their blockers finish', category: 'workflows' },
  { name: 'kangentic_pause_workflow', label: 'Pause Workflow', blurb: 'pause every agent in a running workflow at once', category: 'workflows' },
  { name: 'kangentic_resume_workflow', label: 'Resume Workflow', blurb: 'resume a paused workflow where each task left off', category: 'workflows' },
  { name: 'kangentic_rename_workflow', label: 'Rename Workflow', blurb: 'rename a workflow, started or not', category: 'workflows' },
  { name: 'kangentic_add_workflow_task', label: 'Add Workflow Task', blurb: 'add a task to a started workflow', category: 'workflows' },
  { name: 'kangentic_link_workflow_tasks', label: 'Link Workflow Tasks', blurb: 'make a waiting task wait for another to reach Done', category: 'workflows' },
  { name: 'kangentic_unlink_workflow_tasks', label: 'Unlink Workflow Tasks', blurb: 'remove a link between two workflow tasks', category: 'workflows' },
  { name: 'kangentic_set_task_route', label: 'Set Task Route', blurb: 'change which columns a workflow task visits', category: 'workflows' },
  { name: 'kangentic_remove_from_workflow', label: 'Remove from Workflow', blurb: 'make a workflow task an ordinary task again', category: 'workflows' },
  { name: 'kangentic_send_workflow_task_to_todo', label: 'Send Back to To Do', blurb: 'send a paused workflow\'s task back to To Do, keeping its links', category: 'workflows' },
  { name: 'kangentic_request_project_access', label: 'Request Project Access', blurb: 'let a workflow agent read another project\'s code', category: 'workflows' },
  { name: 'kangentic_delete_workflow', label: 'Delete Workflow', blurb: 'delete a workflow, leaving unfinished tasks as ordinary ones or deleting those never started', category: 'workflows' },
  { name: 'kangentic_list_board_profiles', label: 'List Board Profiles', blurb: 'see the board\'s named per-column agent/model/effort presets', category: 'board' },
  { name: 'kangentic_create_board_profile', label: 'Create Board Profile', blurb: 'add a named preset of per-column agent/model/effort settings', category: 'board' },
  { name: 'kangentic_update_board_profile', label: 'Update Board Profile', blurb: 'rename a profile or retune its per-column settings, across projects', category: 'board' },
  { name: 'kangentic_delete_board_profile', label: 'Delete Board Profile', blurb: 'remove a profile; tasks riding it fall back to each column\'s own settings', category: 'board' },
  { name: 'kangentic_list_prompts', label: 'List Prompts', blurb: 'see the project\'s saved prompts in menu order, with their messages', category: 'board' },
  { name: 'kangentic_create_prompt', label: 'Create Prompt', blurb: 'save a message the user sends often to the Prompts menu', category: 'board' },
  { name: 'kangentic_update_prompt', label: 'Update Prompt', blurb: 'rename, rewrite, re-icon, move or rescope a saved prompt, a starter included', category: 'board' },
  { name: 'kangentic_delete_prompt', label: 'Delete Prompt', blurb: 'remove a saved prompt from the Prompts menu', category: 'board' },
  { name: 'kangentic_board_summary', label: 'Board Summary', blurb: 'counts, label vocabulary, active sessions, and aggregate cost across the board', category: 'board' },
  { name: 'kangentic_get_usage_stats', label: 'Usage Stats', blurb: 'tokens, cost, burn rate, and by-model / by-agent / by-effort / by-subagent-type usage for a project or all projects over a time range', category: 'board' },
  { name: 'kangentic_list_backlog', label: 'List Backlog', blurb: 'see items staged in the backlog', category: 'board' },
  { name: 'kangentic_promote_backlog', label: 'Promote Backlog', blurb: 'move backlog items onto the board as tasks', category: 'board' },
  { name: 'kangentic_update_backlog_item', label: 'Update Backlog Item', blurb: 'edit a backlog item title, description, priority, labels, or attachments', category: 'board' },
  { name: 'kangentic_delete_backlog_item', label: 'Delete Backlog Item', blurb: 'permanently remove a backlog item and its attachments', category: 'board' },
  { name: 'kangentic_list_projects', label: 'List Projects', blurb: 'every Kangentic project registered on this machine', category: 'board' },
  { name: 'kangentic_register_project', label: 'Register Project', blurb: 'add an existing git folder as a new project', category: 'board' },
  { name: 'kangentic_update_project', label: 'Update Project', blurb: 'rename a project, reorder it, or move it between groups', category: 'board' },
  { name: 'kangentic_delete_project', label: 'Delete Project', blurb: 'delete a project and keep its repository, once you say yes', category: 'board' },
  { name: 'kangentic_create_board', label: 'Create Board', blurb: 'add a board to a project, new or as a copy of another board', category: 'board' },
  { name: 'kangentic_update_board', label: 'Update Board', blurb: 'rename or reorder a board', category: 'board' },
  { name: 'kangentic_delete_board', label: 'Delete Board', blurb: 'delete a board and its tasks once you say yes', category: 'board' },
  { name: 'kangentic_create_group', label: 'Create Group', blurb: 'add a project group to the left panel', category: 'board' },
  { name: 'kangentic_update_group', label: 'Update Group', blurb: 'rename or reorder a group', category: 'board' },
  { name: 'kangentic_delete_group', label: 'Delete Group', blurb: 'delete a group and keep its projects, once you say yes', category: 'board' },
  { name: 'kangentic_search', label: 'Search', blurb: 'unified search across tasks, backlog, session events, projects, past conversations (by meaning or keyword), and commits, or tasks ranked by a topic or by how like one task they are', category: 'board' },

  // ── Sessions (session-tools.ts, steering-tools.ts) - per-task session history,
  //    transcripts, handoff, and the one write-side tool that steers a live session ──
  { name: 'kangentic_list_sessions', label: 'List Sessions', blurb: 'session records for a task with timings, cost, and exit info', category: 'sessions' },
  { name: 'kangentic_get_session_history', label: 'Session History', blurb: 'read the native agent session transcript file for a task', category: 'sessions' },
  { name: 'kangentic_get_session_files', label: 'Session Files', blurb: 'absolute paths to a session activity, status, and history files', category: 'sessions' },
  { name: 'kangentic_get_session_events', label: 'Session Events', blurb: 'parsed activity events from a session log', category: 'sessions' },
  { name: 'kangentic_get_activity_intervals', label: 'Activity Intervals', blurb: 'durable history of active vs idle time for a task, its Design agent, or a session', category: 'sessions' },
  { name: 'kangentic_reserve_dev_ports', label: 'Reserve Dev Ports', blurb: 'claim free TCP ports before starting a dev server, so concurrent agents never collide', category: 'sessions' },
  { name: 'kangentic_check_dev_ports', label: 'Check Dev Ports', blurb: 'which ports a task holds, and what is actually listening', category: 'sessions' },
  { name: 'kangentic_switch_account', label: 'Switch Account', blurb: 'restart the calling task\'s session on another listed account, instead of a /login', category: 'sessions' },
  { name: 'kangentic_get_handoff_context', label: 'Handoff Context', blurb: 'the most recent cross-agent handoff record for a task', category: 'sessions' },
  { name: 'kangentic_get_transcript', label: 'Get Transcript', blurb: 'read what the agent on another task or project said', category: 'sessions' },
  { name: 'kangentic_send_session_message', label: 'Send Session Message', blurb: 'send a message to another task\'s agent to steer it, held for its next agent when none is running', category: 'sessions' },
  { name: 'kangentic_resume_task', label: 'Resume Task', blurb: 'at the owner\'s request, resume a paused task\'s agent with a message in its opening', category: 'sessions' },
  { name: 'kangentic_wait_for_turn', label: 'Wait For Turn', blurb: 'wait until another task\'s agent or Design agent finishes its turn, and say how it ended', category: 'sessions' },
  { name: 'kangentic_get_session_messages_sent', label: 'Sent Session Messages', blurb: 'log of messages sent into a session, and whether each landed', category: 'sessions' },
  { name: 'kangentic_mark_background_service', label: 'Mark Background Service', blurb: 'let a dev server or watcher the agent left running stop keeping its task busy', category: 'sessions' },
  { name: 'kangentic_get_shell_output', label: 'Get Shell Output', blurb: 'read the recent output of the shell pane beside the agent, never type into it', category: 'sessions' },

  // ── Browser Automation (browser-tools.ts) ──
  { name: 'kangentic_browser_list_panes', label: 'List Browser Panes', blurb: 'open embedded Browser panes and their URLs', category: 'browser' },
  { name: 'kangentic_browser_open_pane', label: 'Open Browser Pane', blurb: "open the agent's own task Browser pane and load a URL, saying why: beside the terminal for you, behind it for its own work", category: 'browser' },
  { name: 'kangentic_browser_close_pane', label: 'Close Browser Pane', blurb: 'put Browser panes and detached Browser windows away, one or all in the project', category: 'browser' },
  { name: 'kangentic_browser_navigate', label: 'Navigate', blurb: 'point a task Browser pane at a URL', category: 'browser' },
  { name: 'kangentic_browser_screenshot', label: 'Screenshot', blurb: 'capture the Browser pane as an image', category: 'browser' },
  { name: 'kangentic_browser_screenshot_element', label: 'Screenshot Element', blurb: 'capture a single element in the Browser pane', category: 'browser' },
  { name: 'kangentic_browser_query_dom', label: 'Query DOM', blurb: 'get the HTML and box of an element', category: 'browser' },
  { name: 'kangentic_browser_query_all', label: 'Query All', blurb: 'measure every element matching a selector', category: 'browser' },
  { name: 'kangentic_browser_bounding_box', label: 'Bounding Box', blurb: 'the CDP box model of an element', category: 'browser' },
  { name: 'kangentic_browser_console', label: 'Browser Console', blurb: 'read recent console messages from the pane', category: 'browser' },
  { name: 'kangentic_browser_wait', label: 'Wait', blurb: 'wait for an element or text to appear', category: 'browser' },
  { name: 'kangentic_browser_click', label: 'Click', blurb: 'click an element or a point in the pane', category: 'browser' },
  { name: 'kangentic_browser_type', label: 'Type', blurb: 'type text into the Browser pane', category: 'browser' },
  { name: 'kangentic_browser_keypress', label: 'Keypress', blurb: 'send a key or chord to the pane', category: 'browser' },
  { name: 'kangentic_browser_drag', label: 'Drag', blurb: 'drag from one element to another', category: 'browser' },
  { name: 'kangentic_browser_hover', label: 'Hover', blurb: 'move the pointer over an element without clicking', category: 'browser' },
  { name: 'kangentic_browser_scroll', label: 'Scroll', blurb: 'scroll the page or an element by a wheel delta', category: 'browser' },
  { name: 'kangentic_browser_select_option', label: 'Select Option', blurb: 'choose a value in a native dropdown', category: 'browser' },
  { name: 'kangentic_browser_drop_files', label: 'Drop Files', blurb: 'drop real files onto a drop zone or file input', category: 'browser' },
  { name: 'kangentic_browser_history', label: 'History', blurb: 'go back or forward in the pane history', category: 'browser' },
  { name: 'kangentic_browser_network', label: 'Network Requests', blurb: 'list the requests the page made, with status and timing', category: 'browser' },
  { name: 'kangentic_browser_handle_dialog', label: 'Handle Dialog', blurb: 'decide how alert / confirm / prompt are answered', category: 'browser' },
  { name: 'kangentic_browser_set_viewport', label: 'Set Viewport', blurb: 'render the pane at a chosen width and height', category: 'browser' },
  { name: 'kangentic_browser_throttle', label: 'Throttle', blurb: 'slow the network or CPU, or hold chosen requests', category: 'browser' },
  { name: 'kangentic_browser_pop_out', label: 'Pop Out Browser', blurb: 'detach the Browser pane into its own window', category: 'browser' },
  { name: 'kangentic_browser_dock', label: 'Dock Browser', blurb: 'put a detached Browser window back in the task', category: 'browser' },
  { name: 'kangentic_browser_eval', label: 'Eval', blurb: 'evaluate JavaScript in the page (off by default)', category: 'browser' },

  // ── Diagnostics (diagnostics-tools.ts; query_db from session-tools.ts) - dev-leaning, rendered last ──
  { name: 'kangentic_query_db', label: 'Query Database', blurb: 'run a read-only SQL query against the project database', category: 'diagnostics' },
  { name: 'kangentic_tail_logs', label: 'Tail Logs', blurb: 'read recent lines from the Kangentic console log', category: 'diagnostics' },
  { name: 'kangentic_get_recent_crashes', label: 'Recent Crashes', blurb: 'list recent crash records with source-mapped stacks', category: 'diagnostics' },
  { name: 'kangentic_get_process_metrics', label: 'Process Metrics', blurb: 'memory and CPU per Electron process', category: 'diagnostics' },
  { name: 'kangentic_get_ipc_log', label: 'IPC Log', blurb: 'recent IPC traffic with timings and errors', category: 'diagnostics' },
  { name: 'kangentic_list_worktrees', label: 'List Worktrees', blurb: 'enumerate worktrees with branch and dirty state', category: 'diagnostics' },
];

/** Live docs reference for the MCP server. Each tool's heading anchor is its registered name. */
export const MCP_SERVER_DOCS_URL = DOCS_URLS.mcpServer;

/** Deep link to a tool's entry on the docs page. Anchor = manifest/registered tool name. */
export function mcpToolDocsUrl(toolName: string): string {
  return `${MCP_SERVER_DOCS_URL}#${toolName}`;
}
