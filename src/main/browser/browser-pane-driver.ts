import type { WebContents } from 'electron';
import {
  browserPaneRegistry,
  type BrowserPaneEntry,
  type ResolveTargetSelector,
} from './browser-pane-registry';
import {
  attachDebugger,
  dismissedBeforeunloadSince,
  ensureFocusEmulation,
  getDialogResponse,
  isCpuLimitedTimeout,
  isDebuggerAttached,
  isLoadingPageTimeout,
  waitForDialogInterception,
  type CaptureHoldDiagnostics,
  type CaptureDocumentCommits,
  type CapturePageFact,
} from './cdp/cdp';
import type { CaptureEmulation, CaptureRefusalDiagnostics } from './cdp/screenshot';
import type { HoldSettlement } from './cdp/guest-capture-hold';
import { KeyboardFocusNotInGuestError } from './cdp/keyboard-focus';
import { AmbiguousSelectorError, ambiguousSelectorDetail, type SelectorCandidate } from './cdp/ambiguous-selector';
import { answerOrNullBefore, PageNotAnsweringError } from './cdp/page-read';
import { beginAgentInput, endAgentInput } from './agent-input-signal';
import { runWithDriveTier } from './cdp/drive-tier-context';
import type { ResolvedBrowserAutomationConfig } from './browser-automation-config';
import { withGuestDriveLock, GuestBusyError, guestDriveDepth, GUEST_DRIVE_WAIT_TIMEOUT_MS } from './guest-drive-queue';
import { logDrive } from './drive-telemetry';
import { armAttachedGuest, isPersonsPage, letGoOfPersonsPage, markAgentControl, takeDetachNotice } from './passkey-guard';
import { isLoopbackHost } from './loopback-host';
import { createChokepointReporter } from '../analytics/handled-report';
import { trackEvent } from '../analytics/analytics';
import { popOutWindowManager } from '../pop-out/pop-out-window-manager';
import { sinceWakeBucket } from './wake-clock';
import type { CpuSpeedLimitBucket } from './cpu-speed-limit';
import { readDisplayServer } from './display-server';
import { isRuntimeDefect } from '../../shared/error-reporting/handled-error-copy';
import { browserCrashKind } from '../../shared/browser/browser-crash';
import { guestCrashReason, isGuestCrashed } from './guest-crash-state';
import { hostSchedulingGap, type HostSchedulingGap, type HostSchedulingGapMark } from '../pty/host/host-scheduling-gap';
import { appMayBeDescheduled } from '../pty/host/pty-host-report';

/**
 * The single chokepoint every `kangentic_browser_*` MCP tool routes through to
 * drive the embedded Browser pane. It (1) gates the call against the global
 * automation policy, (2) resolves the target pane to a live guest webContents,
 * (3) for a tier that takes the pane, announces the drive to the pane's renderer
 * so no agent action can take the user's keyboard focus, (4) attaches the CDP
 * debugger if it is off, then (5) runs the operation under its tier and wraps
 * the outcome in a structured `{ ok, data } | { ok: false, error }` envelope.
 *
 * Centralizing attach + gating + focus signalling + error shaping here keeps the
 * tools thin and guarantees no tool can bypass capability checks, the attach
 * lifecycle, or the focus guarantee. Step 3 is why a new CDP primitive must be
 * reachable only from inside a `withGuest` body - see
 * `.claude/rules/agent-driven-focus.md`.
 */

export type BrowserCapability = 'observe' | 'interact' | 'navigate' | 'eval';

/**
 * Whether a call at this tier takes the pane from the user while it runs.
 *
 * A tier that does raises the agent-input signal, and that one signal drives
 * three locks: the renderer's veil and pointer block, main routing the user's
 * keys to their terminal (`isAgentDriving`), and passkeys going to the virtual
 * authenticator. `observe` reads the page and does not act on it, so it takes
 * none of them: an agent that asked the user to sign in can poll
 * `kangentic_browser_wait` while the user types their password into the page.
 * Every observe call used to lock the pane, and a 250 ms wait loop held it
 * for a whole minute (decision 50 in the embedded-browser decision log).
 *
 * `eval` stays a locking tier: arbitrary JavaScript can focus, click and type.
 * That an observe body really sends no input is enforced at the CDP primitives
 * (`cdp/drive-tier-context.ts`), not assumed here.
 */
export function capabilityTakesPane(capability: BrowserCapability): boolean {
  return capability !== 'observe';
}

/**
 * The driver's two failures that should never happen, reported by name: the
 * guest's view tiled a capture (`cdp/screenshot.ts`) and a capture got no frame
 * (`cdp/cdp.ts`). Everything else a `driver-error` carries is the page, a
 * selector or the agent's own mistake, so only these and the runtime's own
 * classes (`TypeError`, `RangeError`, `ReferenceError`) report. `detail` is never
 * sent: it holds page content, selectors and URLs. A capture that got no frame, and
 * one refused as larger than its pane, also carry `captureFailureTags`.
 */
const REPORTED_DRIVER_ERROR_NAMES: ReadonlySet<string> = new Set([
  'CaptureExceedsSurface',
  'ScreenshotNotComposited',
  'CdpAttachFailedError',
  // An observe tool reached a primitive that acts on the page: always our defect.
  'ObserveTierInputError',
]);

/** A capture that got no frame, or was refused as larger than its pane: the agent's call failed, not the user's screen. */
const CAPTURE_OUTCOME_NAMES: ReadonlySet<string> = new Set(['CaptureExceedsSurface', 'ScreenshotNotComposited']);

export const browserDriverReporter = createChokepointReporter('browser_driver', {
  shouldReport: (error) => error instanceof Error
    && (REPORTED_DRIVER_ERROR_NAMES.has(error.name) || isRuntimeDefect(error)),
});

/** Where the captured surface was, for the timeout report. Every value is a fixed enum. */
type CaptureSurfaceTag = 'pane' | 'hidden' | 'parked' | 'popout' | 'lane';

function captureSurfaceTag(entry: BrowserPaneEntry): CaptureSurfaceTag {
  if (entry.kind === 'lane') return 'lane';
  // The same test `viewport-override.ts` uses to pick the pop-out's resize.
  if (entry.projectId && popOutWindowManager.has('browser', { projectId: entry.projectId, taskId: entry.taskId })) {
    return 'popout';
  }
  if (entry.visibility === 'parked') return 'parked';
  if (entry.visibility === 'hidden') return 'hidden';
  return 'pane';
}

type ScreenshotTimeoutShape = { name: 'ScreenshotNotComposited' } & CaptureHoldDiagnostics;

function isOwnKey<Key extends string>(allowed: Record<Key, unknown>, value: unknown): value is Key {
  return typeof value === 'string' && Object.hasOwn(allowed, value);
}

/** Every value a hold settlement may hold. A keyed record, so a new value fails typecheck until it is listed. */
const HOLD_SETTLEMENTS: Record<HoldSettlement, true> = { settled: true, none: true };
/** Every CPU speed limit bucket, for the same reason. */
const CPU_SPEED_LIMITS: Record<CpuSpeedLimitBucket, true> = { '100': true, '75-99': true, '50-74': true, '<50': true, unknown: true };
/** Every value a timeout's document-commit field may hold, for the same reason. */
const DOCUMENT_COMMITS: Record<CaptureDocumentCommits, true> = { none: true, restarted: true, over_cap: true };
/** Every value a timeout's two page facts may hold, for the same reason. */
const PAGE_FACTS: Record<CapturePageFact, true> = { yes: true, no: true, unknown: true };

/** Read structurally, not with `instanceof`: a test may stand in for the whole `cdp` module. */
function isScreenshotTimeout(error: unknown): error is ScreenshotTimeoutShape {
  if (!(error instanceof Error) || error.name !== 'ScreenshotNotComposited') return false;
  const fields = error as Partial<Record<keyof CaptureHoldDiagnostics, unknown>>;
  return typeof fields.hold === 'string'
    && typeof fields.hostState === 'string'
    && isOwnKey(HOLD_SETTLEMENTS, fields.hostHold)
    && isOwnKey(HOLD_SETTLEMENTS, fields.guestHold)
    && isOwnKey(CPU_SPEED_LIMITS, fields.cpuSpeedLimit)
    && isOwnKey(DOCUMENT_COMMITS, fields.documentCommits)
    && isOwnKey(PAGE_FACTS, fields.pageLoading)
    && isOwnKey(PAGE_FACTS, fields.pageAnswered);
}

/**
 * A capture the computer or the page stopped, so it is counted and never sent to
 * Sentry (decision 44 says what was measured). The agent still gets the error's own
 * answer. `cpu_limited`, a visible host or a lane, names its cause there, and
 * wins when both shapes fit. `not_scheduled` is a timeout the OS did not run
 * the work for. Either the capture was an armed hold or a lane, with the app in
 * the background and main's activity held
 * (`neededFrameWhileMacOsTreatedAppAsBackground`), or the pty host's own watchdog
 * says the OS did not run it, which is known only once the host runs again,
 * after the agent has its answer.
 *
 * `page_loading` is a page that had not finished loading
 * (`isExplainedByLoadingPage`, Sentry DESKTOP-83). `routeDriverError` checks it
 * after the other two, so a page that was loading on a machine that held the work
 * back is counted under the machine, which a retry would hit again. The agent's
 * message names the page there, the step it can take.
 */
type UnavailableCaptureShape = 'cpu_limited' | 'not_scheduled' | 'page_loading';

function unavailableCaptureShape(error: unknown, surface: CaptureSurfaceTag): UnavailableCaptureShape | null {
  if (!isScreenshotTimeout(error)) return null;
  if (isCpuLimitedTimeout(error)) return 'cpu_limited';
  if (neededFrameWhileMacOsTreatedAppAsBackground(error, surface)) return 'not_scheduled';
  return null;
}

/**
 * A timeout the loading page itself explains. An armed hold whose host side never
 * answered still reports: that side is Kangentic's own window, which no page can
 * stop from drawing. The guest side is not read. A page with no frame yet leaves it
 * at `none`, and one held on its first load can read `settled` (decision 44).
 */
function isExplainedByLoadingPage(error: ScreenshotTimeoutShape): boolean {
  return isLoadingPageTimeout(error) && !(error.hold === 'armed' && error.hostHold === 'none');
}

/**
 * A capture that needed a frame drawn while the app was in the background and
 * its main held the App Nap activity, which only macOS sets. Two shapes:
 *
 * - An armed hold, whatever either side of it read. A settled side says that
 *   renderer ran, not that the compositor drew a frame while macOS treated the
 *   app as background. One hidden Mac sent every 0.70.0 shape of Sentry
 *   DESKTOP-46: neither side settled, both, and only the host (decision 44).
 * - A lane. Its offscreen window has no host and is never minimized, so its
 *   hold is always `no_host` and the armed test above can never see it. The
 *   same reasoning holds: nothing says its compositor drew in that state. The
 *   one macOS lane event (0.71.0) came from an app in the background with the
 *   activity held. Lane rendering was measured on Windows (Electron 41 in front,
 *   45.6.1 minimized) and never on a Mac behind.
 *
 * A focused app, an app holding no activity, and a host hidden outright are
 * not counted here: only a pty host gap line counts them.
 */
function neededFrameWhileMacOsTreatedAppAsBackground(error: ScreenshotTimeoutShape, surface: CaptureSurfaceTag): boolean {
  return (error.hold === 'armed' || surface === 'lane') && appMayBeDescheduled();
}

/**
 * The shapes and surfaces already counted this run. An agent that retries a
 * capture the OS keeps throttling would otherwise send one event per retry, and
 * the count is of runs that hit a shape, not of retries.
 */
const countedUnavailableCaptures = new Set<string>();

function countUnavailableCapture(shape: UnavailableCaptureShape, surface: CaptureSurfaceTag): void {
  const key = `${shape}:${surface}`;
  if (countedUnavailableCaptures.has(key)) return;
  countedUnavailableCaptures.add(key);
  trackEvent('browser_capture_unavailable', { shape, surface });
}

/**
 * How long a capture timeout from a host hidden outright waits for the pty
 * host's watchdog before it is reported, with the app in the background and its
 * App Nap activity held. An armed hold and a lane there are counted at once
 * (`neededFrameWhileMacOsTreatedAppAsBackground`), so nothing else waits. A
 * descheduled host writes its `process not scheduled` line only once the OS
 * runs it again, which can be well after the 5 s capture bound: the Mac that
 * sent DESKTOP-46's first macOS event lost 4 to 15 s at a time. The agent's
 * answer does not wait for it.
 */
export const CAPTURE_HOST_GAP_WAIT_MS = 15_000;
const CAPTURE_HOST_GAP_POLL_MS = 1_000;

/** The pty host's gap mark a capture timeout carries, or null for a shape built elsewhere. */
function hostGapMarkOf(error: object): HostSchedulingGapMark | null {
  const mark = (error as { hostGapMark?: unknown }).hostGapMark;
  if (typeof mark !== 'object' || mark === null) return null;
  const fields = mark as Partial<Record<keyof HostSchedulingGapMark, unknown>>;
  return typeof fields.seen === 'number' && typeof fields.tail === 'object' ? (mark as HostSchedulingGapMark) : null;
}

/** `failureTags` are read when the capture failed, so a report sent after the wait still names that surface. */
function reportDriverError(
  error: unknown,
  capability: BrowserCapability,
  failureTags: Record<string, string>,
  hostGap?: HostSchedulingGap,
): void {
  const detailTags = { ...captureRefusalDetailTags(error), ...(hostGap ? { host_gap: hostGap } : {}) };
  browserDriverReporter.report(error, {
    tags: { capability, kind: 'driver-error', ...failureTags },
    // Sent, and kept out of the latch key, so it spends none of the chokepoint's keys.
    ...(Object.keys(detailTags).length > 0 ? { detailTags } : {}),
    // report-warning: the agent's tool call got the failed capture; nothing on the user's screen changed.
    level: error instanceof Error && CAPTURE_OUTCOME_NAMES.has(error.name) ? 'warning' : 'error',
  });
}

/**
 * Count or report a driver error the agent already has its answer for. A
 * capture timeout with a host gap inside its window is counted as
 * `not_scheduled`, and one of a page still loading as `page_loading`. With
 * neither, in the background with the activity held,
 * which only a host hidden outright reaches here, it waits up to
 * `CAPTURE_HOST_GAP_WAIT_MS` for the host's line before it reports. Every
 * capture timeout's report says `host_gap`.
 */
function routeDriverError(error: unknown, capability: BrowserCapability, entry: BrowserPaneEntry): void {
  const surface = captureSurfaceTag(entry);
  const unavailableShape = unavailableCaptureShape(error, surface);
  if (unavailableShape) {
    countUnavailableCapture(unavailableShape, surface);
    return;
  }
  const failureTags = captureFailureTags(error, entry);
  if (!isScreenshotTimeout(error)) {
    reportDriverError(error, capability, failureTags);
    return;
  }
  const mark = hostGapMarkOf(error);
  // Read at once, with no turn first. A host line queued behind the capture's
  // timer is the background case, and the wait below polls for it there.
  const hostGapNow: HostSchedulingGap = mark ? hostSchedulingGap.since(mark) : 'unknown';
  if (hostGapNow === 'yes') {
    countUnavailableCapture('not_scheduled', surface);
    return;
  }
  if (isExplainedByLoadingPage(error)) {
    countUnavailableCapture('page_loading', surface);
    return;
  }
  if (!mark || mark.tail === null || !appMayBeDescheduled()) {
    reportDriverError(error, capability, failureTags, hostGapNow);
    return;
  }
  const waitStartedAt = Date.now();
  const poll = (): void => {
    const timer = setTimeout(() => {
      const hostGap = hostSchedulingGap.since(mark);
      if (hostGap === 'yes') {
        countUnavailableCapture('not_scheduled', surface);
        return;
      }
      if (Date.now() - waitStartedAt >= CAPTURE_HOST_GAP_WAIT_MS) {
        reportDriverError(error, capability, failureTags, hostGap);
        return;
      }
      poll();
    }, CAPTURE_HOST_GAP_POLL_MS);
    timer.unref();
  };
  poll();
}

/** Test-only: forget which capture shapes this run has counted. */
export function resetUnavailableCaptureCountForTests(): void {
  countedUnavailableCaptures.clear();
}

/** The fields the latch key reads. The other two are sent beside it (`captureRefusalDetailTags`). */
type CaptureRefusalShape = { name: 'CaptureExceedsSurface' } & Omit<CaptureRefusalDiagnostics, 'overshoot' | 'replan'>;

const EMULATED_TAG: Record<CaptureEmulation, string> = { on: 'yes', off: 'no', unknown: 'unknown' };
/** Every value a refusal's `target` and `widgetSource` may hold. Keyed records, so a new value fails typecheck until it is listed. */
const REFUSAL_TARGETS: Record<CaptureRefusalDiagnostics['target'], true> = { viewport: true, full_page: true, element: true };
const REFUSAL_WIDGET_SOURCES: Record<CaptureRefusalDiagnostics['widgetSource'], true> = { reported: true, fallback: true };
const REFUSAL_OVERSHOOTS: Record<CaptureRefusalDiagnostics['overshoot'], true> = { '<1.1': true, '1.1-1.6': true, '1.6-3': true, '>3': true };
const REFUSAL_REPLANS: Record<CaptureRefusalDiagnostics['replan'], true> = { same: true, changed: true, none: true };

/**
 * Read structurally, for the same reason as `isScreenshotTimeout`. Each field is
 * held to its own values and not only to its type, because three of them become
 * report tags and a structural read would otherwise pass any string through.
 */
function isCaptureRefusal(error: unknown): error is CaptureRefusalShape {
  if (!(error instanceof Error) || error.name !== 'CaptureExceedsSurface') return false;
  const fields = error as Partial<Record<keyof CaptureRefusalDiagnostics, unknown>>;
  return isOwnKey(REFUSAL_TARGETS, fields.target)
    && typeof fields.clipped === 'boolean'
    && isOwnKey(EMULATED_TAG, fields.emulation)
    && isOwnKey(REFUSAL_WIDGET_SOURCES, fields.widgetSource);
}

/**
 * What a refused capture says about this one occurrence (DESKTOP-48): how far
 * past the pane the refused image was, and what planning it again did. Sent and
 * kept out of the latch key, so one shape of refusal still reports once per run.
 * Held to their own words like the fields above, and apart from them, so an
 * error without these keeps its other tags.
 */
function captureRefusalDetailTags(error: unknown): Record<string, string> {
  if (!isCaptureRefusal(error)) return {};
  const { overshoot, replan } = error as Partial<Record<keyof CaptureRefusalDiagnostics, unknown>>;
  return {
    ...(isOwnKey(REFUSAL_OVERSHOOTS, overshoot) ? { capture_overshoot: overshoot } : {}),
    ...(isOwnKey(REFUSAL_REPLANS, replan) ? { capture_replan: replan } : {}),
  };
}

/**
 * The tags a failed capture adds to its report. Fixed enums only, so nothing a page
 * or a user wrote rides along. Every other error adds none.
 *
 * A capture that timed out (DESKTOP-46) says which surface, the host window and the
 * hold as the capture found them, whether any of the hold's calls on the host and
 * on the guest had returned by the timeout, how long since the machine last woke,
 * which display server Chromium draws to (`display-server.ts`), the latest CPU
 * speed limit the OS advertised, bucketed (`cpu-speed-limit.ts`), and whether a new
 * document committed in the page while the capture waited (`document_commits`:
 * `none`, `restarted`, `over_cap`; see `MAX_CAPTURE_RESTARTS`). Two more say what
 * the page was doing (DESKTOP-8A), each `yes`, `no` or `unknown`: `page_loading`,
 * whether its main frame was still loading, and `page_answered`, whether it answered
 * the newest constant question the capture asked it. A host side at
 * `none` with `hold: armed` means its compositor stopped. On Wayland
 * `host_window: visible` also covers a minimized app, which Electron cannot see.
 *
 * A capture refused as larger than its pane (DESKTOP-48) says what its request
 * looked like: which surface, the target (`viewport`, `full_page`, `element`),
 * whether it carried a clip, whether a viewport override was active (`unknown` when
 * no CDP session was attached to say), and whether the pane's size was the
 * renderer's report or the host-window fallback. A refusal is only ever of a request
 * that carried a size or whose override could not be ruled out, so `clipped: no`
 * comes with `emulated: no` for one request only: a full page the planner could not
 * plan, which goes out with no clip and which Chromium clips to the whole page.
 * Two more go out beside these, outside the latch key (`captureRefusalDetailTags`).
 *
 * The reporter latches on its tags, so each distinct combination sends once per run
 * rather than one failure per run. That is the point: `since_wake` in the key is what
 * lets a timeout right after an unlock report after an earlier one latched. The page facts
 * are in the key for the same reason: a timeout the page caused must not latch out a later
 * one the window or the compositor caused. The hold
 * follows from the host window, so the two make 5 pairs. Only the 2 armed pairs
 * (a visible or minimized host) can carry a settled side, and each takes 4 settlement
 * pairs, so the hold tags make 11 combinations. 5 surfaces x 11 x 5 wake buckets x
 * 5 speed-limit buckets x 3 document-commit values x 3 x 3 page facts is the bound in
 * principle for a timeout, a handful in practice: a capture a commit restarted answers,
 * so `document_commits` other than `none` should be rare, and a page fact reads
 * `unknown` only for a page being torn down or replaced. On a CPU the OS keeps
 * throttling the speed limit moves often, so it is the tag most likely to spend new
 * keys. The display server is fixed for a run, so it adds no key within one.
 *
 * A refusal has 4 surfaces (a lane has no bound) and 14 request shapes x 2 size
 * sources, again a handful in practice. The 14 are 9 with a clip (3 targets x 3
 * override states) and 5 without: a viewport or a full page with the override on or
 * unknown, and the unplanned full page with it off. Every key counts toward the chokepoint's
 * 25-key cap, so a run that spends it on captures sends no later driver report with a
 * new key.
 */
function captureFailureTags(error: unknown, entry: BrowserPaneEntry): Record<string, string> {
  if (isScreenshotTimeout(error)) {
    return {
      surface: captureSurfaceTag(entry),
      host_window: error.hostState,
      hold: error.hold,
      host_hold: error.hostHold,
      guest_hold: error.guestHold,
      since_wake: sinceWakeBucket(),
      display_server: readDisplayServer(),
      cpu_speed_limit: error.cpuSpeedLimit,
      document_commits: error.documentCommits,
      page_loading: error.pageLoading,
      page_answered: error.pageAnswered,
    };
  }
  if (isCaptureRefusal(error)) {
    return {
      surface: captureSurfaceTag(entry),
      target: error.target,
      clipped: error.clipped ? 'yes' : 'no',
      emulated: EMULATED_TAG[error.emulation],
      widget_size: error.widgetSource,
    };
  }
  return {};
}

/** A fixed error for a debugger that would not attach, which `attachDebugger` reports as `false`. */
function cdpAttachFailure(): Error {
  const error = new Error('The CDP debugger would not attach to the Browser pane');
  error.name = 'CdpAttachFailedError';
  return error;
}

export interface DriverError {
  kind: string;
  detail: string;
  /** `ambiguous-selector` only: how many elements a user could act on matched. */
  total?: number;
  /** `ambiguous-selector` only: up to `AMBIGUOUS_CANDIDATE_LIMIT` of those matches, described. */
  candidates?: SelectorCandidate[];
}

/**
 * `note` is something the agent has to know that is not the call's own answer (`PERSONS_PAGE_NOTE`).
 * A caller that builds a result of its own keeps it with `noteOf` (`driver-note.ts`).
 */
export type DriverResult<T> = { ok: true; data: T; note?: string } | { ok: false; error: DriverError };

/**
 * Carried by the first call after the debugger came off a page the person has
 * (`letGoOfPersonsPage`). Each observe call on that page ends in another detach, so
 * every one after the first carries it too. Without it an agent reads an empty
 * network list as "no requests were made", or times a page it believes is still
 * throttled.
 */
export const PERSONS_PAGE_NOTE =
  'The user has this page, so Kangentic let go of it since your last call. Its console and network history starts '
  + 'again with this call, and any throttle, request delay or armed dialog answer you had set is gone. A call that '
  + 'locks the pane, such as a click or a navigation, keeps hold of the page until the user next clicks or types in it.';

const SETTINGS_HINT = 'Settings -> Browser automation';

/** The refusal for a key the pane would not have received (`keyboard-focus.ts`). */
const PANE_NOT_FOCUSED_DETAIL =
  'The Browser pane does not hold keyboard focus, so the key was not sent. It would have reached '
  + 'whatever does, such as the user\'s terminal. Pass a selector so the element that should get the '
  + 'key is clicked first, in the same call. If you already passed one, focus left the pane after the '
  + 'click. Keys sent before this point in the call were delivered, so account for them before retrying.';

/** The `page-crashed` refusal, in the words the pane's cover uses (shared/browser/browser-crash.ts). */
function pageCrashedDetail(handle: string, webContentsId: number): string {
  const why = browserCrashKind(guestCrashReason(webContentsId)) === 'out-of-memory' ? 'it ran out of memory' : 'it crashed';
  return `The page in Browser surface ${handle} stopped because ${why}. Call kangentic_browser_navigate with a URL to load it `
    + 'again. The user can also press Reload in the pane.';
}

/**
 * The answer for a surface that closed while a call waited on it, in the registry's own words: why
 * it went, and what the caller has now.
 *
 * Asked by handle, which a closed surface keeps, and never by task, which would resolve to its
 * replacement. `resolveLiveGuest` comes first to retire an entry the close has not reached yet.
 */
function closedSurfaceError(selector: ResolveTargetSelector, entry: BrowserPaneEntry): DriverError {
  browserPaneRegistry.resolveLiveGuest(entry);
  const gone = browserPaneRegistry.resolveTarget({ ...selector, taskId: undefined, sessionId: entry.sessionId });
  if (!gone.ok && gone.kind === 'surface-gone') return { kind: gone.kind, detail: gone.detail };
  return {
    kind: 'surface-gone',
    detail: `Browser surface ${entry.sessionId} closed while this call waited. Call kangentic_browser_open_pane to open your own browser again.`,
  };
}

/**
 * Start a crashed guest's page again, bounded by the navigation bound.
 *
 * `reload()` on a crashed WebContents runs the page in a new renderer process
 * (Electron documents this beside `forcefullyCrashRenderer`). The guest keeps
 * its id, so its registry handle, the pane's registration and its cookie jar
 * all stay. Resolves true on the new page's `dom-ready`, false when it never
 * comes, which the caller reports as `page-crashed`.
 *
 * The revive runs before the drive lock, so two navigates on one stopped page
 * can arrive together. They share one reload: a second `reload()` would start
 * the page again just as the first brought it back.
 */
export function reviveCrashedGuest(webContents: WebContents): Promise<boolean> {
  const webContentsId = webContents.id;
  const inFlight = revivesInFlight.get(webContentsId);
  if (inFlight) return inFlight;
  const revive = reloadCrashedGuest(webContents).finally(() => {
    revivesInFlight.delete(webContentsId);
  });
  revivesInFlight.set(webContentsId, revive);
  return revive;
}

/** One pending revive per guest, keyed by webContents id (`reviveCrashedGuest`). */
const revivesInFlight = new Map<number, Promise<boolean>>();

function reloadCrashedGuest(webContents: WebContents): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const onReady = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      webContents.removeListener('dom-ready', onReady);
      resolve(false);
    }, NAVIGATE_TIMEOUT_MS);
    timer.unref?.();
    webContents.once('dom-ready', onReady);
    try {
      webContents.reload();
    } catch {
      // report-ok: a reload refused by a guest being torn down is the same outcome as one that
      // never loads, and the caller answers both with `page-crashed`.
      clearTimeout(timer);
      webContents.removeListener('dom-ready', onReady);
      resolve(false);
    }
  });
}

/**
 * A page's `beforeunload` kept it open, so the load never ran. The dismiss is the
 * driver's own default answer, so the page is where it was and anything an agent
 * does next runs against it. Its own kind, because the fix is specific.
 */
export class NavigationRefusedByPageError extends Error {
  constructor(url: string) {
    super(
      `The page stayed open because its beforeunload dialog was dismissed, so ${url} did not load. `
      + 'Call kangentic_browser_handle_dialog with accept true, then navigate again.',
    );
    this.name = 'NavigationRefusedByPageError';
  }
}

/**
 * The automation policy check, exported so a tool whose side effects happen
 * BEFORE it can reach `withGuest` can apply the same gate up front rather than
 * duplicating the policy. `browser-pane-opener.ts` is the one such caller: it
 * opens a window and seeds a URL before any guest exists to resolve, so gating
 * only inside `withGuest` would let a disabled capability still change what is
 * on the user's screen. Keep this the single source of the tier rules.
 */
export function capabilityGate(
  capability: BrowserCapability,
  config: ResolvedBrowserAutomationConfig,
): DriverError | null {
  if (!config.enabled) {
    return {
      kind: 'automation-disabled',
      detail: `Browser automation is turned off. Enable it in ${SETTINGS_HINT}.`,
    };
  }
  if (capability === 'interact' && !config.allowInteraction) {
    return {
      kind: 'interaction-disabled',
      detail: `Interaction (click / type / keypress / drag) is turned off (observe-only mode). Enable "Allow interaction" in ${SETTINGS_HINT}.`,
    };
  }
  if (capability === 'navigate' && !config.allowNavigation) {
    return {
      kind: 'navigation-disabled',
      detail: `Navigation is turned off. Enable "Allow navigation" in ${SETTINGS_HINT}.`,
    };
  }
  if (capability === 'eval' && !config.allowEval) {
    return {
      kind: 'eval-disabled',
      detail: `Eval (arbitrary JavaScript) is turned off. Enable "Allow eval" in ${SETTINGS_HINT}.`,
    };
  }
  return null;
}

export interface WithGuestOptions {
  selector: ResolveTargetSelector;
  capability: BrowserCapability;
  config: ResolvedBrowserAutomationConfig;
  /**
   * How long the call has before it is answered `pane-busy`, its time queued for
   * the guest and its running time together. A page still not ready for the call by
   * then is answered `page-not-answering`. Defaults to
   * `GUEST_DRIVE_WAIT_TIMEOUT_MS`. `kangentic_browser_wait` passes what is left of
   * its own deadline, so a poll queued late cannot carry the call past it.
   */
  lockWaitMs?: number;
}

/**
 * Resolve, gate, attach, and run. The body receives the live guest webContents.
 * Any throw inside the body becomes an error envelope rather than rejecting, so
 * tool handlers never have to try/catch: `pane-not-focused` for a key refused
 * because the pane does not hold keyboard focus, `page-not-answering` for a
 * page too busy in its own code to be made ready or to be captured, a few more
 * kinds for outcomes an agent can act on, and `driver-error` for the rest.
 *
 * The page can close at any wait here, since the user or the task may close it at
 * any time. So it is asked again after each one, and a throw from a page that is
 * gone is `surface-gone`, never reported (Sentry DESKTOP-8J: a navigate reached
 * `loadURL` on a guest that had been live when the call began).
 *
 * Resolution is CALLER-SCOPED: `options.selector.projectId` is required, and
 * `resolveTarget` refuses any pane outside it with the `foreign-project` kind.
 * The refusal happens before the liveness check and before any CDP attach, so a
 * call from another project can neither touch a foreign guest nor evict its
 * registry entry. `projectId: null` is the deliberate unscoped path and belongs
 * only to main-process internal callers and tests.
 */
export async function withGuest<T>(
  options: WithGuestOptions,
  fn: (webContents: WebContents, entry: BrowserPaneEntry) => Promise<T>,
): Promise<DriverResult<T>> {
  const gate = capabilityGate(options.capability, options.config);
  if (gate) return { ok: false, error: gate };

  const target = browserPaneRegistry.resolveTarget(options.selector);
  if (!target.ok) {
    return { ok: false, error: { kind: target.kind, detail: target.detail } };
  }

  const live = browserPaneRegistry.resolveLiveGuest(target.entry);
  if (!live.ok) {
    return { ok: false, error: { kind: live.kind, detail: live.detail } };
  }

  const { webContents } = live;

  // Mark the surface as in use, whatever the tier. Without it `lastUsedAt`
  // would stay at the last time the user saw the page, and the idle sweep
  // (`idle-browser-sweep.ts`) would close a page an agent is working in.
  // Before the restart below, which takes seconds the sweep could run in.
  browserPaneRegistry.touch(target.entry.sessionId);

  // Zero until the call reaches the lock: a call refused before it contended with nothing.
  let queueDepthAtEntry = 0;
  let requestedAt = Date.now();
  let startedAt = requestedAt;
  const report = (outcome: string): void => {
    logDrive({
      capability: options.capability,
      callerSessionId: options.selector.callerSessionId,
      callerTaskId: options.selector.callerTaskId,
      resolvedHandle: target.entry.sessionId,
      resolvedTaskId: target.entry.taskId,
      projectId: target.entry.projectId,
      webContentsId: webContents.id,
      queueDepthAtEntry,
      waitedMs: startedAt - requestedAt,
      durationMs: Date.now() - startedAt,
      outcome,
    });
  };

  /** The answer for a page that closed since it was resolved, or null while it is open. */
  const goneAnswer = (): { ok: false; error: DriverError } | null => {
    if (!webContents.isDestroyed()) return null;
    report('surface-gone');
    return { ok: false, error: closedSurfaceError(options.selector, target.entry) };
  };

  // A page whose renderer process is gone (out of memory, or a crash) answers
  // no CDP command, so a drive used to attach and then wait out its timeout
  // (task #1226, DESKTOP-5Z). Refuse at once, before any attach, with an error
  // that says how to recover. The navigate tier is that recovery: it starts the
  // page again first, then loads the URL, so the advice in the error works.
  if (isGuestCrashed(webContents)) {
    const revived = options.capability === 'navigate' && await reviveCrashedGuest(webContents);
    const goneInRestart = goneAnswer();
    if (goneInRestart) return goneInRestart;
    if (!revived) {
      report('page-crashed');
      return { ok: false, error: { kind: 'page-crashed', detail: pageCrashedDetail(target.entry.sessionId, webContents.id) } };
    }
  }

  const takesPane = capabilityTakesPane(options.capability);

  // This call's own bound, on both waits it can spend it in: the queue and the prepare below.
  const lockWaitMs = options.lockWaitMs ?? GUEST_DRIVE_WAIT_TIMEOUT_MS;
  // The caller has its answer already, though the call it made may still be running.
  let answeredBusy = false;
  // The call holds the guest and its page has not finished answering the prepare.
  let preparing = false;

  /** The answer for a page too busy in its own code to be made ready. The tool body never ran. */
  const pageNotReadyAnswer = (): { ok: false; error: DriverError } => ({
    ok: false,
    error: {
      kind: 'page-not-answering',
      detail: `The page did not answer within ${Math.max(1, Math.round(lockWaitMs / 1000))}s, so its own code is probably still running. `
        + 'Nothing was sent to it. Use kangentic_browser_wait for an element the finished page shows, then make this call again.',
    },
  });

  /**
   * Attach and arm the guest for this call. Returns the answer that ends the call, or null.
   *
   * Runs only while the call holds the guest. The call ahead of it may have detached the
   * debugger at its end, and the person's press may have ended the agent's control while
   * this one queued, so anything done before the lock could be undone before the body runs.
   */
  const prepareGuest = async (): Promise<{ ok: false; error: DriverError } | null> => {
    if (!isDebuggerAttached(webContents)) {
      // The pane exposes no DevTools, so a re-attach can never steal a
      // connection from the user; attaching is always safe here.
      if (!attachDebugger(webContents)) {
        browserDriverReporter.report(cdpAttachFailure(), { tags: { capability: options.capability, kind: 'cdp-attach-failed' } });
        return {
          ok: false,
          error: {
            kind: 'cdp-attach-failed',
            detail: 'Could not attach the Chrome DevTools Protocol debugger to the Browser pane.',
          },
        };
      }
    }

    // Do not let a drive outrun dialog interception.
    //
    // `attachDebugger` is synchronous and its domain enables are fire-and-forget,
    // so before this await the FIRST drive against a guest ran while
    // `Page.enable` was still in flight. A click that opened a `confirm()` in
    // that window raced ahead of the interceptor: Chromium showed its own native
    // modal, the renderer blocked, every later command queued behind it, and
    // there was no agent-side way out. Found by a live agent whose first act on a
    // fresh pane was a click; a sweep that calls anything else first never
    // reproduces it. Resolved already for every call after the attach, so this
    // costs one settled-promise await on the hot path.
    //
    // Bounded, because a page busy in its own code answers `Page.enable` only when
    // that code ends. Measured on Electron 45: 1.6 ms on an idle page, 2.9 s on one
    // blocked for 3 s. The call ends there, so the body never runs unintercepted
    // and the next call in the queue gets its turn.
    const intercepting = waitForDialogInterception(webContents).then(() => true);
    const ready = await answerOrNullBefore(requestedAt + lockWaitMs, intercepting);
    const goneBeforeDrive = goneAnswer();
    if (goneBeforeDrive) return goneBeforeDrive;
    if (!ready) {
      if (!answeredBusy) report('page-not-answering');
      return pageNotReadyAnswer();
    }

    // Tell the guest it BEHAVES as focused, so a page that hides UI or pauses on
    // blur works normally under automation and keeps its own focused element after
    // the renderer hands the user's focus back. It does NOT affect input routing -
    // see the measurement in `ensureFocusEmulation`. Armed on every call, not just
    // the attaching one: idempotent per CDP session, so this is one no-op call on
    // the hot path. See `.claude/rules/agent-driven-focus.md`.
    //
    // Not on a page the person has. An observe call attaches and detaches there
    // each time, and each round sent the page a `focus` and a `blur` nobody made:
    // measured on Electron 45, 20 polls gave it 21 and 20 of them.
    if (takesPane || !isPersonsPage(webContents)) ensureFocusEmulation(webContents);

    // Passkeys go to a virtual authenticator while the agent controls the guest.
    // Marked on every call that takes the pane, so a guest the person took back is
    // covered again from the agent's next drive, and awaited so a `navigate` never
    // loads unarmed. It resolves at once after the first call. An observe call
    // leaves the pane to the user, so it neither marks nor arms: the user signing
    // in while the agent waits must reach their own passkeys. See `passkey-guard.ts`.
    if (takesPane) {
      markAgentControl(target.entry.projectId, target.entry.taskId);
      await armAttachedGuest(webContents, 'drive');
    }
    return null;
  };

  // Serialize from here down, so only ONE drive touches this guest at a time.
  // Taken AFTER the gate and target resolution, so a call either of them refuses
  // never queues for a pane it never touches. Refusal rather than an unbounded
  // wait: see GUEST_DRIVE_WAIT_TIMEOUT_MS.
  //
  // Inside the lock, `beginAgentInput` announces the drive so the pane can put
  // the user's keyboard focus back if Chromium moved it (see
  // `.claude/rules/agent-driven-focus.md`). Only for a tier that takes the pane:
  // an `observe` call announces nothing, so the pane stays the user's. It used
  // to fire for every tier on the argument that a tier list would go stale once
  // a new primitive landed. The body now runs under its tier
  // (`runWithDriveTier`), and every primitive that acts on the page refuses to
  // run under `observe`, so a stale list fails loudly instead of locking out a
  // user mid sign-in.
  //
  // The announcement is INSIDE the lock, not around it: a call that is still
  // queued has not begun driving, so announcing it would light the pane up and
  // hand the user's focus around for a drive that has not started. The 400ms
  // burst-quiet window in `agent-input-signal.ts` means a queued call arriving
  // shortly after its predecessor still continues the same burst rather than
  // flapping the guard open and shut between them.
  //
  // The guest is attached and armed after the announcement, which is what makes a
  // press during that prepare count as one during a drive (`releaseAgentControl`).
  //
  // Sampled BEFORE acquiring, so it reflects what this call actually contended
  // with rather than what is left once it holds the guest.
  queueDepthAtEntry = guestDriveDepth(webContents.id) + 1;
  requestedAt = Date.now();
  startedAt = requestedAt;

  try {
    return await withGuestDriveLock(webContents.id, async () => {
      startedAt = Date.now();
      // The queue was a wait, and it can be a long one.
      const goneInQueue = goneAnswer();
      if (goneInQueue) return goneInQueue;
      // Nothing goes to the page until the pane has taken a new drive's opening edge,
      // see `beginAgentInput`. The promise never rejects.
      const paneArmed = takesPane ? beginAgentInput(webContents) : undefined;
      if (paneArmed) await paneArmed;
      try {
        // Inside the `try`, so its `finally` ends the drive just announced.
        const goneWhileArming = goneAnswer();
        if (goneWhileArming) return goneWhileArming;
        preparing = true;
        const notPrepared = await prepareGuest();
        preparing = false;
        if (notPrepared) return notPrepared;
        const goneInPrepare = goneAnswer();
        if (goneInPrepare) return goneInPrepare;
        // The caller was told nothing reached the page, so nothing may from here on.
        if (answeredBusy) return pageNotReadyAnswer();
        // NOT DONE HERE: taking the guest's keyboard focus.
        //
        // Chromium delivers a dispatched keystroke to whichever widget genuinely
        // holds focus, and a `<webview>` guest is out-of-process, so acquiring its
        // focus is asynchronous and never atomic. An attempt to hold that focus
        // ACROSS tool calls was built and measured against a live guest: it put the
        // agent's own text into the user's terminal, at 28, then 95, then 207
        // characters as each mitigation was added. Every version of it is a race
        // with the user, who can take focus back mid-dispatch.
        //
        // What works, and has in every measurement, is a click and its keystrokes
        // inside ONE call: the click focuses the guest as a direct side effect of
        // the same input pipeline, and the characters follow with nothing held
        // across a boundary. So the selector forms are the supported path. A key
        // sent while the pane does NOT hold focus is refused rather than papered
        // over with focus management: `dispatchKeyEvent` checks where it would
        // land and throws `KeyboardFocusNotInGuestError`, mapped below to
        // `pane-not-focused`. See `docs/architecture/embedded-browser/decision-log.md` decision 18.
        // The resolved entry is handed over alongside the guest because
        // `WebContents` alone cannot tell a lane from a pane, nor a docked pane
        // from a popped-out one, and `set_viewport` picks a different mechanism
        // for each. Deriving it from `hostWebContents` would work today and
        // couple a product decision to a Chromium implementation detail; the
        // registry already knows, so it says. Existing one-argument callbacks
        // are assignable, so this costs no call site.
        const data = await runWithDriveTier(options.capability, () => fn(webContents, target.entry));
        report('ok');
        // Taken by a call that succeeds and whose caller is still waiting for the
        // answer, so any other leaves it for the next.
        const tellOfDetach = !answeredBusy && takeDetachNotice(webContents);
        return { ok: true, data, ...(tellOfDetach ? { note: PERSONS_PAGE_NOTE } : {}) } as DriverResult<T>;
      } catch (error) {
        // report-ok: the kinds below are expected outcomes, and routeDriverError reports or counts every driver-error.
        // First, because every method of a closed page throws a TypeError that says nothing else.
        const goneInBody = goneAnswer();
        if (goneInBody) return goneInBody;
        // Its own kind rather than a `driver-error`: the page did nothing wrong,
        // and the agent has a specific fix (pass a selector).
        if (error instanceof KeyboardFocusNotInGuestError) {
          report('pane-not-focused');
          return {
            ok: false,
            error: { kind: 'pane-not-focused', detail: PANE_NOT_FOCUSED_DETAIL },
          } as DriverResult<T>;
        }
        // Also not a defect: the selector named several elements a user could
        // act on, so the tool refused to pick one (GitHub #820). The
        // candidates ride along so the agent can choose without a second call.
        if (error instanceof AmbiguousSelectorError) {
          report('ambiguous-selector');
          return {
            ok: false,
            error: {
              kind: 'ambiguous-selector',
              detail: ambiguousSelectorDetail(error),
              total: error.total,
              candidates: error.candidates,
            },
          } as DriverResult<T>;
        }
        if (error instanceof NavigationRefusedByPageError) {
          report('navigation-refused-by-page');
          return {
            ok: false,
            error: { kind: 'navigation-refused-by-page', detail: error.message },
          } as DriverResult<T>;
        }
        // The page is busy in its own code, so nothing here failed, and the
        // agent's next step is to wait for the page.
        if (error instanceof PageNotAnsweringError) {
          report('page-not-answering');
          return {
            ok: false,
            error: { kind: 'page-not-answering', detail: error.message },
          } as DriverResult<T>;
        }
        report('driver-error');
        routeDriverError(error, options.capability, target.entry);
        return {
          ok: false,
          error: {
            kind: 'driver-error',
            detail: error instanceof Error ? error.message : String(error),
          },
        } as DriverResult<T>;
      } finally {
        // `finally`, so a throwing tool still ends the guard. A guard that never ends
        // would keep restoring focus out of the pane for the rest of the session.
        if (takesPane) endAgentInput(webContents);
      }
    }, lockWaitMs, () => {
      // An observe call attaches to a page the agent does not control. Once no
      // call is left for it, that page goes back to having no debugger.
      letGoOfPersonsPage(webContents);
    });
  } catch (error) {
    answeredBusy = true;
    // Only the lock's own failure lands here - the body above never rethrows.
    // `pane-busy` is its own kind rather than a `driver-error` so the agent can
    // tell "this call ran out of time" from "the page misbehaved", which are
    // different problems with different fixes. A closed page is neither.
    //
    // Never started, so waitedMs is the full time spent queueing - which is
    // exactly what a reader wants to see on a busy refusal. A body that did
    // start keeps its own start, so its running time is logged as that. Set
    // before the first record below, a closed page's included.
    if (error instanceof GuestBusyError && !error.bodyStarted) startedAt = Date.now();
    const goneAtBound = goneAnswer();
    if (goneAtBound) return goneAtBound;
    if (error instanceof GuestBusyError) {
      // The prepare shares this bound, and either timer may fire first.
      if (preparing) {
        report('page-not-answering');
        return pageNotReadyAnswer();
      }
      report('pane-busy');
      return { ok: false, error: { kind: 'pane-busy', detail: error.message } };
    }
    report('driver-error');
    browserDriverReporter.report(error, { tags: { capability: options.capability, kind: 'acquire-error' } });
    return {
      ok: false,
      error: {
        kind: 'driver-error',
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * How long a navigation may hold the guest.
 *
 * `webContents.loadURL` resolves on load and rejects on failure, but a dev
 * server that accepts the connection and then never responds leaves it pending
 * indefinitely - which was survivable while drives interleaved, and is not once
 * they are serialized: one hung navigation would hold the guest's queue against
 * every later caller. The bound converts that into a normal tool error.
 */
export const NAVIGATE_TIMEOUT_MS = 20_000;

/**
 * Load a URL into a guest, bounded.
 *
 * Shared by `kangentic_browser_navigate` and the opener's navigate-a-live-pane
 * path so both carry the same bound - the opener runs inside its own
 * `withGuest`, so an unbounded load there holds the guest exactly as long.
 *
 * Like the screenshot bound, the race ABANDONS rather than cancels: Electron
 * exposes no way to cancel an in-flight `loadURL`, so the page may still land
 * afterwards. The caller gets a clean error and the guest's queue is released,
 * which is the property that matters here.
 *
 * Electron answers a `beforeunload` itself as well as through CDP (see the
 * dialog rule in `.claude/rules/browser-automation-driver.md`). Measured on a
 * live guest: with the default dismiss `loadURL` rejects with a bare
 * `ERR_FAILED (-2)` and the page stays. With accept armed through CDP alone the
 * page DOES leave, and `loadURL` still rejects with `ERR_ABORTED (-3)`, so the
 * agent is told a navigation that worked has failed. `will-prevent-unload` is
 * how Electron takes the same answer, so an armed accept is given to it too.
 * Read before the load: the dialog's answer consumes a one-shot arm.
 */
export async function navigateGuest(webContents: WebContents, url: string): Promise<void> {
  const startedAt = Date.now();
  const allowUnload = (event: Electron.Event): void => event.preventDefault();
  if (getDialogResponse(webContents)?.accept === true) webContents.once('will-prevent-unload', allowUnload);
  let timer: NodeJS.Timeout | undefined;
  const bounded = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Navigation to ${url} did not complete within ${NAVIGATE_TIMEOUT_MS / 1000}s. The dev server may be starting, unreachable, or hung.`)),
      NAVIGATE_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    await Promise.race([webContents.loadURL(url), bounded]);
  } catch (error) {
    if (dismissedBeforeunloadSince(webContents, startedAt)) throw new NavigationRefusedByPageError(url);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    webContents.removeListener('will-prevent-unload', allowUnload);
  }
}

/**
 * Validate a navigation target against the http(s)-only rule and the optional
 * localhost-restriction policy. Returns the normalized URL or a structured
 * error the navigate tool surfaces verbatim.
 */
export function validateNavigationUrl(
  rawUrl: string,
  config: ResolvedBrowserAutomationConfig,
): { ok: true; url: string } | { ok: false; error: DriverError } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: { kind: 'invalid-url', detail: `Not a valid URL: ${rawUrl}.` } };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: { kind: 'invalid-url', detail: `Only http(s) URLs are allowed (got ${parsed.protocol}).` },
    };
  }
  if (config.restrictNavigationToLocalhost && !isLoopbackOrPrivateHost(parsed.hostname)) {
    return {
      ok: false,
      error: {
        kind: 'navigation-host-blocked',
        detail: `Navigation is restricted to localhost / private hosts; "${parsed.hostname}" is blocked. Turn off "Restrict navigation to localhost" in ${SETTINGS_HINT} to allow public origins.`,
      },
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * True for loopback, RFC-1918 / link-local private ranges, `0.0.0.0`, `.local`
 * mDNS names, and single-label intranet hostnames (no dot). Everything with a
 * public-looking FQDN is treated as non-private. Loopback itself is
 * `isLoopbackHost`, so this widens that one definition rather than repeating it.
 */
function isLoopbackOrPrivateHost(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '0.0.0.0') return true;
  if (host.endsWith('.local')) return true;
  // IPv4 private / link-local ranges (127/8 is loopback, matched above).
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    if (first === 10) return true;
    if (first === 192 && second === 168) return true;
    if (first === 172 && second >= 16 && second <= 31) return true;
    if (first === 169 && second === 254) return true;
    return false;
  }
  // IPv6 unique-local (fc00::/7) covers fc.. and fd.. prefixes.
  if (host.startsWith('fc') || host.startsWith('fd')) return true;
  // Any other colon-bearing host is a public IPv6 address (loopback ::1 and
  // unique-local fc../fd.. are already matched above). Reject before the
  // single-label check below, which would otherwise treat a dotless IPv6
  // literal as a private intranet name and wrongly allow it.
  if (host.includes(':')) return false;
  // Single-label hostname (no dot) - an intranet / dev box name.
  if (!host.includes('.')) return true;
  return false;
}
