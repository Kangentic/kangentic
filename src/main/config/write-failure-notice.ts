import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { reportHandledError } from '../analytics/error-reporting';
import { translateText } from '../i18n/main-i18n';

/**
 * Called for a failing write SOURCE (see below) until the user has been told once,
 * with the message to show them. Injected rather than imported, mirroring `setGlobalDbFailureNotifier`
 * (`src/main/db/soft-db.ts`): the low-level write helper (`safe-write.ts`) that
 * calls into this module has no `BrowserWindow` to push through, and the real
 * notifier (wired in `index.ts`) needs to read the live `mainWindow` at call time,
 * not at registration time. Left unset, a failure still reports to Sentry and still
 * logs; it just has no way to tell the user. Returns false when nothing reached the
 * user, which leaves the notice for the source's next failure.
 */
export type SyncWriteFailureNotifier = (message: string) => boolean;

let notifier: SyncWriteFailureNotifier | null = null;

export function setSyncWriteFailureNotifier(notify: SyncWriteFailureNotifier): void {
  notifier = notify;
}

/** The part of a `BrowserWindow` the notifier reads. */
interface NoticeWindow {
  isDestroyed(): boolean;
  webContents: { isLoading(): boolean };
}

/**
 * The notifier `index.ts` wires. It is built before `createWindow`, so `getWindow` reads
 * the window at call time. A quit that closes the window mid-flush must not push to a
 * renderer that is tearing down, and a push to a page still loading reaches no listener,
 * so both answer false and keep the notice.
 */
export function createWindowNotifier<WindowType extends NoticeWindow>(options: {
  getWindow: () => WindowType | null;
  isShuttingDown: () => boolean;
  send: (window: WindowType, message: string) => void;
}): SyncWriteFailureNotifier {
  return (message) => {
    if (options.isShuttingDown()) return false;
    const window = options.getWindow();
    if (!window || window.isDestroyed()) return false;
    if (window.webContents.isLoading()) return false;
    options.send(window, message);
    return true;
  };
}

/**
 * Sources currently in a reported failure state, keyed by the caller-supplied
 * `source` tag rather than one global flag. A single latch would clear too eagerly:
 * if the global config directory is healthy but a project's `.kangentic/` (or the
 * Browser pane's URL store) sits on the dead volume, the healthy source's next
 * successful write would clear the latch while the unhealthy one keeps failing,
 * re-toasting on every one of ITS failures. Keying by source keeps the
 * all-volumes-dead case to a single toast per source and stops that interleaving.
 */
const reportedSources = new Set<string>();

/**
 * Sources whose failure the user has been told about, apart from the set above because
 * a report can run with nobody to tell. `windowConfigManager.load()` runs at module load,
 * so a held or read-only `config.json` failed its one-time save before any notifier or
 * window existed. On one set that spent the source's notice on nobody, and the rest of
 * the outage stayed silent while the database opened fine.
 */
const noticedSources = new Set<string>();

/**
 * How Windows refuses a rename onto a file another program holds open without delete
 * sharing: a file-sync client, a scanner or an indexer, usually for a moment after every
 * change (Sentry DESKTOP-1Z). A target with the read-only attribute fails the same way,
 * as EPERM from `rename`, and the error carries nothing that tells the two apart. A local
 * POSIX filesystem never refuses a rename over an open file, so there these codes keep
 * the meaning `MESSAGE_BY_ERRNO` gives them. The async writer in
 * `agent/adapters/claude/trust-manager.ts` also retries on these three codes, with its
 * own budget and no platform or syscall check.
 */
const HELD_FILE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Names both causes, because a held file and a read-only one raise the same error. */
const HELD_FILE_MESSAGE = msg`The file is in use or read-only, so it may be lost on restart.`;

const NO_PERMISSION_MESSAGE = msg`Kangentic does not have permission, so it may be lost on restart.`;
const DRIVE_UNAVAILABLE_MESSAGE = msg`The drive is unavailable, so it may be lost on restart.`;

/**
 * What the user can actually do about it, keyed by errno. A full disk, a permissions
 * problem and a read-only volume are three different fixes, and the message used to
 * name none of them - Sentry DESKTOP-1C was an ENOSPC that read as a Kangentic bug.
 * A rename Windows refused over its target is checked before this table
 * (`isRenameOntoHeldFile`), because there EPERM and EACCES mean a held or read-only file,
 * not a permissions problem.
 *
 * `EBADF` is here deliberately: it is the errno from DESKTOP-14/DESKTOP-13, the
 * userData-on-a-removable-volume case this whole subsystem was built for.
 *
 * An unlisted errno gets no cause, so the message falls back to the plain sentence.
 * A cause we have not seen degrades to no cause rather than to a wrong guess.
 *
 * A `Map` rather than an object literal so an errno that happens to name an
 * `Object.prototype` member (`constructor`, `toString`) misses instead of resolving to
 * an inherited function, which a truthy value would then splice into the user's message.
 *
 * The last four keys are one condition, not four: a drive that went away reports itself
 * differently depending on where in the stack the write died.
 */
const MESSAGE_BY_ERRNO = new Map<string, MessageDescriptor>([
  ['ENOSPC', msg`The disk is full, so it may be lost on restart.`],
  ['EACCES', NO_PERMISSION_MESSAGE],
  ['EPERM', NO_PERMISSION_MESSAGE],
  ['EROFS', msg`The volume is read-only, so it may be lost on restart.`],
  ['EBADF', DRIVE_UNAVAILABLE_MESSAGE],
  ['ENODEV', DRIVE_UNAVAILABLE_MESSAGE],
  ['ENXIO', DRIVE_UNAVAILABLE_MESSAGE],
  ['EIO', DRIVE_UNAVAILABLE_MESSAGE],
]);

/** The errno of a Node fs error, or undefined for anything that carries no `code`. */
function readErrnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/** The syscall a Node fs error came from (`rename`, `open`, `mkdir`), or undefined. */
function readSyscall(error: unknown): string | undefined {
  const syscall = (error as NodeJS.ErrnoException | undefined)?.syscall;
  return typeof syscall === 'string' && syscall.length > 0 ? syscall : undefined;
}

/**
 * True when `error` is Windows refusing a rename because another program holds the
 * target, or because the target is read-only, which raises the same error. Read from the
 * error's fields, never its message. `safe-write.ts` retries on it
 * and the notice names it, so the two cannot disagree about what a held file looks like.
 * The platform is read per call so a test can switch it.
 */
export function isRenameOntoHeldFile(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  if (readSyscall(error) !== 'rename') return false;
  return HELD_FILE_RENAME_CODES.has(readErrnoCode(error) ?? '');
}

/**
 * One wording for every source. "Its data folder" did not describe a project's
 * `.kangentic/`, and the old consequence ("Changes apply to this session") was false for
 * a project override, which keeps no in-memory copy and so loses the change outright.
 *
 * The toast body, one sentence: the renderer titles it "Change not saved to disk", which
 * is what "it" refers to, so the body is only the cause and what it costs. Each body is
 * a whole sentence in the display language.
 */
function buildUserMessage(error: unknown): string {
  if (isRenameOntoHeldFile(error)) return translateText(HELD_FILE_MESSAGE);
  return translateText(MESSAGE_BY_ERRNO.get(readErrnoCode(error) ?? '') ?? msg`It may be lost on restart.`);
}

/**
 * What goes to Sentry in place of a Node system error. Node writes the paths a syscall
 * touched into the message (`EPERM: operation not permitted, rename '<temp>' -> '<target>'`)
 * and the stack's first line repeats it. A project on another drive reached Sentry whole that
 * way (DESKTOP-1Z). `redact-event-paths.ts` rewrites registered project roots and the home
 * directory, but a guarded write's temp and target paths can sit outside both, such as a
 * relocated config directory on another drive. So this copy carries no path at all.
 *
 * The copy's message is built from the errno and syscall fields. It keeps the original
 * frames when the original stack's first line is exactly the header it is replacing, so the
 * trace and the issue's grouping stay the same; otherwise it keeps its own frames rather than
 * risk copying part of the old message. A prefix match is not enough: a message that was
 * shortened after the stack was captured heads a longer, path-bearing first line, and slicing
 * at the shorter header would send the rest of that line. `path`, `dest` and `cause` are not
 * copied.
 *
 * An error with no `code` is not a system error and carries no syscall paths, so it is
 * sent as it is.
 */
function toPathFreeError(error: unknown, errno: string | undefined, syscall: string | undefined): unknown {
  if (!errno) return error;
  const pathFree = new Error(syscall ? `${errno}: ${syscall} failed` : errno);
  const original = error as Error;
  const originalHeader = `${original.name}: ${original.message}`;
  const originalStack = original.stack;
  const headerIsWholeFirstLine = typeof originalStack === 'string'
    && (originalStack === originalHeader || originalStack.startsWith(`${originalHeader}\n`));
  if (headerIsWholeFirstLine) {
    pathFree.stack = `${pathFree.name}: ${pathFree.message}${originalStack.slice(originalHeader.length)}`;
  }
  return pathFree;
}

/**
 * Report a sync write that failed for `source`. Reports to Sentry and notifies the
 * user once per source, then stays silent until `noteSyncWriteSuccess(source)`
 * re-arms it - a window drag or a settings change during an outage must not spam
 * either channel.
 *
 * The latch is keyed by source ALONE, not by (source, errno): one outage is one
 * notice, even if the errno changes while it lasts. Naming the cause in the message
 * is what makes that worth stating out loud, since it reads like an invitation to
 * re-notify whenever the cause changes. It is not one.
 *
 * A settings change the user makes DURING an already-latched outage is told about
 * separately, by the settings panel reading `config:set`'s `persisted` flag (see
 * `AppSettingsPanel.tsx`). That is deliberately not this latch's job: the busiest
 * writer of source `config` is the window-bounds debounce, so this notice is usually
 * spent on a window move nobody was thinking about, and the second mechanism is what
 * keeps the settings save the user DID care about from being silent.
 *
 * A failure with nobody to tell leaves the notice armed, so the next failure of that
 * source raises it without a second report (see `noticedSources`).
 *
 * `extraTags` are fixed words a caller adds to the report, never a path. They cannot
 * replace the tags built here.
 *
 * The report's fingerprint is `['sync-write-failure', source, errno]` (`none` for an
 * error with no errno), so it groups by what failed, whichever call path reached it.
 */
export function reportSyncWriteFailure(
  error: unknown,
  source: string,
  extraTags: Record<string, string> = {},
): void {
  if (!reportedSources.has(source)) {
    reportedSources.add(source);
    const errno = readErrnoCode(error);
    const syscall = readSyscall(error);
    // The errno and syscall ride as tags so this class stays queryable, and mutable, from
    // the Sentry UI without a code change. ENOSPC is a host condition rather than a bug,
    // but it is also the only evidence this user-facing path fires at all, so it is
    // filed rather than filtered. Each is omitted entirely when the error does not carry
    // it, rather than sent as an empty string.
    const tags: Record<string, string> = { ...extraTags, source };
    if (errno) tags.errno = errno;
    if (syscall) tags.syscall = syscall;
    // Grouped by what failed, not by the stack, which differs per caller of `safeWriteJson`.
    reportHandledError(toPathFreeError(error, errno, syscall), tags, {}, ['sync-write-failure', source, errno ?? 'none']);
  }
  if (!notifier || noticedSources.has(source)) return;
  noticedSources.add(source);
  // The notifier is injected, so its body is not ours to trust: the wired one
  // reaches a BrowserWindow whose webContents can be gone even when the window
  // itself is not (a renderer crash). A throw here would escape safeWriteJson's
  // catch and break the "returns false on any failure" contract every adopted
  // call site now relies on - task-crud.ts dropped its own try/catch on the
  // strength of it. reportHandledError already swallows its own failures.
  try {
    if (notifier(buildUserMessage(error)) === false) noticedSources.delete(source);
  } catch {
    // Telling the user must never take down the write path it is reporting on.
  }
}

/** Clears `source`'s latches, so a later failure of that same source can report again. */
export function noteSyncWriteSuccess(source: string): void {
  reportedSources.delete(source);
  noticedSources.delete(source);
}

/** Test-only: reset the latches and the injected notifier between cases. */
export function __resetForTest(): void {
  reportedSources.clear();
  noticedSources.clear();
  notifier = null;
}
