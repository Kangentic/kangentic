import { IPC } from '../../shared/ipc-channels';
import { browserUrlStore } from './browser-url-store';
import {
  browserPaneRegistry,
  type BrowserPaneEntry,
  type BrowserPaneStatus,
  type BrowserSurfaceKind,
  type ResolveTargetSelector,
} from './browser-pane-registry';
import {
  withGuest,
  capabilityGate,
  validateNavigationUrl,
  navigateGuest,
  type BrowserCapability,
  type DriverError,
  type DriverResult,
} from './browser-pane-driver';
import type { ResolvedBrowserAutomationConfig } from './browser-automation-config';
import { openLane, destroyLane, hasLaneForTask } from './browser-lane-manager';
import {
  isDesignAgentBrowserOwner,
  parseCommandTerminalBrowserOwner,
  parseDesignAgentBrowserOwner,
} from '../../shared/browser/browser-owner';
import { closeDesignBrowser, forgetDesignBrowser, isOnServer, isWebUrl, rememberedDesignUrl } from './design-browser';
import { callerMayReachSurface } from './surface-reach';
import { NO_CALLER_BROWSER_DETAIL } from './no-caller-refusal';
import { BROWSER_PANE_OPEN_TIMEOUT_MS, type BrowserPaneOpenPurpose } from '../../shared/types';
import { setBrowserPaneReason, clearBrowserPaneReason, getBrowserPaneReason } from './browser-pane-reason';
import { forgetAgentControl, markAgentControl } from './passkey-guard';
import { noteOf } from './driver-note';

/**
 * Opens and closes a task's embedded Browser pane on behalf of the
 * `kangentic_browser_open_pane` / `kangentic_browser_close_pane` MCP tools.
 *
 * Why this module exists at all: pane open state is renderer-owned
 * (`browserOpenTasks` in the session store) while the MCP server is
 * main-process, so opening a pane crosses the process boundary the "wrong" way.
 * The shape that keeps that honest:
 *
 * 1. **Main validates everything it can.** Current project, the per-project
 *    browser gate, the task row, and the URL are all main-checkable, so there is
 *    no need for the renderer to report a refusal back. That is what lets the
 *    push stay fire-and-forget instead of introducing a correlated
 *    request/response channel, which `src/main/` deliberately does not have.
 * 2. **The completion signal is the pane REGISTRY, not an acknowledgement.**
 *    Registration is renderer-driven and lands on the guest's `dom-ready`. A
 *    reply saying "I set the flag" would not mean the pane is driveable, and
 *    returning on it would recreate the `no-pane-open` race this tool exists to
 *    remove.
 * 3. **The wait is bounded and ends in `withGuest`.** Resolving through the same
 *    chokepoint every driving tool uses is what makes "registered AND driveable"
 *    true rather than merely claimed.
 */

/**
 * The slice of app state this module needs, declared structurally and injected
 * rather than imported.
 *
 * Deliberate: reaching for `getOptionalIpcContext` directly would pull
 * `register-all` - and with it every IPC handler, the analytics client, and
 * better-sqlite3 - into `browser-tools.ts`, whose test harness builds a real MCP
 * server with no Electron and no database. It also keeps this module trivially
 * testable. Same reasoning as `BrowserSessionLookup` in `browser-tools.ts`.
 */
export interface BrowserPaneOpenerHost {
  /** The project currently open in the app window, or null. */
  currentProjectId: string | null;
  /** That project's path on disk. */
  currentProjectPath: string | null;
  /**
   * Whether a task exists on the given project's board.
   *
   * PRECONDITION: only ever called for the project already confirmed open.
   * The implementation resolves a project DB by id, and `getProjectDb` CREATES
   * the SQLite file for an unrecognized id rather than refusing, so calling
   * this with an unvalidated id would leave a stray `<projectId>.db` behind.
   * Keep the `project-not-open` check ahead of every call site.
   */
  taskExists(projectId: string, taskId: string): boolean;
  /**
   * Whether a project's Command Terminal slot has a live (running or queued)
   * session. A Command Terminal's surface is keyed by its slot, not a task, so
   * this stands in for `taskExists` on that path. Reads the session registry
   * only, so unlike `taskExists` it is safe for any project id.
   */
  commandTerminalLive(projectId: string, slot: string): boolean;
  /**
   * Whether a `<webview>` guest that has not registered runs on the owner's
   * jar, which is most likely its pane's page, still loading. Asked only when
   * the open's wait ran out, to say whether the page or the pane's mount
   * probably failed.
   */
  hasUnregisteredGuest(projectId: string, ownerKey: string): boolean;
  /**
   * The address of the task's served build once it serves a page
   * (`design-serve.ts`), or null. Where a Design agent's hidden page opens when
   * the Designer names no address and has none from an earlier turn (#1517).
   */
  designServedUrl(taskId: string): string | null;
  /**
   * True while the task's served build has started and does not listen yet. A
   * capture opens no page then: it would be another page than the build's.
   */
  designServeIsStarting(taskId: string): boolean;
  /** The project's `browser` config overrides, if any. */
  browserOverrides(projectPath: string): { enabled?: boolean; defaultUrl?: string } | null;
  /**
   * Push to the app window, and to every pop-out window whose surface declares
   * the channel: a detached Command Terminal window hosts its terminals' Browser
   * panes, so an open or close request for one has to reach it. False when there
   * is no live app window to push to.
   */
  send(channel: string, ...args: unknown[]): boolean;
  /**
   * Whether the task's detail is open where the user can see it. Answered from
   * the ownership registry, which a parked or retained window never joins.
   */
  detailIsOpen(projectId: string, taskId: string): boolean;
  /** Whether the task's Browser pane is detached into its own OS window. */
  hasDetachedWindow(projectId: string, taskId: string): boolean;
  /**
   * Close the task's detached Browser window. False when none was open.
   *
   * On its own this is a DOCK, not a close: the in-app pane reclaims its slot
   * while the task's open flag is set. A caller that means "close" clears the
   * flag first (`BROWSER_PANE_CLOSE_REQUEST`).
   */
  closeDetachedWindow(projectId: string, taskId: string): boolean;
  /** Drop the owner's saved Browser URL (the sidecar the next open loads). */
  forgetSavedUrl(projectId: string, ownerKey: string): void;
  /** The owner's saved Browser URL, or null. Takes any project, unlike `currentProjectPath`. */
  savedUrl(projectId: string, ownerKey: string): string | null;
  /**
   * Save an address as the owner's Browser URL. A pane saves its own; an offscreen page has no renderer to.
   * Saves nothing for a project whose folder is gone.
   */
  saveUrl(projectId: string, ownerKey: string, url: string): void;
}

let readHost: () => BrowserPaneOpenerHost | null = () => null;

/** Wired once from `registerBrowserHandlers`, which owns the IPC context. */
export function setBrowserPaneOpenerHost(reader: () => BrowserPaneOpenerHost | null): void {
  readHost = reader;
}

/** How long to wait for closed panes to unregister. Just an unmount. */
export const PANE_CLOSE_TIMEOUT_MS = 3_000;

export interface OpenPaneInput {
  /** The caller's project, from the MCP URL path. */
  projectId: string;
  /** The caller's own session id, from the MCP URL path. */
  callerSessionId?: string;
  /** The caller's own task, resolved from `callerSessionId`. Required: this
   *  tool deliberately has no free-form taskId argument. */
  callerTaskId?: string;
  /** Absolute http(s) URL to load. Falls back to the task's saved override,
   *  then the project default. */
  url?: string;
  /**
   * Why the agent is opening its pane. `own-work` mounts it behind the terminal
   * and never shows a pane the user is not looking at; `for-user` shows it, as
   * every call did before decision 46.
   */
  purpose: BrowserPaneOpenPurpose;
  /** One line that follows "Agent is", shown on the page while the agent drives. */
  reason: string;
  /**
   * The capability tier opening is gated at. Declared by the caller (the tool)
   * rather than hardcoded here so the tier sits next to the MCP `annotations:`
   * it has to agree with, which is what
   * `tests/unit/mcp-tool-list-parity.test.ts` cross-checks. Always `navigate`
   * today: opening a pane always loads a URL.
   */
  capability: BrowserCapability;
  config: ResolvedBrowserAutomationConfig;
  /**
   * A kit or Original capture is opening a Design agent's page for it, with no
   * `url`. The capture draws from the task's served build, so that build wins
   * over an address the last turn left on another site.
   */
  forCapture?: boolean;
}

export interface OpenPaneData {
  /** True when this call opened the pane; false when it was already open. */
  opened: boolean;
  /** True when this call pointed an already-open pane at a new URL. */
  navigated: boolean;
  url: string;
  pane: BrowserPaneStatus;
  /**
   * Present only when the surface is OFFSCREEN: no visible pane can be mounted
   * (the caller's project is backgrounded), or the caller is a Design agent,
   * whose page is always hidden. It is the same value as `pane.sessionId`; both
   * name the caller's one surface.
   */
  laneId?: string;
  /**
   * True when `laneId` is set: the surface is real and driveable, but the user
   * cannot see it. Named so the agent can say so rather than reporting a
   * visible browser the user is not looking at.
   */
  offscreen?: boolean;
  /** Something the agent should know about how this surface came up. */
  note?: string;
}

export interface ClosePaneInput {
  projectId: string;
  callerSessionId?: string;
  callerTaskId?: string;
  sessionId?: string;
  taskId?: string;
  /** Close every pane in scope rather than a single target. Takes precedence
   *  over `sessionId` / `taskId`, which are ignored when this is set. */
  all?: boolean;
  /** Widen `all`, and permit an EXPLICITLY named foreign target, to every
   *  project. Deliberately does not widen the implicit no-selector default. */
  includeOtherProjects?: boolean;
  config: ResolvedBrowserAutomationConfig;
}

export interface ClosedPaneSummary {
  /** The surface handle that was closed. */
  sessionId: string;
  kind: BrowserSurfaceKind;
  taskId: string;
  projectId: string | null;
  url: string | null;
}

/** A detached Browser window this call closed. */
export interface ClosedWindowSummary {
  taskId: string;
  projectId: string;
}

export interface ClosePaneData {
  /** Which panes this call actually put away. */
  closed: ClosedPaneSummary[];
  /**
   * Detached Browser windows this call closed. A window can hold no registered
   * pane at all (a detach that never mounted one), so it is reported apart from
   * `closed` rather than as a pane.
   */
  closedWindows: ClosedWindowSummary[];
  /** Panes it tried to close that were still registered when the wait ended. */
  skipped: (ClosedPaneSummary & { reason: string })[];
  /**
   * The scope that was actually applied, so a partial close reads honestly.
   * `own-surface` is a Design agent's `all`: it closes its own hidden page and
   * nothing else (#1517).
   */
  scope: 'this-project' | 'all-projects' | 'own-surface';
  /** Panes in other projects deliberately left alone. Only 0 after a genuine
   *  every-project sweep (`all` + `includeOtherProjects`); a single-target
   *  close still reports what it did not touch, so it cannot read as complete. */
  otherProjectPaneCount: number;
}

function failure(kind: string, detail: string): { ok: false; error: DriverError } {
  return { ok: false, error: { kind, detail } };
}

/** The pane's `list_panes` shape, so an agent can go straight into driving it. */
function paneStatus(sessionId: string): BrowserPaneStatus | null {
  return browserPaneRegistry.list().find((pane) => pane.sessionId === sessionId) ?? null;
}

/**
 * A live pane may be HELD: put away behind the terminal with the Browser pill,
 * inside a window the user has open. An agent that opens its pane FOR THE USER
 * wants it seen, so the warm path pushes the same request the cold path does,
 * and the renderer ends the hold, a style change on the same guest.
 *
 * An agent opening it for its OWN WORK pushes nothing: a showing pane stays
 * showing, a held pane stays held, and a parked one stays parked. Showing a
 * page the user does not need to look at is the #1131 slide-in this purpose
 * exists to stop (decision 46).
 *
 * That is all this reaches. A window the user closed stays closed (parked), and
 * the agent goes on driving the page in it. Decided by the renderer, not here:
 * the visibility this process holds arrives after the fact, and gating the push
 * on it would skip a hold the renderer had not reported yet. A repeat is
 * harmless, since on a pane already showing the push changes nothing.
 *
 * Best-effort on purpose: the pane is registered and driveable whatever the
 * window does, so a missing window is not a failure of this call.
 */
function showLivePaneForUser(
  host: BrowserPaneOpenerHost,
  projectId: string,
  taskId: string,
  purpose: BrowserPaneOpenPurpose,
): void {
  if (purpose !== 'for-user') return;
  host.send(IPC.BROWSER_PANE_OPEN_REQUEST, projectId, taskId, purpose);
}

/** The task's live OFFSCREEN surface, or null. At most one, by construction. */
function liveOffscreenSurface(taskId: string, projectId: string) {
  return (
    browserPaneRegistry
      .getByTaskId(taskId, projectId)
      .find((entry) => entry.kind === 'lane' && browserPaneRegistry.resolveLiveGuest(entry).ok) ?? null
  );
}

/**
 * Where the task's offscreen surface is RIGHT NOW, for a pane about to replace it.
 *
 * Read from the registry's `list()`, which reads the live guest, rather than
 * from `browserUrlStore`. The store is written by the PANE on its own
 * `did-navigate`, and an offscreen surface has no renderer to write it - and
 * main's guest-side `did-navigate` bridge is gated on `getType() === 'webview'`,
 * so it never fires for one either. Without this the reclaim mounts a pane on
 * whatever page the task last had a visible pane on, which can be many
 * navigations behind the agent.
 */
export function offscreenSurfaceUrl(taskId: string, projectId: string): string | null {
  const entry = liveOffscreenSurface(taskId, projectId);
  if (!entry) return null;
  return paneStatus(entry.sessionId)?.url ?? entry.url;
}

/**
 * Bring the task's one surface up OFFSCREEN, because no visible pane can mount.
 *
 * Reached from the cold path when the project is in the background, and from
 * `openDesignSurface` for a task's Design agent, whose page is always offscreen
 * under a key of its own (#1517). It is not an
 * agent choice: `kangentic_browser_open_pane` had an `isolated` argument until
 * 2026-09-21 and it came out, because a surface the user cannot see, cannot
 * close, and cannot supervise is not something an agent should be able to ask
 * for. See `browser-lane-manager.ts` for the full reasoning.
 *
 * It stays as a FALLBACK because the alternative is a dead end with no way out.
 * Close a task's detail window and its `<webview>` guest is destroyed
 * (correctly; the node unmounted). Switch projects too, and an agent still
 * running in the backgrounded project has no pane AND cannot open one: every
 * drive returns `no-pane-open`, whose hint says to call open_pane, which
 * refused with `project-not-open`. The two composed into a loop.
 *
 * It reads one piece of project-scoped state, the owner's saved URL, and opens
 * no project database for it: `callerTaskId` came from the session registry (so
 * a live session is already proof the task is real) and the surface's cookie jar
 * is keyed by that task id, which is what keeps `host.taskExists` - and its
 * stray-database precondition - out of here.
 *
 * KNOWN GAP, stated rather than found later: that also means the project's
 * `browser.enabled` override is not consulted, because reading it needs the
 * project's path and the whole reason this path exists is that the project is
 * not the open one. A project that turned the Browser pane off therefore still
 * gets an offscreen surface while it is backgrounded. The cold pane path above
 * does enforce the gate, so the pane it reclaims into never appears. Closing
 * this needs the host to resolve an arbitrary project's overrides, which it
 * deliberately cannot do today.
 */
async function openOffscreenSurface(
  input: OpenPaneInput & { callerTaskId: string },
): Promise<DriverResult<OpenPaneData>> {
  const { projectId, callerSessionId, callerTaskId, config } = input;

  const existing = liveOffscreenSurface(callerTaskId, projectId);
  if (existing) {
    if (input.url) {
      const validatedLive = validateNavigationUrl(input.url, config);
      if (!validatedLive.ok) return { ok: false, error: validatedLive.error };
      const navigateResult = await withGuest<true>(
        {
          selector: { sessionId: existing.sessionId, projectId, callerSessionId, callerTaskId },
          capability: input.capability,
          config,
        },
        async (webContents) => {
          await navigateGuest(webContents, validatedLive.url);
          return true;
        },
      );
      if (!navigateResult.ok) return { ok: false, error: navigateResult.error };
      const navigated = paneStatus(existing.sessionId);
      if (!navigated) return failure('pane-destroyed', 'The browser surface closed while navigating. Retry.');
      return {
        ok: true,
        data: {
          opened: false,
          navigated: true,
          url: validatedLive.url,
          pane: navigated,
          laneId: existing.sessionId,
          offscreen: true,
        },
      };
    }

    const pane = paneStatus(existing.sessionId);
    if (!pane) return failure('pane-destroyed', 'The browser surface closed while opening. Retry.');
    if (pane.url) {
      // Asking for the page is a use of it. This path never reaches `withGuest`, which marks one.
      browserPaneRegistry.touch(existing.sessionId);
      return {
        ok: true,
        data: { opened: false, navigated: false, url: pane.url, pane, laneId: existing.sessionId, offscreen: true },
      };
    }
    return failure(
      'no-url',
      'Your browser surface is on no page. Pass the `url` argument (for example http://localhost:5173).',
    );
  }

  // A surface for this task exists but has not REGISTERED yet.
  //
  // `openLane` enters its bookkeeping map before it loads the first URL and
  // registers only after, so for up to `LANE_LOAD_TIMEOUT_MS` a surface is
  // neither driveable nor absent - most often because the hand-off just stood
  // one up for a window the user closed. Falling through here would reach
  // `openLane`'s `surface-exists`, whose advice (pass that handle as
  // sessionId) answers `no-pane-open` for as long as the load takes. Say retry
  // instead, which is the thing that actually works.
  if (hasLaneForTask(callerTaskId)) {
    return failure(
      'surface-opening',
      'Your browser surface is already open and still loading its first page. Retry in a moment. If that page never loads, the surface is abandoned and a retry opens a new one.',
    );
  }

  // The address the owner's last page left behind, `closeIdleBrowser`'s save
  // included. Only here, with no live page: a call with no `url` on an open one
  // reports it and never navigates. A Designer's address is its own owner's, and
  // `openDesignSurface` has already looked it up.
  const designAgent = isDesignAgentBrowserOwner(callerTaskId);
  const url = input.url ?? (designAgent ? null : readHost()?.savedUrl(projectId, callerTaskId) ?? null);
  if (!url) {
    return failure(
      'no-url',
      designAgent
        ? 'Call kangentic_browser_open_pane with the `url` of the page to draw from. Kangentic found none to open by itself: no served build is ready, no page is kept from an earlier turn, and it could read no project default URL.'
        : 'Pass an explicit `url`. You have no saved Browser URL, and your project is not the one currently open in Kangentic, so its default URL cannot be read. The browser itself will open fine.',
    );
  }
  const validated = validateNavigationUrl(url, config);
  if (!validated.ok) return { ok: false, error: validated.error };

  const lane = await openLane({
    taskId: callerTaskId,
    projectId,
    ownerSessionId: callerSessionId,
    url: validated.url,
  });
  if (!lane.ok) return failure(lane.kind, lane.detail);
  const lanePane = paneStatus(lane.laneId);
  if (!lanePane) return failure('pane-destroyed', 'The browser surface closed immediately after opening. Retry.');
  return {
    ok: true,
    data: {
      opened: true,
      navigated: true,
      url: validated.url,
      pane: lanePane,
      laneId: lane.laneId,
      offscreen: true,
    },
  };
}

/** What a Designer is told when its page came back at the address it was last on. */
export const DESIGN_PAGE_REOPENED_NOTE =
  'This is a fresh load of the address your hidden page was last on. Cookies and localStorage were kept. Anything else was not: redo the clicks, scrolls and viewport size that led to the view you were drawing.';

/**
 * Failures that say nothing about the address: the open was cut short, or
 * another one holds the surface. The remembered address survives them.
 */
const INTERRUPTED_OPEN_KINDS: ReadonlySet<string> = new Set(['lane-swept', 'pane-destroyed', 'surface-opening', 'surface-exists']);

/** What a capture is told while the task's served build has not started listening. */
export const DESIGN_BUILD_STARTING_DETAIL =
  'Kangentic is still starting this task\'s serve command, so there is no page to capture yet. Call the tool again in a moment: it opens the page in your browser once the build serves it.';

/**
 * Open a Design agent's hidden page (#1517, decision 56).
 *
 * A Designer draws in the background, so its browser is never a pane: this goes
 * straight to an offscreen surface under the Designer's own owner key, beside
 * whatever the task itself has open. It therefore reaches none of the pane
 * path: no task row is looked up, no saved URL is read or written, no open push
 * is sent, and no window is mounted or shown. A `for-user` purpose shows
 * nothing either, and the answer says `offscreen: true`.
 *
 * With no `url` the page opens where the Designer's last turn left it, else on
 * the task's served build, else on the project's default. A capture that opens
 * the page (`forCapture`) takes the served build ahead of an address the last
 * turn left on another site, since the kit is built from that build, and opens
 * nothing while that build is still starting. The project's own
 * Browser switch is honored when it can be read, which is while the project is
 * the open one (the same known gap `openOffscreenSurface` states).
 */
async function openDesignSurface(
  input: OpenPaneInput,
  host: BrowserPaneOpenerHost,
  ownerKey: string,
  designedTaskId: string,
): Promise<DriverResult<OpenPaneData>> {
  const { projectId } = input;
  const overrides = host.currentProjectId === projectId && host.currentProjectPath
    ? host.browserOverrides(host.currentProjectPath)
    : null;
  if (overrides?.enabled === false) {
    return failure(
      'browser-pane-disabled',
      'The Browser is turned off for this project. Ask the user to enable it in Settings -> Browser, then retry.',
    );
  }
  // A named address, or a page already up or still loading: the shared path
  // navigates, answers with the page as it is, or says to retry.
  if (input.url || liveOffscreenSurface(ownerKey, projectId) || hasLaneForTask(ownerKey)) {
    return openOffscreenSurface({ ...input, callerTaskId: ownerKey });
  }
  // A capture waits for a build that is still starting. Opening the last
  // address or the project default here would capture another page into the kit.
  if (input.forCapture === true && host.designServeIsStarting(designedTaskId)) {
    return failure('served-build-starting', DESIGN_BUILD_STARTING_DETAIL);
  }
  const served = host.designServedUrl(designedTaskId);
  const lastAddress = rememberedDesignUrl(designedTaskId);
  // A capture reads the served build. It goes back to the last turn's address
  // only when that is a screen of the same build, or no build is ready.
  const capturesElsewhere = input.forCapture === true && served !== null && !isOnServer(lastAddress, served);
  const remembered = capturesElsewhere ? null : lastAddress;
  const url = remembered ?? served ?? overrides?.defaultUrl ?? undefined;
  const result = await openOffscreenSurface({ ...input, callerTaskId: ownerKey, url });
  if (!remembered) return result;
  if (result.ok) return { ok: true, data: { ...result.data, note: DESIGN_PAGE_REOPENED_NOTE } };
  // An address that no longer loads is not offered again: the next call opens the served build.
  if (!INTERRUPTED_OPEN_KINDS.has(result.error.kind)) forgetDesignBrowser(designedTaskId);
  return result;
}

/**
 * Open (and navigate) the Browser pane for the CALLER's own task.
 *
 * Deliberately takes no free-form taskId: naming another task is the
 * cross-project hole the caller-scoping work closed, and defaulting to the
 * caller's own task is both safer and simpler.
 */
export async function openPaneForCallerTask(input: OpenPaneInput): Promise<DriverResult<OpenPaneData>> {
  const { callerSessionId, callerTaskId, config } = input;

  if (!callerTaskId) {
    return failure(
      'no-caller-task',
      NO_CALLER_BROWSER_DETAIL,
    );
  }

  // Gate BEFORE any side effect. Unlike a driving tool, this one mounts a pane
  // and seeds a URL before there is a guest to resolve, so leaving the check to
  // the `withGuest` call at the end would let a gated-off capability still load
  // a page and only refuse afterwards. That also makes the
  // documented "turning off Allow navigation disables this tool" true on every
  // return path, including the already-open one that never reaches `withGuest`.
  const gate = capabilityGate(input.capability, config);
  if (gate) return { ok: false, error: gate };

  const host = readHost();
  if (!host) {
    return failure('app-not-ready', 'Kangentic is still starting up. Retry in a moment.');
  }

  // The reason is the owner's, whichever path below the surface takes: a pane,
  // a parked window, or an offscreen surface that becomes a pane later. It is
  // stored BEFORE the open, because every path that succeeds drives the guest
  // through `withGuest` first, and that drive's active edge is what carries the
  // reason to the pane's label. The pane shows it only while the agent drives,
  // so storing it now cannot put it on screen ahead of the agent's work.
  //
  // A refused call puts the previous reason back. The surface it would have
  // described is still the one the earlier call opened, and its label must not
  // read the words of a call that did nothing.
  const previousReason = getBrowserPaneReason(callerTaskId);
  storeBrowserPaneReason(callerTaskId, input.purpose, input.reason, callerSessionId ?? null);
  const result = await openPaneWithReasonStored(input, host, callerTaskId);
  if (!result.ok) {
    if (previousReason) setBrowserPaneReason(callerTaskId, previousReason);
    else clearBrowserPaneReason(callerTaskId);
  }
  return result;
}

/** Record the reason an open gave, or clear it when the call gave none. */
function storeBrowserPaneReason(
  ownerKey: string,
  purpose: BrowserPaneOpenPurpose,
  reason: string,
  sessionId: string | null,
): void {
  if (reason.trim()) setBrowserPaneReason(ownerKey, { purpose, reason, sessionId });
  else clearBrowserPaneReason(ownerKey);
}

/** Everything `openPaneForCallerTask` does past its gate, with the reason already stored. */
async function openPaneWithReasonStored(
  input: OpenPaneInput,
  host: BrowserPaneOpenerHost,
  callerTaskId: string,
): Promise<DriverResult<OpenPaneData>> {
  const { projectId, callerSessionId, config } = input;

  // A Design agent's page is never a pane, so it never enters the paths below.
  const designedTaskId = parseDesignAgentBrowserOwner(callerTaskId);
  if (designedTaskId !== null) return openDesignSurface(input, host, callerTaskId, designedTaskId);

  const selectorFor = (sessionId?: string): ResolveTargetSelector => ({
    sessionId,
    taskId: sessionId ? undefined : callerTaskId,
    projectId,
    callerSessionId,
    callerTaskId,
  });

  // WARM PATH FIRST: is this task's pane already up and driveable?
  //
  // This lookup has to precede the project-not-open guard below, and the
  // ordering is the whole fix. A pane whose project is BACKGROUNDED is
  // deliberately kept alive - that is what retention is for, so an agent can
  // keep driving its own pane while the user works elsewhere (see
  // `.claude/rules/retained-pane-never-remounts.md`). Guarding first refused
  // exactly that pane, and the `no-pane-open` hint sends the agent right back
  // here, so the two composed into a dead end: an agent with a live, retained,
  // driveable pane could not reach it and had to work blind.
  //
  // `closePanes` below already reasoned this through and does NOT require the
  // caller's project to be open. Opening simply never got revisited when
  // retention landed.
  //
  // Resolving the live pane first is also what makes this safe rather than just
  // a reordering: everything the warm path needs comes from the registry, so it
  // touches no project-scoped state. In particular it never reaches
  // `host.taskExists`, whose documented precondition is that the project be
  // confirmed open - `getProjectDb` CREATES a database file for an unrecognized
  // id, so calling it with an unvalidated one leaves a stray `<projectId>.db`
  // behind. A registered live pane is its own proof the task is real: the
  // renderer registered it, and main backfilled its `projectId` from the
  // session registry.
  //
  // PANES only. A task whose surface is currently OFFSCREEN is decided below,
  // where the open project and an open detail can both be read: with a detail
  // open a pane reclaims it, and without one it stays offscreen.
  const live = browserPaneRegistry
    .getByTaskId(callerTaskId, projectId)
    .filter((entry) => entry.kind === 'pane')
    .find((entry) => browserPaneRegistry.resolveLiveGuest(entry).ok);

  // Pure no-op: the pane is already up and the caller named no URL, so nothing
  // navigates. The navigation POLICY is deliberately not consulted on this
  // path - it gates navigations, and refusing here would reject a status-only
  // call because the policy tightened after the page loaded, which cannot
  // unload that page anyway. The capability gate above still applies.
  if (live && !input.url) {
    const pane = paneStatus(live.sessionId);
    if (!pane) return failure('pane-destroyed', 'The Browser pane closed while opening. Retry.');
    if (pane.url) {
      // Asking for the page is a use of it. This path never reaches `withGuest`, which marks one.
      browserPaneRegistry.touch(live.sessionId);
      showLivePaneForUser(host, projectId, callerTaskId, input.purpose);
      return { ok: true, data: { opened: false, navigated: false, url: pane.url, pane } };
    }
    // A live guest with no URL is a pane sitting on its empty state. Reporting
    // the task's SAVED url here (which is what this path used to do) would
    // claim a page is loaded when nothing is. Fall through to the cold path so
    // a URL actually gets resolved and loaded.
  }

  if (live && input.url) {
    const validatedLive = validateNavigationUrl(input.url, config);
    if (!validatedLive.ok) return { ok: false, error: validatedLive.error };
    const navigateResult = await withGuest<true>(
      { selector: selectorFor(live.sessionId), capability: input.capability, config },
      async (webContents) => {
        // Bounded for the same reason as the navigate tool: this body runs
        // inside withGuest, so an unbounded load holds the guest's drive lock.
        await navigateGuest(webContents, validatedLive.url);
        return true;
      },
    );
    if (!navigateResult.ok) return { ok: false, error: navigateResult.error };
    const pane = paneStatus(live.sessionId);
    if (!pane) return failure('pane-destroyed', 'The Browser pane closed while navigating. Retry.');
    showLivePaneForUser(host, projectId, callerTaskId, input.purpose);
    return {
      ok: true,
      data: { opened: false, navigated: true, url: validatedLive.url, pane },
      ...noteOf(navigateResult),
    };
  }

  // COLD PATH: no live pane, so a window has to be mounted. The board window
  // layer renders only the OPEN project's tasks, so a backgrounded project
  // genuinely cannot mount one.
  //
  // That used to be a flat `project-not-open` refusal, and it composed with the
  // `no-pane-open` hint into a loop an agent could not get out of. It now opens
  // the task's one surface OFFSCREEN instead: driveable, reported as
  // `offscreen: true`, visible to the user on the card globe and the Browser
  // pill, and reclaimed into a real pane the moment one can mount.
  if (host.currentProjectId !== projectId || !host.currentProjectPath) {
    return openOffscreenSurface({ ...input, callerTaskId });
  }

  // A live offscreen surface with no detail open stays where it is. Mounting a
  // pane now would reclaim it into a window nobody can see, reloading the page
  // under the agent and costing its handle and `sessionStorage` for nothing. An
  // open detail is the one reason to reclaim: the user is looking at that window.
  // A Command Terminal has no detail, and main cannot see whether its panel is
  // showing, so it always reclaims: staying offscreen would strand a panel the
  // user has open with no pane in it.
  const commandTerminal = parseCommandTerminalBrowserOwner(callerTaskId);
  if (!commandTerminal && liveOffscreenSurface(callerTaskId, projectId) && !host.detailIsOpen(projectId, callerTaskId)) {
    return openOffscreenSurface({ ...input, callerTaskId });
  }
  const projectPath = host.currentProjectPath;

  // Enforced here rather than left to the UI: `TaskDetailBody` renders the pane
  // purely on its open flag, so a pane opened while this gate is off would show
  // with no Browser pill beside it - and the pill is the user's only way to
  // close it.
  const overrides = host.browserOverrides(projectPath);
  if (overrides?.enabled === false) {
    return failure(
      'browser-pane-disabled',
      'The Browser pane is turned off for this project. Ask the user to enable it in Settings -> Browser, then retry.',
    );
  }

  // A Command Terminal's owner key names no task row, so it is checked against
  // the session registry instead: the terminal has to be running for its pane
  // to have somewhere to mount.
  if (commandTerminal) {
    if (!host.commandTerminalLive(projectId, commandTerminal.slot)) {
      return failure(
        'command-terminal-not-running',
        'Your Command Terminal is no longer running, so its Browser pane has nowhere to open.',
      );
    }
  } else if (!host.taskExists(projectId, callerTaskId)) {
    return failure('task-not-found', `Task ${callerTaskId} is not on this project's board.`);
  }

  // A pane with no URL renders the empty state and registers no guest, so it is
  // invisible to every other tool in this family. "Open" and "navigate"
  // therefore cannot be two calls.
  // The OFFSCREEN surface's live URL outranks the saved one. Reaching here with
  // one alive means this call is a RECLAIM: the pane about to mount replaces
  // it, so it must land on the page the agent left it on, not on wherever a
  // visible pane last was. See `offscreenSurfaceUrl` for why the saved value
  // cannot be trusted for an offscreen surface at all.
  const resolvedUrl =
    input.url
    ?? offscreenSurfaceUrl(callerTaskId, projectId)
    ?? browserUrlStore.get(projectPath, callerTaskId)
    ?? overrides?.defaultUrl
    ?? null;
  if (!resolvedUrl) {
    return failure(
      'no-url',
      'No URL to load: there is no saved Browser URL here and the project has no default. Pass the `url` argument (for example http://localhost:5173).',
    );
  }
  const validated = validateNavigationUrl(resolvedUrl, config);
  if (!validated.ok) return { ok: false, error: validated.error };

  // No live-pane branch here any more: both warm cases are handled above, ahead
  // of the project-not-open guard, so a retained pane in a backgrounded project
  // stays driveable. Do not reintroduce one below the guard.

  // Seed the URL BEFORE the push so the pane's own mount-time lookup
  // resolves it and the pane comes up active rather than on the empty state.
  // This is the same write the pane performs for itself on `did-navigate`, just
  // earlier.
  try {
    browserUrlStore.set(projectPath, callerTaskId, validated.url);
  } catch (error) {
    return failure(
      'url-seed-failed',
      `Could not save the pane's URL: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Marked BEFORE the push, so the guest the pane is about to mount is armed at
  // construction, ahead of its first load. A sign-in page asks for a passkey as
  // it loads, and the `withGuest` below runs only after `dom-ready`, too late to
  // keep that request away from the OS dialog. See `passkey-guard.ts`.
  markAgentControl(projectId, callerTaskId);
  // With no pane there is no surface, so the mark goes, or the person's next
  // pane here would be armed. An offscreen page still waiting to be reclaimed
  // is the agent's, and keeps it.
  const forgetIfNothingOpened = (): void => {
    if (!hasLaneForTask(callerTaskId)) forgetAgentControl(projectId, callerTaskId);
  };

  // The purpose rides the push: the renderer mounts an own-work pane held,
  // behind the terminal, and a for-user pane showing.
  if (!host.send(IPC.BROWSER_PANE_OPEN_REQUEST, projectId, callerTaskId, input.purpose)) {
    forgetIfNothingOpened();
    return failure('app-not-ready', 'The Kangentic window is not available.');
  }

  const entry = await browserPaneRegistry.waitForLivePane(
    { taskId: callerTaskId, projectId },
    BROWSER_PANE_OPEN_TIMEOUT_MS,
  );
  if (!entry) {
    // A pane registers on its page's `dom-ready`, so a guest that has not
    // registered is most likely this pane's page, still loading. With none, the
    // pane most likely never mounted. Neither is proof (`unregistered-guest.ts`),
    // so the text names what was found and calls the rest probable.
    const waited = `${BROWSER_PANE_OPEN_TIMEOUT_MS / 1000}s`;
    const stillLoading = host.hasUnregisteredGuest(projectId, callerTaskId);
    if (!stillLoading) forgetIfNothingOpened();
    const cause = stillLoading
      ? `A page was still loading when the ${waited} wait ran out, so it may be slow or not answering.`
      : `No loading page was found after ${waited}, so the Browser pane probably did not mount and the address is probably not the cause.`;
    return failure(
      'pane-open-timeout',
      `${cause} Retry, or call kangentic_browser_list_panes to see what is open.`,
    );
  }

  // Resolve through the same chokepoint every driving tool uses, so this returns
  // only once the pane is genuinely driveable.
  const readyResult = await withGuest<BrowserPaneStatus | null>(
    { selector: selectorFor(entry.sessionId), capability: input.capability, config },
    async () => paneStatus(entry.sessionId),
  );
  if (!readyResult.ok) return { ok: false, error: readyResult.error };
  if (!readyResult.data) {
    return failure('pane-destroyed', 'The Browser pane closed immediately after opening. Retry.');
  }
  return { ok: true, data: { opened: true, navigated: true, url: validated.url, pane: readyResult.data } };
}

/**
 * The page in a pane closed itself (`window.close()`): put the owner's Browser
 * away like a closed tab, wherever its pane is hosted, and forget its URL.
 * Called from the guest's own `close` in main, which is the one signal every
 * host shares, and which comes before a detached window could take its
 * renderer away.
 *
 * The URL goes because loading it again can rebuild a form the page already
 * sent. A mail compose link, for example, carries the recipient, subject and
 * body (the owner's decision, decision 49). The next open lands on the project
 * default, or the empty state.
 *
 * Then the same two steps as `closePanes`, in the same order: the push clears
 * the open flag (a task window and a Command Terminal's host unmount on it),
 * and only then is a detached window closed, which with the flag still set
 * would dock the pane back into the app instead.
 */
export function closeBrowserAfterPageClosed(projectId: string, ownerKey: string): void {
  const host = readHost();
  if (!host) return;
  host.forgetSavedUrl(projectId, ownerKey);
  host.send(IPC.BROWSER_PANE_CLOSE_REQUEST, projectId, [ownerKey]);
  if (host.hasDetachedWindow(projectId, ownerKey)) host.closeDetachedWindow(projectId, ownerKey);
}

/**
 * The guest's own `close` (`src/main/index.ts`): its page called
 * `window.close()`. The surface retires with `page-closed`, ahead of the
 * `destroyed` that may follow and ahead of the renderer's unmount, so the lane
 * hand-off never reopens that URL offscreen. Then every host closes the pane:
 * a task window, a Command Terminal's host, and a Browser pop-out, whose root
 * never reads the open flag.
 *
 * Only a `<webview>` guest reaches this. An offscreen lane's own close is heard
 * in the lane manager (`setLaneClosedItselfListener`).
 */
export function retirePageThatClosedItself(webContentsId: number): void {
  const entry = browserPaneRegistry.getByWebContentsId(webContentsId);
  console.log(`[browser-pane] page closed itself wc=${webContentsId} task=${entry?.taskId.slice(0, 8) ?? 'none'}`);
  if (!entry) return;
  clearBrowserPaneReason(entry.taskId);
  forgetAgentControl(entry.projectId, entry.taskId);
  browserPaneRegistry.unregisterByWebContentsId(webContentsId, 'page-closed');
  if (entry.projectId) closeBrowserAfterPageClosed(entry.projectId, entry.taskId);
}

/**
 * Close a page nobody can see and nothing has used for 30 minutes
 * (`idle-browser-sweep.ts`). Unlike a page that closed itself, the owner keeps
 * its address, so Browser opens the same page again. Returns whether it closed.
 *
 * It retires with `idle-closed`, ahead of the renderer's unmount, so the lane
 * hand-off never stands the page up again offscreen, and the agent's next call
 * reads why its handle is gone. The push goes to every window, and carries the
 * page's OWN project: a detached window closes only for the project it shows.
 */
export function closeIdleBrowser(entry: BrowserPaneEntry): boolean {
  // A Designer's address lives with its page's owner, never in the project's
  // saved URLs: the next pane of the task would open on the Designer's page.
  const designedTaskId = parseDesignAgentBrowserOwner(entry.taskId);
  if (designedTaskId !== null) return closeDesignBrowser(designedTaskId, 'idle-closed') > 0;

  const host = readHost();
  if (!host || !entry.projectId) return false;
  if (entry.kind === 'lane') {
    const url = offscreenSurfaceUrl(entry.taskId, entry.projectId);
    if (isWebUrl(url)) host.saveUrl(entry.projectId, entry.taskId, url);
    if (!destroyLane(entry.sessionId, 'idle-closed')) return false;
  } else {
    // With no window to unmount it, the pane stays registered as it is.
    if (!host.send(IPC.BROWSER_PANE_CLOSE_REQUEST, entry.projectId, [entry.taskId])) return false;
    browserPaneRegistry.unregister(entry.sessionId, 'idle-closed');
  }
  clearBrowserPaneReason(entry.taskId);
  forgetAgentControl(entry.projectId, entry.taskId);
  return true;
}

/**
 * Put Browser panes away, the way the user's Browser pill does. Closes the pane,
 * never the task-detail window that hosts it. A pane detached into its own OS
 * window is closed by closing that window, and a bare call also closes the
 * caller's own detached window when no pane is registered in it.
 *
 * Scope is the caller's project by default, and the response always names the
 * scope it applied plus what it left alone, so "close all browsers" can never be
 * reported as complete when it was partial. `includeOtherProjects` is the
 * explicit opt-in for a genuinely global close.
 *
 * Unlike opening, this does NOT require the caller's project to be the open one:
 * a backgrounded project's panes are deliberately kept alive (retention), and
 * those are exactly what a "close everything" request should reach.
 */
export async function closePanes(input: ClosePaneInput): Promise<DriverResult<ClosePaneData>> {
  const { projectId, callerSessionId, callerTaskId, config } = input;

  // This tool attaches no CDP, so it never reaches `withGuest`'s capability
  // gate. Check the master switch explicitly rather than inheriting it.
  if (!config.enabled) {
    return failure(
      'automation-disabled',
      'Browser automation is turned off. Enable it in Settings -> Browser automation.',
    );
  }

  const scoped = browserPaneRegistry.listForProject(projectId, callerTaskId);
  // A Design agent closes its own hidden page and nothing else, whatever it
  // asks for: the task's Browser pane is the user's and the task's agent's.
  const callerIsDesigner = callerTaskId !== undefined && isDesignAgentBrowserOwner(callerTaskId);
  const scope: ClosePaneData['scope'] = callerIsDesigner && input.all
    ? 'own-surface'
    : input.includeOtherProjects ? 'all-projects' : 'this-project';

  // `includeOtherProjects` widens the `all` sweep and permits an EXPLICITLY
  // named foreign target - exactly what its doc comment promises. It must not
  // widen the IMPLICIT default: a bare call means "close my own pane", and
  // unscoping it would let `resolveTarget`'s single-pane fallback reach into
  // another project whose pane the caller never named, which is the
  // cross-project reach this whole family refuses everywhere else.
  const hasExplicitTarget = Boolean(input.sessionId || input.taskId);
  // A full sweep is the only case that leaves nothing behind; anything else
  // must keep reporting the panes it did not touch, or a narrow close reads as
  // a comprehensive one.
  const sweptEveryProject = Boolean(input.all && input.includeOtherProjects && !callerIsDesigner);
  const otherProjectPaneCount = sweptEveryProject ? 0 : scoped.otherProjectPaneCount;

  const host = readHost();
  // The caller's own detached window, for a bare call. It can be open with no
  // pane registered in it: a detach that never mounted its pane left exactly
  // that, and this call reported the hand-off lane closed while the window
  // stayed on screen. It is still the caller's browser, so a bare call reaches
  // it whether or not anything in it registered. `all` and a named target
  // reach a detached window only through a pane registered in it.
  const isBareCall = !input.all && !hasExplicitTarget;
  const ownDetachedTaskId =
    isBareCall && callerTaskId && host?.hasDetachedWindow(projectId, callerTaskId) ? callerTaskId : null;

  let targets: BrowserPaneStatus[];
  if (input.all) {
    // `all` is every surface the caller may reach (`surface-reach.ts`): a
    // Designer's hidden page is not a browser anyone else sees, so no other
    // caller's sweep closes it under a turn in progress, and a Designer's sweep
    // is its own page.
    const pool = input.includeOtherProjects && !callerIsDesigner ? browserPaneRegistry.list() : scoped.panes;
    targets = pool.filter((pane) => callerMayReachSurface(callerTaskId, pane.taskId));
  } else {
    // Reuse the drive tools' resolution so precedence and error kinds match
    // exactly. Caller identity is what makes a bare call resolve to the agent's
    // OWN pane instead of refusing `multiple-panes` when a sibling task also has
    // one open - that is the most common call this tool will ever receive.
    const resolved = browserPaneRegistry.resolveTarget({
      sessionId: input.sessionId,
      taskId: input.taskId,
      projectId: input.includeOtherProjects && hasExplicitTarget ? null : projectId,
      callerSessionId,
      callerTaskId,
    });
    if (resolved.ok) {
      const pane = paneStatus(resolved.entry.sessionId);
      targets = pane ? [pane] : [];
    } else if (ownDetachedTaskId) {
      targets = [];
    } else {
      return failure(resolved.kind, resolved.detail);
    }
  }

  // Every task among the targets whose pane lives in a detached window, plus
  // the caller's own empty one. Closing the window is what unmounts such a
  // pane: `PopOutBrowserRoot` never reads the open flag the push clears.
  const windowTargets = new Map<string, ClosedWindowSummary>();
  const addWindowTarget = (windowProjectId: string | null, taskId: string): void => {
    if (!windowProjectId || !host?.hasDetachedWindow(windowProjectId, taskId)) return;
    windowTargets.set(`${windowProjectId}\u0000${taskId}`, { projectId: windowProjectId, taskId });
  };
  for (const pane of targets) addWindowTarget(pane.projectId, pane.taskId);
  if (ownDetachedTaskId) addWindowTarget(projectId, ownDetachedTaskId);

  if (targets.length === 0 && windowTargets.size === 0) {
    return { ok: true, data: { closed: [], closedWindows: [], skipped: [], scope, otherProjectPaneCount } };
  }

  const summarize = (pane: BrowserPaneStatus): ClosedPaneSummary => ({
    sessionId: pane.sessionId,
    kind: pane.kind,
    taskId: pane.taskId,
    projectId: pane.projectId,
    url: pane.url,
  });

  // Lanes are closed HERE, in main, not by the renderer push below.
  //
  // A lane is an offscreen window main owns outright: there is no task-detail
  // window hosting it and no `browserOpenTasks` flag to clear, so the push
  // would do nothing and the lane would be reported "still registered" - a
  // skipped close, forever. Destroying it directly is also what makes this the
  // one tool that can put an offscreen surface away.
  const laneTargets = targets.filter((pane) => pane.kind === 'lane');
  const paneTargets = targets.filter((pane) => pane.kind !== 'lane');
  const closedLanes = laneTargets.filter((lane) => {
    const designedTaskId = parseDesignAgentBrowserOwner(lane.taskId);
    if (designedTaskId === null) return destroyLane(lane.sessionId);
    // A Designer putting its own page away keeps the address, as its turn's end does.
    return closeDesignBrowser(designedTaskId) > 0;
  }).map(summarize);

  // A closed surface takes its reason with it, since the next open_pane says its own,
  // and the agent's control of it, so a page the user opens there next is theirs.
  for (const surface of [...targets, ...windowTargets.values()]) {
    clearBrowserPaneReason(surface.taskId);
    forgetAgentControl(surface.projectId, surface.taskId);
  }

  if (paneTargets.length === 0 && windowTargets.size === 0) {
    return { ok: true, data: { closed: closedLanes, closedWindows: [], skipped: [], scope, otherProjectPaneCount } };
  }

  if (!host) {
    return failure('app-not-ready', 'The Kangentic window is not available.');
  }

  // This close is the agent's own decision, so the unregister it causes must
  // not trigger the hand-off that keeps an agent's browser alive when the USER
  // closes a window. Marked before the push, since the unregister can land
  // before the push call even returns.
  browserPaneRegistry.markDeliberateClose(paneTargets.map((pane) => pane.sessionId));

  // Push the task ids: pane open state is keyed by task, not session. A
  // detached window's task is included even with no pane in it, and the push
  // goes BEFORE any window closes: closing a detached window is a dock, so with
  // the flag still set the in-app pane would mount again and this close would
  // put the browser back instead of away.
  const taskIds = [...new Set([
    ...paneTargets.map((pane) => pane.taskId),
    ...[...windowTargets.values()].map((detachedWindow) => detachedWindow.taskId),
  ])];
  if (!host.send(IPC.BROWSER_PANE_CLOSE_REQUEST, projectId, taskIds)) {
    return failure('app-not-ready', 'The Kangentic window is not available.');
  }
  const closedWindows = [...windowTargets.values()].filter((detachedWindow) =>
    host.closeDetachedWindow(detachedWindow.projectId, detachedWindow.taskId),
  );

  const stillRegistered = new Set(
    await browserPaneRegistry.waitForPanesGone(
      paneTargets.map((pane) => pane.sessionId),
      PANE_CLOSE_TIMEOUT_MS,
    ),
  );

  // Report what actually happened rather than what was attempted. Main cannot
  // tell a pane that stayed from a renderer that simply did not act, so the
  // reason states the fact without asserting a cause.
  const closed = [
    ...closedLanes,
    ...paneTargets.filter((pane) => !stillRegistered.has(pane.sessionId)).map(summarize),
  ];
  const skipped = paneTargets
    .filter((pane) => stillRegistered.has(pane.sessionId))
    .map((pane) => ({
      ...summarize(pane),
      reason: 'Still registered after the close request, so it was not closed.',
    }));

  return { ok: true, data: { closed, closedWindows, skipped, scope, otherProjectPaneCount } };
}
