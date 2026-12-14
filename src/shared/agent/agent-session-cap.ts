import type { AppConfig } from '../types';

/**
 * How many agents the session queue lets run at once, or null when the Agent queue switch is
 * off and there is no limit. The one reading of `agent.maxConcurrentSessionsEnabled` and
 * `agent.maxConcurrentSessions`, shared by the runtime that applies the cap, the phone's queue
 * reason, the task window's queue reason and `kangentic_board_summary`, so none of them can
 * show a number the queue is not using. A missing switch reads as on, the shipped default. A
 * missing `agent` block reads as no limit: only the phone's board read can pass one (a config it
 * could not read), and it names no number then.
 */
export function agentSessionCap(
  agent: Pick<AppConfig['agent'], 'maxConcurrentSessions'> & { maxConcurrentSessionsEnabled?: boolean } | null | undefined,
): number | null {
  if (!agent) return null;
  if (agent.maxConcurrentSessionsEnabled === false) return null;
  return agent.maxConcurrentSessions;
}
