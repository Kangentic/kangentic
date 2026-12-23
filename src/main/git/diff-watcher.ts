import fs from 'node:fs';
import path from 'node:path';
import { gitAt, type GitClient } from './git-client';
import { gitWorktreeReporter } from './git-worktree-report';
import { replacePathPrefix } from '../shared/paths';
import { remoteGitRunnerFor, type RemoteGitRunner } from './remote-git';
import { createChokepointReporter } from '../analytics/handled-report';

const DEBOUNCE_MS = 500;

/**
 * A watch that failed after it was armed. Node's FSWatcher closes its own
 * handle on a libuv error status and then emits 'error' (Sentry DESKTOP-58:
 * `UNKNOWN` on Windows, a ReadDirectoryChangesW completion error libuv has no
 * mapping for). Tags: `watch` (which of the three), `rearm` (`held` when the
 * watch armed again, `polling` when it did not and a poll drives the
 * subscribers instead), and the errno the reporter adds. No path is sent.
 */
const diffWatchReporter = createChokepointReporter('diff_watch_lost');

/** The three watches a local path arms, as the `watch` tag names them. */
type WatchKind = 'tree' | 'git_meta' | 'git_logs';

/**
 * Delays before each re-arm of a watch that failed. Each watch kind spends
 * them in turn, and a re-arm that cannot open spends one too, so a watch that
 * arms and fails again at once cannot re-arm forever. Past the last one the
 * poll takes over.
 */
export const REARM_DELAYS_MS: readonly number[] = [1000, 3000, 10_000];

/**
 * How long a watch must stay up before its kind gets the full REARM_DELAYS_MS
 * budget back. A watch that held this long failed for a new reason, so a
 * panel open for days is not left to the slow poll by three unrelated errors.
 */
export const REARM_BUDGET_RESET_MS = 60_000;

/**
 * How often subscribers are told to re-read while a watch cannot be armed. A
 * tick costs each subscriber one diff read, and it also tries the failed
 * watches again; the poll stops once they all arm.
 */
export const FALLBACK_POLL_MS = 10_000;

/**
 * Longest a pending run may be held before the callbacks fire regardless.
 *
 * The debounce below is trailing with no natural ceiling: every event clears
 * and re-arms it, so a stream arriving faster than DEBOUNCE_MS never lets it
 * expire and the subscribers hear NOTHING for as long as the stream lasts.
 * More than two file events per second clears that bar, which a running dev
 * server, a test run, or an install inside the worktree does easily - so the
 * Changes panel would sit frozen for the whole build and read as broken.
 *
 * Capping the run keeps the coalescing (the point of the debounce) while
 * guaranteeing forward progress.
 */
const MAX_DEBOUNCE_WAIT_MS = 2000;

const IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '.kangentic']);

/**
 * True for a path inside an ignored directory. The path is relative to the
 * watched root in both places it is called from: the watch callback's
 * `filename`, and the `ignore` option, which Node's Linux recursive watcher
 * calls with `path.relative(rootPath, entry)` (lib/internal/fs/recursive_watch.js),
 * so a worktree that itself sits under `.kangentic/` is not ignored whole.
 */
function isIgnoredWatchPath(filename: string): boolean {
  return filename.split(path.sep).some((segment) => IGNORED_SEGMENTS.has(segment));
}

/** The errno a failed `fs.watch` threw, or an empty string. */
function watchErrorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null | undefined)?.code ?? '';
}

/** The errnos of an entry this user may not read. A missing entry is not one: its deletion is a change. */
const UNREADABLE_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

/** True for an entry this user may not read. A link answers for what it points at, as the watch does. */
function isUnreadableEntry(entryPath: string): boolean {
  try {
    fs.accessSync(entryPath, fs.constants.R_OK);
    return false;
  } catch (error) {
    // report-ok: being refused is the answer this asks for, and anything else (an entry that
    // went) is left to the watch.
    return UNREADABLE_CODES.has(watchErrorCode(error));
  }
}

/**
 * The recursive watch of a worktree, which skips the folders this user may not read.
 *
 * Node's Linux watcher walks the tree itself and throws `EACCES` at the first folder it may not
 * read, so one such folder lost the watch of the whole tree (Sentry DESKTOP-8B). One that appears
 * under a running watch throws from Node's own event callback, which is an uncaught exception.
 * `ignore` is asked about every entry before Node opens it, in both places.
 *
 * Checking every entry in the first walk made it 78% longer on Node 24.24 for Linux (13.6 to
 * 24.2 ms over 5,000 files, 125 to 221 ms over 45,000), and almost no tree has such a folder. So
 * the first walk runs without the check, and only a walk that was refused runs again with it. The
 * check is on once the watch is up, when Node asks only about entries that appear.
 *
 * Windows and macOS watch a tree natively and open no folder of their own.
 */
function openRecursiveWatch(
  worktreePath: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
): fs.FSWatcher {
  let skipsUnreadable = false;
  const options: WatchOptionsWithIgnore = {
    recursive: true,
    ignore: (filename) => isIgnoredWatchPath(filename)
      || (skipsUnreadable && isUnreadableEntry(path.join(worktreePath, filename))),
  };
  if (process.platform !== 'linux') return fs.watch(worktreePath, options, listener);
  try {
    const watcher = fs.watch(worktreePath, options, listener);
    skipsUnreadable = true;
    return watcher;
  } catch (error) {
    if (!UNREADABLE_CODES.has(watchErrorCode(error))) throw error;
    skipsUnreadable = true;
    return fs.watch(worktreePath, options, listener);
  }
}

/**
 * The first-arm failures that are the machine's and not a defect. Each one falls back to the
 * poll (see `failFirstArm`), so the panel stays live; these are only the ones not reported.
 * `ENOSPC`, `EMFILE` and `ENFILE`: the OS is out of watches or handles. On Linux `fs.watch`
 * answers `ENOSPC` once the user's inotify watch limit is spent, which a machine running
 * several dev servers reaches on its own, and no release changes that limit. `ENOENT` is not
 * here on purpose: `failFirstArm` leaves a missing folder alone before it asks, with no poll.
 */
const EXPECTED_WATCH_FAILURE_CODES: ReadonlySet<string> = new Set(['ENOSPC', 'EMFILE', 'ENFILE']);

/**
 * True for a first-arm failure that is not reported. `EISDIR` on Windows is a file system that
 * cannot send change notifications: `ReadDirectoryChangesW` "fails with ERROR_INVALID_FUNCTION"
 * when "the network redirector or the target file system does not support this operation"
 * (its Win32 docs), libuv's `uv_fs_event_start` (src/win/fs-event.c) returns that error from
 * its first call, and `uv_translate_sys_error` (src/win/error.c) maps `ERROR_INVALID_FUNCTION`
 * to `UV_EISDIR`. A project inside a WSL distro (`\\wsl.localhost\<distro>`) or on a network
 * share is the likely case (Sentry DESKTOP-68). Elsewhere `EISDIR` from a watch is unknown, so
 * it reports.
 */
function isExpectedWatchFailure(error: unknown): boolean {
  const code = watchErrorCode(error);
  return EXPECTED_WATCH_FAILURE_CODES.has(code) || (process.platform === 'win32' && code === 'EISDIR');
}

/**
 * fs.watch's `ignore` option, added in Node 24.14 ("fs: add `ignore` option to
 * `fs.watch`", https://nodejs.org/en/blog/release/v24.14.0; Electron 44.5.1
 * ships Node 24.21). The installed @types/node predates it. On Linux, Node
 * implements `recursive` in JavaScript with one inotify watch per entry,
 * walked synchronously when the watch starts, and `ignore` keeps that walk out
 * of the ignored trees. Measured on Node 24.21 for Linux against a tree with a
 * large node_modules and .git: 16,447 inotify watches and a 123-161 ms arm on
 * the calling thread before, 482 watches and 9-12 ms after. Windows and macOS
 * watch recursively natively and are unaffected either way.
 */
interface WatchOptionsWithIgnore extends fs.WatchOptions {
  ignore?: (filename: string) => boolean;
}

/**
 * Git-directory files whose change means the diff or branch summary may have
 * moved without touching a working-tree file: a commit / checkout / reset (HEAD,
 * ORIG_HEAD, logs/HEAD), staging (index), a merge in progress (MERGE_HEAD), or a
 * packed-ref update. Watched so the panel auto-updates without a manual refresh.
 */
const GIT_META_FILES = new Set(['index', 'HEAD', 'ORIG_HEAD', 'MERGE_HEAD', 'packed-refs']);

/**
 * How often a checkout on an SSH host is asked whether it changed (#913). The host's disk cannot be watched from
 * here, so the panel polls a one-request fingerprint (5 ms of the host's time on a 5,700-file repository, no git
 * lock). Two seconds is the longest a change waits, which a panel the user is looking at can live with.
 */
export const REMOTE_POLL_MS = 2000;

interface WatcherEntry {
  watchers: fs.FSWatcher[];
  /**
   * Ends the poll of a checkout on a host, or of a local path whose watch
   * failed and could not be armed again. Null while a local path is watched.
   */
  stopPolling: (() => void) | null;
  /** Pending re-arms of failed watches, cleared when the path is released. */
  rearmTimers: Set<ReturnType<typeof setTimeout>>;
  /**
   * Re-arms spent per watch kind, against REARM_DELAYS_MS. Cleared for a kind
   * whose watch stayed up for REARM_BUDGET_RESET_MS before it failed.
   */
  rearmAttempts: Map<WatchKind, number>;
  /** Watches the fallback poll tries to arm on each tick. */
  failedWatches: Map<WatchKind, () => fs.FSWatcher>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  /** When the current pending run started, for the MAX_DEBOUNCE_WAIT_MS cap.
   *  Only meaningful while `debounceTimer` is non-null. */
  pendingSince: number;
  /**
   * Every subscriber's callback for this path. The renderer's git-diff panel
   * is single-subscriber-per-path, but the mobile bridge fans out one live
   * `read-diff` subscription per paired device/task onto the SAME path (two
   * worktree-less tasks in one repo, or two phones on one task, both resolve
   * to the same git directory), so a path must multiplex - one debounced
   * `fs.watch` set feeding every registered callback, torn down only when the
   * last subscriber leaves.
   */
  callbacks: Set<() => void>;
}

/**
 * Manages file system watchers for worktree directories.
 * Emits debounced change notifications when files are modified.
 *
 * Two kinds of watch per subscription, both feeding the same debounced callback:
 *  1. the working tree (recursive), ignoring .git/node_modules/.kangentic, and
 *  2. the git directory's metadata (index + logs/HEAD), watched NON-recursively
 *     so we never descend into the huge, churning objects/ store (which would
 *     also exhaust inotify watches on Linux). This makes commits, staging, and
 *     checkouts refresh the panel automatically, replacing the manual button.
 *
 * A watch that fails after arming ('error') is closed, dropped from its entry,
 * and armed again after a delay, with one catch-up fire. One that cannot be
 * armed again, or could not be armed at all for any reason but a missing
 * folder, is left to a slow poll, so subscribers never sit on a silent entry.
 * A released path is never re-armed.
 */
export class DiffWatcher {
  private readonly watchers = new Map<string, WatcherEntry>();
  /** worktree path -> resolved absolute git dir. Survives subscribe/unsubscribe
   *  cycles; invalidated only by `releaseUnder`, which means the path is going
   *  away for real. */
  private readonly gitDirCache = new Map<string, string>();

  /**
   * Register a change callback for a path, returning a teardown that removes
   * ONLY this callback (closing the underlying `fs.watch` handles when it was
   * the last one). A repeat subscribe for an already-watched path attaches to
   * the existing watch instead of no-oping, so every subscriber is wired.
   */
  subscribe(worktreePath: string, callback: () => void): () => void {
    const existing = this.watchers.get(worktreePath);
    if (existing) {
      existing.callbacks.add(callback);
      return () => this.removeCallback(worktreePath, callback);
    }

    const entry: WatcherEntry = {
      watchers: [],
      stopPolling: null,
      rearmTimers: new Set(),
      rearmAttempts: new Map(),
      failedWatches: new Map(),
      debounceTimer: null,
      pendingSince: 0,
      callbacks: new Set([callback]),
    };
    this.watchers.set(worktreePath, entry);

    const dispatch = () => {
      for (const registeredCallback of entry.callbacks) registeredCallback();
    };

    // Debounce: reset the shared timer on each change from any watcher, then
    // fan the single fire out to every registered callback. Capped at
    // MAX_DEBOUNCE_WAIT_MS so a continuous event stream cannot starve it.
    const fire = () => {
      const current = this.watchers.get(worktreePath);
      if (current !== entry) return; // unsubscribed/replaced while debouncing

      const now = Date.now();
      if (entry.debounceTimer === null) {
        entry.pendingSince = now;
      } else {
        clearTimeout(entry.debounceTimer);
        if (now - entry.pendingSince >= MAX_DEBOUNCE_WAIT_MS) {
          // Held long enough. Fire now and let the next event open a new run.
          entry.debounceTimer = null;
          dispatch();
          return;
        }
      }

      entry.debounceTimer = setTimeout(() => {
        entry.debounceTimer = null;
        dispatch();
      }, DEBOUNCE_MS);
    };

    // A checkout on an SSH host is an empty stand-in here: watching it would arm and never fire, a panel that
    // looks live and is frozen. Ask the host instead.
    const remote = remoteGitRunnerFor(worktreePath);
    if (remote) {
      entry.stopPolling = this.pollHost(remote, entry, worktreePath, fire);
      return () => this.removeCallback(worktreePath, callback);
    }

    // 1. Working tree (recursive), ignoring .git/, node_modules/, .kangentic/.
    //    `ignore` keeps Linux's walk out of those trees (WatchOptionsWithIgnore);
    //    the callback's own check stays for a runtime that only filters events.
    const openTreeWatch = (): fs.FSWatcher =>
      openRecursiveWatch(worktreePath, (_eventType, filename) => {
        if (!filename) return;
        if (isIgnoredWatchPath(filename.toString())) return;
        fire();
      });
    // fs.watch may fail on some platforms or if the path doesn't exist. A folder that is
    // gone is left alone. Anything else hands the panel to the fallback poll, so it stays
    // live on a file system that cannot be watched (`failFirstArm`).
    this.tryArmWatch(worktreePath, entry, 'tree', openTreeWatch, fire, 'first-arm');

    // 2. Git metadata (index, HEAD, logs/HEAD, ...). Resolved async because it
    //    needs the absolute git dir (a worktree's lives under the main repo's
    //    .git/worktrees/<name>, not <worktree>/.git).
    this.watchGitMetadata(worktreePath, entry, fire);

    return () => this.removeCallback(worktreePath, callback);
  }

  /**
   * Poll a checkout on a host and fire when its fingerprint moves. The first answer is the baseline, since the
   * panel has just read the checkout itself. A poll that fails keeps the last fingerprint, and the next answer
   * after a failure fires whether it moved or not: a change made while the host was out of reach is unknown, so
   * the panel reads again instead of trusting what it last drew. Polls never overlap, so a slow host is asked
   * once, not once per interval. Returns the stop.
   */
  private pollHost(remote: RemoteGitRunner, entry: WatcherEntry, worktreePath: string, fire: () => void): () => void {
    let last: string | null = null;
    let failed = false;
    let running = false;
    const poll = async (): Promise<void> => {
      if (running) return;
      running = true;
      try {
        const current = await remote.fingerprint();
        // Torn down while the host was answering.
        if (this.watchers.get(worktreePath) !== entry) return;
        if (failed || (last !== null && current !== last)) fire();
        failed = false;
        last = current;
      } catch {
        // report-ok: the host is out of reach, which is a state. The next answer after a
        // failure fires, so the panel reads again.
        failed = true;
      } finally {
        running = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), REMOTE_POLL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Remove one subscriber's callback from a path, closing the underlying
   * watchers only when it was the last subscriber. `unsubscribe()` still
   * force-closes every callback for a path (used by relocation's
   * `releaseUnder` and shutdown's `closeAll`; the renderer IPC path refcounts
   * per sender in DiffSubscriptionRegistry and tears down via this method).
   */
  private removeCallback(worktreePath: string, callback: () => void): void {
    const entry = this.watchers.get(worktreePath);
    if (!entry) return;
    entry.callbacks.delete(callback);
    if (entry.callbacks.size === 0) this.unsubscribe(worktreePath);
  }

  /**
   * Watch the git directory's metadata files non-recursively so commits,
   * staging, and checkouts refresh the panel. Best-effort: a failure to resolve
   * or watch the git dir leaves the working-tree watch (1) fully functional.
   */
  private watchGitMetadata(worktreePath: string, entry: WatcherEntry, fire: () => void): void {
    // Resolving the git dir costs a git subprocess (~50-100ms on Windows), and
    // it is paid again every time the last subscriber for a path leaves and a
    // new one arrives - which is exactly what clicking between tasks does. The
    // answer is stable for the life of a worktree, so cache it and let the
    // removing-listener drop it when the worktree is actually deleted. The
    // subprocess starts in the pty host (`gitAt`), never on this thread.
    const cachedGitDir = this.gitDirCache.get(worktreePath);
    if (cachedGitDir !== undefined) {
      this.armGitMetadataWatches(worktreePath, cachedGitDir, entry, fire);
      return;
    }

    let git: GitClient;
    try {
      git = gitAt(worktreePath);
    } catch {
      // report-ok: gitAt throws at once for a folder that is not there, the same missing
      // folder the working-tree watch just met. Thrown on from here it left subscribe()
      // with its entry registered and nobody holding the teardown.
      return;
    }
    git
      .raw(['rev-parse', '--absolute-git-dir'])
      .then((output) => {
        const gitDir = output.trim();
        if (!gitDir) return;
        // Liveness gates the CACHE WRITE, not just the arming below. A
        // `releaseUnder` that lands while this subprocess is still in flight
        // has already dropped the entry AND the cache; re-populating it here
        // would silently undo that invalidation, and every later subscribe for
        // this path would take the cache-hit branch against a git dir that
        // `git worktree remove` has since deleted.
        if (this.watchers.get(worktreePath) !== entry) return;
        this.gitDirCache.set(worktreePath, gitDir);
        this.armGitMetadataWatches(worktreePath, gitDir, entry, fire);
      })
      .catch(() => {
        // report-ok: rev-parse fails for a folder that is not a git repository, when git is
        // not installed, and when git refuses the folder (dubious ownership: another user
        // owns it). The panel's own diff read fails there too and shows its load error. The
        // working-tree watch, or its poll, still drives the panel.
      });
  }

  /**
   * Arm the two git-metadata watches. Split out of `watchGitMetadata` so the
   * cache hit can take the same path synchronously.
   */
  private armGitMetadataWatches(
    worktreePath: string,
    gitDir: string,
    entry: WatcherEntry,
    fire: () => void,
  ): void {
    // The subscription may have been torn down while git resolved.
    if (this.watchers.get(worktreePath) !== entry) return;

    // Top-level git dir: index (staging), HEAD, ORIG_HEAD, MERGE_HEAD,
    // packed-refs. Non-recursive, so objects/ is never descended.
    const openMetaWatch = (): fs.FSWatcher =>
      fs.watch(gitDir, { recursive: false }, (_eventType, filename) => {
        if (filename && GIT_META_FILES.has(path.basename(filename.toString()))) fire();
      });
    // A single missing watch must not break the rest, so it is never thrown: without it a
    // commit, a stage or a checkout no longer refreshes the panel, so the poll stands in.
    // A git folder that is gone (a worktree removed under the panel) is left alone.
    this.tryArmWatch(worktreePath, entry, 'git_meta', openMetaWatch, fire, 'first-arm');

    // logs/HEAD moves on every commit / checkout / reset. It lives one level
    // down, so watch the logs/ directory itself (non-recursive).
    const logsDir = path.join(gitDir, 'logs');
    if (fs.existsSync(logsDir)) {
      const openLogsWatch = (): fs.FSWatcher =>
        fs.watch(logsDir, { recursive: false }, (_eventType, filename) => {
          if (filename && path.basename(filename.toString()) === 'HEAD') fire();
        });
      // Without this watch a commit or a reset no longer refreshes the panel, so the poll
      // stands in. A logs folder that went between the check above and here is left alone.
      this.tryArmWatch(worktreePath, entry, 'git_logs', openLogsWatch, fire, 'first-arm');
    }
  }

  /**
   * Open one watch and keep it in the entry, with the 'error' listener that
   * stops a failed watch from throwing in main. Returns false when the watch
   * cannot be opened. A `'first-arm'` attempt that fails goes to `failFirstArm`;
   * a re-arm decides for itself, and reports the error that started it once it
   * settles.
   */
  private tryArmWatch(
    worktreePath: string,
    entry: WatcherEntry,
    kind: WatchKind,
    openWatch: () => fs.FSWatcher,
    fire: () => void,
    attempt: 'first-arm' | 'rearm' = 'rearm',
  ): boolean {
    let watcher: fs.FSWatcher;
    try {
      watcher = openWatch();
    } catch (error) {
      // report-ok: the false return hands a re-arm's outcome to its caller, and a first
      // arm's goes to failFirstArm, which reports what is not the machine's.
      if (attempt === 'first-arm') this.failFirstArm(worktreePath, entry, kind, openWatch, fire, error);
      return false;
    }
    const armedAt = Date.now();
    watcher.on('error', (error: unknown) => {
      // Node released the handle before it emitted, so this close only marks
      // the watcher closed.
      try {
        watcher.close();
      } catch {
        // report-ok: the handle is already gone; scheduleRearm reports the error unless the path was released first.
      }
      const index = entry.watchers.indexOf(watcher);
      if (index !== -1) entry.watchers.splice(index, 1);
      // Released or replaced while the error was in flight.
      if (this.watchers.get(worktreePath) !== entry) return;
      if (Date.now() - armedAt >= REARM_BUDGET_RESET_MS) entry.rearmAttempts.delete(kind);
      this.scheduleRearm(worktreePath, entry, kind, openWatch, fire, error);
    });
    entry.watchers.push(watcher);
    return true;
  }

  /**
   * A watch that could not be opened when it was first armed. A folder that is
   * not there (`ENOENT`: a worktree removed under an open panel, a path
   * subscribed to before it existed) is left alone. Any other failure hands the
   * watch to the fallback poll, which keeps the panel live and tries the watch
   * again each tick, and reports it unless the machine caused it
   * (`isExpectedWatchFailure`). Before the poll, a file system that could not be
   * watched left the Changes panel with no live updates and nothing on screen
   * to say so (Sentry DESKTOP-68). A folder inside the tree that may not be read
   * never gets here (`openRecursiveWatch`); a tree whose own root may not be does.
   * A watch that fails after it armed goes through `diffWatchReporter` instead.
   */
  private failFirstArm(
    worktreePath: string,
    entry: WatcherEntry,
    kind: WatchKind,
    openWatch: () => fs.FSWatcher,
    fire: () => void,
    error: unknown,
  ): void {
    if (watchErrorCode(error) === 'ENOENT') return;
    entry.failedWatches.set(kind, openWatch);
    this.startFallbackPoll(worktreePath, entry, fire);
    if (isExpectedWatchFailure(error)) return;
    // report-warning: the poll started above keeps the panel live, so the user saw nothing fail.
    gitWorktreeReporter.report(error, { tags: { stage: 'diff_watch' }, level: 'warning' });
  }

  /**
   * Arm a failed watch again after the next delay in REARM_DELAYS_MS, with one
   * catch-up fire for what changed while it was down. When the delays are
   * spent, hand the watch to the fallback poll. Reports the failure once the
   * outcome is known, unless the path is released first.
   */
  private scheduleRearm(
    worktreePath: string,
    entry: WatcherEntry,
    kind: WatchKind,
    openWatch: () => fs.FSWatcher,
    fire: () => void,
    error: unknown,
  ): void {
    const attempt = entry.rearmAttempts.get(kind) ?? 0;
    if (attempt >= REARM_DELAYS_MS.length) {
      entry.failedWatches.set(kind, openWatch);
      this.startFallbackPoll(worktreePath, entry, fire);
      diffWatchReporter.report(error, { tags: { watch: kind, rearm: 'polling' } });
      return;
    }
    entry.rearmAttempts.set(kind, attempt + 1);
    const timer = setTimeout(() => {
      entry.rearmTimers.delete(timer);
      if (this.watchers.get(worktreePath) !== entry) return;
      if (!this.tryArmWatch(worktreePath, entry, kind, openWatch, fire)) {
        // Cannot open yet: spend the next delay, and report when that settles.
        this.scheduleRearm(worktreePath, entry, kind, openWatch, fire, error);
        return;
      }
      fire();
      diffWatchReporter.report(error, { tags: { watch: kind, rearm: 'held' } });
    }, REARM_DELAYS_MS[attempt]);
    timer.unref?.();
    entry.rearmTimers.add(timer);
  }

  /**
   * Drive the subscribers from a slow poll while a watch cannot be armed, and
   * try the failed watches again on each tick. Stops once they all arm, or
   * when the path is released (`unsubscribe` calls `stopPolling`).
   */
  private startFallbackPoll(worktreePath: string, entry: WatcherEntry, fire: () => void): void {
    if (entry.stopPolling) return;
    const timer = setInterval(() => {
      if (this.watchers.get(worktreePath) !== entry) {
        clearInterval(timer);
        return;
      }
      fire();
      // A watch still failing stays in the map, and the poll tries it next tick.
      for (const [kind, openWatch] of [...entry.failedWatches]) {
        if (this.tryArmWatch(worktreePath, entry, kind, openWatch, fire)) entry.failedWatches.delete(kind);
      }
      if (entry.failedWatches.size === 0) {
        clearInterval(timer);
        entry.stopPolling = null;
      }
    }, FALLBACK_POLL_MS);
    timer.unref?.();
    entry.stopPolling = () => clearInterval(timer);
  }

  unsubscribe(worktreePath: string): void {
    const entry = this.watchers.get(worktreePath);
    if (!entry) return;

    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
    }
    for (const timer of entry.rearmTimers) clearTimeout(timer);
    entry.rearmTimers.clear();
    entry.stopPolling?.();
    for (const watcher of entry.watchers) {
      try {
        watcher.close();
      } catch {
        // report-ok: the watcher is already dead, and the entry is dropped either way.
      }
    }
    this.watchers.delete(worktreePath);
  }

  /**
   * Close every watcher whose path is `pathPrefix` itself or nested under it.
   * Used by project relocation to release the recursive `fs.watch` handles
   * inside a project folder before the folder is moved on disk (Windows cannot
   * rename a directory while any process holds a handle inside it). Uses
   * `replacePathPrefix` so the match is `path.relative`-based and therefore
   * correct across Windows drive-letter case and separator differences.
   */
  releaseUnder(pathPrefix: string): void {
    for (const worktreePath of [...this.watchers.keys()]) {
      if (replacePathPrefix(worktreePath, pathPrefix, pathPrefix) !== null) {
        this.unsubscribe(worktreePath);
      }
    }
    // The path is being moved or deleted, so any resolved git dir under it is
    // now stale. Keyed separately from `watchers` because the cache outlives a
    // subscription; unsubscribe alone must NOT drop it, or the cache would
    // never survive the subscribe/unsubscribe cycle it exists to skip.
    for (const worktreePath of [...this.gitDirCache.keys()]) {
      if (replacePathPrefix(worktreePath, pathPrefix, pathPrefix) !== null) {
        this.gitDirCache.delete(worktreePath);
      }
    }
  }

  /** Clean up all watchers (e.g., on app shutdown). */
  closeAll(): void {
    for (const [worktreePath] of this.watchers) {
      this.unsubscribe(worktreePath);
    }
  }
}
