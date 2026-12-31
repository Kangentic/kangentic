/**
 * Builds the top-level MCP `instructions` string surfaced to agents at
 * initialize time (Claude Code renders it as `## kangentic` in its
 * system prompt).
 *
 * Two jobs: (1) tell the agent how to route task-creation and other
 * cross-project tool calls when the user's prompt names a project that
 * differs from the URL-path-bound "active" project (without this guidance
 * the agent silently defaults to the active project and misfiles tasks,
 * e.g. filing a Kangentic bug into another project because that is the
 * project the Claude Code session is bound to); and (2) tell the agent
 * that the kangentic_browser_* tools are the only browser it drives,
 * advertising any Browser panes currently open in the active project.
 *
 * The registered-project list is embedded live so the agent sees real
 * routing candidates without needing a separate kangentic_list_projects
 * round-trip first. We cap the list length to keep the string short;
 * when truncated we point to kangentic_list_projects for the full set.
 */
import { sanitizeProjectName } from './handler-helpers';
import { PROJECT_TARGETING_PHRASES } from './project-mention';
import { browserPaneRegistry } from '../../browser/browser-pane-registry';
import { surfaceIsListedFor } from '../../browser/surface-reach';
import { isDesignAgentBrowserOwner } from '../../../shared/browser/browser-owner';
import type { RequestResolver } from './project-resolver';
import { designInstructionsLine, type DesignRole } from '../../artifacts/design-roles';

/** Maximum number of project names embedded in the instructions string. */
export const INSTRUCTIONS_PROJECT_LIST_CAP = 20;

/** Maximum number of open Browser panes named in the instructions string. */
export const INSTRUCTIONS_PANE_LIST_CAP = 5;

/**
 * Claude Code cuts a server's instructions at 4,096 characters by default
 * (MCP docs, "Scale with MCP tool search"), and the agent sees only the text
 * before the cut. The builder never passes it: the project list is shortened
 * first. `tests/unit/mcp-server-instructions-cap.test.ts` fails when the fixed
 * text leaves too little room for a typical list.
 */
export const MCP_INSTRUCTIONS_CHARACTER_CAP = 4096;

/** How a user's "put these in a workflow" maps to the workflow tools. */
const WORKFLOWS_LINE = 'WORKFLOWS: when the user asks to put board tasks in a workflow, or to run tasks in order, use kangentic_save_workflow (`existingTask` for a task already on the board), then kangentic_start_workflow once they ask to start. This is not your own multi-agent workflow feature.';

/** A pane URL is cut to this many characters in the instructions. */
const INSTRUCTIONS_PANE_URL_CAP = 80;

function shortenUrl(url: string): string {
  return url.length > INSTRUCTIONS_PANE_URL_CAP ? `${url.slice(0, INSTRUCTIONS_PANE_URL_CAP - 3)}...` : url;
}

/**
 * The browser policy for the `kangentic_browser_*` tools (task #977): the
 * Agent Browser is the only browser, for any page and any purpose. Every agent
 * gets this channel; an agent CLI that takes system prompt text also gets the
 * longer `BROWSER_POLICY_PROMPT`, and Claude's PreToolUse hook denies the
 * other browser servers. A live advertisement of the panes open in the active
 * project follows, so no `list_panes` round trip is needed to find them.
 */
function buildBrowserSection(activeProjectId: string | null, browserOwner: string | undefined): string[] {
  const policy = 'The Kangentic browser is the only browser you drive, for any page (localhost, staging, production or a third-party site) and any purpose: checking the app, screenshots or DOM for your own work or an artifact, comparing sites, scraping. Do NOT use mcp__playwright__* or mcp__claude-in-chrome__* tools, chrome-devtools or puppeteer MCP servers, computer use, or a Playwright/Puppeteer/Selenium script: each drives a different browser from the pane the user watches. Open a browser only when the work needs one.';
  // A Design agent's browser is a hidden page of its own (#1517), so it reads
  // its own section: nothing about a pane, a user acting in one, or the task's
  // panes, none of which are its to drive.
  if (browserOwner !== undefined && isDesignAgentBrowserOwner(browserOwner)) {
    return [
      'BROWSER (kangentic_browser_* tools):',
      policy,
      'YOUR BROWSER IS A HIDDEN PAGE OF YOUR OWN. Nobody sees it, and it is never the task\'s Browser pane, which stays with the owner and the task\'s agent. kangentic_artifact_kit and kangentic_artifact_original open it when none is open, or call kangentic_browser_open_pane with a url, a purpose and a reason. Omit sessionId and taskId on every call. Where a tool description says "the task\'s Browser pane" or "your pane", read this page. It closes when your turn ends, and the next open reloads the address it was on, so redo the clicks that led to your view. kangentic_browser_screenshot, _screenshot_element, _query_dom and _eval take saveToFile for large output. Copy or publish a screenshot from the filePath it names, never from the path your client gives the image, which needs approval. With no filePath, use saveToFile.',
      'SIGN-IN. Nobody can sign in on a hidden page, so stop at a sign-in page. Ask the owner to sign in at that address in the task\'s Browser pane, which shares your cookies, then try again.',
    ];
  }
  const lines = [
    'BROWSER (kangentic_browser_* tools):',
    policy,
    'OPEN THE PANE. If none is open, call kangentic_browser_open_pane with a url, a purpose and a reason; you do not need to ask the user, even if they closed it. A task, and a Command Terminal, has exactly ONE browser surface. Omit sessionId and taskId to drive your own surface, or pass a handle from kangentic_browser_list_panes as sessionId. kangentic_browser_screenshot, _screenshot_element, _query_dom and _eval take saveToFile for large output. Copy or publish a screenshot from the filePath it names, never from the path your client gives the image, which needs approval. With no filePath, use saveToFile. Call kangentic_browser_close_pane when done.',
    // Task #1290. Every tool's description says whether it locks the pane, so
    // this line carries only the rule. Room for it came from the surface-gone
    // and foreign-project sentences, which every tool's sessionId description says.
    'LET THE USER ACT. After asking the user to act in the pane, call only tools that say they do not lock it until they finish.',
  ];
  const panes = browserPaneRegistry
    .list()
    // A Design agent's hidden page is advertised to nobody else: it is not a pane anyone else drives.
    .filter((pane) => pane.alive && (activeProjectId == null || pane.projectId === activeProjectId) && surfaceIsListedFor(browserOwner, pane.taskId));
  if (panes.length === 1) {
    const pane = panes[0];
    lines.push(
      `A Browser pane is currently open${pane.url ? ` at ${shortenUrl(pane.url)}` : ''} (task ${pane.taskId}). Drive this pane, not a separate external browser.`,
    );
  } else if (panes.length > 1) {
    const summary = panes
      .slice(0, INSTRUCTIONS_PANE_LIST_CAP)
      .map((pane) => `task ${pane.taskId}${pane.url ? ` (${shortenUrl(pane.url)})` : ''}`)
      .join(', ');
    lines.push(
      `${panes.length} Browser panes are currently open: ${summary}. Drive one by passing its handle as sessionId or its taskId - drive these panes, not a separate external browser.`,
    );
  }
  return lines;
}

/** Who the instructions are for, and what that caller's server can do. */
interface ServerInstructionsOptions {
  /**
   * When false, the BROWSER section is omitted because the
   * `kangentic_browser_*` tools are not registered (the global policy blocks
   * them). Keeps the instructions consistent with the advertised tool set and
   * sheds the section's tokens for opt-out users. Defaults to true.
   */
  browserAutomationEnabled?: boolean;
  /** Who draws a design for this caller. Defaults to `'unset'`. */
  designRole?: DesignRole;
  /**
   * The caller's browser owner key (`callerBrowserOwner`). A Design agent's key
   * gets the section for a hidden page of its own, and no other caller is told a
   * Design agent's page exists.
   */
  browserOwner?: string;
  /**
   * False for a workflow's own planning agent, whose server has no
   * kangentic_start_workflow, so the WORKFLOWS line is left out. Defaults to true.
   */
  canStartWorkflows?: boolean;
}

export function buildServerInstructions(
  resolver: RequestResolver,
  { browserAutomationEnabled = true, designRole = 'unset', browserOwner, canStartWorkflows = true }: ServerInstructionsOptions = {},
): string {
  const projects = resolver.listProjects();
  const active = projects.find((project) => project.isActive);
  // Normalise every embedded name through the same sanitizer used by the
  // cross-project annotation (strips newlines and brackets, caps length).
  // Without this a project created with a newline in its name would
  // break the bulleted list into multiple visual entries and confuse the
  // agent about which names are real routing candidates.
  const activeLine = active
    ? `Active project (URL-path default when \`project\` is omitted): "${sanitizeProjectName(active.name)}".`
    : 'No active project is bound to this connection.';

  const lines: string[] = [
    'Kangentic MCP server. Provides task, column, backlog, and session tools for one or more Kangentic projects on this machine.',
    '',
    activeLine,
    '',
    'PROJECT ROUTING RULE (important):',
    `Tools that accept an optional \`project\` argument default to the active project above. Set \`project\` to the target project name whenever the user names a different registered project, however they phrase it. This includes phrase-embedded references: ${PROJECT_TARGETING_PHRASES.map((phrase) => `"${phrase}"`).join(', ')}. A create without \`project\` that names another project is still made here, flagged with the kangentic_move_task_to_project call that relocates it; a Backlog or non-To-Do create is refused instead.`,
    'A project can hold several boards, so "the X board" may mean a project or a board. A tool that needs one says so and lists them.',
    '',
    'LABELS WITH A LONG DESCRIPTION: a create or update call with a description of about 1KB or more can lose its labels. Set them in a separate labels-only kangentic_update_task call. Pass `labels: []` for none.',
    '',
    'EDITING A LONG DESCRIPTION: use kangentic_update_task\'s `descriptionEdits` (exact find/replace) or `appendDescription`, not the whole `description` again.',
    '',
    // Named here because an agent CLI that defers MCP tools shows only their names, and one with
    // a workflow feature of its own reads "put these in a workflow" as a request for that.
    ...(canStartWorkflows ? [WORKFLOWS_LINE, ''] : []),
    // Who draws a design depends on who is asking (#1449): a task's own agent sends it to the
    // task's Design agent, and a Design agent, or any agent where none is set, draws it.
    designInstructionsLine(designRole),
  ];

  if (browserAutomationEnabled) {
    lines.push('', ...buildBrowserSection(active?.id ?? null, browserOwner));
  }

  if (active?.location === 'host') {
    lines.push(
      '',
      'REMOTE PROJECT:',
      `This project runs on a host over SSH: you are on the host, in ${active.path}, and Kangentic, its board and its Browser pane are on the user's computer. Paths and git facts in tool results are the host's, and a path you pass is read from the host, beneath your home folder. Anything marked \`location: local\` (app logs, process metrics, Browser pane URLs) is the user's computer, not yours. localhost in the Browser pane is their computer too, so reserve your dev server's port with kangentic_reserve_dev_ports: only a reserved port reaches the pane.`,
    );
  }

  if (projects.length === 0) {
    lines.push('', 'Call kangentic_list_projects at any time to discover registered projects.');
    return lines.join('\n');
  }

  lines.push('', 'Registered projects (use any name or id below as the `project` argument):');
  const fixedText = lines.join('\n');
  const entries = projects.slice(0, INSTRUCTIONS_PROJECT_LIST_CAP).map((project) =>
    `- ${sanitizeProjectName(project.name)}${project.isActive ? ' [active]' : ''}`);
  const moreLine = (remaining: number): string => `- ... and ${remaining} more. Call kangentic_list_projects for the full list.`;
  // Keep as many names as fit under the cap with the "more" line after them.
  let listedCount = entries.length;
  const lengthWith = (count: number): number => {
    const omittedCount = projects.length - count;
    const listText = [...entries.slice(0, count), ...(omittedCount > 0 ? [moreLine(omittedCount)] : [])].join('\n');
    return fixedText.length + 1 + listText.length;
  };
  while (listedCount > 0 && lengthWith(listedCount) > MCP_INSTRUCTIONS_CHARACTER_CAP) listedCount -= 1;
  const remaining = projects.length - listedCount;
  lines.push(...entries.slice(0, listedCount));
  if (remaining > 0) lines.push(moreLine(remaining));
  return lines.join('\n');
}
