import { requiresUserInteraction } from '../../../../shared/activity-engine/activity-state';
import type { Session } from '../../../../shared/types';
import { shownActivitySessionId } from '../../../stores/session-store/design-agent-session';
import {
  selectCommandTerminalSummary,
  type CommandTerminalTone,
} from '../../../stores/session-store/transient-session-slice';
import type { SessionStore } from '../../../stores/session-store/types';

/**
 * The counts a row in the left panel shows: a board's, a project's, or a
 * folded group's (#1075, D8-T and D13-B).
 */

/** Idle, working, terminals and paused, in that order. A row shows this many, so only paused is ever left out. */
export const MAX_ROW_COUNTS = 3;

type SessionActivity = Pick<SessionStore, 'sessions' | 'sessionActivity'>;

export interface AgentCounts {
  /** Agents that wait for the user. */
  idleCount: number;
  thinkingCount: number;
}

/** The running task agents `includes` accepts. Command Terminals have a count of their own. */
export function countRunningAgents(store: SessionActivity, includes: (session: Session) => boolean): AgentCounts {
  let idleCount = 0;
  let thinkingCount = 0;
  for (const session of store.sessions) {
    if (session.status !== 'running' || session.transient || !includes(session)) continue;
    if (requiresUserInteraction(store.sessionActivity[shownActivitySessionId(store, session.taskId, session.id)])) {
      idleCount += 1;
    } else {
      thinkingCount += 1;
    }
  }
  return { idleCount, thinkingCount };
}

export interface TerminalRollup {
  terminalCount: number;
  terminalTone: CommandTerminalTone;
  /** The project a click opens: the first with a terminal in the tone the row shows. */
  terminalProjectId: string | null;
}

/** The most urgent first, the order `selectCommandTerminalSummary` ranks one project's terminals in. */
const TONE_RANK: Record<CommandTerminalTone, number> = { thinking: 0, idle: 1, rest: 2 };

/** The Command Terminals of several projects as one count, for a folded group. */
export function rollUpCommandTerminals(store: SessionActivity, projectIds: readonly string[]): TerminalRollup {
  const rollup: TerminalRollup = { terminalCount: 0, terminalTone: 'rest', terminalProjectId: null };
  for (const projectId of projectIds) {
    const { count, tone } = selectCommandTerminalSummary(store.sessions, store.sessionActivity, projectId);
    if (count === 0) continue;
    rollup.terminalCount += count;
    if (rollup.terminalProjectId === null || TONE_RANK[tone] < TONE_RANK[rollup.terminalTone]) {
      rollup.terminalTone = tone;
      rollup.terminalProjectId = projectId;
    }
  }
  return rollup;
}

/** Whether a row has room for its paused count, or it moves to the tip on the agent counts. */
export function pausedCountFits(counts: AgentCounts & { terminalCount: number }): boolean {
  const others = [counts.idleCount, counts.thinkingCount, counts.terminalCount].filter((count) => count > 0);
  return others.length < MAX_ROW_COUNTS;
}
