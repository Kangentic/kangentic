import { BrowserWindow, nativeImage, screen } from 'electron';
import type { Rectangle } from 'electron';
import type { ConfigManager } from '../config/config-manager';
import { applyDevTaskbarIdentity, resolveBackgroundColor, resolveIconPath, resolveRendererIndexPath, resolvePopOutBounds, savePopOutBounds } from '../window-utils';
import { POP_OUT_SURFACES, POPOUT_ARG_PREFIX, POPOUT_WARM_ARG_PREFIX, popOutInstanceKey, resolveSurfaceTitle } from '../../shared/pop-out/pop-out';
import { translateText } from '../i18n/main-i18n';
import { showTextContextMenu } from '../text-context-menu';
import type { PopOutAdoption, PopOutChangesFileParams, PopOutDescriptor, PopOutKind, PopOutParams, PopOutProjectParams, PopOutTaskParams } from '../../shared/pop-out/pop-out';
import { cascadePopOutPosition } from './cascade';
import { choosePopOutPlacement } from './placement';
import { readDisplayServer } from '../browser/display-server';
import { trackFeatureUsed } from '../analytics/usage';
import { isErrorReportingActive } from '../analytics/error-reporting';
import { createChokepointReporter } from '../analytics/handled-report';
import { mirrorRendererConsole } from '../diagnostics/log-mirror';
import { localeArgument } from '../i18n/main-i18n';
import { IPC } from '../../shared/ipc-channels';
import { showMinimizedInactive } from '../platform/show-minimized-inactive';
import type { Session } from '../../shared/types';

/** A pop-out whose own page failed to load (`did-fail-load`), by kind and Chromium's code. */
const popOutLoadReporter = createChokepointReporter('pop_out_load');

/** Chromium's `ERR_ABORTED`: a load cancelled before it finished, not a failure of the page. */
const CHROMIUM_ERR_ABORTED = -3;

const BOUNDS_SAVE_DEBOUNCE_MS = 500;

/** Extra grace past the debounce before a bounds save counts as the user's
 *  again, once an agent resize has finished. See `suppressBoundsSave`. */
const BOUNDS_SAVE_SETTLE_MS = 250;

/**
 * How long after a button's open the window's moves and resizes are the
 * open's own, not the user's. Placing the window on the other display and
 * maximizing it both fire `move` and `resize`, some of them late (a display
 * with another scale factor resizes the window once more), and a save of those
 * would record the open as the user's choice. An event that arrives inside it
 * schedules no save.
 */
const PLACEMENT_SETTLE_MS = 1000;

/**
 * How long a warm window waits to be built once one is wanted. It is the
 * debounce for a Changes pane that opens and closes at once, and the gap that
 * keeps a new warm boot from competing with the window just opened.
 */
export const PREWARM_BUILD_DELAY_MS = 400;

/** How long an unwanted warm window is kept, so toggling a pane does not start
 *  and end a renderer process each time. */
export const PREWARM_LINGER_MS = 30_000;

/** Warm windows that may fail in a row (a crashed renderer, a page that did not
 *  load) before warming stops until demand starts over or a warm window is adopted. */
export const PREWARM_FAILURE_LIMIT = 2;

interface PopOutOpenContext {
  /** MAIN_WINDOW_VITE_DEV_SERVER_URL, or null in a production build. */
  devServerUrl: string | null;
  /** MAIN_WINDOW_VITE_NAME (the Vite build name used to resolve the packaged index.html). */
  viteName: string;
  /** Same preload script as the main window (path.join(__dirname, 'preload.js')). */
  preloadPath: string;
  /** Called whenever the set of open pop-out windows changes, so the caller can push
   *  POPOUT_CHANGED to the main window. Receives every currently-open instance key. */
  onOpenSetChanged: (openInstanceKeys: string[]) => void;
  /** Resolves the canonical, app-shared ConfigManager (the same instance every config:set
   *  handler writes through). Bounds persistence MUST use it, not a private instance: two
   *  ConfigManagers each cache the parsed config in memory and rewrite the whole blob on
   *  save(), so a private instance would clobber unrelated settings written meanwhile.
   *  Resolved lazily (called at save time) because the context is built after configure(). */
  getConfigManager: () => ConfigManager;
  /** False once the main window is gone or the app is quitting. Asked when a
   *  warm window is about to be built, never when the build is scheduled: a
   *  hidden window built after the main window's sweep would hold the window
   *  count above zero, and the app could not quit. */
  canPrewarm: () => boolean;
  /** Dev only: true while a background-launched preview's main window is
   *  minimized (#1302). A pop-out then opens minimized, and a reopen or focus
   *  never restores it, so a click an agent drives through the dev bridge cannot
   *  put a window over what the user is doing. Absent in production. */
  stayInBackground?: () => boolean;
}

type SavedPopOutBounds = NonNullable<ReturnType<typeof resolvePopOutBounds>>;

/** One constructed window and what decides when it is shown. */
interface BuiltPopOut {
  kind: PopOutKind;
  window: BrowserWindow;
  /** Read at construction: a destroyed window's `webContents` cannot be asked. */
  webContentsId: number;
  /** The saved bounds the constructor was given, or null when it took the
   *  kind's defaults or bounds a button's open placed it at. */
  builtWithBounds: SavedPopOutBounds | null;
  /** Main-frame loads started. Past the first, the page is reloading. */
  navigationsStarted: number;
  /** The page has something to show: it painted or finished loading, and no reload has started since. */
  pageReady: boolean;
  /** Set once the window has an identity and may be shown. `beforePageLoad`
   *  shows it at once, as an empty frame in the theme's background. */
  revealRequest: { takeFocus: boolean; maximize: boolean; beforePageLoad: boolean } | null;
  revealed: boolean;
  /** Epoch ms until which a move or resize is the open's own placement and is
   *  never saved. See `PLACEMENT_SETTLE_MS`. */
  placementSettledUntil: number;
}

interface TrackedPopOut {
  kind: PopOutKind;
  params: PopOutParams;
  window: BrowserWindow;
  webContentsId: number;
  boundsTimer: ReturnType<typeof setTimeout> | null;
  /** How many agent-driven resizes are in flight against this window. */
  agentResizeDepth: number;
  /** Epoch ms until which a bounds save is still attributed to an agent
   *  resize that has just finished. See `suppressBoundsSave`. */
  agentResizeSettledUntil: number;
  /** The seed of the open that adopted this window, for every ask the page
   *  that was loading then makes. Dropped when a reload starts, so the page a
   *  reload loads gets none. */
  loadedPageSeed?: unknown;
}

/** The one hidden window kept booted ahead of an open. It is in no other list. */
interface WarmPopOut {
  built: BuiltPopOut;
  /** The page's pending `popOut:adopt` asks, answered when the window is adopted. */
  adoptionWaiters: Array<(adoption: PopOutAdoption | null) => void>;
}

function isTaskParams(params: PopOutParams): params is PopOutTaskParams {
  return !!params && typeof params === 'object' && 'taskId' in params && 'projectId' in params;
}

/** A project-scoped surface's params: a project id and the name its title shows, and no task. */
function isProjectParams(params: PopOutParams): params is PopOutProjectParams {
  if (!params || typeof params !== 'object' || 'taskId' in params) return false;
  const candidate = params as Partial<PopOutProjectParams>;
  return typeof candidate.projectId === 'string' && candidate.projectId.length > 0
    && typeof candidate.projectName === 'string';
}

function sameBounds(first: SavedPopOutBounds, second: SavedPopOutBounds | null): boolean {
  return second !== null
    && first.x === second.x && first.y === second.y
    && first.width === second.width && first.height === second.height;
}

/**
 * Opens, tracks, focuses, and closes OS-level pop-out BrowserWindows for detachable UI
 * surfaces (usage stats, git changes, the task Browser pane). This is the ONLY other
 * place in the app (besides createWindow() in src/main/index.ts) that constructs a
 * BrowserWindow - see .claude/rules/pop-out-surface-registry.md.
 *
 * A window gets its identity in one of two ways. A cold open builds the window
 * with its descriptor on the command line. A kind marked `prewarm` may instead
 * have ONE hidden window built ahead of time with only its kind, which `open()`
 * adopts: the window is already booted, so it shows at once and its page takes
 * the descriptor through `popOut:adopt`.
 *
 * A module singleton (mirroring browserPaneRegistry / the updater module) so it is
 * reachable from the broadcast helper and the synchronous shutdown path without
 * threading it through IpcContext.
 */
export class PopOutWindowManager {
  private readonly windows = new Map<string, TrackedPopOut>();
  private openContext: PopOutOpenContext | null = null;

  private warm: WarmPopOut | null = null;
  /** Who wants a warm window: sender webContents id, then kind, then how many
   *  of that sender's panels asked. A count, because one renderer can show
   *  several Changes panels and each reports for itself. */
  private readonly prewarmDemand = new Map<number, Map<PopOutKind, number>>();
  private warmTimer: { purpose: 'build' | 'release'; handle: ReturnType<typeof setTimeout> } | null = null;
  private warmFailures = 0;

  /** Called once from createWindow() after the Vite build constants and __dirname are
   *  in scope. Safe to call again (e.g. on macOS re-activate); simply replaces the context. */
  configure(openContext: PopOutOpenContext): void {
    this.openContext = openContext;
    this.reconcileWarm();
  }

  /** Open a surface's pop-out window, or focus it if already open. Returns null (no
   *  window, no throw) when the kind declares `maxInstances` and that many windows of
   *  it are already live - the IPC handler surfaces that as `false` so the renderer
   *  can tell the user. Throws on an unknown kind, a scope/params mismatch, or if
   *  called before configure().
   *
   *  `options.focus: false` shows the window without raising it or taking the
   *  keyboard. That is required, not cosmetic, for an AGENT-initiated open: an
   *  agent action must never move the user's focus, and a window appearing over
   *  what someone is typing into is the loudest possible version of that. See
   *  `.claude/rules/agent-driven-focus.md`.
   *
   *  `options.seed` is content the opener already holds for the window to draw
   *  first (see `PopOutAdoption`). It is never read here. A window adopted warm
   *  gets it with its descriptor; a window built cold has its descriptor on the
   *  command line and asks for nothing, so its seed is dropped.
   *
   *  `options.opener` is the window whose "Open in new window" button was
   *  clicked, and makes this a button's open. The new window then goes on the
   *  display that window is not on (the same one when there is no other),
   *  always maximized, and shows at once as an empty frame instead of waiting
   *  for its page. The kind's saved bounds only say what it returns to when
   *  un-maximized. Without it (an agent's `kangentic_browser_pop_out`) the
   *  window opens at its saved bounds, maximized only if saved that way, once
   *  its page has loaded. A window that is already open is focused and never
   *  moved, either way. */
  open<K extends PopOutKind>(
    kind: K,
    params: PopOutParams<K>,
    options: { focus?: boolean; seed?: unknown; opener?: { bounds: Rectangle } } = {},
  ): BrowserWindow | null {
    const takeFocus = options.focus !== false;
    const isButtonOpen = options.opener !== undefined;
    const key = popOutInstanceKey(kind, params);
    const existing = this.windows.get(key);
    if (existing && !existing.window.isDestroyed()) {
      if (__KANGENTIC_DEV__ && this.staysInBackground()) return existing.window;
      if (existing.window.isMinimized()) existing.window.restore();
      if (takeFocus) existing.window.focus();
      return existing.window;
    }

    const meta = POP_OUT_SURFACES[kind];
    if (!meta) throw new Error(`No pop-out surface registered for kind "${kind}"`);
    if (meta.scope === 'task' && !isTaskParams(params)) {
      throw new Error(`Pop-out surface "${kind}" requires { taskId, projectId } params`);
    }
    if (meta.scope === 'global' && isTaskParams(params)) {
      throw new Error(`Pop-out surface "${kind}" is global and takes no params`);
    }
    if (meta.scope === 'project' && !isProjectParams(params)) {
      throw new Error(`Pop-out surface "${kind}" requires { projectId, projectName } params and no taskId`);
    }
    if (kind === 'changes-file' && typeof (params as PopOutChangesFileParams).filePath !== 'string') {
      throw new Error(`Pop-out surface "${kind}" requires a filePath param`);
    }
    if (!this.openContext) {
      throw new Error('PopOutWindowManager.open() called before configure()');
    }
    const openContext = this.openContext;

    // Kind-wide window cap, enforced here because this is the only place that can
    // see every live window (a pop-out renderer never receives POPOUT_CHANGED, so
    // a renderer-side count cannot hold). Focusing an existing instance above
    // never counts against the cap, and neither does the warm window, which is
    // not open until it is adopted.
    const liveOfKind = this.liveCountOfKind(kind);
    if (meta.maxInstances !== undefined && liveOfKind >= meta.maxInstances) return null;

    const descriptor: PopOutDescriptor<K> = { kind, params };
    // The OS title, in the session language: main resolves it with its own
    // translator, and the renderer gives document.title the same value.
    const title = translateText(resolveSurfaceTitle(meta, params));

    // A button's open is placed before any window exists, so a cold window is
    // built on its display and nothing has to be torn down if the displays
    // cannot be read.
    const placedBounds = options.opener ? this.placeForOpener(kind, options.opener.bounds, liveOfKind) : null;

    const warm = this.takeWarm(kind);
    let built: BuiltPopOut;
    let savedBounds: SavedPopOutBounds | null;
    if (warm) {
      built = warm.built;
    } else {
      const encodedDescriptor = Buffer.from(JSON.stringify(descriptor), 'utf-8').toString('base64');
      built = this.constructWindow(kind, `${POPOUT_ARG_PREFIX}${encodedDescriptor}`, title, openContext, placedBounds);
    }
    const win = built.window;

    // Until the window is tracked below, nothing else can reach it: not
    // destroyAll(), and for an adopted window not the warm slot either. A
    // throw here would leave a hidden window that keeps the app from quitting,
    // so it is destroyed before the throw goes on.
    try {
      savedBounds = warm ? this.updateAdoptedWindow(built, title, placedBounds) : built.builtWithBounds;

      // Saved bounds are keyed by KIND, so every additional live window of this kind
      // would restore exactly stacked on the first. Cascade it down-right instead.
      // Done post-construction (the window is still hidden, so no flicker)
      // because meta.defaultBounds carries no x/y - Electron centers the window,
      // and getBounds() is the first place the resolved position exists. A
      // placed window was cascaded when it was placed.
      if (liveOfKind > 0 && !placedBounds) {
        const currentBounds = win.getBounds();
        const workArea = screen.getDisplayMatching(currentBounds).workArea;
        const cascaded = cascadePopOutPosition(currentBounds, liveOfKind, workArea);
        win.setPosition(cascaded.x, cascaded.y);
      }
      // Where the platform reports a placement late, its events are still the open's.
      if (isButtonOpen) built.placementSettledUntil = Date.now() + PLACEMENT_SETTLE_MS;
    } catch (error) {
      if (warm) this.settleAdoptionWaiters(warm, null);
      if (!win.isDestroyed()) win.destroy();
      if (warm) this.reconcileWarm();
      throw error;
    }

    // Adoption signal on a genuine open only (the focus/cap early returns above
    // never reach here, and a warm window nobody opened never does either);
    // trackFeatureUsed dedups to once per day.
    trackFeatureUsed('popout_window');

    const tracked: TrackedPopOut = {
      kind,
      params,
      window: win,
      webContentsId: built.webContentsId,
      boundsTimer: null,
      agentResizeDepth: 0,
      agentResizeSettledUntil: 0,
    };
    // Attached after the bounds and cascade above, so placing an adopted window
    // is never saved as the user's own move.
    const scheduleBoundsSave = () => {
      // A button's open puts the window on the other display and maximizes it.
      // Saved, that would overwrite what the user last chose for the kind with
      // what every open does anyway. Judged when the event arrives, not when
      // the debounce fires: a late event of the open would otherwise be saved
      // half a second after the window settled.
      if (Date.now() < built.placementSettledUntil) return;
      if (tracked.boundsTimer) clearTimeout(tracked.boundsTimer);
      tracked.boundsTimer = setTimeout(() => {
        tracked.boundsTimer = null;
        // Saved bounds are keyed by pop-out KIND, not by instance, so a size an
        // AGENT asked for would overwrite the size the USER chose, for every
        // task, invisibly. An agent viewport is a transient testing condition;
        // only a human dragging the frame is a preference. See
        // `suppressBoundsSave`.
        if (tracked.agentResizeDepth > 0 || Date.now() < tracked.agentResizeSettledUntil) return;
        savePopOutBounds(kind, win, openContext.getConfigManager());
      }, BOUNDS_SAVE_DEBOUNCE_MS);
    };
    win.on('move', scheduleBoundsSave);
    win.on('resize', scheduleBoundsSave);

    // This window runs its own push-to-talk, and a release after it lost OS
    // focus lands anywhere and tells nobody, so it ends its hold here. To this
    // window only, as the main window's own blur goes to it alone. DOM `window`
    // blur cannot stand in: a click into a Browser pane guest fires it too.
    win.on('blur', () => {
      if (!win.isDestroyed()) win.webContents.send(IPC.TRANSCRIBE_WINDOW_BLUR);
    });

    win.on('closed', () => {
      if (tracked.boundsTimer) clearTimeout(tracked.boundsTimer);
      this.windows.delete(key);
      this.emitOpenSetChanged();
      // A kind that was at its cap has room for a warm window again.
      this.reconcileWarm();
    });

    this.windows.set(key, tracked);
    this.emitOpenSetChanged();

    // A button's open is always maximized and shows at once: the frame is on
    // screen in the theme's background while the page loads, and un-maximizing
    // restores the placed bounds, cascade offset included. Any other open
    // follows the saved state and waits for its page.
    this.requestReveal(built, takeFocus, isButtonOpen || (savedBounds?.maximized ?? false), isButtonOpen);

    // The page was told nothing until now. Its pending asks hear now; one that
    // has not asked yet (still booting) is answered from the tracked window
    // when it does. The seed stays for every ask of the page loading now,
    // because StrictMode's effect asks twice and listens to its last ask only.
    if (warm) {
      tracked.loadedPageSeed = options.seed;
      this.settleAdoptionWaiters(warm, { descriptor, seed: options.seed });
    }
    // Restart the build delay, so the next warm boot does not compete with the
    // window that just opened.
    this.reconcileWarm({ restartBuildDelay: true });
    return win;
  }

  focus<K extends PopOutKind>(kind: K, params: PopOutParams<K>, terminal?: Session): boolean {
    const tracked = this.windows.get(popOutInstanceKey(kind, params));
    if (!tracked || tracked.window.isDestroyed()) return false;
    if (terminal) {
      const contents = tracked.window.webContents;
      const reveal = (): void => {
        if (!tracked.window.isDestroyed()) contents.send(IPC.POPOUT_COMMAND_TERMINAL_REVEAL, terminal);
      };
      if (contents.isLoadingMainFrame()) {
        // A load that fails drops the reveal, so a later reload never shows a stale terminal.
        const onFinish = (): void => { contents.off('did-fail-load', onFail); reveal(); };
        const onFail = (): void => { contents.off('did-finish-load', onFinish); };
        contents.once('did-finish-load', onFinish);
        contents.once('did-fail-load', onFail);
      } else reveal();
    }
    if (__KANGENTIC_DEV__ && this.staysInBackground()) return true;
    if (tracked.window.isMinimized()) tracked.window.restore();
    tracked.window.focus();
    return true;
  }

  /** A background dev preview's check; `__KANGENTIC_DEV__` drops it, and every branch on it, from production. */
  private staysInBackground(): boolean {
    return __KANGENTIC_DEV__ && (this.openContext?.stayInBackground?.() ?? false);
  }

  close<K extends PopOutKind>(kind: K, params: PopOutParams<K>): void {
    const tracked = this.windows.get(popOutInstanceKey(kind, params));
    if (!tracked) return;
    if (tracked.boundsTimer) clearTimeout(tracked.boundsTimer);
    if (!tracked.window.isDestroyed()) tracked.window.close();
    // win.on('closed') above removes the map entry and emits the change.
  }

  /**
   * Close every window of a task-scoped kind that belongs to this task: its
   * Browser, its Changes panel and each of its single-file diffs. Called when
   * the task's work ends (Done, a To Do reset, a delete), through `close()`, so
   * each one looks exactly like a user close: the bounds timer is dropped and
   * `popOut:changed` carries the new set, whose per-kind effects the renderer
   * already applies. Returns how many windows it closed.
   */
  closeForTask(task: PopOutTaskParams): number {
    // Snapshot first: close() can fire 'closed' synchronously, and that handler
    // deletes from the map this would otherwise be iterating.
    const belongingToTask = [...this.windows.values()].filter((tracked) =>
      POP_OUT_SURFACES[tracked.kind]?.scope === 'task'
      && isTaskParams(tracked.params)
      && tracked.params.projectId === task.projectId
      && tracked.params.taskId === task.taskId,
    );
    let closedCount = 0;
    for (const tracked of belongingToTask) {
      if (tracked.window.isDestroyed()) continue;
      // The STORED params, so a changes-file window keeps its filePath segment
      // and close() resolves the same key open() wrote.
      this.close(tracked.kind, tracked.params);
      closedCount += 1;
    }
    return closedCount;
  }

  has<K extends PopOutKind>(kind: K, params: PopOutParams<K>): boolean {
    const tracked = this.windows.get(popOutInstanceKey(kind, params));
    return !!tracked && !tracked.window.isDestroyed();
  }

  /** The live window for one instance, or null. Lets a caller that must act on
   *  the OS window itself (resizing a detached Browser pane to a requested
   *  viewport) reach it without a second `new BrowserWindow` site or a
   *  `fromWebContents` walk that can resolve the wrong window. */
  windowFor<K extends PopOutKind>(kind: K, params: PopOutParams<K>): BrowserWindow | null {
    const tracked = this.windows.get(popOutInstanceKey(kind, params));
    if (!tracked || tracked.window.isDestroyed()) return null;
    return tracked.window;
  }

  /**
   * Mark the resizes that happen until the returned disposer runs as
   * agent-driven, so they do not become the user's saved window size.
   *
   * The settle margin after the disposer matters as much as the flag: the save
   * is debounced, so the timer armed by the last agent resize fires AFTER the
   * operation is over and would otherwise persist exactly the size this is
   * meant to keep out. A later user drag re-arms the timer past the margin and
   * persists normally.
   */
  suppressBoundsSave<K extends PopOutKind>(kind: K, params: PopOutParams<K>): () => void {
    const tracked = this.windows.get(popOutInstanceKey(kind, params));
    if (!tracked) return () => {};
    tracked.agentResizeDepth += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      tracked.agentResizeDepth = Math.max(0, tracked.agentResizeDepth - 1);
      tracked.agentResizeSettledUntil = Date.now() + BOUNDS_SAVE_DEBOUNCE_MS + BOUNDS_SAVE_SETTLE_MS;
    };
  }

  /** Instance keys of every currently-open (non-destroyed) pop-out window. The
   *  warm window is not open, so it is never listed. */
  listOpenKeys(): string[] {
    const keys: string[] = [];
    for (const [key, tracked] of this.windows) {
      if (!tracked.window.isDestroyed()) keys.push(key);
    }
    return keys;
  }

  /** Live pop-out windows whose surface declared `channel` in its fan-out list.
   *  Of this fan-out the warm window hears a config change only, which keeps
   *  its theme current. Every other fan-out push (a diff watcher's tick, model
   *  progress) would wake a hidden renderer for a page that shows nothing. A
   *  push sent to every window (`BrowserWindow.getAllWindows()`) still reaches it. */
  windowsForChannel(channel: string): BrowserWindow[] {
    const result: BrowserWindow[] = [];
    for (const tracked of this.windows.values()) {
      if (tracked.window.isDestroyed()) continue;
      if (POP_OUT_SURFACES[tracked.kind]?.channels.includes(channel)) {
        result.push(tracked.window);
      }
    }
    const warm = this.warm;
    if (
      warm
      && channel === IPC.CONFIG_CHANGED
      && !warm.built.window.isDestroyed()
      && POP_OUT_SURFACES[warm.built.kind].channels.includes(channel)
    ) {
      result.push(warm.built.window);
    }
    return result;
  }

  /**
   * A page's ask for its descriptor (`popOut:adopt`). The warm window's page
   * waits until `open()` adopts the window, and hears the seed that open
   * carried. A page whose window is already open is answered at once: that is
   * an adopted window whose page asks after the adoption, which gets the seed
   * kept for it, or one that reloaded, whose command line still names only its
   * kind and which gets no seed. Any other page gets null.
   */
  awaitAdoption(webContentsId: number): Promise<PopOutAdoption | null> {
    const warm = this.warm;
    if (warm && warm.built.webContentsId === webContentsId) {
      return new Promise((resolve) => {
        warm.adoptionWaiters.push(resolve);
      });
    }
    const tracked = this.trackedForWebContents(webContentsId);
    if (!tracked) return Promise.resolve(null);
    return Promise.resolve({ descriptor: { kind: tracked.kind, params: tracked.params }, seed: tracked.loadedPageSeed });
  }

  /**
   * One panel of the renderer `webContentsId` says an open of `kind` became
   * likely (`wanted`) or stopped being so. Ignored for a kind that is not
   * `prewarm`. The warm window is built after `PREWARM_BUILD_DELAY_MS` of
   * standing demand and kept `PREWARM_LINGER_MS` past the last of it.
   */
  setPrewarmDemand(webContentsId: number, kind: PopOutKind, wanted: boolean): void {
    if (POP_OUT_SURFACES[kind]?.prewarm !== true) return;
    const hadDemand = this.prewarmDemand.size > 0;
    const kinds = this.prewarmDemand.get(webContentsId) ?? new Map<PopOutKind, number>();
    const count = (kinds.get(kind) ?? 0) + (wanted ? 1 : -1);
    if (count > 0) kinds.set(kind, count);
    else kinds.delete(kind);
    if (kinds.size > 0) this.prewarmDemand.set(webContentsId, kinds);
    else this.prewarmDemand.delete(webContentsId);
    // Demand starting over is a new chance for a kind whose warm windows failed.
    if (!hadDemand && this.prewarmDemand.size > 0) this.warmFailures = 0;
    this.reconcileWarm();
  }

  /** Drop everything a renderer asked for. Called when its page navigates
   *  away, crashes or is destroyed: a reload runs no effect cleanup, so the
   *  page never withdraws its own asks. */
  clearPrewarmDemand(webContentsId: number): void {
    if (!this.prewarmDemand.delete(webContentsId)) return;
    this.reconcileWarm();
  }

  /** Synchronous, idempotent teardown of every pop-out window, the warm one
   *  included. Used when the main window closes and during the synchronous
   *  shutdown path - no await, per .claude/rules/synchronous-shutdown.md.
   *  Snapshots the map before iterating because destroy() fires 'closed'
   *  synchronously, which mutates this.windows mid-iteration. */
  destroyAll(): void {
    // First, so nothing a closing window does below can ask for a new warm one.
    this.prewarmDemand.clear();
    this.clearWarmTimer();
    const tracked = [...this.windows.values()];
    for (const entry of tracked) {
      if (entry.boundsTimer) {
        clearTimeout(entry.boundsTimer);
        entry.boundsTimer = null;
      }
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    this.windows.clear();
    // The hidden window is as much a window as the rest: left alive it holds
    // the window count above zero, the app never quits, and on Windows the
    // next launch finds the single-instance lock taken.
    this.releaseWarm();
    // A window closing above may have armed the linger for the warm window.
    this.clearWarmTimer();
  }

  /**
   * Build one window and start its page. `bootArgument` is what tells the
   * page who it is: a descriptor for a cold open, or the kind alone for a warm
   * window. Everything here is fixed by the kind, the title aside, so a warm
   * window needs only its title and placement brought up to date when adopted.
   */
  private constructWindow(
    kind: PopOutKind,
    bootArgument: string,
    title: string,
    openContext: PopOutOpenContext,
    placedBounds: Rectangle | null = null,
  ): BuiltPopOut {
    const meta = POP_OUT_SURFACES[kind];
    // A window a button's open placed takes those bounds. Built on its display,
    // it is sized for that display's scale factor from the start.
    const savedBounds = placedBounds ? null : resolvePopOutBounds(kind);
    const iconImage = nativeImage.createFromPath(resolveIconPath());

    const win = new BrowserWindow({
      icon: iconImage,
      ...(placedBounds ?? savedBounds ?? meta.defaultBounds),
      minWidth: meta.minSize.width,
      minHeight: meta.minSize.height,
      title,
      backgroundColor: resolveBackgroundColor(),
      show: false,
      titleBarStyle: 'hidden',
      ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 12, y: 12 } } : {}),
      webPreferences: {
        preload: openContext.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: meta.needsWebview,
        additionalArguments: [
          bootArgument,
          // Mirrors createWindow() in index.ts: preload derives
          // analytics.errorReportingEnabled per-window from this flag, so a
          // window factory that omits it silently disables renderer Sentry
          // for every window it creates.
          ...(isErrorReportingActive() ? ['--kangentic-error-reporting'] : []),
          // Mirrors createWindow() too: the pop-out renders in the session's
          // language from its first frame.
          localeArgument(),
        ],
      },
    });

    const built: BuiltPopOut = {
      kind,
      window: win,
      webContentsId: win.webContents.id,
      builtWithBounds: savedBounds,
      navigationsStarted: 0,
      pageReady: false,
      revealRequest: null,
      revealed: false,
      placementSettledUntil: 0,
    };

    // Mirrors createWindow() in index.ts: a window's console output reaches the
    // log file only through this.
    mirrorRendererConsole(win.webContents);
    win.webContents.on('context-menu', (_event, params) => showTextContextMenu(win.webContents, params));

    // Windows/Linux taskbar icon: the constructor `icon:` option alone is not always
    // sufficient (createWindow() in index.ts sets it explicitly for the same reason).
    // macOS uses the app bundle / dock icon, so it is skipped there.
    if (process.platform !== 'darwin') win.setIcon(iconImage);
    applyDevTaskbarIdentity(win);

    // The page is ready on its first paint or when it finishes loading.
    // `ready-to-show` is the preferred (no-flash) signal, but a second
    // BrowserWindow does not reliably emit it in every Electron/dev-server
    // setup - a window created with `show: false` whose ready-to-show is missed
    // would stay invisible forever (and focus()/restore() cannot rescue a
    // never-shown window). So load completion counts too, and so does a load
    // FAILURE below (surfacing the error), so an open window is never
    // created-but-invisible. `backgroundColor` above prevents a white flash if
    // did-finish-load wins the race before first paint.
    win.once('ready-to-show', () => {
      // A first paint that lands after a reload began says nothing about the
      // page now loading.
      if (built.navigationsStarted <= 1) this.markPageReady(built);
    });
    win.webContents.on('did-finish-load', () => {
      this.markPageReady(built);
    });
    win.webContents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      built.navigationsStarted += 1;
      // A warm page that reloads (a dev server's full reload reaches every
      // page) is blank until it loads again, so an adoption meanwhile waits for
      // it instead of showing an empty frame. A window already shown stays shown.
      built.pageReady = false;
      // The asks belonged to the page that is going away. The new one asks again.
      const warm = this.warm;
      if (warm && warm.built === built) this.settleAdoptionWaiters(warm, null);
      // A seed is for the page that was loading when the window was adopted.
      // The page a reload loads starts from its own read. The first load is
      // that page, so an adoption that lands before its event keeps the seed.
      if (built.navigationsStarted > 1) {
        const tracked = this.trackedForWebContents(built.webContentsId);
        if (tracked) tracked.loadedPageSeed = undefined;
      }
    });
    // `on`, not `once`: a subframe's failure or an aborted load (-3, the window closed
    // mid-load or a dev reload superseding it) must not use up the main frame's report.
    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === CHROMIUM_ERR_ABORTED) return;
      const isWarm = this.warm?.built === built;
      console.error(`[pop-out] ${kind} failed to load ${validatedURL}: ${errorCode} ${errorDescription}`);
      // A packaging defect when it fires: the window's own page did not load.
      // The kind, Chromium's code and whether anyone was waiting to see it,
      // never the URL.
      const failed = new Error(`A pop-out window failed to load (${errorCode})`);
      failed.name = 'PopOutLoadFailedError';
      popOutLoadReporter.report(failed, { tags: { kind, error_code: String(errorCode), stage: isWarm ? 'warm' : 'open' } });
      // Nobody is looking at a warm window, so a failed one is thrown away.
      if (isWarm) this.failWarm();
      else this.markPageReady(built);
    });
    // A window outlives its renderer, so a warm window whose renderer died is
    // destroyed, never just forgotten: forgotten, it would be the hidden
    // window nothing sweeps.
    win.webContents.on('render-process-gone', () => {
      if (this.warm?.built === built) this.failWarm();
    });
    // The warm window closed some way this class did not ask for.
    win.on('closed', () => {
      const warm = this.warm;
      if (!warm || warm.built !== built) return;
      this.warm = null;
      this.settleAdoptionWaiters(warm, null);
      this.reconcileWarm();
    });

    // A failed load also rejects these. `did-fail-load` above reports it, so the
    // rejection is answered here rather than left unhandled with the URL in it.
    const loading = openContext.devServerUrl
      ? win.loadURL(`${openContext.devServerUrl}#${kind}`)
      : win.loadFile(resolveRendererIndexPath(openContext.viteName), { hash: kind });
    // report-ok: did-fail-load above reports the same failure by kind and code.
    void Promise.resolve(loading).catch(() => undefined);

    return built;
  }

  /**
   * Where a button's open puts its window when not maximized: on the display
   * the opener is not on, cascaded past the kind's windows already open. Null
   * when no display can be read, and the window then opens as it was built.
   */
  private placeForOpener(kind: PopOutKind, openerBounds: Rectangle, liveOfKind: number): Rectangle | null {
    const meta = POP_OUT_SURFACES[kind];
    const placement = choosePopOutPlacement({
      displays: screen.getAllDisplays().map((display) => ({ bounds: display.bounds, workArea: display.workArea })),
      openerBounds,
      savedBounds: resolvePopOutBounds(kind),
      defaultSize: meta.defaultBounds,
      minSize: meta.minSize,
    });
    if (!placement) return null;
    const position = cascadePopOutPosition(placement.normalBounds, liveOfKind, placement.workArea);
    return { ...placement.normalBounds, ...position };
  }

  /**
   * Bring a warm window up to date for the open adopting it: its title, the
   * theme's background (the theme may have changed since it was built), and
   * its bounds. A button's open moves it to `placedBounds`. Any other open
   * gives it the saved bounds when they moved since it was built, and gets
   * back the bounds saved now.
   */
  private updateAdoptedWindow(built: BuiltPopOut, title: string, placedBounds: Rectangle | null): SavedPopOutBounds | null {
    const win = built.window;
    win.setTitle(title);
    win.setBackgroundColor(resolveBackgroundColor());
    if (placedBounds) {
      win.setBounds(placedBounds);
      // A move to a display with another scale factor can leave the window a
      // different size than asked (electron/electron#16444). Asked again on
      // the display it is now on, it takes the size. Not on Wayland, where the
      // compositor places the window and reports no position to compare.
      if (readDisplayServer() !== 'wayland') {
        const landed = win.getBounds();
        if (landed.width !== placedBounds.width || landed.height !== placedBounds.height) win.setBounds(placedBounds);
      }
      return null;
    }
    const savedBounds = resolvePopOutBounds(built.kind);
    if (savedBounds && !sameBounds(savedBounds, built.builtWithBounds)) {
      win.setBounds({ x: savedBounds.x, y: savedBounds.y, width: savedBounds.width, height: savedBounds.height });
    }
    return savedBounds;
  }

  private markPageReady(built: BuiltPopOut): void {
    built.pageReady = true;
    this.revealIfReady(built);
  }

  private requestReveal(built: BuiltPopOut, takeFocus: boolean, maximize: boolean, beforePageLoad: boolean): void {
    built.revealRequest = { takeFocus, maximize, beforePageLoad };
    this.revealIfReady(built);
  }

  /** Show a window exactly once, when it has an identity and, unless it was
   *  asked to show before its page loads, a page. */
  private revealIfReady(built: BuiltPopOut): void {
    const request = built.revealRequest;
    const win = built.window;
    if (built.revealed || !request || win.isDestroyed()) return;
    if (!built.pageReady && !request.beforePageLoad) return;
    built.revealed = true;
    // A background preview (#1302): shown minimized and never activated, where
    // show() would take the user's foreground.
    if (__KANGENTIC_DEV__ && this.staysInBackground()) {
      void showMinimizedInactive(win);
      return;
    }
    if (request.maximize) {
      // The maximize is the open's own, never the user's, so its save is skipped.
      if (request.beforePageLoad) built.placementSettledUntil = Date.now() + PLACEMENT_SETTLE_MS;
      win.maximize();
    }
    // `showInactive` rather than `show` for an agent-initiated open: it puts
    // the window on screen without raising it over what the user is doing or
    // moving the keyboard into it.
    if (request.takeFocus) {
      win.show();
      win.focus();
    } else {
      win.showInactive();
    }
  }

  /** The open window whose page is `webContentsId`, or null. Never the warm window, which is not open. */
  private trackedForWebContents(webContentsId: number): TrackedPopOut | null {
    for (const tracked of this.windows.values()) {
      if (tracked.webContentsId === webContentsId && !tracked.window.isDestroyed()) return tracked;
    }
    return null;
  }

  private liveCountOfKind(kind: PopOutKind): number {
    let count = 0;
    for (const tracked of this.windows.values()) {
      if (tracked.kind === kind && !tracked.window.isDestroyed()) count += 1;
    }
    return count;
  }

  /** Take the warm window for an open of `kind`, or null when there is none to take. */
  private takeWarm(kind: PopOutKind): WarmPopOut | null {
    const warm = this.warm;
    if (!warm || warm.built.kind !== kind || warm.built.window.isDestroyed()) return null;
    this.warm = null;
    this.warmFailures = 0;
    return warm;
  }

  /**
   * The kind a warm window is wanted for now, or null. One slot serves the
   * first kind found with demand: one kind is `prewarm` today, and a second
   * would share the slot, not double it.
   */
  private wantedWarmKind(): PopOutKind | null {
    if (this.prewarmDemand.size === 0) return null;
    if (this.warmFailures >= PREWARM_FAILURE_LIMIT) return null;
    if (!this.openContext || !this.openContext.canPrewarm()) return null;
    for (const kinds of this.prewarmDemand.values()) {
      for (const kind of kinds.keys()) {
        const cap = POP_OUT_SURFACES[kind].maxInstances;
        // At the cap an open is refused, so a warm window could never be used.
        if (cap !== undefined && this.liveCountOfKind(kind) >= cap) continue;
        return kind;
      }
    }
    return null;
  }

  /**
   * The one place that decides whether a warm window should exist, called on
   * every change that could move the answer: demand, an open, a window
   * closing, the warm window failing, a new context. It only arms timers, so a
   * burst of changes builds and destroys nothing.
   */
  private reconcileWarm(options: { restartBuildDelay?: boolean } = {}): void {
    const wanted = this.wantedWarmKind();
    if (this.warm && wanted !== null && this.warm.built.kind !== wanted) this.releaseWarm();
    if (this.warm) {
      if (wanted !== null) this.clearWarmTimer();
      else this.armWarmTimer('release', PREWARM_LINGER_MS);
      return;
    }
    if (wanted === null) {
      this.clearWarmTimer();
      return;
    }
    this.armWarmTimer('build', PREWARM_BUILD_DELAY_MS, { restart: options.restartBuildDelay === true });
  }

  /** Arm the warm timer, leaving one already armed for the same purpose unless `restart`. */
  private armWarmTimer(purpose: 'build' | 'release', delayMs: number, options: { restart?: boolean } = {}): void {
    if (this.warmTimer && this.warmTimer.purpose === purpose && options.restart !== true) return;
    this.clearWarmTimer();
    const handle = setTimeout(() => {
      this.warmTimer = null;
      if (purpose === 'build') this.buildWarmIfWanted();
      else if (this.wantedWarmKind() === null) this.releaseWarm();
    }, delayMs);
    this.warmTimer = { purpose, handle };
  }

  private clearWarmTimer(): void {
    if (!this.warmTimer) return;
    clearTimeout(this.warmTimer.handle);
    this.warmTimer = null;
  }

  /** Asked again here, when the delay is over: the answer when it was armed is stale by now. */
  private buildWarmIfWanted(): void {
    const kind = this.wantedWarmKind();
    const openContext = this.openContext;
    if (kind === null || this.warm || !openContext) return;
    try {
      const built = this.constructWindow(
        kind,
        `${POPOUT_WARM_ARG_PREFIX}${kind}`,
        translateText(POP_OUT_SURFACES[kind].title),
        openContext,
      );
      this.warm = { built, adoptionWaiters: [] };
    } catch (error) {
      // Runs from a timer, so a throw here would be an uncaught exception. An
      // open still builds its own window, so only the head start is lost.
      this.warmFailures += 1;
      popOutLoadReporter.report(error, { tags: { kind, stage: 'warm_build' } });
    }
  }

  /** The warm window crashed or did not load: destroy it, and try again unless it keeps failing. */
  private failWarm(): void {
    this.warmFailures += 1;
    this.releaseWarm();
    this.reconcileWarm();
  }

  /** Destroy the warm window. Its slot is emptied first, so its own `closed` does nothing more. */
  private releaseWarm(): void {
    const warm = this.warm;
    if (!warm) return;
    this.warm = null;
    this.settleAdoptionWaiters(warm, null);
    if (!warm.built.window.isDestroyed()) warm.built.window.destroy();
  }

  /** Every pending ask hears the same answer: a page's effect can ask twice, and only its last ask is listened to. */
  private settleAdoptionWaiters(warm: WarmPopOut, adoption: PopOutAdoption | null): void {
    const waiters = warm.adoptionWaiters;
    warm.adoptionWaiters = [];
    for (const answer of waiters) answer(adoption);
  }

  private emitOpenSetChanged(): void {
    this.openContext?.onOpenSetChanged(this.listOpenKeys());
  }
}

export const popOutWindowManager = new PopOutWindowManager();
