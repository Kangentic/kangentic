import { app, BrowserWindow, dialog } from 'electron';
import { msg } from '@lingui/core/runtime-macro';

import { translateText } from '../i18n/main-i18n';
import { PATHS } from '../config/paths';
import { isGlibcTooOld, systemGlibcVersion } from '../platform/system-glibc';
import linuxMinimum from '../../shared/release/linux-minimum.json';
import { IPC } from '../../shared/ipc-channels';
import { getGlobalDb, resetGlobalDb } from './database';
import { dbReporter } from './db-report';
import { describeSqliteFailure, isLibraryLoadFailure } from './sqlite-error';
import { dataDirFailureOf, type DataDirFailure, type DataDirState } from '../config/data-dir-failure';

/**
 * The user-facing policy for an unreadable global database.
 *
 * Sentry DESKTOP-9/A/B: one install hit `SQLITE_IOERR` on `index.db` at launch.
 * `SQLITE_IOERR` is environmental - an antivirus scan, a OneDrive or Dropbox
 * sync lock, or failing storage - so there is nothing to fix in the query. What
 * was worth fixing is that the app said nothing: the raw `SqliteError` crossed
 * IPC as `Error invoking remote method 'project:list'` and startup carried on
 * into a half-initialized state. Low frequency, wide blast radius. This is the
 * failure mode where the app looks broken with no explanation.
 *
 * One dialog, two entry points, so the copy cannot drift:
 *
 *   - `ensureGlobalDbReadable()` at startup, before any window exists.
 *   - `notifyGlobalDbUnavailable()` for a read that degraded mid-session.
 *
 * Sentry DESKTOP-2B/2C: the same dialog catches a data folder that could not be
 * created, because `getGlobalDb()` runs `ensureDirs()` before it opens anything.
 * There is no database in that case and no program holding it, so it has its own copy.
 *
 * Sentry DESKTOP-98: a native library that will not load is not the file's fault either. A system
 * too old for it gets Quit alone, since no Retry can help there. Any other load failure keeps
 * Retry: on Windows a scan can hold the library too, and a second load in the same run works once
 * it lets go (measured).
 *
 * Always the async `dialog.showMessageBox`, never `showMessageBoxSync`: a sync
 * dialog blocks the main process, which would freeze every live PTY.
 */

const RETRY_BUTTON = 0;

/** E2E launches with NODE_ENV=test, where a modal would hang the tier with nobody to click it. */
function dialogsSuppressed(): boolean {
  return process.env.NODE_ENV === 'test';
}

/** The cause as a plain fact. `other` has none: the raw error is all that is known. */
function dataDirCause(state: DataDirState): string | null {
  switch (state) {
    case 'drive_missing':
      return translateText(msg`The drive for this folder is not available.`);
    case 'dangling_link':
      return translateText(msg`A link in this path points to a folder that does not exist.`);
    case 'invalid_path':
      return translateText(msg`This path has characters Windows does not allow.`);
    case 'other':
      return null;
  }
}

interface DialogCopy {
  message: string;
  detail: string[];
  canRetry: boolean;
}

// In both, the path and the failure text stay as written; the sentences are ours.
function databaseCopy(error: unknown): DialogCopy {
  return {
    message: translateText(msg`Kangentic can't read its database`),
    detail: [
      PATHS.globalDb,
      '',
      describeSqliteFailure(error),
      '',
      translateText(msg`This usually means another program is holding the file: an antivirus scan, a OneDrive or Dropbox sync, or a failing drive.`),
    ],
    canRetry: true,
  };
}

function dataDirCopy(error: unknown, failure: DataDirFailure): DialogCopy {
  const cause = dataDirCause(failure.state);
  return {
    message: translateText(msg`Kangentic can't create its data folder`),
    detail: [failure.path, '', describeSqliteFailure(error), ...(cause ? ['', cause] : [])],
    canRetry: true,
  };
}

/** What the system lacks when that is known, and the loader's own words when it is not. */
function libraryCopy(error: unknown): DialogCopy {
  const version = systemGlibcVersion();
  const minimum = linuxMinimum.glibc;
  if (isGlibcTooOld(version, minimum)) {
    return {
      message: translateText(msg`Kangentic can't run on this system`),
      detail: [translateText(msg`It needs glibc ${{ minimum }} or later. This system has glibc ${{ version }}.`)],
      canRetry: false,
    };
  }
  return {
    message: translateText(msg`Kangentic can't load its database library`),
    detail: [describeSqliteFailure(error)],
    canRetry: true,
  };
}

function copyFor(error: unknown): DialogCopy {
  if (isLibraryLoadFailure(error)) return libraryCopy(error);
  const failure = dataDirFailureOf(error);
  return failure ? dataDirCopy(error, failure) : databaseCopy(error);
}

async function askRetryOrQuit(error: unknown, parent: BrowserWindow | null): Promise<boolean> {
  const { message, detail, canRetry } = copyFor(error);
  const quitLabel = translateText(msg`Quit`);

  const options: Electron.MessageBoxOptions = {
    type: 'error',
    title: 'Kangentic',
    message,
    detail: detail.join('\n'),
    buttons: canRetry ? [translateText(msg({ message: 'Retry', context: 'Action' })), quitLabel] : [quitLabel],
    defaultId: 0,
    cancelId: canRetry ? 1 : 0,
    noLink: true,
  };

  const result = parent && !parent.isDestroyed()
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);

  // A lone Quit is button 0 too, so the response alone would read as Retry.
  return canRetry && result.response === RETRY_BUTTON;
}

export type GlobalDbReadyResult = { ok: true } | { ok: false; error: unknown; exitCode: number };

/**
 * What the app exits with after giving up. On Linux the installed package waits for a version
 * it started from the home folder, and reads 0 as closed on purpose, so it would start the same
 * one at every launch. A version whose library cannot load here says so, and the package opens
 * an earlier one (linux-home-install/launch-handoff.ts).
 */
function exitCodeFor(error: unknown): number {
  return isLibraryLoadFailure(error) ? 1 : 0;
}

/**
 * Prove the global database is readable before startup builds anything on it.
 *
 * Resolves `{ ok: false }` when the user chose Quit, in which case the caller
 * must abandon startup. Retry drops the cached connection and reopens for real,
 * which is what makes it worth offering: an antivirus scan or a sync lock is
 * usually over within seconds, so the recoverable case does not need a
 * relaunch.
 *
 * The give-up error comes back rather than being swallowed, so the caller can
 * still count the failure. This whole cluster was only ever noticed because it
 * arrived in Sentry as an unhandled rejection; handling it must not also make
 * it invisible.
 *
 * Called EARLY in the whenReady body rather than next to `createWindow()`, so
 * a user with a locked database sees the message before the MCP server's
 * several-second startup instead of after it. This also means the database is
 * proven readable before any window exists, which is the ordering that stops
 * the renderer from ever racing a startup that died half way through.
 */
export async function ensureGlobalDbReadable(): Promise<GlobalDbReadyResult> {
  for (;;) {
    try {
      getGlobalDb();
      return { ok: true };
    } catch (error) {
      // report-ok: getGlobalDb reports the failed open through notifyOpenFailure, and the
      // dialog below shows it to the user.
      console.error('[db] Global database is unreadable at startup:', error);
      const givenUp = { ok: false as const, error, exitCode: exitCodeFor(error) };
      if (dialogsSuppressed()) return givenUp;
      if (!await askRetryOrQuit(error, null)) return givenUp;
      resetGlobalDb();
    }
  }
}

let notified = false;

/**
 * Report a global-database read that degraded while the app was already
 * running, in the same dialog with the same buttons.
 *
 * Fire-and-forget and once per incident: the failure is a standing condition,
 * and a second dialog for the same one teaches nothing. A successful Retry
 * re-arms the flag below, so a later failure can still speak.
 *
 * Retry reopens the connection and stops there. It deliberately does NOT
 * reload the renderer: that would destroy every `<webview>` guest, which is the
 * whole point of `.claude/rules/retained-pane-never-remounts.md`, and the
 * hard-reload recovery that does exist only re-pairs Command Terminal PTYs. A
 * successful retry does send `IPC.PROJECT_LIST_CHANGED` (Sentry DESKTOP-V), so
 * the renderer refetches its project list and current project rather than
 * keeping whatever it held when the database went unreadable - a stale row
 * clicked after recovery used to reject with no explanation. That limit is
 * deliberately NOT in the dialog copy, which is shared with the startup path
 * where it would be wrong: the copy stays on the cause, naming the file, the
 * SQLite code, and what is likely holding it.
 */
export function notifyGlobalDbUnavailable(
  error: unknown,
  operation: string,
  parentWindow?: BrowserWindow | null,
): void {
  if (notified) return;
  notified = true;

  console.error(`[db] Global database unavailable (${operation}); notifying the user.`, error);
  if (dialogsSuppressed()) return;

  void (async () => {
    // The caller names the parent, because `getAllWindows()` is not just the
    // main window: `browser-lane-manager.ts` creates offscreen lanes with
    // `show: false`, and pop-outs are separate windows too. Owning a modal to
    // an invisible lane would hide the very message this exists to deliver.
    // The fallback still has to skip those, since it runs when the caller had
    // no window to offer.
    const parent = parentWindow && !parentWindow.isDestroyed()
      ? parentWindow
      : BrowserWindow.getAllWindows().find((window) => !window.isDestroyed() && window.isVisible()) ?? null;
    const retry = await askRetryOrQuit(error, parent);
    if (!retry) {
      app.quit();
      return;
    }
    resetGlobalDb();
    try {
      getGlobalDb();
      // Re-arm, so a database that fails again later can still say so once more.
      notified = false;
      // The reopened handle may back a different file (or the same file
      // recovered mid-read), so whatever project list/current-project the
      // renderer already holds cannot be trusted. Tell it to refetch rather
      // than leaving stale rows clickable-but-broken (Sentry DESKTOP-V).
      if (parent && !parent.isDestroyed()) {
        parent.webContents.send(IPC.PROJECT_LIST_CHANGED);
      }
    } catch (retryError) {
      // report-ok: getGlobalDb reports the failed reopen through notifyOpenFailure.
      console.error('[db] Retry failed; the global database is still unreadable.', retryError);
    }
  })().catch((dialogError: unknown) => {
    // A dialog that cannot open must not become the crash it was reporting. A user
    // whose database cannot be read then sees no dialog, and no Retry or Quit.
    dbReporter.report(dialogError, { tags: { stage: 'dialog_show' } });
    console.error('[db] Failed to show the unreadable-database dialog:', dialogError);
  });
}
