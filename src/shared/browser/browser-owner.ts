/**
 * Who a Browser surface belongs to: a board task, a Command Terminal, or a
 * task's Design agent.
 *
 * Every Browser surface is keyed by ONE string everywhere it is tracked: the
 * main-process pane registry and lane manager, the `browser-urls.json` sidecar,
 * the open/close pushes, the pop-out window key, and the renderer's
 * `browserOpenTasks` / `browserHeldTasks` / `browserGuestTasks` /
 * `dividerRatio` sets. For a task that string is the task id. For a Command
 * Terminal it is an owner key built here, so the whole task-keyed pipeline
 * carries a Command Terminal's pane without a second set of fields. The fields
 * keep their `taskId` names; each declaration says it holds an owner key.
 *
 * The key names the PROJECT as well as the slot. Command Terminal slots are
 * per project (`slot-1` exists in every project), and the renderer's Browser
 * sets are flat and survive a project switch, because the pane itself does. A
 * slot-only key would let slot-1 of two projects share an open flag, a guest
 * id and a hold.
 *
 * A Command Terminal's Changes panel uses this same key
 * (`commandTerminalChangesEntityId`), as a task uses its id for both. It starts
 * with `command-terminal::`, which the session store's detail-view save skips: a
 * Command Terminal has no `tasks` row to write a layout into.
 *
 * A task's Design agent has a key of its own, `design-agent::<taskId>` (#1517).
 * Its surface is a hidden page main owns: always offscreen, open only while the
 * Designer's turn runs, and never the task's Browser pane, which stays the
 * user's and the task's own agent's. The key names no project, because a task
 * id is unique and the callers that close the page hold only a task id. No
 * renderer set ever holds one: main leaves it out of every push.
 */

const COMMAND_TERMINAL_OWNER_PREFIX = 'command-terminal::';
const DESIGN_AGENT_OWNER_PREFIX = 'design-agent::';

/** Kinds of Browser surface owner. */
export type BrowserOwnerKind = 'task' | 'command-terminal' | 'design-agent';

/** The Browser owner key of a task's Design agent: `design-agent::<taskId>`. */
export function designAgentBrowserOwner(taskId: string): string {
  return `${DESIGN_AGENT_OWNER_PREFIX}${taskId}`;
}

/** Whether a surface owner key names a task's Design agent. */
export function isDesignAgentBrowserOwner(ownerKey: string): boolean {
  return ownerKey.startsWith(DESIGN_AGENT_OWNER_PREFIX);
}

/** The task a Design agent owner key designs for, or null for any other key. */
export function parseDesignAgentBrowserOwner(ownerKey: string): string | null {
  if (!isDesignAgentBrowserOwner(ownerKey)) return null;
  const taskId = ownerKey.slice(DESIGN_AGENT_OWNER_PREFIX.length);
  return taskId === '' ? null : taskId;
}

/** A Command Terminal's Browser owner key: `command-terminal::<projectId>::<slot>`. */
export function commandTerminalBrowserOwner(projectId: string, slot: string): string {
  return `${COMMAND_TERMINAL_OWNER_PREFIX}${projectId}::${slot}`;
}

/** Whether a surface owner key names a Command Terminal rather than a task. */
export function isCommandTerminalBrowserOwner(ownerKey: string): boolean {
  return ownerKey.startsWith(COMMAND_TERMINAL_OWNER_PREFIX);
}

/** The project and slot a Command Terminal owner key names, or null for a task id. */
export function parseCommandTerminalBrowserOwner(ownerKey: string): { projectId: string; slot: string } | null {
  if (!isCommandTerminalBrowserOwner(ownerKey)) return null;
  const rest = ownerKey.slice(COMMAND_TERMINAL_OWNER_PREFIX.length);
  const separator = rest.lastIndexOf('::');
  if (separator <= 0 || rest.endsWith('::')) return null;
  return { projectId: rest.slice(0, separator), slot: rest.slice(separator + 2) };
}

/** The kind of owner a surface key names. */
export function browserOwnerKind(ownerKey: string): BrowserOwnerKind {
  if (isCommandTerminalBrowserOwner(ownerKey)) return 'command-terminal';
  return isDesignAgentBrowserOwner(ownerKey) ? 'design-agent' : 'task';
}
