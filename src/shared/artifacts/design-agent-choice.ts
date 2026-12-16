/**
 * The Design agent (Settings > Artifacts): which agent, model, effort and permission mode
 * the Artifacts view's own session runs on (#1370).
 *
 * SHARED, because the Settings card, the Artifacts view's message field (which names the
 * agent the notes go to) and main's start all read the same answer.
 *
 * Unlike the Workflow agent, unset is a real choice: the task's own agent designs. So no
 * gap blocks anything, and a choice the machine cannot run is refused with its reason at
 * send time, never routed to the task's agent behind the owner's back. A new install starts
 * with an agent set when one that can publish is installed
 * (`src/main/artifacts/first-design-agent.ts`), and clearing it stays cleared.
 */

import type { AgentPermissionEntry, ArtifactsConfig, PermissionMode } from '../types';

/**
 * The session runs in the background, its terminal shown only when the Artifacts view's
 * drawer is open, so a permission prompt could wait unseen. It defaults to never asking.
 */
export const DESIGN_AGENT_DEFAULT_PERMISSION: PermissionMode = 'bypassPermissions';

export interface DesignAgentChoice {
  /** Null: the task's own agent designs, and no Design agent session starts. */
  agent: string | null;
  model: string | null;
  effort: string | null;
  /** The stored mode, or null for the default. Resolve it per agent with `designAgentPermission`. */
  permissionMode: PermissionMode | null;
}

/** The Design agent's choice (`AppConfig.artifacts.designAgent`). */
export function designAgentChoice(config: ArtifactsConfig | undefined): DesignAgentChoice {
  const designAgent = config?.designAgent;
  return {
    agent: designAgent?.agent ?? null,
    model: designAgent?.model ?? null,
    effort: designAgent?.effort ?? null,
    permissionMode: designAgent?.permissionMode ?? null,
  };
}

/**
 * The mode the session starts in: the stored one where the agent offers it, else the
 * default where the agent offers that, else the agent's own recommended mode. An agent
 * changed after a mode was picked can lack it, and a mode the CLI does not know fails its
 * launch.
 */
export function designAgentPermission(
  stored: PermissionMode | null,
  permissions: readonly AgentPermissionEntry[],
  agentDefault: PermissionMode,
): PermissionMode {
  const offers = (mode: PermissionMode): boolean => permissions.some((entry) => entry.mode === mode);
  if (stored && offers(stored)) return stored;
  if (offers(DESIGN_AGENT_DEFAULT_PERMISSION)) return DESIGN_AGENT_DEFAULT_PERMISSION;
  return agentDefault;
}
