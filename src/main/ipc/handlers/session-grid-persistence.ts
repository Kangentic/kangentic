import type Database from 'better-sqlite3';
import { isEnvironmentFailure } from '../../analytics/handled-report';
import { getOpenProjectDb } from '../../db/database';
import { SessionRepository } from '../../db/repositories/session-repository';
import { WorkflowRepository } from '../../db/repositories/workflow-repository';
import { isSqliteBusy, isSqliteStatementDefect } from '../../db/sqlite-error';
import { isShuttingDown } from '../../shutdown-state';
import { isCommandTerminalSession } from '../../../shared/sessions/session-owner';
import type { PtyResizeOrigin } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import { handlerStepReporter } from '../helpers/handler-step-report';

/** How long a grid write that found the database busy waits before its one retry. */
export const PTY_GRID_BUSY_RETRY_MS = 750;

/**
 * How long that retry waits for the lock, in place of the connection's 5 s. Long enough to
 * outlast another process's ordinary write, and short enough not to freeze main a second time.
 */
export const PTY_GRID_RETRY_BUSY_TIMEOUT_MS = 100;

/**
 * How to cancel a session's write that has not run yet, per session id: a
 * spawn's deferred write, or the retry of one that found the database busy. A
 * later write for the same session cancels it: the grid it carries is older.
 */
const pendingWriteCancels = new Map<string, () => void>();

/** Run `action` with the short busy wait of a retry, then give the connection its own wait back. */
function withRetryBusyTimeout(database: Database.Database, action: () => void): void {
  const busyTimeoutMs = Number(database.pragma('busy_timeout', { simple: true }));
  database.pragma(`busy_timeout = ${PTY_GRID_RETRY_BUSY_TIMEOUT_MS}`);
  try {
    action();
  } finally {
    database.pragma(`busy_timeout = ${busyTimeoutMs}`);
  }
}

/**
 * Write a session's new PTY grid to its record (`last_pty_cols/rows`), from the
 * session manager's `pty-resize` event, so a resume after a desktop restart or a
 * pty host crash can spawn at it (SpawnSessionInput.restoredGrid). Every change
 * is written as it happens rather than once at suspend, which also covers an OS
 * kill and keeps the synchronous quit path untouched.
 *
 * - A phone's grid is skipped: the size guard owns giving it back, and an exit
 *   disarms the guard without restoring (ManagedSession.lastPtyGrid skips it too).
 * - The spawn's announcement fires inside `sessionManager.spawn()`, before the
 *   caller inserts the record, so that one write waits for `setImmediate`. Every
 *   spawn caller inserts synchronously once `spawn()` resolves, which is a
 *   microtask, so the row exists by then. A queue promotion's announcement
 *   finds its `queued` row already there and is merely deferred with the rest.
 *   A desktop or park write that lands before the deferred one runs cancels
 *   it, so the older spawn grid never overwrites a newer one.
 * - A write that finds the database busy is tried once more, later, and reported
 *   only if that fails too. This runs on main, which has already waited out the
 *   busy timeout, so it never retries at once, and the retry's own wait is short
 *   (`PTY_GRID_RETRY_BUSY_TIMEOUT_MS`). A Command Terminal's write is not retried:
 *   its history catches and reports its own failure.
 * - Only a project database already open is written: `getProjectDb` would
 *   silently reopen one a close or the quit just released.
 */
export function persistPtyGrid(
  context: Pick<IpcContext, 'sessionManager' | 'commandTerminalHistory'>,
  sessionId: string,
  grid: { cols: number; rows: number },
  origin: PtyResizeOrigin,
): void {
  if (origin === 'mobile') return;
  if (isShuttingDown()) return;
  const projectId = context.sessionManager.getSessionProjectId(sessionId);
  if (!projectId) return;
  const write = (isRetry: boolean): void => {
    if (isShuttingDown()) return;
    try {
      const database = getOpenProjectDb(projectId);
      if (!database) return;
      // A workflow's own agent has no session record: its grid is kept on its
      // workflow, in the home project the agent runs in.
      // A Command Terminal has no session record either: its grid is kept on its
      // conversation's history row.
      const session = context.sessionManager.getSession?.(sessionId);
      const workflowId = session?.workflowId ?? null;
      const writeGrid = (): void => {
        if (workflowId) new WorkflowRepository(database).setAgentGrid(workflowId, grid);
        else if (session && isCommandTerminalSession(session)) context.commandTerminalHistory?.recordGrid(sessionId, grid);
        // A shell pane (#1302) has no record and is never restored, so its grid is kept nowhere.
        else if (session?.shellFor) return;
        else new SessionRepository(database).updatePtyGrid(sessionId, grid);
      };
      if (isRetry) withRetryBusyTimeout(database, writeGrid);
      else writeGrid();
    } catch (error) {
      if (!isRetry && isSqliteBusy(error)) {
        const retryTimer = setTimeout(() => {
          pendingWriteCancels.delete(sessionId);
          write(true);
        }, PTY_GRID_BUSY_RETRY_MS);
        retryTimer.unref?.();
        pendingWriteCancels.set(sessionId, () => clearTimeout(retryTimer));
        return;
      }
      // A resume without a recorded grid spawns at the default, so a terminal restored
      // after a restart redraws at the wrong size until it is next fitted.
      handlerStepReporter.report(error, {
        tags: { area: 'session_metrics', step: 'pty_grid_write' },
        // report-warning: the machine refused one background write. The terminal keeps its size, and the next resize writes again.
        level: isEnvironmentFailure(error) && !isSqliteStatementDefect(error) ? 'warning' : 'error',
      });
    }
  };
  pendingWriteCancels.get(sessionId)?.();
  pendingWriteCancels.delete(sessionId);
  if (origin !== 'spawn') {
    write(false);
    return;
  }
  const deferredWrite = setImmediate(() => {
    pendingWriteCancels.delete(sessionId);
    write(false);
  });
  pendingWriteCancels.set(sessionId, () => clearImmediate(deferredWrite));
}
