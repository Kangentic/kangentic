import type { Session, SessionStatus } from '../types';

/**
 * A live session occupies a concurrency slot and must not be duplicated:
 * `running` (PTY alive) or `queued` (slot reserved, promotion pending).
 * `suspended` and `exited` rows are stale references a caller may clear.
 *
 * One home for the predicate, shared by main's registry queries and the
 * renderer's task-to-session selectors. The two must agree: a row main treats
 * as live was once masked in the task-detail window by a stale suspended row
 * the renderer happened to list first.
 */
export function isLiveSessionStatus(status: SessionStatus): boolean {
  return status === 'running' || status === 'queued';
}

/**
 * Of two rows sharing a taskId, the one that is the task's current session:
 * a live (running / queued) row beats a stale suspended or exited one, and
 * among equals the later `startedAt` wins. Independent of array order, except
 * that an exact tie (same liveness, same `startedAt`) keeps `first`.
 *
 * Main keeps its registry at one row per task, so a collision is either
 * transient (a queued respawn listed behind its suspended predecessor until
 * promotion) or a main-side regression. Either way the live row is the answer.
 * Before this, the task-detail hook took the FIRST array match and the board
 * card took the LAST (`map.set`), and a stale suspended row that main listed
 * ahead of the live PTY painted "Resume session" on a running agent while the
 * card beside it showed the spinner.
 *
 * Shared because main's sidebar paused list (`pausedSessionsOf` in
 * `src/main/projects/project-paused-tasks.ts`) must pick
 * the same row the board card reads, or the sidebar counts a card whose footer
 * does not say Paused.
 */
export function preferSessionForTask<SessionRow extends Pick<Session, 'status' | 'startedAt'>>(
  first: SessionRow,
  second: SessionRow,
): SessionRow {
  const firstLive = isLiveSessionStatus(first.status);
  const secondLive = isLiveSessionStatus(second.status);
  if (firstLive !== secondLive) return firstLive ? first : second;
  return (second.startedAt || '') > (first.startedAt || '') ? second : first;
}
