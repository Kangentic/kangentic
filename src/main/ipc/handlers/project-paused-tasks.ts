/**
 * The project sidebar's paused cards (#1366). Machine-global: one map covers
 * every registered project, because the sidebar counts each row whichever board
 * is open.
 *
 * Freshness: the map is pushed whole after a session appears, changes or
 * exits, or a board write is announced, debounced so a burst costs one build.
 * The tracker reads the project databases only when the set of paused
 * sessions moved or a board write came in, so an activity flip (the most
 * common `session-changed`) costs one registry scan and no push.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import type { PausedTasksByProject } from '../../../shared/types';
import { createPausedTasksTracker } from '../../projects/project-paused-tasks';
import type { IpcContext } from '../ipc-context';
import { handlerStepReporter } from '../helpers/handler-step-report';

/** One board move emits several events back to back; this window makes them one build. */
const PAUSED_TASKS_PUSH_DEBOUNCE_MS = 250;

export function registerProjectPausedTasksHandlers(context: IpcContext): void {
  const tracker = createPausedTasksTracker({
    listSessions: () => context.sessionManager.listSessions(),
  });
  let lastSentJson: string | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;

  const currentSafe = (step: 'fetch' | 'push'): PausedTasksByProject | null => {
    try {
      return tracker.current();
    } catch (error) {
      // The sidebar keeps the counts it last had; the next session or board event tries again.
      handlerStepReporter.report(error, { tags: { area: 'projects', step: `paused_tasks_${step}` } });
      console.error('[paused-tasks] Failed to build the paused cards:', error);
      return null;
    }
  };

  ipcMain.handle(IPC.PROJECT_PAUSED_TASKS, () => {
    const pausedTasks = currentSafe('fetch') ?? {};
    lastSentJson = JSON.stringify(pausedTasks);
    return pausedTasks;
  });

  const schedulePush = (): void => {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (context.mainWindow.isDestroyed()) return;
      const pausedTasks = currentSafe('push');
      if (!pausedTasks) return;
      const json = JSON.stringify(pausedTasks);
      if (json === lastSentJson) return;
      lastSentJson = json;
      context.mainWindow.webContents.send(IPC.PROJECT_PAUSED_TASKS_CHANGED, pausedTasks);
    }, PAUSED_TASKS_PUSH_DEBOUNCE_MS);
  };

  context.sessionManager.on('session-changed', schedulePush);
  // A project's deletion removes its sessions, which arrives here.
  context.sessionManager.on('session-removed', schedulePush);
  context.sessionManager.on('exit', schedulePush);
  // A move, an archive (a Done move), a restore, a retitle and a column rename
  // all reach the bus, and none of them need change which sessions are paused.
  context.boardEvents.onBoardChanged(() => {
    tracker.markBoardChanged();
    schedulePush();
  });
}
