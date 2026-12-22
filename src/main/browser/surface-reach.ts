import { isDesignAgentBrowserOwner } from '../../shared/browser/browser-owner';

/**
 * Whether a caller may reach a Browser surface, by their owner keys (#1517).
 *
 * A task's Design agent works in a hidden page of its own, beside the task's
 * Browser pane, which stays the user's and the task's own agent's. So the line
 * runs both ways: a Designer's page answers only its Designer, and a Designer
 * reaches only its own page. Nothing else changes: a task's agent and a Command
 * Terminal still reach each other's panes by an explicit handle, as before.
 *
 * `callerOwnerKey` is `callerBrowserOwner`'s answer: undefined for a connection
 * that names no session and for a main-process internal caller. Neither is a
 * Designer, so neither reaches a Designer's page.
 *
 * Every place that hands a caller a surface it did not open asks here: target
 * resolution, `list_panes`, `close_pane`'s `all`, and the panes the server's
 * instructions advertise. One predicate, so the four cannot disagree.
 */
export function callerMayReachSurface(callerOwnerKey: string | undefined, surfaceOwnerKey: string): boolean {
  const callerIsDesigner = callerOwnerKey !== undefined && isDesignAgentBrowserOwner(callerOwnerKey);
  if (callerIsDesigner || isDesignAgentBrowserOwner(surfaceOwnerKey)) return callerOwnerKey === surfaceOwnerKey;
  return true;
}

/**
 * Whether a caller is told a surface exists at all. A Designer's hidden page is
 * named only to that Designer: to anyone else it is not a browser of the task,
 * and a handle they could not use would only invite the call. A Designer is
 * still shown the project's panes, marked as not its own to drive, so it can
 * tell the owner where to sign in.
 */
export function surfaceIsListedFor(callerOwnerKey: string | undefined, surfaceOwnerKey: string): boolean {
  return !isDesignAgentBrowserOwner(surfaceOwnerKey) || callerOwnerKey === surfaceOwnerKey;
}

/** What a refused reach tells the agent, whichever side of the line it stands on. */
export function foreignSurfaceDetail(callerOwnerKey: string | undefined): string {
  return callerOwnerKey !== undefined && isDesignAgentBrowserOwner(callerOwnerKey)
    ? 'That Browser surface is not yours. You draw in a hidden page of your own, and the task\'s Browser pane stays with the user and the task\'s agent. Omit sessionId and taskId to drive your own page, or call kangentic_browser_open_pane to open it.'
    : 'That Browser surface is a Design agent\'s hidden page, which only that Design agent drives. Omit sessionId and taskId to drive your own surface.';
}
