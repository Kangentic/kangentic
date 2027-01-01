import * as fs from 'fs';
import * as path from 'path';
import { app, autoUpdater as nativeAutoUpdater, BrowserWindow, ipcMain, net } from 'electron';
import { autoUpdater, DebUpdater, RpmUpdater, type AppUpdater, type Logger, type UpdateDownloadedEvent, type UpdateInfo } from 'electron-updater';
import { msg } from '@lingui/core/runtime-macro';
import { IPC } from '../shared/ipc-channels';
import appleTeam from '../shared/release/apple-team-id.json';
import type { LocalizedText } from '../shared/i18n/text';
import type { UpdateInstallAnswer, UpdatePhase, UpdateStatus } from '../shared/types';
import { trackEvent, sanitizeErrorMessage } from './analytics/analytics';
import { reportHandledError } from './analytics/error-reporting';
import { noteQuitBy } from './quit-cause';
import { isShuttingDown } from './shutdown-state';
import { createChokepointReporter, errorCodeOf, errorNameOf, firstFrameOf, markReported } from './analytics/handled-report';
import { translateText } from './i18n/main-i18n';
import { normalizeReleaseNotes } from './updater-release-notes';
import { execFileAsync, execRunFailureOf, type ExecFailureKind } from './utility-process/off-main-exec';
import { GIT_NO_SPACE } from './git/git-command-error';
import {
  bundlePathFromExecutable,
  readRunningAppSigning,
  type RunningAppSigning,
} from './updater-mac-signing';
import { RestartWaiter, type AgentActivitySource } from './updater-restart-waiter';
import { linuxInstallCommand } from './updater-linux-command';
import {
  canInstallAtHome,
  getHomeInstall,
  hasVersionForPackageManager,
  installAtHome,
  isInstalledAtHome,
  leaveToPackageManager,
  noteAutoUpdateChoice,
  relaunchOptions,
  selectVersion,
} from './linux-home-install/home-install';
import { createReleaseHistory, type ReleaseHistory } from './updater-release-history';
import { setAutoUpdateSettingListener } from './updater-setting';
import { patchUpdateInstallRecord, type UpdateTriggerWord } from './update-install-record';
import { RELEASES_PAGE_URL, releasePageUrl } from '../shared/release/release-urls';

/** How often a running app looks for a release (task #1264, decision 1A). */
export const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const INITIAL_DELAY_MS = 5000; // 5 seconds after launch
const RETRY_DELAY_MS = 30_000; // 30 seconds before retry
/**
 * A wake, an unlock or the network coming back within this long of the last
 * check asks for none: a resume and an unlock usually land together.
 */
export const CHECK_DEDUPE_MS = 60_000;

let checkTimeout: ReturnType<typeof setTimeout> | null = null;
let checkInterval: ReturnType<typeof setInterval> | null = null;
let updaterWindow: BrowserWindow | null = null;
let checkRetrying = false;
let downloadRetrying = false;
/** The running bundle's signing, read once per run for the DESKTOP-2R report. */
let runningAppSigning: Promise<RunningAppSigning> | null = null;

/** What `initUpdater` reads from the rest of main. */
export interface UpdaterDeps {
  /** The global `autoUpdate` setting, read once at init. Later changes come through `updater-setting.ts`. */
  isAutoUpdateEnabled(): boolean;
  /** Agents a restart would cut off, and their changes. */
  agents: AgentActivitySource;
}

let updaterDeps: UpdaterDeps | null = null;

/**
 * The updater a Linux app with a home install uses, or null for the one
 * electron-updater picks itself. Chosen once per run, in `initUpdater`.
 */
let linuxUpdater: AppUpdater | null = null;
/** This run downloads the deb and unpacks it into the home folder. */
let unpacksAtHome = false;

/** The updater of this run. Reading `autoUpdater` picks one, so nothing reads it before init. */
function activeUpdater(): AppUpdater {
  return linuxUpdater ?? autoUpdater;
}

const homeUnpackReporter = createChokepointReporter('updater_home_unpack');

/** The version being unpacked into the home folder. No download starts meanwhile, since it could delete the deb in use. */
let unpackingVersion: string | null = null;
/** Unpacks of a version that failed for a passing reason in this run, by version. */
const passingUnpackFailures = new Map<string, number>();
/** Releases this Linux system is too old to run, found in this run. Neither the home folder nor the package manager gets them. */
const unsupportedVersions = new Set<string>();
/** This many passing failures, and a version goes to the package manager. */
const UNPACK_TRY_LIMIT = 3;
/** The restart through the package is asked for once a package install starts its quit. */
let isPackageRelaunchArmed = false;

/** Codes of a machine short of a resource for the moment. */
const PASSING_UNPACK_CODES: ReadonlySet<string> = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);
const PASSING_RUN_FAILURES: ReadonlySet<ExecFailureKind> = new Set(['timeout', 'signal', 'host_unavailable']);

/** Whether an unpack failed for a reason that says nothing about the package or the home folder. */
function isPassingUnpackFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === 'string' && PASSING_UNPACK_CODES.has(code)) || PASSING_RUN_FAILURES.has(execRunFailureOf(error).kind);
}

/**
 * Pick the updater for a Linux package that can start versions from the home
 * folder. Those come from the deb on every system, since unpacking one needs no
 * rpm tools. Only an rpm system with a version it could not run from there needs
 * the rpm. The package's own type decides, never this copy's marker, which says
 * `deb` on both.
 */
function pickLinuxUpdater(): AppUpdater | null {
  const homeInstall = getHomeInstall();
  unpacksAtHome = homeInstall !== null && !(homeInstall.base.packageType === 'rpm' && hasVersionForPackageManager());
  if (!homeInstall) return null;
  return unpacksAtHome ? new DebUpdater() : new RpmUpdater();
}

/** Whether `version` goes into the home folder, with no password. */
function installsAtHome(version: string | undefined): boolean {
  return version !== undefined && unpacksAtHome && canInstallAtHome(version);
}

/**
 * Whether this run holds the wrong package for `version`: an rpm system that
 * downloads debs, and a version only the rpm can install. The next launch
 * downloads the rpm (`pickLinuxUpdater`).
 */
function needsRpmAtNextLaunch(version: string): boolean {
  return unpacksAtHome && getHomeInstall()?.base.packageType === 'rpm' && !canInstallAtHome(version);
}

/** The status a run starts with: no check yet, and no updater until init proves one. */
function freshStatus(): UpdateStatus {
  return { phase: 'idle', passwordRequired: process.platform === 'linux', supported: false };
}

/** The updater's state as the Updates page and the rail draw it. */
let status: UpdateStatus = freshStatus();

/** Set once an update has finished downloading and is waiting for a quit. */
let updateDownloaded = false;
/** The Automatic updates switch, as init or the last config save left it. */
let autoUpdateEnabled = true;
/**
 * The downloaded update installs on a normal quit: electron-updater read
 * `autoInstallOnAppQuit` as true when the download finished. It reads the flag
 * only then, so turning it on later arms nothing (see `followAutoUpdateSetting`).
 */
let downloadInstallsOnQuit = false;
/** Restart to update has started the install, so its quit is not a plain one. */
let installStarted = false;
/** The package the last download left, for the Linux install command. */
let downloadedFile: string | null = null;
/** The check in flight, so a second ask joins it. */
let checkInFlight: Promise<void> | null = null;
/** When the last check settled, for `CHECK_DEDUPE_MS`. */
let lastCheckSettledAt = 0;
/** Restart to update's wait for working agents. */
let restartWaiter: RestartWaiter | null = null;
/**
 * The status is `blocked` because the disk was full (DESKTOP-6P). Unlike every
 * other block, this one can clear, so it also says how the block ends.
 *
 * - Each scheduled check that finds the same version runs `downloadUpdate()`
 *   again. The zip is in the cache, so that re-runs MacUpdater's handoff: a new
 *   proxy, and with Automatic updates on, Squirrel's unpack (`ditto`) again. A
 *   download that never finished (a Node ENOSPC on Windows or Linux) is not
 *   `updateDownloaded`, so the check downloads it through the normal path.
 * - On macOS with `autoInstallOnAppQuit` on, electron-updater's
 *   `update-downloaded` fires BEFORE Squirrel unpacks, so it ends nothing. The
 *   block ends on Electron's own `update-downloaded`, which means Squirrel has
 *   the update unpacked and MacUpdater's `quitAndInstall` will install it.
 * - Anywhere else, electron-updater's `update-downloaded` ends it. With the
 *   setting off, a Mac unpacks on the Restart to update click, and a click that
 *   fails again blocks again. On Windows the download was the step that failed.
 *   On Linux it was the download or the unpack into the home folder, and the
 *   next check does both again.
 *
 * Squirrel.Mac takes a second `checkForUpdates()` in the same process: Electron's
 * updates tutorial runs it on an interval. The "A new update" toast is once per
 * version (`newUpdateToastDecision`), so `ready` coming back does not toast again.
 *
 * The flag is true only while the status is `blocked`: `blocked` is not a check
 * phase, so no check or download moves the status off it, and the moves that do
 * (`notifyUpdateBlocked`, a finished download) clear the flag. The error
 * handler's repeat guard relies on that.
 *
 * Known gap: a Restart to update click in the seconds before the first unpack
 * fails leaves MacUpdater's `update-downloaded` listener in place (it uses `on`),
 * so a later successful unpack installs with no second click and no agent wait.
 */
let blockedForDiskSpace = false;

/** True when MacUpdater hands each download to Squirrel at once, so the unpack follows its `update-downloaded`. */
function squirrelUnpacksOnDownload(): boolean {
  return process.platform === 'darwin' && activeUpdater().autoInstallOnAppQuit;
}

/** @internal Exported for testing. */
export function getUpdateStatus(): UpdateStatus {
  return status;
}

/** Merge `patch` into the status and push the result to the main window. */
function setStatus(patch: Partial<UpdateStatus>): void {
  status = { ...status, ...patch };
  if (updaterWindow && !updaterWindow.isDestroyed()) {
    updaterWindow.webContents.send(IPC.UPDATE_STATUS, status);
  }
}

/** Phases a check may draw over: nothing found yet, or nothing newer last time. */
const CHECK_PHASES: ReadonlySet<UpdatePhase> = new Set(['idle', 'up-to-date', 'checking']);

const releaseHistoryReporter = createChokepointReporter('updater_history');

/** GitHub's answers to an address over its unauthenticated rate limit. */
const RATE_LIMITED_STATUSES: ReadonlySet<number> = new Set([403, 429]);
const RELEASE_HISTORY_RATE_LIMITED = 'ReleaseHistoryRateLimited';

let releaseHistory: ReleaseHistory | null = null;

function getReleaseHistory(): ReleaseHistory {
  releaseHistory ??= createReleaseHistory({
    runningVersion: app.getVersion(),
    fetchJson: async (url) => {
      const response = await net.fetch(url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Kangentic' },
      });
      if (!response.ok) {
        const failure = new Error(`Release history answered ${response.status}`);
        // GitHub allows an unauthenticated address 60 requests an hour, so a
        // shared office or VPN address hits 403 or 429: expected, not a defect.
        failure.name = RATE_LIMITED_STATUSES.has(response.status) ? RELEASE_HISTORY_RATE_LIMITED : 'ReleaseHistoryHttpError';
        throw failure;
      }
      return response.json();
    },
    onFailure: (error) => {
      console.warn('[UPDATER] Could not load the release history:', error);
      if (error instanceof Error && error.name === RELEASE_HISTORY_RATE_LIMITED) return;
      releaseHistoryReporter.report(error);
    },
  });
  return releaseHistory;
}

/**
 * The handlers every path registers, the dev and no-manifest ones included, so
 * the Updates page's invokes always resolve. The release history needs no
 * updater, so a dev run lists the real releases too.
 */
function registerStatusHandlers(): void {
  ipcMain.handle(IPC.UPDATE_GET_STATUS, () => status);
  ipcMain.handle(IPC.UPDATE_RELEASE_HISTORY, () => getReleaseHistory().get(status.version));
}

/**
 * Path to the auto-updater manifest, generated by electron-builder when
 * `--publish` is set. On packaged builds it lives in the platform's resources
 * directory. The Windows launch install reads the cache folder's name from it.
 */
export function manifestPath(): string {
  return path.join(process.resourcesPath, 'app-update.yml');
}

/** A URL's query or fragment, up to the whitespace or quote that ends the URL. */
const URL_QUERY_PATTERN = /(\bhttps?:\/\/[^\s"'?#]*)[?#][^\s"']*/gi;

/**
 * Remove the query and fragment from every URL in `text`, keeping the host and
 * path a triage reads.
 *
 * A release asset downloads from a signed link, so a download failure's text
 * carries `sig=` and `jwt=`. That text leaves the app by three routes, and this
 * is applied on each: the `[electron-updater]` log line, the `app_error` count,
 * and the Sentry report. The breadcrumb policy keeps URLs in a console line, so
 * it does not catch this.
 */
export function stripUrlQueries(text: string): string {
  return text.replace(URL_QUERY_PATTERN, '$1');
}

function tagUpdaterLine(message: unknown): string {
  // Stripped here rather than in the 'error' handler below. AppUpdater's
  // constructor registers its own 'error' listener, which logs `error.stack`
  // through this logger before our listener runs, and it is a kept breadcrumb
  // that rides the next event of any kind, even after a suppressed failure.
  // breadcrumb-ok: electron-updater's own text (versions, feed URLs, cache paths), whose paths the policy redacts and whose URL queries are stripped above
  return `[electron-updater] ${stripUrlQueries(String(message))}`;
}

/**
 * `error` with the query removed from every URL in its message and stack, or
 * `error` itself when neither holds one. A copy, so upstream's object stays as
 * it was thrown, and a copy of the stack too, because the issue groups on those
 * frames. Sentry reads the frames from `stack` and the title from `message`.
 */
function withoutUrlQueries(error: Error): Error {
  const message = stripUrlQueries(error.message);
  const stack = error.stack === undefined ? undefined : stripUrlQueries(error.stack);
  if (message === error.message && stack === error.stack) return error;
  const copy: Error & { code?: string } = new Error(message);
  copy.name = error.name;
  copy.stack = stack;
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined) copy.code = code;
  return copy;
}

/**
 * electron-updater's own log lines, which carry the Squirrel and package
 * manager detail behind most updater failures. Its default logger is the bare
 * console, whose untagged lines the Sentry breadcrumb policy drops
 * (src/shared/error-reporting/sentry-breadcrumbs.ts), so this tags them `[electron-updater]`,
 * which the policy keeps. Debug goes to console.debug, which the policy always
 * drops: a differential download's blockmap lines still reach the terminal but
 * no longer fill the breadcrumb ring. Each call reads `console` late so it goes
 * through whatever wrappers are installed by then. The Windows launch install
 * sets it too, since it checks before `initUpdater` runs.
 */
export const updaterLogger: Logger = {
  info: (message?: unknown) => console.log(tagUpdaterLine(message)),
  warn: (message?: unknown) => console.warn(tagUpdaterLine(message)),
  error: (message?: unknown) => console.error(tagUpdaterLine(message)),
  debug: (message: string) => console.debug(tagUpdaterLine(message)),
};

/**
 * True when the auto-updater manifest is present at its expected location.
 * Without one, neither `initUpdater` nor the Windows launch install goes on.
 */
export function manifestExists(): boolean {
  return fs.existsSync(manifestPath());
}

/** One directory per installed package, each named `<name>-<version>-<release>`. */
const PACMAN_LOCAL_DATABASE = '/var/lib/pacman/local';

/**
 * True for a pacman database entry that could be Kangentic. A cheap filter, not
 * the decision: a third party chose the package's name, so only the entry's file
 * list says what it owns. Exported for testing.
 * @internal
 */
export function isKangenticPackageEntry(entryName: string): boolean {
  return entryName.startsWith('kangentic-');
}

/**
 * True when a pacman `files` list names `directory`. pacman stores each path
 * relative to the root, with no leading slash, one per line, and a directory
 * with a trailing slash. Exported for testing.
 * @internal
 */
export function pacmanFilesListDirectory(filesList: string, directory: string): boolean {
  const relativeDirectory = `${directory.replace(/^\/+|\/+$/g, '')}/`;
  return filesList.split('\n').some((line) => line.trim() === relativeDirectory);
}

/**
 * True when pacman owns the running install, so an update belongs to pacman and
 * the app must not try one of its own.
 *
 * electron-updater cannot see this. An Arch package that repackages our `.deb`
 * keeps its `package-type` marker, so it would run DebUpdater (DESKTOP-R):
 * download the update, offer "Restart to update", and fail every click, because
 * Arch has no dpkg. Writing `pacman` into the marker would not help either:
 * PacmanUpdater looks for a `.pacman` asset we do not ship, then runs
 * `pacman -Sy`, which is a partial upgrade. So this reads pacman's own database,
 * which needs nothing from whoever built the package.
 *
 * It looks for pacman's claim rather than for dpkg's absence on purpose. A miss
 * here keeps today's behavior, where a miss on a dpkg check would end updates on
 * every Debian and Ubuntu install in silence. A read failure counts as a miss for
 * the same reason, and an entry that cannot be read is a miss for that entry
 * alone, so a stale one cannot hide the entry that owns the install.
 *
 * `resourcesFolder` is the installed package's: a version in the home folder is
 * in nobody's list.
 *
 * Lists one directory on the main thread, once at startup, and only on Linux,
 * then reads the file list of each Kangentic entry in it, which is usually none.
 */
export function isOwnedByPacman(resourcesFolder: string = process.resourcesPath): boolean {
  if (process.platform !== 'linux') return false;
  let entryNames: string[];
  try {
    entryNames = fs.readdirSync(PACMAN_LOCAL_DATABASE);
  } catch { // report-ok: a host without pacman has no such directory, which is every deb and rpm install
    return false;
  }
  return entryNames.filter(isKangenticPackageEntry).some((entryName) => {
    const filesPath = path.posix.join(PACMAN_LOCAL_DATABASE, entryName, 'files');
    try {
      return pacmanFilesListDirectory(fs.readFileSync(filesPath, 'utf8'), resourcesFolder);
    } catch { // report-ok: an unreadable entry is another package's stale record; a miss only leaves the updater running as before
      return false;
    }
  });
}

/**
 * The message builder-util-runtime's `doDownload` hands its callback for a status
 * of 400 or more. This pattern names the transient ones, the same statuses the
 * `HTTP_ERROR_` branch below names. That error is a plain Error with no `code`,
 * so the code branch can never see a download failure. 618 is an expired signed
 * link (DESKTOP-24): the next check gets a fresh one. A drift guard in updater-error-classifier.test.ts reads the template
 * from httpExecutor.js, so an upstream reword fails there instead of going quiet.
 */
const DOWNLOAD_STATUS_TRANSIENT_PATTERN = /Cannot download ".*", status (5\d\d|408|429|618):/;

/**
 * Returns true if the error is a known-transient download/network failure
 * that should not surface as `app_error` telemetry. Structural failures
 * (signature mismatch, bad manifest, disk full, permission denied, 4xx
 * client errors) still propagate so real bugs stay visible.
 */
export function isTransientUpdaterError(error: Error): boolean {
  const errorCode = (error as NodeJS.ErrnoException).code;
  const errorMessage = error.message ?? '';

  if (errorCode === 'ECONNRESET' || errorCode === 'ETIMEDOUT'
      || errorCode === 'EAI_AGAIN' || errorCode === 'ENOTFOUND'
      || errorCode === 'ENETUNREACH' || errorCode === 'EPIPE') {
    return true;
  }

  if (errorCode && /^HTTP_ERROR_(5\d\d|408|429|618)$/.test(errorCode)) {
    return true;
  }

  // Wider than `isNetworkFailure`, which wants the code to be the whole message and on a list.
  // electron-updater puts it inside longer text, and narrowing this would add `app_error` events.
  if (/net::ERR_/.test(errorMessage)) return true;
  if (/Request has been aborted by the server/i.test(errorMessage)) return true;
  if (/Cannot pipe ".*":/i.test(errorMessage)) return true;
  if (DOWNLOAD_STATUS_TRANSIENT_PATTERN.test(errorMessage)) return true;

  return false;
}

/**
 * The two electron-updater wrappers that swallow a releases-feed fetch failure.
 * GitHubProvider rewraps twice: getLatestTagName produces
 * ERR_UPDATER_LATEST_VERSION_NOT_FOUND, and parseUpdateInfo then wraps that in
 * ERR_UPDATER_INVALID_RELEASE_FEED.
 */
const FEED_WRAPPER_CODES = new Set([
  'ERR_UPDATER_INVALID_RELEASE_FEED',
  'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
]);

/** The literal sentences those same two wrappers write into their message. */
const FEED_WRAPPER_PHRASES =
  /Cannot parse releases feed|Unable to find latest version on GitHub/;

/** Transient network shapes as they appear in NESTED stack text, not as a code. */
const TRANSIENT_CAUSE_PATTERNS = [
  /HttpError: (408|429|50\d)\b/,
  /\b(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED)\b/,
];

/**
 * True when a releases-feed failure is a transient network blip wearing a
 * structural error's clothes.
 *
 * builder-util-runtime's newError() constructs a BRAND NEW Error and assigns
 * its own `code`, so electron-updater's double rewrap destroys the original
 * code: an HTTP 504 from the feed request arrives as
 * ERR_UPDATER_INVALID_RELEASE_FEED. That is why isTransientUpdaterError misses
 * these entirely - all six of its code branches test a code that no longer
 * exists, while its message branches still fire. The original failure survives
 * only as nested `e.stack` text inside the wrapper's message, so this reads the
 * message.
 *
 * Both halves must hold: the error is one of the two feed wrappers AND its text
 * carries a transient shape. A genuinely malformed feed has no transient shape
 * and stays loud, and a signature or checksum failure is not a feed wrapper at
 * all, so the structural cases stay reportable.
 *
 * The wrapper test accepts EITHER the code or the phrase. Requiring the code
 * would make this no-op in production if `code` is ever dropped between the
 * throw and the 'error' emit, while every unit test kept passing, since a test
 * sets `code` by hand. The phrase is written by the same wrapper that sets the
 * code, so it cannot drift away from it.
 *
 * Patterns are unanchored on purpose: the wrapper embeds the nested stack in
 * the MIDDLE of its own sentence, the same hazard BENIGN_RENDERER_ERRORS
 * documents for monaco.
 */
export function hasTransientNetworkCause(error: Error): boolean {
  const errorCode = (error as NodeJS.ErrnoException).code;
  const errorMessage = error.message ?? '';

  const isFeedWrapper =
    (errorCode !== undefined && FEED_WRAPPER_CODES.has(errorCode))
    || FEED_WRAPPER_PHRASES.test(errorMessage);
  if (!isFeedWrapper) return false;

  return TRANSIENT_CAUSE_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

/**
 * The five values electron-updater can pass as the command name when it
 * elevates: the four LinuxUpdater.determineSudoCommand probes for on PATH,
 * plus the sudo fallback it returns when none is found.
 */
const ELEVATION_DENIED_PATTERN =
  /\bCommand (?:pkexec|gksudo|kdesudo|beesu|sudo) exited with code 12[67]\b/;

/**
 * True when a Linux install failed because the elevation prompt was denied,
 * rather than because the package manager itself failed.
 *
 * DebUpdater and RpmUpdater shell out to the system package manager through a
 * sudo front-end, and BaseUpdater.spawnSyncLog turns any non-zero exit into a
 * bare `Command <cmd> exited with code <n>` Error. That object carries no
 * `code` and no `cause`, so its message is the only thing there is to test.
 * That is also why this is a message pattern rather than a
 * UserConfigurationError subclass, against that class's own advice to extend
 * it instead: the throw site is third-party, so there is nothing to extend.
 *
 * Only 126 and 127 count, and pkexec(1) is what makes those two safe. It exits
 * 126 when the user dismissed the authentication dialog, and 127 when the user
 * is not authorized or authentication failed. Both mean the elevated command
 * never ran. When it does run, pkexec returns that program's own value, and
 * dpkg exits 1 or 2 while rpm exits 1, so a genuine install failure never
 * wears either code and stays reportable.
 *
 * Exit 1 is not matched here. gksudo and kdesudo exit 1 when cancelled, which
 * is indistinguishable from a command that ran and failed, so those declines
 * still report. determineSudoCommand resolves to pkexec on a stock GNOME or KDE
 * desktop, which is the case this was written for. A host with none of the four
 * graphical front-ends falls back to bare sudo, whose exit 1 has its own gate:
 * isSudoFallbackFailure below, which asks sudo itself whether it could have
 * prompted (DESKTOP-44).
 *
 * The pattern is unanchored for the reason benign-renderer-errors.ts
 * documents. Nothing is appended to this message today, so anchoring would
 * work, but the word boundaries survive an upstream reword that adds a prefix
 * or a suffix while still refusing to match `code 1267`.
 */
export function isElevationDeniedError(error: Error): boolean {
  return ELEVATION_DENIED_PATTERN.test(error.message ?? '');
}

/** The Security framework's two refusals of an authorization request, as Squirrel.Mac's message prints them. */
const AUTHORIZATION_DENIED_PATTERN = /\bOSStatus error -60005(?!\d)/;
const AUTHORIZATION_CANCELED_PATTERN = /\bOSStatus error -60006(?!\d)/;

/**
 * True when a macOS install could not get the administrator rights it asked
 * for, denied or canceled. The macOS twin of isElevationDeniedError (DESKTOP-4M).
 *
 * Squirrel.Mac starts its ShipIt installer with admin rights when the app or
 * its folder is not writable by the user running it (an app an administrator
 * put in /Applications, run by a standard user), and macOS shows a password
 * prompt for the new helper. -60005 is errAuthorizationDenied: the rights were
 * refused, a wrong password or an account that is no administrator. -60006 is
 * errAuthorizationCanceled: the user pressed Cancel (Authorization.h). Neither
 * is a defect, and no build of ours changes either.
 *
 * Message-only for the reason isReadOnlyVolumeError gives: Squirrel.Mac raises
 * it and MacUpdater only forwards it, with no stack. The match is the status
 * code alone, never the sentence around it, which carries a curly apostrophe
 * and is free to change. Unanchored for the reason benign-renderer-errors.ts
 * documents, with no digit allowed after the code.
 */
export function isAuthorizationRefusedError(error: Error): boolean {
  const message = error.message ?? '';
  return AUTHORIZATION_DENIED_PATTERN.test(message) || AUTHORIZATION_CANCELED_PATTERN.test(message);
}

/** True for -60006 alone: the user pressed Cancel on the prompt, so they already know. */
export function isAuthorizationCanceledError(error: Error): boolean {
  return AUTHORIZATION_CANCELED_PATTERN.test(error.message ?? '');
}

/** The opening sentence of Squirrel.Mac's SQRLUpdaterErrorDomain read-only message. */
const READ_ONLY_VOLUME_PATTERN = /Cannot update while running on a read-only volume/;

/**
 * True when a macOS install failed because the app itself sits on a read-only
 * volume, which is what running it straight from the mounted DMG (or from a
 * translocated path) produces.
 *
 * DESKTOP-1A, 11 events from one install over two days and still arriving. It
 * is not a defect: the app cannot write over itself where the user put it, and
 * no build of ours would behave differently. It is also not transient, which is
 * why it gets a message in the app rather than only a counter - an install in
 * this state never updates again, silently, until someone moves it. See
 * `notifyUpdateBlocked` below.
 *
 * Message-only, and for a harder reason than isElevationDeniedError's. That one
 * at least has JavaScript throwing it. This error is raised by Squirrel.Mac,
 * compiled into Electron, and only forwarded by JavaScript: MacUpdater's
 * constructor re-emits whatever `require("electron").autoUpdater` gives it. The
 * object arrives with no `code`, no `cause`, and no JS stack at all - the Sentry
 * event carries an empty frame list. The message is the only thing there is.
 *
 * Matching the first sentence rather than the whole paragraph is deliberate.
 * Squirrel appends a recovery suggestion that names Downloads, macOS Sierra, and
 * a GitHub issue URL, all of which are cosmetic and none of which identifies the
 * condition. Unanchored for the reason benign-renderer-errors.ts documents.
 */
export function isReadOnlyVolumeError(error: Error): boolean {
  return READ_ONLY_VOLUME_PATTERN.test(error.message ?? '');
}

/**
 * True when an update could not be written or unpacked because the disk is full.
 *
 * DESKTOP-6P: Squirrel.Mac's `ditto` failed with `No space left on device`
 * while unpacking a downloaded update into ShipIt's cache, then `Couldn't read
 * pkzip signature`. It is the host's condition, not a defect, like the
 * disk-full Windows installs behind DESKTOP-6D, 6F and 6G. It differs from them
 * because the app is left offering Restart to update, which cannot work, so the
 * user is told (`notifyUpdateBlocked`).
 *
 * Message-only for Squirrel's form, for the reason isReadOnlyVolumeError gives:
 * MacUpdater forwards it with no code and no stack. It is the OS's ENOSPC text,
 * which git prints too, so the pattern is git's `GIT_NO_SPACE`. A Node write on the
 * Windows or Linux download path carries `code: 'ENOSPC'` instead. Unanchored
 * for the reason benign-renderer-errors.ts documents.
 */
export function isNoSpaceError(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOSPC' || GIT_NO_SPACE.test(error.message ?? '');
}

/** Squirrel.Mac's errSecCSReqFailed text, the half of its message that names the condition. */
const SIGNATURE_REQUIREMENT_PATTERN = /code failed to satisfy specified code requirement/;

/**
 * True when Squirrel.Mac refused a downloaded update because its signature does
 * not satisfy the RUNNING app's designated requirement (errSecCSReqFailed).
 * That is a requirement mismatch, not a broken seal.
 *
 * DESKTOP-2R and DESKTOP-2T: one install refused two separately built releases
 * on every 4-hour check. Either the running copy is no longer signed by us (an
 * ad-hoc copy's requirement is its own cdhash, which no release can satisfy), or
 * a release was signed by another identity. The second would hit every Mac, so
 * unlike the read-only volume this stays reported, under one fingerprint
 * (`signatureRequirementReport`) and tagged with the running bundle's signing,
 * which tells the two apart.
 *
 * Message-only for the reason isReadOnlyVolumeError gives: Squirrel.Mac raises
 * it and MacUpdater only forwards it, with no code and no stack. Unanchored for
 * the reason benign-renderer-errors.ts documents.
 */
export function isSignatureRequirementError(error: Error): boolean {
  return SIGNATURE_REQUIREMENT_PATTERN.test(error.message ?? '');
}

/** ShipIt's staging folder, `update.<random>`, new on every attempt. */
const SHIPIT_STAGING_FOLDER_PATTERN = /\bupdate\.[A-Za-z0-9]+(?=\/)/g;

/** The fixed issue every signature-requirement refusal reports under. */
const SIGNATURE_REQUIREMENT_FINGERPRINT = ['updater', 'signature-requirement'];

/**
 * The error and fingerprint to report a signature-requirement refusal with.
 *
 * Sentry has no frames to group this by, so it groups by message, and the
 * message names ShipIt's staging folder, which is random per attempt. That is
 * how one failure became two issues. The fingerprint names the issue, and the
 * folder is replaced in the message and stack so the title holds still too. A
 * copy, so upstream's object stays as it was emitted.
 */
export function signatureRequirementReport(error: Error): { error: Error; fingerprint: string[] } {
  const withoutQueries = withoutUrlQueries(error);
  const scrubbed: Error & { code?: string | number } = new Error(
    withoutQueries.message.replace(SHIPIT_STAGING_FOLDER_PATTERN, 'update.<staging>'),
  );
  scrubbed.name = withoutQueries.name;
  scrubbed.stack = withoutQueries.stack?.replace(SHIPIT_STAGING_FOLDER_PATTERN, 'update.<staging>');
  // Squirrel's NSError arrives with `code: -1`, which the other updater reports keep.
  const code = (withoutQueries as { code?: string | number }).code;
  if (code !== undefined) scrubbed.code = code;
  return { error: scrubbed, fingerprint: [...SIGNATURE_REQUIREMENT_FINGERPRINT] };
}

/** How this run's own bundle is signed. Never rejects: a failed read, a throwing getPath included, is unreadable. */
async function readOwnSigning(): Promise<RunningAppSigning> {
  try {
    return await readRunningAppSigning(bundlePathFromExecutable(app.getPath('exe')), appleTeam.teamId);
  } catch {
    return 'unreadable';
  }
}

/**
 * Tell the user and report a signature-requirement refusal once the running
 * bundle's signing is known. The bundle cannot change during a run, so codesign
 * runs once and every later refusal reuses the answer.
 *
 * The toast waits for that answer because `our-team` means this copy is ours
 * and the release is the suspect. Downloading it again would fetch the same
 * release, so that user is told nothing, and the report is what reaches us.
 */
async function handleSignatureRequirement(error: Error): Promise<void> {
  runningAppSigning ??= readOwnSigning();
  const signing = await runningAppSigning;
  if (signing !== 'our-team') notifyUpdateBlocked(SIGNATURE_REQUIREMENT_MESSAGE, { downloadUrl: `${RELEASES_PAGE_URL}/latest` });
  const report = signatureRequirementReport(error);
  reportHandledError(report.error, { source: 'updater', running_signing: signing }, {}, report.fingerprint);
}

/**
 * The `sudo -n true` probe still running, if any. One click fails twice, for
 * `dpkg -i` and again for the `apt-get install -f -y` repair, and both failures
 * wait on one probe. Cleared once it settles, because a user can add a sudoers
 * rule mid-run, and a later failure deserves a fresh answer.
 */
let sudoProbeInFlight: Promise<SudoProbeAnswer> | null = null;

/**
 * Tell the user and drop the report when the install's bare-sudo fallback could
 * not have prompted, and report as usual when it could have (DESKTOP-44).
 *
 * `reportStructuralFailure` is the handler's own reporting tail, so a host where
 * sudo works, whose exit 1 came from the package manager, keeps the handler's
 * latch and dedupe. The report says what the probe answered (`sudo_probe`) and,
 * when it got no answer, how it failed (`sudo_probe_failure`).
 */
async function handleSudoFallbackFailure(
  error: Error,
  errorPreview: string,
  reportStructuralFailure: (failure: Error, extraTags?: Record<string, string>) => void,
): Promise<void> {
  sudoProbeInFlight ??= probeSudoElevation().finally(() => {
    sudoProbeInFlight = null;
  });
  const answer = await sudoProbeInFlight;
  if (answer.elevation !== 'cannot-elevate') {
    reportStructuralFailure(error, {
      sudo_probe: answer.elevation,
      ...(answer.failure ? { sudo_probe_failure: answer.failure } : {}),
    });
    return;
  }
  console.log('[UPDATER] Counting but not reporting a sudo fallback that cannot prompt:',
    errorPreview);
  // The package is already on disk, so the page offers the one command that
  // installs it from a terminal, where sudo can ask (task #1264, decision 6A).
  const installCommand = downloadedFile ? linuxInstallCommand(downloadedFile) : null;
  notifyUpdateBlocked(
    NO_GRAPHICAL_ELEVATION_MESSAGE,
    installCommand ? { installCommand } : { downloadUrl: releasePageUrl(status.version) },
  );
}

/** The opening clause of the error DebUpdater dispatches when it finds no package manager. */
const PACKAGE_MANAGER_MISSING_PATTERN = /Neither dpkg nor apt command found/;

/**
 * True when a Linux install failed because a `.deb` install has neither `dpkg`
 * nor `apt` on PATH.
 *
 * electron-updater picks its updater from the `package-type` marker in
 * resourcesPath, so a `.deb` unpacked by something other than dpkg (DESKTOP-R, on
 * Arch) still runs DebUpdater. Its doInstall refuses before any elevation, on
 * every "Restart to update" click, and no build of ours gives that host a package
 * manager. Like the read-only volume it is permanent and silent, so the user hears
 * about it through `notifyUpdateBlocked`. An install pacman owns stops at
 * isOwnedByPacman and never gets here, so this now means a `.deb` unpacked by hand.
 *
 * Message-only for the reason isElevationDeniedError's docblock gives: the throw
 * site is third-party and dispatches a bare `new Error` with no `code`. This is a
 * separate predicate rather than a wider elevation pattern because no prompt was
 * ever shown here, so nothing was declined. RpmUpdater has no equivalent check, so
 * this is the only message to match. Unanchored for the reason
 * benign-renderer-errors.ts documents, and a drift guard in
 * updater-error-classifier.test.ts runs this over DebUpdater.js's own messages.
 */
export function isPackageManagerMissingError(error: Error): boolean {
  return PACKAGE_MANAGER_MISSING_PATTERN.test(error.message ?? '');
}

/** spawnSyncLog's template with determineSudoCommand's fallback as the command and exit 1. */
const SUDO_FALLBACK_FAILURE_PATTERN = /\bCommand sudo exited with code 1\b/;

/**
 * True when a Linux install's elevation fell back to bare sudo and sudo exited 1.
 *
 * The command name is the elevator electron-updater picked, so `sudo` already
 * means none of gksudo, kdesudo, pkexec or beesu was on PATH. A GUI-launched app
 * has no terminal for sudo to ask on, so on most such hosts sudo exits 1 at once
 * and no prompt is ever shown (DESKTOP-44). sudo also exits 1 when it ran the
 * package manager and that failed, so this predicate alone does not decide
 * anything. The handler asks `probeSudoElevation` which of the two it was.
 *
 * Message-only for the reason isElevationDeniedError's docblock gives, and never
 * sudo's stderr, which classic sudo translates and the breadcrumbs filter. A
 * separate predicate because nothing was declined, the same reason
 * isPackageManagerMissingError is its own.
 */
export function isSudoFallbackFailure(error: Error): boolean {
  return SUDO_FALLBACK_FAILURE_PATTERN.test(error.message ?? '');
}

/** How long `sudo -n true` may take. It never prompts, so it answers at once. */
const SUDO_PROBE_TIMEOUT_MS = 5_000;

/** What `sudo -n true` says about whether the install's sudo could have run. */
export type SudoElevation = 'cannot-elevate' | 'can-elevate' | 'unknown';

/**
 * The probe's answer, and for `unknown` how the probe failed, as
 * `execRunFailureOf` reads it. Both go on the report as tags, because DESKTOP-44
 * came from a v0.60.0 build with this gate and could not say which answer let
 * it through.
 */
export interface SudoProbeAnswer {
  elevation: SudoElevation;
  /** Only for `unknown`. */
  failure: ExecFailureKind | null;
}

/** Runs `sudo -n true`. Resolves on exit 0 and rejects as execFile does otherwise. */
export type SudoProbe = () => Promise<unknown>;

const runSudoNonInteractiveProbe: SudoProbe = () =>
  execFileAsync('sudo', ['-n', 'true'], { timeout: SUDO_PROBE_TIMEOUT_MS });

/**
 * Whether sudo could run a command for this app with no terminal prompt.
 *
 * `-n` makes sudo fail rather than ask. Classic sudo exits 1 when a password is
 * needed, and sudo-rs parses `-n` the same way and exits with an
 * InteractionRequired error, so any non-zero exit means the install's sudo could
 * not have prompted either. A passwordless or cached sudo runs `true` and exits
 * 0, and then the install's exit 1 came from the package manager, which is a
 * real failure. A timeout, a kill, a spawn error or a pty host that gave no
 * answer says neither, and the tie goes to reporting. The rejection is read
 * once, by `execRunFailureOf`, and its kind is handed back for the report.
 *
 * Runs through execFileAsync, so the spawn happens in the pty host, not on main.
 */
export async function probeSudoElevation(probe: SudoProbe = runSudoNonInteractiveProbe): Promise<SudoProbeAnswer> {
  try {
    await probe();
    return { elevation: 'can-elevate', failure: null };
  } catch (probeError) { // report-ok: a failed `sudo -n` is the answer this probe asks for, not a defect
    const runFailure = execRunFailureOf(probeError);
    if (runFailure.kind === 'exit_code' && runFailure.exitCode !== 0) return { elevation: 'cannot-elevate', failure: null };
    return { elevation: 'unknown', failure: runFailure.kind };
  }
}

/** strerror(EAGAIN), as macOS renders it into an NSError's description. */
const RESOURCE_UNAVAILABLE_PATTERN = /Resource temporarily unavailable/;

/**
 * True when an install failed with EAGAIN, which is transient wearing a name
 * none of the network classifiers above recognise.
 *
 * DESKTOP-1B. It reaches us by the same Squirrel.Mac forward as the read-only
 * error and is equally codeless, so isTransientUpdaterError's six errno branches
 * all miss it even though ECONNRESET and friends sit right beside EAGAIN in the
 * same errno table. The difference is only that this one arrived through macOS's
 * NSError rendering rather than through Node.
 *
 * The pattern deliberately ignores the sentence in front of it. macOS writes
 * `The operation couldn<U+2019>t be completed. <strerror>`, where the first half is
 * boilerplate that identifies nothing and carries a curly apostrophe no source
 * pattern should have to reproduce. `Resource temporarily unavailable` is the
 * strerror text, and it is the half that says EAGAIN.
 *
 * Testing the strerror alone makes this wider than "EAGAIN from Squirrel": a
 * feed wrapper whose nested stack text happens to carry the same phrase is
 * caught here too, one gate earlier than hasTransientNetworkCause would take
 * it. That is the right outcome either way, since both routes mean transient,
 * but the console line will name this gate rather than the feed one.
 */
export function isResourceUnavailableError(error: Error): boolean {
  return RESOURCE_UNAVAILABLE_PATTERN.test(error.message ?? '');
}

/** The sentence GitHubProvider writes when no feed entry matches the channel. */
const NO_PUBLISHED_VERSIONS_PATTERN = /No published versions on GitHub/;

/** The code the same provider attaches at the throw site that can reach us. */
const NO_PUBLISHED_VERSIONS_CODE = 'ERR_UPDATER_NO_PUBLISHED_VERSIONS';

/** A semver version carrying a prerelease component, e.g. `0.41.0-dev.1`. */
const PRERELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+-/;

/**
 * True when a PRERELEASE build found no release on its own channel, which is
 * that build's expected steady state rather than a failure.
 *
 * DESKTOP-17 arrived from a `0.41.0` prerelease build. AppUpdater's constructor
 * sets `allowPrerelease` from whether the running version has a prerelease
 * component, so a `-dev.1` build takes GitHubProvider's channel-matching loop
 * with `currentChannel = "dev"`. Every entry in the feed is a stable release,
 * so `hrefChannel` is null on all of them, neither the stable-fetch branch nor
 * the next-prerelease branch fires, `tag` stays null, and getLatestVersion
 * throws. We publish no such prerelease channel; there is nothing to ship.
 *
 * The prerelease conjunct is the whole point of this predicate, not a
 * belt-and-braces extra. GitHubProvider throws that same sentence from TWO
 * places. One is the tag-is-null throw above, which carries the code and is
 * reachable only when allowPrerelease is true. The other is the feed's own
 * `element("entry", ...)` lookup, which throws the identical sentence with NO
 * code when the Atom feed has zero entries. On a stable build that second one
 * means our releases feed is empty or broken, which is exactly the kind of
 * structural failure this file exists to keep loud. Requiring a prerelease
 * version is what separates them.
 *
 * `currentVersion` is a parameter rather than an `app.getVersion()` read inside
 * the body so the stable-build case is testable without faking Electron.
 *
 * The wrapper test accepts either the code or the phrase, the same disjunction
 * hasTransientNetworkCause uses and for the same reason: requiring the code
 * would make this a no-op in production if `code` is ever lost between the throw
 * and the emit, while every unit test that sets `code` by hand kept passing.
 */
export function isPrereleaseWithNoMatchingRelease(
  error: Error,
  currentVersion: string,
): boolean {
  if (!PRERELEASE_VERSION_PATTERN.test(currentVersion)) return false;

  const errorCode = (error as NodeJS.ErrnoException).code;
  return errorCode === NO_PUBLISHED_VERSIONS_CODE
    || NO_PUBLISHED_VERSIONS_PATTERN.test(error.message ?? '');
}

/**
 * The body the renderer toasts verbatim when the app cannot update because of
 * where it lives, under its own "Updates blocked" title. Composed here rather
 * than in the renderer for the reason write-failure-notice.ts composes its own:
 * the condition is main's to detect, and the renderer has no channel through
 * which to learn anything else about it.
 *
 * Squirrel's own text names Downloads, macOS Sierra and a GitHub issue. Ours
 * names the folder that fixes it and stops. A descriptor, translated at send
 * time through main's translator, since the toast shows the body verbatim.
 */
const READ_ONLY_VOLUME_MESSAGE = msg`Move Kangentic to Applications to keep it updated.`;

/**
 * The body for a copy whose signature no release can satisfy (DESKTOP-2R). A
 * fresh download is signed by us again, which is the one move that fixes an
 * ad-hoc or re-signed copy.
 */
const SIGNATURE_REQUIREMENT_MESSAGE = msg`Download Kangentic again to keep it updated.`;

/**
 * The body for a Linux host whose only elevator is a sudo that cannot prompt
 * from a GUI app (DESKTOP-44). It names the condition rather than a fix, because
 * which package provides a polkit agent depends on the desktop.
 */
const NO_GRAPHICAL_ELEVATION_MESSAGE = msg`No graphical password prompt, such as pkexec, is installed.`;

/**
 * The body for a macOS install whose administrator prompt was denied
 * (DESKTOP-4M). It names who can let it through, since a standard user cannot.
 */
const AUTHORIZATION_DENIED_MESSAGE = msg`macOS needs an administrator to install this update.`;

/**
 * The body for an update the disk had no room for (DESKTOP-6P). It names the
 * one move that clears it; the next check tries again (`blockedForDiskSpace`).
 */
const NO_DISK_SPACE_MESSAGE = msg`Free up disk space to install this update.`;

/** What a blocked install offers beside its message. */
interface BlockedRemedy {
  installCommand?: string;
  downloadUrl?: string;
}

/**
 * Mark this install as unable to update itself until the user acts. The Updates
 * page header shows `message` in place of Restart to update (task #1264,
 * decision 7A), with `remedy` beside it; nothing toasts it.
 *
 * It is state, not a notice, so a condition the updater rediscovers on every
 * check or click (a read-only volume, DESKTOP-1A, produced 11 events from one
 * install) only sets the same state again. A descriptor is translated here; a
 * plain string (the Linux branch's raw error text) passes through as is.
 */
function notifyUpdateBlocked(message: LocalizedText, remedy: BlockedRemedy = {}): void {
  restartWaiter?.cancel();
  // The latest cause is the one shown; the disk-space gate sets its flag after this call.
  blockedForDiskSpace = false;
  setStatus({
    phase: 'blocked',
    waitingAgentCount: undefined,
    blocked: { message: translateText(message), ...remedy },
  });
}

/**
 * Check now, unless a check is in flight (join it) or one settled under
 * `CHECK_DEDUPE_MS` ago and this ask is not the user's own.
 */
export function requestUpdateCheck(reason: 'schedule' | 'wake' | 'network' | 'manual'): Promise<void> {
  if (!status.supported) return Promise.resolve();
  if (checkInFlight) return checkInFlight;
  // A click and the timer always check; a wake, an unlock or the network coming back is deduped.
  const alwaysChecks = reason === 'manual' || reason === 'schedule';
  if (!alwaysChecks && Date.now() - lastCheckSettledAt < CHECK_DEDUPE_MS) {
    return Promise.resolve();
  }
  // breadcrumb-ok: one of the four fixed words in this function's `reason` union.
  console.log(`[UPDATER] Checking for updates (${reason})...`);
  const phaseBefore = status.phase;
  const phaseAfterFailedCheck: UpdatePhase = phaseBefore === 'checking' ? 'idle' : phaseBefore;
  checkInFlight = checkWithRetry().finally(() => {
    checkInFlight = null;
    lastCheckSettledAt = Date.now();
    // A check that failed both tries leaves no event behind, so put the phase back.
    setStatus({
      lastCheckedAt: new Date().toISOString(),
      ...(status.phase === 'checking' ? { phase: phaseAfterFailedCheck } : {}),
    });
  });
  return checkInFlight;
}

/**
 * Restart to update: at once when no agent works, else once none does
 * (task #1264, decision 4A). The page shows the wait, with Cancel. The answer
 * tells the toast whether to open that page.
 */
function requestRestart(): UpdateInstallAnswer {
  if (!updateDownloaded || status.phase === 'blocked') return 'unavailable';
  const agents = updaterDeps?.agents;
  if (!agents || agents.countWorking() === 0) {
    installAndQuit();
    return 'restarting';
  }
  restartWaiter ??= new RestartWaiter({
    agents,
    onWorkingCount: (count) => setStatus({ phase: 'waiting', waitingAgentCount: count }),
    onAllIdle: () => installAndQuit(),
  });
  restartWaiter.start();
  return 'waiting';
}

/** Stop a waiting Restart to update. */
function cancelRestart(): void {
  restartWaiter?.cancel();
  if (status.phase === 'waiting') setStatus({ phase: 'ready', waitingAgentCount: undefined });
}

/**
 * Whether a normal quit may install: on Windows and macOS while Automatic
 * updates is on. Linux never installs on quit (see initUpdater).
 */
function quitMayInstall(): boolean {
  return autoUpdateEnabled && process.platform !== 'linux';
}

/**
 * Follow the `autoUpdate` setting. Called at init and, through
 * `updater-setting.ts`, by `applyRuntimeConfig` on every config save.
 *
 * Turning it off takes effect at once, since electron-updater's quit handler
 * reads the flag again. On macOS, Squirrel already holds an update that was
 * downloaded while it was on, and still installs that one on quit.
 *
 * Turning it on cannot just set the flag once an update has downloaded with it
 * off (task #1565). NsisUpdater never added its quit handler, so a quit
 * installed nothing. MacUpdater never gave the zip to Squirrel, and with the
 * flag on its `quitAndInstall` waits for that handoff, so Restart to update did
 * nothing. So the cached package is announced again, and `update-downloaded`
 * sets the flag just before electron-updater reads it. A blocked install is left
 * alone: it cannot install, or its own retry announces it.
 * @internal Exported for testing.
 */
export function followAutoUpdateSetting(enabled: boolean): void {
  autoUpdateEnabled = enabled;
  noteAutoUpdateChoice(enabled);
  if (!status.supported) return;
  if (!downloadNeedsArming()) {
    activeUpdater().autoInstallOnAppQuit = quitMayInstall();
    return;
  }
  if (status.phase === 'blocked') return;
  console.log('[UPDATER] Automatic updates turned on: arming the downloaded update.');
  activeUpdater().downloadUpdate()
    // Just after a download, electron-updater is still tidying its cache and
    // answers with that download, announcing nothing. Then ask once more.
    .then(() => (downloadNeedsArming() && status.phase !== 'blocked' ? activeUpdater().downloadUpdate() : undefined))
    .catch(() => {
      // report-ok: electron-updater dispatched this rejection as an `error`
      // event before rejecting, and the error handler in initUpdater classifies it.
    });
}

/** An update downloaded while a quit could not install it, and now a quit may. */
function downloadNeedsArming(): boolean {
  return quitMayInstall() && updateDownloaded && !downloadInstallsOnQuit;
}

/** Save what starts an install, before the app exits (`update_outcome`'s trigger). */
function saveUpdateTrigger(word: UpdateTriggerWord): void {
  if (!status.version) return;
  patchUpdateInstallRecord({ trigger: { word, version: status.version, startedAt: Date.now() } });
}

/**
 * A plain quit that installs the update names itself. The conditions are
 * electron-updater's own: a clean exit code, an update armed to install, and no
 * Restart to update. Windows also reads the switch as it quits, and macOS does
 * not, because Squirrel already holds the update. Synchronous, as a quit must be.
 */
function noteInstallOnQuit(exitCode: number): void {
  if (exitCode !== 0 || installStarted || !updateDownloaded || !downloadInstallsOnQuit) return;
  if (process.platform !== 'darwin' && !activeUpdater().autoInstallOnAppQuit) return;
  saveUpdateTrigger('quit');
}

/**
 * Whether installing asks for a password. On Linux it does when the package
 * manager installs, and not when the update goes into the home folder. On macOS
 * it does when the user cannot write the folder the app is in, where Squirrel
 * asks for an administrator.
 */
async function readPasswordRequired(): Promise<boolean> {
  // Before any download. `announceDownload` answers for the version it announces.
  if (process.platform === 'linux') return !unpacksAtHome;
  if (process.platform !== 'darwin') return false;
  const bundlePath = bundlePathFromExecutable(process.execPath);
  if (!bundlePath) return false;
  try {
    await fs.promises.access(path.dirname(bundlePath), fs.constants.W_OK);
    return false;
  } catch {
    // report-ok: an unwritable Applications folder is the expected answer for a standard user
    return true;
  }
}

/** @internal Exported for testing. */
export async function checkWithRetry(): Promise<void> {
  try {
    await activeUpdater().checkForUpdates();
  } catch {
    console.log('[UPDATER] Check failed, retrying in 30s...');
    checkRetrying = true;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    try {
      await activeUpdater().checkForUpdates();
    } catch (retryError) {
      console.error('[UPDATER] Check failed after retry:', retryError);
    } finally {
      checkRetrying = false;
    }
  }
}

/** @internal Exported for testing. */
export async function downloadWithRetry(): Promise<void> {
  try {
    await activeUpdater().downloadUpdate();
  } catch (firstError) {
    console.log('[UPDATER] Download failed, retrying in 30s:', firstError);
    downloadRetrying = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      await activeUpdater().downloadUpdate();
    } catch (retryError) {
      console.error('[UPDATER] Download failed after retry:', retryError);
    } finally {
      downloadRetrying = false;
    }
  }
}

/**
 * Quit and run the downloaded update's installer. The one place the app asks
 * for that, so the quit is noted as the update's before it starts: a launch it
 * ends is reported as the install's, not as a person giving up (`quit_by`, Sentry
 * DESKTOP-2N). A plain quit that installs on the way out
 * (`autoInstallOnAppQuit`) does not come through here, and reads as the user's.
 */
function installAndQuit(): void {
  // A Linux install the user declines, or one that fails, leaves the app running,
  // so the page goes back to Restart to update rather than staying on the wait.
  if (status.phase === 'waiting') setStatus({ phase: 'ready', waitingAgentCount: undefined });
  noteQuitBy('update');
  installStarted = true;
  saveUpdateTrigger('restart');
  const relaunch = relaunchOptions();
  if (status.version !== undefined && isInstalledAtHome(status.version)) {
    // Already unpacked: the installed package starts it (linux-home-install/launch-handoff.ts).
    selectVersion(status.version);
    app.relaunch(relaunch);
    app.quit();
    return;
  }
  if (relaunch) {
    // The package is being replaced from a home copy. electron-updater would bring
    // back this copy, so ask for the package once it is installed.
    // A declined password starts no quit and leaves the listener waiting, so it is added once.
    if (!isPackageRelaunchArmed) {
      isPackageRelaunchArmed = true;
      nativeAutoUpdater.once('before-quit-for-update', () => app.relaunch(relaunch));
    }
    activeUpdater().quitAndInstall(true, false);
    return;
  }
  activeUpdater().quitAndInstall(true, true);
}

/**
 * For a restart the app asks for itself (changing Graphics acceleration).
 * With an update downloaded and `autoInstallOnAppQuit` on, a plain quit runs
 * the installer silently WITHOUT relaunching, and the installer closes the old
 * instance `app.relaunch()` just started, so Restart now would leave the user
 * with no app at all. Install and relaunch in one step instead: the same call
 * the Updates page's Restart to update makes, and it still quits through `before-quit`.
 * Returns false when nothing installs on quit, and the caller relaunches
 * normally. Linux keeps `autoInstallOnAppQuit` off (see initUpdater), so a
 * restart there never raises the package manager's password prompt.
 */
export function quitAndInstallIfUpdatePending(): boolean {
  if (!updateDownloaded || !activeUpdater().autoInstallOnAppQuit) return false;
  installAndQuit();
  return true;
}

/**
 * Registered on every path that bails out of updater init (dev, and a
 * packaged build with no update manifest). The renderer's updater surfaces
 * still exist on those paths, so without these `ipcRenderer.invoke` rejects
 * with `No handler registered` and surfaces as an unhandled rejection.
 */
function registerNoOpUpdaterHandlers(): void {
  registerStatusHandlers();
  ipcMain.handle(IPC.UPDATE_CHECK, () => {});
  ipcMain.handle(IPC.UPDATE_INSTALL, (): UpdateInstallAnswer => 'unavailable');
  ipcMain.handle(IPC.UPDATE_CANCEL_INSTALL, () => {});
}

/**
 * Initialize the auto-updater for packaged builds on every platform.
 *
 * Linux included: electron-updater ships DebUpdater / RpmUpdater alongside
 * AppImageUpdater, and its `autoUpdater` export selects between them by
 * reading the `package-type` marker electron-builder writes into
 * resourcesPath. Our fpm targets (deb, rpm) are both in electron-builder's
 * supportsAutoUpdate list, so each packaged Linux build already carries that
 * marker AND an app-update.yml, exactly like the NSIS and DMG builds.
 * A package that can start versions from the home folder picks its own updater
 * instead (`pickLinuxUpdater`) and installs without the package manager.
 *
 * The one packaged install that stops here is a pacman-owned one, whose updates
 * come through pacman (see isOwnedByPacman).
 */
export function initUpdater(mainWindow: BrowserWindow, deps?: UpdaterDeps): void {
  updaterDeps = deps ?? null;
  // The status's lifetime is the updater's, and this is where it starts. In
  // production initUpdater runs once per app run, so this is a no-op there.
  status = freshStatus();
  if (!app.isPackaged) {
    // The Updates page reaches every updater invoke, and the Developer tab can
    // drive its states in dev. Register no-ops so each invoke resolves instead
    // of rejecting with `No handler registered` (an unhandled rejection).
    // Dev only now - a packaged Linux build takes the real path below.
    registerNoOpUpdaterHandlers();
    return;
  }

  // A normal state, so unlike the missing manifest below it counts nothing.
  // Before anything touches `autoUpdater`, whose first read picks an updater.
  const homeInstall = getHomeInstall();
  if (isOwnedByPacman(homeInstall ? path.join(path.dirname(homeInstall.base.executable), 'resources') : undefined)) {
    console.log('[UPDATER] Skipping init: pacman owns this install.');
    registerNoOpUpdaterHandlers();
    return;
  }

  updaterWindow = mainWindow;
  runningAppSigning = null;
  updateDownloaded = false;
  downloadInstallsOnQuit = false;
  installStarted = false;
  downloadedFile = null;
  blockedForDiskSpace = false;
  unpackingVersion = null;
  passingUnpackFailures.clear();
  unsupportedVersions.clear();
  isPackageRelaunchArmed = false;
  linuxUpdater = null;
  unpacksAtHome = false;
  restartWaiter?.cancel();
  restartWaiter = null;

  // electron-builder generates app-update.yml only when `--publish` is set,
  // so a misbuilt release (or a locally-packaged DMG/EXE without --publish)
  // can ship without it. Without this guard, electron-updater raises
  // ENOENT on every scheduled check and pollutes telemetry. Register
  // no-op IPC handlers so the renderer's "check for updates" UI does not
  // throw `No handler registered`, fire one telemetry event so we can
  // catch a recurrence in production, and bail before scheduling.
  if (!manifestExists()) {
    // No path in the line: it is a breadcrumb, and resourcesPath sits under the
    // user's home directory on a per-user Windows install.
    console.warn('[UPDATER] Skipping init: app-update.yml not found in the resources directory.');
    registerNoOpUpdaterHandlers();
    trackEvent('app_error', {
      source: 'updater',
      message: 'missing_manifest',
    });
    return;
  }

  linuxUpdater = pickLinuxUpdater();
  const updater = activeUpdater();
  updater.logger = updaterLogger;
  setStatus({ supported: true });

  // We control the download -- don't auto-download on check
  updater.autoDownload = false;
  // Install pending updates silently when the user quits normally, while
  // Automatic updates is on (followAutoUpdateSetting below).
  //
  // Except on Linux. A home folder update is in place once it is unpacked, and
  // the next launch starts it. Through the package manager "silently" is not
  // available: DebUpdater and
  // RpmUpdater shell out to the system package manager, which always
  // elevates (LinuxUpdater.determineSudoCommand picks pkexec / gksudo /
  // kdesudo, falling back to sudo). On the quit path that surfaces a
  // password prompt as the window is disappearing, and the install races
  // the session teardown that is killing the process. Leave the update
  // staged instead: the Updates page's "Restart to update" is an
  // explicit, foreground moment where an auth prompt makes sense.
  // Upstream reached the same conclusion and made deferral the default for
  // these targets in a later major.
  followAutoUpdateSetting(updaterDeps?.isAutoUpdateEnabled() ?? true);
  setAutoUpdateSettingListener(followAutoUpdateSetting);
  app.on('quit', (_event, exitCode) => noteInstallOnQuit(exitCode));

  void readPasswordRequired()
    .then((passwordRequired) => {
      if (passwordRequired !== status.passwordRequired) setStatus({ passwordRequired });
    })
    .catch((error: unknown) => {
      // report-ok: readPasswordRequired catches its own access failure, so this is a defect of ours
      console.warn('[UPDATER] Could not read whether installing needs a password:', error);
    });

  // macOS differential download reads a cached update.zip from
  // ~/Library/Caches/<appId>-updater/pending/, which macOS evicts under
  // disk pressure. That race produces a bare `ENOENT: no such file or
  // directory, open '<path>'` error, historically our dominant updater
  // failure. Full redownload is an acceptable tradeoff for eliminating
  // the flakiness. See MacUpdater.js:88-103 for the cached-zip read
  // path we are bypassing.
  if (process.platform === 'darwin') {
    updater.disableDifferentialDownload = true;
  }

  // IPC handlers for renderer
  registerStatusHandlers();
  // The renderer's network-return check names itself so it is deduped; a
  // click on Check for updates never is.
  ipcMain.handle(IPC.UPDATE_CHECK, (_event, reason: unknown) => requestUpdateCheck(reason === 'network' ? 'network' : 'manual'));
  ipcMain.handle(IPC.UPDATE_INSTALL, () => requestRestart());
  ipcMain.handle(IPC.UPDATE_CANCEL_INSTALL, () => {
    cancelRestart();
  });

  // A check draws over the rail only while nothing is waiting on the user: an
  // update that is ready, waiting or blocked keeps its state through a check.
  updater.on('checking-for-update', () => {
    if (CHECK_PHASES.has(status.phase)) setStatus({ phase: 'checking' });
  });

  updater.on('update-not-available', () => {
    if (CHECK_PHASES.has(status.phase)) {
      setStatus({ phase: 'up-to-date', version: undefined, releaseNotes: undefined, releaseDate: undefined });
    }
  });

  /** Take back an update this run cannot offer yet. One that is ready, or a restart that waits, stays. */
  const dropUnfinishedUpdate = (): void => {
    if (status.phase !== 'checking' && status.phase !== 'downloading' && !blockedForDiskSpace) return;
    blockedForDiskSpace = false;
    setStatus({ phase: 'idle', version: undefined, releaseDate: undefined, blocked: undefined });
  };

  /**
   * Take back an offered update whose package is gone: a later download replaced the
   * file, and electron-updater would install that one. One unpacked in the home folder
   * needs no package, so it stays.
   */
  const withdrawReplacedUpdate = (): void => {
    if (!updateDownloaded || (status.version !== undefined && isInstalledAtHome(status.version))) return;
    restartWaiter?.cancel();
    updateDownloaded = false;
    downloadInstallsOnQuit = false;
    downloadedFile = null;
    blockedForDiskSpace = false;
    setStatus({ phase: 'idle', version: undefined, releaseNotes: undefined, releaseDate: undefined, blocked: undefined, waitingAgentCount: undefined });
  };

  // When an update is available, start downloading immediately (with retry).
  updater.on('update-available', (info) => {
    if (unpackingVersion !== null) return;
    if (unsupportedVersions.has(info.version) || needsRpmAtNextLaunch(info.version)) {
      dropUnfinishedUpdate();
      return;
    }
    // Unpacked by an earlier run and not opened since, as with Automatic updates off.
    if (!updateDownloaded && isInstalledAtHome(info.version)) {
      announceDownload({ ...info, downloadedFile: null });
      return;
    }
    // Every check finds the version already downloaded again. Downloading it
    // again would hit the cache and fire update-downloaded, which would put a
    // blocked install back on Restart to update (and repeat its Squirrel
    // handoff) every 15 minutes. Leave the status as it is.
    if (updateDownloaded && info.version === status.version) {
      // Except a block for disk space, which can clear: hand the cached zip to
      // Squirrel again (`blockedForDiskSpace` says how that ends). One try per
      // check, so a disk that is still full costs one unpack per 15 minutes.
      if (blockedForDiskSpace) {
        console.log('[UPDATER] Retrying an update the disk had no room for.');
        updater.downloadUpdate().catch(() => {
          // report-ok: electron-updater dispatched this rejection as an `error`
          // event before rejecting, and the error handler below classifies it.
        });
      }
      return;
    }
    console.log('[UPDATER] Update available, downloading...');
    const phaseBeforeDownload = status.phase;
    if (CHECK_PHASES.has(phaseBeforeDownload)) {
      setStatus({ phase: 'downloading', version: info.version, releaseDate: info.releaseDate });
    }
    void downloadWithRetry().then(() => {
      // Both tries failed and nothing downloaded: leave Downloading, so the page
      // offers Check for updates again. The next check retries the download.
      if (updateDownloaded || unpackingVersion !== null || status.phase !== 'downloading') return;
      setStatus({
        phase: phaseBeforeDownload === 'checking' ? 'idle' : phaseBeforeDownload,
        version: undefined,
        releaseDate: undefined,
      });
    });
  });

  // When download completes, show it: the rail turns, the toast and the page follow.
  const announceDownload = (info: UpdateInfo & { downloadedFile: string | null }): void => {
    // In the template, not a second argument: the breadcrumb policy drops
    // every string argument after the first.
    console.log(`[UPDATER] Update downloaded: ${info.version}`);
    updateDownloaded = true;
    downloadedFile = info.downloadedFile;
    // electron-updater reads the flag right after this event, and only then.
    downloadInstallsOnQuit = quitMayInstall();
    updater.autoInstallOnAppQuit = downloadInstallsOnQuit;
    patchUpdateInstallRecord({ downloadedVersion: info.version });
    // The same version again keeps a blocked install blocked: nothing about
    // the reason changed. A block for disk space ends here unless Squirrel is
    // unpacking now, in which case Electron's own update-downloaded ends it.
    if (status.phase === 'blocked' && info.version === status.version) {
      if (!blockedForDiskSpace || squirrelUnpacksOnDownload()) return;
    }
    blockedForDiskSpace = false;
    setStatus({
      // A newer release landing during the wait keeps waiting, on the newer version.
      phase: status.phase === 'waiting' ? 'waiting' : 'ready',
      version: info.version,
      releaseNotes: normalizeReleaseNotes(info.releaseNotes),
      releaseDate: info.releaseDate,
      blocked: undefined,
      // macOS answers for the folder the app is in, whatever the version.
      // Linux asks what `installAndQuit` asks, so the lock never promises another install.
      ...(process.platform === 'linux' ? { passwordRequired: !isInstalledAtHome(info.version) } : {}),
    });
  };

  /** Put a downloaded update in the home folder before offering it, or fall back to the package manager. */
  const unpackDownload = async (info: UpdateDownloadedEvent): Promise<void> => {
    if (unpackingVersion !== null) return;
    unpackingVersion = info.version;
    try {
      const result = await installAtHome(info.version, info.downloadedFile);
      console.log(`[UPDATER] Unpack of the update for the home folder: ${result}`);
      if (result === 'unsupported_system') {
        // This version keeps running. Once per run, or every check would unpack it again.
        unsupportedVersions.add(info.version);
        withdrawReplacedUpdate();
        dropUnfinishedUpdate();
        return;
      }
      if (result === 'needs_base') leaveToPackageManager(info.version);
    } catch (error) {
      // The quit cut it short, and the next launch downloads and unpacks it again.
      if (isShuttingDown()) return;
      if (error instanceof Error && isNoSpaceError(error)) {
        // The host's condition: told, and tried again at the next check, as in the error handler below.
        console.log('[UPDATER] No disk space to unpack the update.');
        // One episode is one count, however many checks meet the same full disk.
        if (!blockedForDiskSpace) trackEvent('app_error', { source: 'updater', message: 'unpack_no_space' });
        setStatus({ version: info.version });
        notifyUpdateBlocked(NO_DISK_SPACE_MESSAGE);
        blockedForDiskSpace = true;
        return;
      }
      const failures = (passingUnpackFailures.get(info.version) ?? 0) + 1;
      if (isPassingUnpackFailure(error) && failures < UNPACK_TRY_LIMIT) {
        passingUnpackFailures.set(info.version, failures);
        console.log('[UPDATER] The unpack was cut short, trying again at the next check.');
        dropUnfinishedUpdate();
        return;
      }
      // report-warning: the update still installs, through the package manager
      homeUnpackReporter.report(error, { level: 'warning', tags: { stage: 'unpack' } });
      leaveToPackageManager(info.version);
    } finally {
      unpackingVersion = null;
    }
    if (needsRpmAtNextLaunch(info.version)) dropUnfinishedUpdate();
    else announceDownload(info);
  };

  updater.on('update-downloaded', (info) => {
    if (unsupportedVersions.has(info.version) || needsRpmAtNextLaunch(info.version)) {
      dropUnfinishedUpdate();
      return;
    }
    if (!installsAtHome(info.version)) {
      announceDownload({ ...info, downloadedFile: info.downloadedFile ?? null });
      return;
    }
    unpackDownload(info).catch((error: unknown) => homeUnpackReporter.report(error, { tags: { stage: 'announce' } }));
  });

  // Squirrel.Mac unpacked the update, so Restart to update will install it. The
  // one success signal for a block for disk space when the unpack runs at
  // download time (see `blockedForDiskSpace`). Electron's native updater only
  // works on macOS.
  if (process.platform === 'darwin') {
    nativeAutoUpdater.on('update-downloaded', () => {
      if (!blockedForDiskSpace || status.phase !== 'blocked') return;
      console.log('[UPDATER] Squirrel unpacked the update the disk had no room for.');
      blockedForDiskSpace = false;
      setStatus({ phase: 'ready', blocked: undefined });
    });
  }

  /** `name:code` of each structural updater failure reported since this init. */
  const reportedUpdaterErrors = new Set<string>();
  // Handled, so Sentry's global handlers never see it; forward the real
  // error so structural updater failures are diagnosable, not just counted.
  // The updater retries every check interval, so each failure reports once per
  // run. A coded failure is keyed and fingerprinted on its name and code, so one
  // cause is one issue whatever path hit it. A failure with no code has nothing
  // to key on but where it was thrown: it latches on its first frame too, and
  // Sentry groups it by stack, or every code-less failure after the first would
  // be dropped as a repeat of it. `extraTags` are fixed words a branch adds, such
  // as the sudo probe's answer; they never change the latch key or fingerprint.
  const reportStructuralFailure = (error: Error, extraTags: Record<string, string> = {}): void => {
    const code = errorCodeOf(error);
    const name = errorNameOf(error);
    const firstFrame = firstFrameOf(error);
    const latchKey = code ? `${name}:${code}` : `${name}:none:${firstFrame}`;
    if (reportedUpdaterErrors.has(latchKey)) return;
    reportedUpdaterErrors.add(latchKey);
    reportHandledError(withoutUrlQueries(error), { source: 'updater', ...extraTags }, {}, code ? ['updater', name, code] : undefined);
    markReported(error);
  };

  // Log every error. Surface six to the user: the read-only volume
  // (DESKTOP-1A), a full disk (DESKTOP-6P), a copy whose signature no release
  // satisfies (DESKTOP-2R), a macOS install whose administrator prompt was
  // denied (DESKTOP-4M), a .deb install with no package manager (DESKTOP-R),
  // and a Linux host whose only elevator is a sudo that cannot prompt
  // (DESKTOP-44). Each repeats on every attempt and would otherwise leave an
  // install frozen on its version with no explanation. Everything else stays
  // invisible, because there is nothing the user could do about it.
  //
  // Skip analytics during retry to avoid double-counting transient failures
  // that resolve on second attempt. Then filter the classes that are real but
  // un-actionable, so they do not pollute the issue stream.
  //
  // NOTE the two positions below, which are NOT interchangeable and are not
  // uniform in this handler today. A gate ABOVE trackEvent drops the analytics
  // count as well; a gate BELOW it keeps the count and drops only the Sentry
  // report. isTransientUpdaterError sits above, which predates the split and
  // was a deliberate choice at the time ("do not pollute app_error"). Every
  // gate added since sits below, on the argument that the volume view is worth
  // keeping. The consequence is worth knowing before reading the numbers: the
  // same network failure is counted or not depending on whether
  // electron-updater happened to rewrap it and destroy its errno, since the
  // rewrapped form falls to hasTransientNetworkCause below instead. Moving
  // isTransientUpdaterError down would make the file consistent, but it would
  // also redefine what app_error/updater has counted since 5513c7cc
  // (2026-04-16), so it is a telemetry decision rather than a cleanup.
  //
  // A NEW gate goes below trackEvent unless there is a reason to lose the count.
  updater.on('error', (error) => {
    console.error('[UPDATER] Error:', error);
    // An install that failed leaves the app open, so a later quit that installs is a
    // plain one. Not once the quit has begun: a check can still fail during a restart.
    if (!isShuttingDown()) installStarted = false;
    if (checkRetrying || downloadRetrying) return;
    // One preview for every branch below, so widening it (or routing it through
    // sanitizeErrorMessage) stays a one-line change rather than six.
    const messageWithoutQueries = stripUrlQueries(error.message);
    const errorPreview = messageWithoutQueries.slice(0, 80);
    if (isTransientUpdaterError(error)) {
      const errorCode = (error as NodeJS.ErrnoException).code;
      console.log('[UPDATER] Suppressing transient error telemetry:',
        errorCode ?? errorPreview);
      return;
    }
    // A full disk the gate below already counted, met again: electron-updater
    // dispatches one Squirrel failure twice (MacUpdater's re-emit, then the
    // download's rejection), and each scheduled retry meets it while the disk
    // stays full. Above trackEvent on purpose, so one episode is one count.
    if (blockedForDiskSpace && isNoSpaceError(error)) {
      console.log('[UPDATER] Full disk again, already counted:', errorPreview);
      return;
    }
    trackEvent('app_error', {
      source: 'updater',
      message: sanitizeErrorMessage(messageWithoutQueries),
    });
    // A feed failure that is transient underneath its structural wrapper is
    // counted above but never filed as an issue: GitHub returned a 504 on a
    // routine check and the next check succeeds, so there is nothing to ship.
    //
    // This line's POSITION is load-bearing. Above trackEvent it would delete a
    // volume count that works today ("how often do update checks fail"), which
    // is the same split the missing-CLI exclusion makes inside
    // reportHandledError. Below the call it would do nothing at all.
    if (hasTransientNetworkCause(error)) {
      console.log('[UPDATER] Counting but not reporting a transient feed failure:',
        errorPreview);
      return;
    }
    // Same split, same reason, for the Linux install path: the user hit
    // "Restart to update" and then dismissed the polkit prompt. Counted, so
    // "how often is an update declined" stays answerable, but never filed,
    // because the user's own choice is not a defect we can ship a fix for.
    // This gate's position matters for exactly the reason above.
    if (isElevationDeniedError(error)) {
      console.log('[UPDATER] Counting but not reporting a denied elevation prompt:',
        errorPreview);
      return;
    }
    // The macOS install path's twin (DESKTOP-4M): ShipIt asked for admin rights
    // and macOS refused them. Counted, never filed, at the same position. A
    // Cancel (-60006) is the user's own answer, so it stays quiet, as the Linux
    // decline above does. A denial (-60005) is told: it comes back on every
    // "Restart to update", and the modal the user already saw now does nothing,
    // which is the argument the signature refusal below makes. A standard user
    // never gets past it without an administrator.
    if (isAuthorizationRefusedError(error)) {
      console.log('[UPDATER] Counting but not reporting a refused macOS authorization:',
        errorPreview);
      if (!isAuthorizationCanceledError(error)) notifyUpdateBlocked(AUTHORIZATION_DENIED_MESSAGE);
      return;
    }
    // The macOS install path's equivalent, and a case the user has to hear
    // about: the app is running from a read-only volume, so it cannot write over
    // itself and never will until someone moves it. Counted, never filed, and it
    // also says so in the app. Same position, same reason, as the two gates above.
    if (isReadOnlyVolumeError(error)) {
      console.log('[UPDATER] Counting but not reporting a read-only volume:',
        errorPreview);
      notifyUpdateBlocked(READ_ONLY_VOLUME_MESSAGE);
      return;
    }
    // A full disk (DESKTOP-6P): Squirrel.Mac's unpack, or a Node write while
    // downloading. The host's condition, so counted and never filed, and told,
    // because Restart to update cannot work until space is freed. Unlike the
    // read-only volume it can clear, so the block carries how it ends
    // (`blockedForDiskSpace`). Same position as the gates above.
    if (isNoSpaceError(error)) {
      console.log('[UPDATER] Counting but not reporting a full disk:',
        errorPreview);
      notifyUpdateBlocked(NO_DISK_SPACE_MESSAGE);
      blockedForDiskSpace = true;
      return;
    }
    // Squirrel refused the download because its signature does not satisfy this
    // copy's designated requirement (DESKTOP-2R). The user hears about it, since
    // the "Restart to update" modal they already saw does nothing, unless the
    // copy is still signed by us. Unlike the gates above it is still reported:
    // a release signed by the wrong identity would look exactly like this on
    // every Mac. One fingerprint, the staging folder scrubbed, and a tag that
    // says how this copy is signed.
    if (isSignatureRequirementError(error)) {
      handleSignatureRequirement(error).catch((handlingError: unknown) => {
        // The cause is its own argument, not text in the line: the breadcrumb
        // policy reduces an Error argument to its name and code, where an error
        // interpolated into the string would keep its free text.
        console.warn('[UPDATER] Could not report a refused update signature:', handlingError);
      });
      return;
    }
    // The other case the user has to hear about: a .deb install on a host with
    // neither dpkg nor apt refuses on every "Restart to update" click. Same
    // position as above. The toast's body is the error word for word, with no
    // advice: what fixes it depends on how the package got there, which we cannot
    // see from here.
    if (isPackageManagerMissingError(error)) {
      console.log('[UPDATER] Counting but not reporting a missing package manager:',
        errorPreview);
      notifyUpdateBlocked(error.message, { downloadUrl: releasePageUrl(status.version) });
      return;
    }
    // A Linux install whose elevation fell back to bare sudo because none of the
    // graphical front-ends is installed, and sudo exited 1 (DESKTOP-44). From a
    // GUI app sudo has no terminal to ask on, so that is usually the user never
    // being asked, which repeats on every click and is not ours to fix: counted,
    // not filed, and the user hears about it. But a passwordless sudo exits 1
    // when the package manager under it fails, which is ours, so `sudo -n true`
    // decides, off main, and a host where it succeeds, or where the probe gets
    // no answer, reports as below with the probe's answer as `sudo_probe` (and
    // `sudo_probe_failure` for no answer). Same position as the gates above.
    if (isSudoFallbackFailure(error)) {
      handleSudoFallbackFailure(error, errorPreview, reportStructuralFailure).catch((handlingError: unknown) => {
        // The probe never rejects, so this is the toast or the reporting tail
        // throwing, which is a defect of ours. Reported straight to the
        // reporter rather than through the tail, which may be what threw.
        console.warn('[UPDATER] Could not classify a sudo install failure:', handlingError);
        reportHandledError(handlingError, { source: 'updater' });
      });
      return;
    }
    // EAGAIN, arriving through macOS's NSError rendering rather than through
    // Node, which is the only reason isTransientUpdaterError's errno branches
    // miss it. As transient as the network blips above and treated the same.
    if (isResourceUnavailableError(error)) {
      console.log('[UPDATER] Counting but not reporting a transient EAGAIN:',
        errorPreview);
      return;
    }
    // A prerelease build asking a feed that publishes no such channel. That is
    // the expected answer for that build, not a failure, so it is counted and
    // dropped. A STABLE build seeing the same sentence means our feed is empty,
    // which the predicate deliberately does not match and which still reports.
    if (isPrereleaseWithNoMatchingRelease(error, app.getVersion())) {
      console.log('[UPDATER] Counting but not reporting a prerelease with no matching release:',
        errorPreview);
      return;
    }
    reportStructuralFailure(error);
  });

  // Schedule checks: shortly after launch, then every 15 minutes. A wake, an
  // unlock and the network coming back ask for one too (`requestUpdateCheck`).
  checkTimeout = setTimeout(() => {
    void requestUpdateCheck('schedule');

    checkInterval = setInterval(() => {
      void requestUpdateCheck('schedule');
    }, CHECK_INTERVAL_MS);
  }, INITIAL_DELAY_MS);
}

/**
 * Update the window reference used by the auto-updater. Called when macOS
 * recreates the window after all windows were closed (dock icon click).
 */
export function updateUpdaterWindow(mainWindow: BrowserWindow): void {
  updaterWindow = mainWindow;
}

/**
 * Synchronously clear updater timers. Called from syncShutdownCleanup().
 */
export function stopUpdaterTimers(): void {
  if (checkTimeout) {
    clearTimeout(checkTimeout);
    checkTimeout = null;
  }
  if (checkInterval) {
    clearInterval(checkInterval);
    checkInterval = null;
  }
  restartWaiter?.cancel();
}

/** @internal Test-only: put the module's status and timers back to a fresh run. */
export function resetUpdaterStateForTests(): void {
  stopUpdaterTimers();
  restartWaiter = null;
  updaterDeps = null;
  updaterWindow = null;
  updateDownloaded = false;
  downloadInstallsOnQuit = false;
  installStarted = false;
  autoUpdateEnabled = true;
  downloadedFile = null;
  linuxUpdater = null;
  unpacksAtHome = false;
  unpackingVersion = null;
  checkInFlight = null;
  lastCheckSettledAt = 0;
  releaseHistory = null;
  status = freshStatus();
}
