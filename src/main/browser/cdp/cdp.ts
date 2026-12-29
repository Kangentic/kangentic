import type { WebContents } from 'electron';
import type { QueryAllResult } from './types';
import { keyboardFocusIsInHost, KeyboardFocusNotInGuestError } from './keyboard-focus';
import { MODIFIER_FLAGS, chordKeyIdentity, parseKeyCombo } from './key-combo';
import { holdGuestRendering, type CaptureHoldOutcome, type CaptureHostState, type HoldSettlement } from './guest-capture-hold';
import { cpuSpeedLimitBucket, type CpuSpeedLimitBucket } from '../cpu-speed-limit';
import { AMBIGUOUS_CANDIDATE_LIMIT, AmbiguousSelectorError, parseSelectorCandidates } from './ambiguous-selector';
import { assertMayActOnPage } from './drive-tier-context';
import { WAIT_THEN_RETRY } from './page-read';
import { hostSchedulingGap, type HostSchedulingGapMark } from '../../pty/host/host-scheduling-gap';

/**
 * Wraps `webContents.debugger.attach('1.3')` and exposes typed helpers
 * for the Chrome DevTools Protocol calls. Content-agnostic: it drives any
 * `WebContents` the caller hands it. Two consumers share it - the shipped
 * browser-pane driver (an embedded `<webview>` guest) and the dev-only
 * inspection bridge (the app's own main window). All CDP `sendCommand`
 * calls in the codebase route through this single module.
 *
 * Single attach per webContents. Subsequent `attach()` calls are no-ops.
 * `detach()` is wired into each consumer's synchronous shutdown path so
 * the debugger is released cleanly on app quit.
 *
 * Console.messageAdded events feed an internal ring buffer so the
 * `/console` endpoint can return the last N messages without keeping
 * a live websocket open. Buffer size is fixed at 500 entries.
 */

const CDP_VERSION = '1.3';
const CONSOLE_RING_SIZE = 500;
/** Smaller than the console ring: a page makes far fewer dialogs than logs,
 *  and a dialog is only interesting for the call or two after it fired. */
const DIALOG_RING_SIZE = 20;
/** Network is chattier than console on a dev server (every chunk, font and
 *  source map), but the interesting entries are the recent ones. */
const NETWORK_RING_SIZE = 300;

interface AttachedState {
  webContents: WebContents;
  consoleRing: ConsoleEntry[];
  /** Dialogs this session intercepted, newest last. See `dialogResponse`. */
  dialogRing: DialogEntry[];
  /**
   * How the NEXT `javascriptDialogOpening` is answered.
   *
   * There is always an answer, and that is the point. Enabling the `Page`
   * domain moves dialogs off Chromium's native UI and onto the debugger, so
   * once we listen we OWN every dialog: failing to respond leaves the page
   * blocked forever with nothing on screen to dismiss. Dismiss is the default
   * because it is the safe direction for all four types - cancel a `confirm`,
   * decline a `prompt`, and stay on the page for a `beforeunload`.
   *
   * Pre-ARMED rather than answered reactively, which is forced rather than
   * chosen: a pending dialog blocks the renderer, so the tool call that would
   * answer it could never run. The agent arms the response, then takes the
   * action that triggers it.
   */
  dialogResponse: DialogResponse;
  networkRing: NetworkEntry[];
  /**
   * In-flight requests by CDP requestId, promoted into `networkRing` when the
   * response or failure lands.
   *
   * The start timestamp is held BESIDE the entry rather than on it, so nothing
   * internal can reach the agent-facing payload: `getNetworkEntries` returns
   * pending entries too, and a `startedAt` stashed on the entry itself shipped
   * an undocumented field in the tool response. CDP timestamps are a monotonic
   * clock with an arbitrary origin, so only the DIFFERENCE between two of them
   * means anything, which is why the raw value is never reported.
   */
  networkPending: Map<string, { entry: NetworkEntry; startedAt: number | null }>;
  /**
   * Settles once `Page.enable` has been acknowledged, which is when dialog
   * interception actually starts working.
   *
   * Load-bearing, and it took a live agent to find it. The domain enables are
   * fire-and-forget and `attachDebugger` is synchronous, so `withGuest` used to
   * attach and run the tool body in the same tick. On the FIRST drive against
   * a guest that left `Page.enable` in flight - and if that first drive was a
   * click that opened a `confirm()`, the dialog raced ahead of the interceptor,
   * Chromium showed its own native modal, and the pane wedged with no agent
   * path to recovery. Every later drive was fine, which is exactly what made it
   * look like it worked: a sweep that calls a dozen tools before clicking never
   * reproduces it.
   *
   * Never rejects: a guest that refuses the command still resolves, because a
   * failed enable is not a reason to fail every drive. It only means dialogs
   * fall back to Chromium's own UI, which is where they were before.
   */
  interceptionReady: Promise<void>;
  /** Electron passes the CDP session an event came from as `sessionId`: empty
   *  for this page's own session, and a child's id for a frame the throttle
   *  attached to. Only the request-hold and frame branches read it. */
  messageListener: (event: Electron.Event, method: string, params: unknown, sessionId?: string) => void;
  detachListener: (event: Electron.Event, reason: string) => void;
  /** `Emulation.setFocusEmulationEnabled` has been sent for THIS CDP session.
   *  Lives on the attached state, not in a module Set, so it resets with the
   *  session for free: the detach listener drops this whole entry. */
  focusEmulated: boolean;
  /** The device-metrics override currently applied to THIS CDP session, or
   *  null. Not a boolean like `focusEmulated` above, because metrics are
   *  re-settable: holding the values makes a re-set idempotent, lets
   *  `clearDeviceMetrics` no-op when nothing is set, and lets a caller read
   *  back what it asked for. Rides the same WeakMap entry, so a detach
   *  re-arms it for free. */
  deviceMetrics: DeviceMetrics | null;
  /** The install of this session's virtual WebAuthn authenticator, or null
   *  when none is in place. A promise rather than a boolean so concurrent
   *  callers await ONE install. Rides the WeakMap entry like `focusEmulated`,
   *  and Chromium drops the virtual environment itself when the session ends,
   *  so a detach re-arms both sides for free. See `ensureVirtualAuthenticator`. */
  virtualAuthenticator: Promise<boolean> | null;
  /** True once `virtualAuthenticator` has settled as installed, so a release
   *  can disable in the same tick as the person's press. */
  virtualAuthenticatorReady: boolean;
  /** The network throttle applied to THIS CDP session, or null. Chromium
   *  drops the emulation when the session ends, and so does this entry, so
   *  the two never disagree. See `setNetworkConditions`. */
  networkConditions: NetworkConditions | null;
  /** The CPU slowdown applied to this session, 1 when none. */
  cpuThrottlingRate: number;
  /** Which requests are held, and for how long. Empty when none. */
  requestHoldRules: RequestHoldRule[];
  /** Requests paused right now, keyed by the session they were paused on and
   *  their CDP requestId, with the timer that sends each on. Every entry is
   *  continued: by its timer, by a lift, or by its session ending. See
   *  `Fetch.requestPaused` in the listener. */
  pendingHolds: Map<string, PendingHold>;
  /** Requests held since the current rules were first set. */
  heldTotal: number;
  /**
   * The child CDP sessions of this page's frames, attached while a throttle
   * is in force. A cross-site iframe runs in its own renderer and is its own
   * CDP target, so a throttle sent to the page alone never reaches it: the web
   * demo kangentic.com embeds from another origin was exactly that case
   * (#192). While anything is throttled, `Target.setAutoAttach` attaches every
   * frame, each one gets the same throttles, and the set is detached once
   * nothing is in force. See `syncFrameSessions`.
   *
   * Keyed by the frame's session, valued by the session it attached through:
   * empty for the page, or the parent frame's for a frame inside a frame.
   * Chromium sends no detach of its own for a frame whose parent went away,
   * so a detach drops the frame and everything that attached through it.
   * Measured on the #192 page: without that, the count grew by 4 a reload.
   */
  frameSessions: Map<string, string>;
  /** `Target.setAutoAttach` is on for this page. */
  frameAutoAttach: boolean;
}

interface PendingHold {
  timer: ReturnType<typeof setTimeout>;
  /** The session the request was paused on, empty for the page's own. */
  sessionId: string;
  requestId: string;
}

/**
 * A network profile, in the units CDP takes. A throughput of -1 is no limit.
 */
export interface NetworkConditions {
  offline: boolean;
  latencyMs: number;
  downloadBytesPerSecond: number;
  uploadBytesPerSecond: number;
}

/** Hold each request whose URL contains `urlContains` for `delayMs`. */
export interface RequestHoldRule {
  urlContains: string;
  delayMs: number;
}

export interface ThrottleState {
  network: NetworkConditions | null;
  cpuThrottlingRate: number;
  requestHoldRules: RequestHoldRule[];
  heldNow: number;
  heldTotal: number;
  /** How many of the page's frames the throttle reaches as child sessions. */
  frameCount: number;
}

export interface DeviceMetrics {
  width: number;
  height: number;
  /** 0 means "keep the system default", which is what a Retina user's pane
   *  should stay at unless the caller explicitly asks otherwise. */
  deviceScaleFactor: number;
}

export interface ConsoleEntry {
  ts: string;
  level: 'log' | 'warn' | 'error' | 'info' | 'debug' | 'verbose';
  text: string;
  url: string | null;
  lineNumber: number | null;
}

/** A JavaScript dialog the page raised, and what we answered it with. */
export interface DialogEntry {
  ts: string;
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  /** The `prompt()` default, when the page supplied one. */
  defaultPrompt: string | null;
  url: string | null;
  /** True when we accepted (OK), false when we dismissed (Cancel). */
  accepted: boolean;
  /** Text sent for a `prompt()`, or null. */
  promptText: string | null;
}

export interface DialogResponse {
  accept: boolean;
  promptText?: string;
  /** True for a one-shot arm, consumed by the next dialog. A persistent arm
   *  survives until the session detaches or it is armed again. */
  once: boolean;
}

/** The safe default: cancel a confirm, decline a prompt, stay on the page. */
const DEFAULT_DIALOG_RESPONSE: DialogResponse = { accept: false, once: false };

export interface NetworkEntry {
  ts: string;
  method: string;
  url: string;
  /** The CDP resource type (Document, XHR, Fetch, Script, ...), when known. */
  resourceType: string | null;
  /** Null while the request is still in flight or if it failed before a
   *  response. */
  status: number | null;
  /** Set when the request failed rather than returning a status. */
  errorText: string | null;
  /** Milliseconds from request to response or failure; null while pending. */
  durationMs: number | null;
}

const attached = new WeakMap<WebContents, AttachedState>();

export function attachDebugger(webContents: WebContents): boolean {
  if (attached.has(webContents)) return true;
  try {
    webContents.debugger.attach(CDP_VERSION);
  } catch {
    return false;
  }
  const state: AttachedState = {
    webContents,
    focusEmulated: false,
    deviceMetrics: null,
    virtualAuthenticator: null,
    virtualAuthenticatorReady: false,
    networkConditions: null,
    cpuThrottlingRate: 1,
    requestHoldRules: [],
    pendingHolds: new Map(),
    heldTotal: 0,
    frameSessions: new Map(),
    frameAutoAttach: false,
    consoleRing: [],
    dialogRing: [],
    dialogResponse: { ...DEFAULT_DIALOG_RESPONSE },
    networkRing: [],
    networkPending: new Map(),
    // Replaced below with the real `Page.enable` promise. Seeded resolved so
    // the field is never undefined for a reader that races construction.
    interceptionReady: Promise.resolve(),
    messageListener: (_event, method, params, sessionId) => {
      if (method === 'Console.messageAdded') {
        const message = (params as { message: ConsoleMessage }).message;
        state.consoleRing.push({
          ts: new Date().toISOString(),
          level: normalizeLevel(message.level),
          text: message.text ?? '',
          url: message.url ?? null,
          lineNumber: typeof message.line === 'number' ? message.line : null,
        });
        while (state.consoleRing.length > CONSOLE_RING_SIZE) {
          state.consoleRing.shift();
        }
        return;
      }
      // ANSWER EVERY DIALOG. With `Page` enabled, Chromium routes dialogs here
      // instead of showing its own, so a dialog we do not answer blocks the
      // renderer with nothing on screen for the user to dismiss - every later
      // CDP command then queues behind it until the drive lock times out, and
      // the pane is wedged for good. This handler is the whole reason enabling
      // `Page` is safe.
      if (method === 'Page.javascriptDialogOpening') {
        const opening = params as {
          type?: string;
          message?: string;
          defaultPrompt?: string;
          url?: string;
        };
        const response = state.dialogResponse;
        if (response.once) state.dialogResponse = { ...DEFAULT_DIALOG_RESPONSE };
        const promptText = response.accept ? response.promptText ?? '' : undefined;
        state.dialogRing.push({
          ts: new Date().toISOString(),
          type: normalizeDialogType(opening.type),
          message: opening.message ?? '',
          defaultPrompt: opening.defaultPrompt ?? null,
          url: opening.url ?? null,
          accepted: response.accept,
          promptText: promptText ?? null,
        });
        while (state.dialogRing.length > DIALOG_RING_SIZE) state.dialogRing.shift();
        void webContents.debugger
          .sendCommand('Page.handleJavaScriptDialog', {
            accept: response.accept,
            ...(promptText === undefined ? {} : { promptText }),
          })
          .catch(() => {
            // Nothing left to try. The dialog stays up and the pane is wedged,
            // which is why this is logged rather than swallowed silently.
            console.warn('[browser-cdp] could not answer a JavaScript dialog; the pane may be blocked');
          });
        return;
      }
      if (method === 'Network.requestWillBeSent') {
        const sent = params as {
          requestId?: string;
          request?: { url?: string; method?: string };
          type?: string;
          timestamp?: number;
        };
        if (!sent.requestId) return;
        state.networkPending.set(sent.requestId, {
          entry: {
            ts: new Date().toISOString(),
            method: sent.request?.method ?? 'GET',
            url: sent.request?.url ?? '',
            resourceType: sent.type ?? null,
            status: null,
            errorText: null,
            durationMs: null,
          },
          startedAt: typeof sent.timestamp === 'number' ? sent.timestamp : null,
        });
        // BOUND the pending map. The ring is capped, but a request that never
        // settles is never deleted from here - an aborted fetch, a long poll,
        // or anything still in flight when the page navigates away. Over a
        // long session against a dev server that is a slow leak, so the oldest
        // unsettled request is dropped once there are more of them than the
        // ring itself would hold. Insertion order makes the first key the
        // oldest.
        while (state.networkPending.size > NETWORK_RING_SIZE) {
          const oldest = state.networkPending.keys().next();
          if (oldest.done) break;
          state.networkPending.delete(oldest.value);
        }
        return;
      }
      if (method === 'Network.responseReceived' || method === 'Network.loadingFailed') {
        const settled = params as {
          requestId?: string;
          response?: { status?: number };
          errorText?: string;
          timestamp?: number;
        };
        if (!settled.requestId) return;
        const pending = state.networkPending.get(settled.requestId);
        if (!pending) return;
        state.networkPending.delete(settled.requestId);
        const entry = pending.entry;
        entry.status = settled.response?.status ?? null;
        entry.errorText = settled.errorText ?? null;
        if (pending.startedAt !== null && typeof settled.timestamp === 'number') {
          entry.durationMs = Math.round((settled.timestamp - pending.startedAt) * 1000);
        }
        state.networkRing.push(entry);
        while (state.networkRing.length > NETWORK_RING_SIZE) state.networkRing.shift();
        return;
      }
      // CONTINUE EVERY PAUSED REQUEST. With `Fetch` enabled, Chromium holds each
      // matching request until we answer it, so one we never answer hangs the
      // page's load with nothing on screen to explain it. A request no current
      // rule matches (the rules changed while it was in flight) goes on at once,
      // and a held one goes on when its timer fires, a lift flushes it, or the
      // session ends. See `setRequestHolds`. A frame's request is paused on
      // the frame's own session and must be continued on that session.
      if (method === 'Fetch.requestPaused') {
        const paused = params as { requestId?: string; request?: { url?: string } };
        if (!paused.requestId) return;
        const requestId = paused.requestId;
        const pausedOn = sessionId ?? '';
        const url = paused.request?.url ?? '';
        const rule = state.requestHoldRules.find((candidate) => url.includes(candidate.urlContains));
        if (!rule) {
          void continuePausedRequest(webContents, pausedOn, requestId);
          return;
        }
        state.heldTotal += 1;
        const key = pendingHoldKey(pausedOn, requestId);
        const timer = setTimeout(() => {
          state.pendingHolds.delete(key);
          void continuePausedRequest(webContents, pausedOn, requestId);
        }, rule.delayMs);
        state.pendingHolds.set(key, { timer, sessionId: pausedOn, requestId });
        return;
      }
      // A frame attached while a throttle is in force. It waits for us before
      // it runs a line, so it is ALWAYS resumed, whatever the setup does.
      //
      // Its setup runs one task later, never inside this callback. Measured on
      // the #192 page (Electron 45): with every command, the resume included,
      // sent to a frame's session from inside the event that announces it,
      // the frames stayed paused, nothing was held, and the page's load timed
      // out at 20 s on 3 reloads of 3. Sent a task later, every reload loaded
      // and held. The page's own session is not affected: the dialog handler
      // answers from inside its event and is measured working.
      if (method === 'Target.attachedToTarget') {
        const attachedTarget = params as { sessionId?: string };
        if (!attachedTarget.sessionId) return;
        const frameSessionId = attachedTarget.sessionId;
        state.frameSessions.set(frameSessionId, sessionId ?? '');
        setTimeout(() => void configureFrameSession(webContents, state, frameSessionId), 0);
        return;
      }
      // A frame went away, and Chromium sent its paused requests on itself.
      if (method === 'Target.detachedFromTarget') {
        const detachedTarget = params as { sessionId?: string };
        if (!detachedTarget.sessionId) return;
        forgetFrameSession(state, detachedTarget.sessionId);
      }
    },
    detachListener: (_event, _reason) => {
      // Fires when the debugger is detached for any reason: explicit
      // `webContents.debugger.detach()` from us, the user opening
      // DevTools (which steals the connection), or the webContents being
      // destroyed. Drop the WeakMap entry so subsequent calls see "not
      // attached" instead of stale state - they'll either return null /
      // 5xx through the inspection-server, or the bridge can re-attach
      // explicitly via attachDebugger() when appropriate. We deliberately
      // do NOT auto-reattach: the typical cause is the user opening
      // DevTools, and stealing it back would be hostile.
      //
      // A detach also ends the request interception, and Chromium sends every
      // paused request on itself, so the hold timers have nothing left to do.
      // The frames' child sessions go with the page's.
      clearPendingHoldTimers(state);
      state.frameSessions.clear();
      attached.delete(state.webContents);
    },
  };
  webContents.debugger.on('message', state.messageListener);
  webContents.debugger.on('detach', state.detachListener);
  // Enable the domains we use. Each `sendCommand` is fire-and-forget;
  // failures during enable are non-fatal and the corresponding endpoint
  // returns 5xx if its capability is missing. Console.* is technically
  // deprecated in modern CDP in favor of Runtime.consoleAPICalled, but the
  // Chromium the pinned Electron ships still serves it, and a release that
  // dropped it would only fail this one fire-and-forget enable.
  void webContents.debugger.sendCommand('Console.enable').catch(() => {});
  void webContents.debugger.sendCommand('DOM.enable').catch(() => {});
  void webContents.debugger.sendCommand('Runtime.enable').catch(() => {});
  void webContents.debugger.sendCommand('CSS.enable').catch(() => {});
  // `Network` is always on rather than enabled by the first `network` call,
  // and the cost is accepted deliberately. A dev server is chatty, so this is
  // two events per request crossing into main for the life of the pane - but
  // the ring and the in-flight map are both bounded, and the alternative was
  // measured to be worse in practice: enabling on demand makes the FIRST call
  // return an empty list for a page that has already loaded, which reads as
  // "no requests were made" rather than "I started watching just now". That
  // exact confusion happened during this tool's own bring-up.
  void webContents.debugger.sendCommand('Network.enable').catch(() => {});
  // `Page` is what moves JavaScript dialogs onto the debugger, and the
  // listener above is what keeps that safe - see `dialogResponse`. Enabling it
  // without answering every dialog would be strictly worse than not enabling
  // it at all.
  //
  // This one is AWAITED by callers (see `interceptionReady`) rather than being
  // fire-and-forget like its neighbours, because until it is acknowledged a
  // dialog still goes to Chromium's own modal and wedges the pane.
  state.interceptionReady = webContents.debugger
    .sendCommand('Page.enable')
    .then(() => undefined)
    .catch(() => undefined);
  attached.set(webContents, state);
  return true;
}

/**
 * Wait until this guest's dialog interception is actually live.
 *
 * Called by `withGuest` before it runs a tool body, so no drive can outrun
 * `Page.enable`. Resolves immediately for a guest that is already attached,
 * which is every call after the first.
 */
export async function waitForDialogInterception(webContents: WebContents): Promise<void> {
  await attached.get(webContents)?.interceptionReady;
}

export function detachDebugger(webContents: WebContents): void {
  // `before-quit` may fire after the webContents is destroyed; bail rather
  // than throw "Object has been destroyed" when touching the debugger.
  if (webContents.isDestroyed()) return;
  const state = attached.get(webContents);
  if (!state) return;
  clearPendingHoldTimers(state);
  try {
    webContents.debugger.removeListener('message', state.messageListener);
    webContents.debugger.removeListener('detach', state.detachListener);
    webContents.debugger.detach();
  } catch {
    // best-effort
  }
  attached.delete(webContents);
}

/**
 * Returns true when CDP is currently attached to the given webContents.
 * Callers can use this to fail-fast with a clear error instead of waiting
 * for the underlying sendCommand to reject.
 */
export function isDebuggerAttached(webContents: WebContents): boolean {
  return attached.has(webContents);
}

/**
 * Make a guest render and behave as a FOCUSED page, without the browser ever
 * giving it real keyboard focus.
 *
 * What it buys, stated carefully because a stronger claim here was wrong once:
 * the page BEHAVES as focused. A page that hides UI, pauses a render loop, or
 * drops a selection highlight on blur keeps working while an agent drives it,
 * and the guest's own focused element survives the renderer handing the user's
 * focus back (`src/renderer/utils/agent-input-focus-guard.ts`).
 *
 * What it does NOT do is affect input ROUTING. Measured inside a guest during a
 * drive whose keystrokes were being dropped: `document.hasFocus()` was already
 * `true` while nothing landed. Chromium routes keyboard input to the widget that
 * genuinely holds focus, and emulation does not change which widget that is - so
 * do not reach for this when a `type` call is not landing. See
 * `.claude/rules/agent-driven-focus.md` for what actually governs that.
 *
 * Idempotent per CDP session, and deliberately NOT called from
 * `attachDebugger`: the dev inspection bridge attaches through that same
 * function against Kangentic's OWN window (`src/devtools/install.ts`), where a
 * permanently-focused page would change `document.hasFocus()` under the app
 * itself. Only the browser-pane driver arms it.
 *
 * Fire-and-forget like the domain enables above: a guest that refuses the
 * command is not a reason to fail the tool call.
 *
 * See `.claude/rules/agent-driven-focus.md`.
 */
export function ensureFocusEmulation(webContents: WebContents): void {
  const state = attached.get(webContents);
  if (!state || state.focusEmulated) return;
  state.focusEmulated = true;
  void webContents.debugger
    .sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    .catch(() => {});
}

/**
 * The virtual authenticator every passkey (WebAuthn) request goes to while an
 * agent controls a guest. Fixed options, so a test can pin them.
 *
 * Starts empty. `automaticPresenceSimulation` answers user presence itself, so
 * a `create()` the agent triggers registers a throwaway passkey that works
 * until the authenticator is removed, and a `get()` with no matching passkey
 * fails instead of waiting for a touch that never comes.
 */
export const VIRTUAL_AUTHENTICATOR_OPTIONS = {
  protocol: 'ctap2',
  ctap2Version: 'ctap2_1',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
} as const;

/**
 * Send this guest's passkey requests to a virtual authenticator, so Windows
 * (or any OS) never draws a passkey dialog that no agent can answer.
 *
 * A sign-in page that asks for a passkey on LOAD
 * (`navigator.credentials.get({ mediation: 'conditional' })`) is silent in
 * Chrome until a person picks a passkey from autofill. Electron has no such
 * autofill UI, so its Chromium hands the request to the Windows WebAuthn API,
 * which draws "Choose a passkey" at once. On an agent's surface that dialog sat
 * on the user's screen through unattended workflows. `WebAuthn.enable` swaps
 * Chromium's real authenticator discovery for a virtual one, so the OS is never
 * asked.
 *
 * Idempotent per CDP session, and deliberately NOT called from
 * `attachDebugger`: the dev inspection bridge attaches through that function
 * against Kangentic's own window, and the person's own passkey sign-ins in a
 * pane no agent drives must keep reaching Windows. Only the passkey guard
 * (`../passkey-guard.ts`) arms it.
 *
 * Resolves `false` rather than rejecting, and never throws: a guest that
 * refuses is not a reason to fail a drive. The caller reports a `false`.
 */
export function ensureVirtualAuthenticator(webContents: WebContents): Promise<boolean> {
  const state = attached.get(webContents);
  if (!state) return Promise.resolve(false);
  if (state.virtualAuthenticator) return state.virtualAuthenticator;
  const install = (async (): Promise<boolean> => {
    try {
      await webContents.debugger.sendCommand('WebAuthn.enable', { enableUI: false });
      await webContents.debugger.sendCommand('WebAuthn.addVirtualAuthenticator', {
        options: VIRTUAL_AUTHENTICATOR_OPTIONS,
      });
      return true;
    } catch {
      // report-ok: resolved as false, which the passkey guard reports with a fixed error
      return false;
    }
  })();
  state.virtualAuthenticator = install;
  state.virtualAuthenticatorReady = false;
  void install.then((installed) => {
    if (state.virtualAuthenticator !== install) return;
    // A failed install is forgotten, so the next drive tries again rather than
    // carrying a guest that would reach the OS forever.
    if (installed) state.virtualAuthenticatorReady = true;
    else state.virtualAuthenticator = null;
  });
  return install;
}

/** Whether this session has asked for a virtual authenticator. */
export function hasVirtualAuthenticator(webContents: WebContents): boolean {
  return attached.get(webContents)?.virtualAuthenticator != null;
}

/**
 * Hand passkey requests back to the OS: the person has taken the surface back.
 * `WebAuthn.disable` drops the virtual environment and every authenticator in
 * it, along with any passkey an agent registered there. A no-op when none is in
 * place, so a release on every click costs one map lookup.
 *
 * A request the page made BEFORE this stays with the virtual authenticator:
 * Chromium does not re-route a pending request.
 *
 * An installed authenticator is disabled in the SAME tick as the call, with no
 * `await` ahead of the send. The person's press is the call, and the click
 * that follows it is what asks for a passkey, so a disable that waited a
 * microtask would race that click to the browser process.
 */
export async function removeVirtualAuthenticator(webContents: WebContents): Promise<void> {
  if (webContents.isDestroyed()) return;
  const state = attached.get(webContents);
  if (!state?.virtualAuthenticator) return;
  const install = state.virtualAuthenticator;
  const ready = state.virtualAuthenticatorReady;
  state.virtualAuthenticator = null;
  state.virtualAuthenticatorReady = false;
  if (!ready) {
    // Wait for an install in flight, or its `addVirtualAuthenticator` could
    // land after the disable and re-arm a guest the person now drives.
    await install;
    // An agent drive that landed during that wait armed it again, and its
    // authenticator wins: disabling now would take it away mid-drive.
    if (state.virtualAuthenticator || webContents.isDestroyed()) return;
  }
  try {
    await webContents.debugger.sendCommand('WebAuthn.disable');
  } catch {
    // report-ok: the guest went away or the debugger detached, and either one already ended the virtual environment
  }
}

/**
 * Override the viewport the page lays out against, leaving the real widget
 * alone.
 *
 * This is the ONLY way to change a docked `<webview>` pane's viewport without
 * destroying it. The pane is sized by CSS flex inside the task-detail split row
 * and has no programmatic bounds API, and the tree above it cannot change shape
 * without remounting the element - which kills the guest, its `sessionStorage`,
 * and the agent's surface handle (`.claude/rules/retained-pane-never-remounts.md`).
 * An override costs none of that: no reload, no new handle, same document.
 *
 * Deliberately does NOT send the `scale` parameter. `Input.dispatchMouseEvent`
 * takes coordinates a real mouse would produce, and the whole click path
 * (`resolveClickPoint` -> `contentCentroid` -> `dispatchMouseEvent`) carries no
 * scale term. At the default scale of 1 blink's widget genuinely IS `width`
 * wide, so a box-model centroid hit-tests correctly and that question never
 * arises; at scale < 1 it would, silently, for every interact tool. Callers
 * that want the whole emulated layout visible in a smaller widget set the zoom
 * factor instead, which Chromium has always accounted for in hit-testing.
 *
 * `mobile` is mandatory in the CDP call and stays false: this is a desktop
 * viewport override, not device emulation with a mobile viewport meta and touch
 * event emulation.
 *
 * The override is CDP-session scoped, not document scoped, so it survives a
 * navigation. Clearing is the caller's job; see `viewport-override.ts` for who
 * owns that and when.
 *
 * Unlike the fire-and-forget calls above this one REPORTS failure, because a
 * caller that thinks it set a 1920px viewport and did not will report a
 * measurement taken at the wrong width.
 */
export async function setDeviceMetrics(
  webContents: WebContents,
  metrics: DeviceMetrics,
): Promise<boolean> {
  const state = attached.get(webContents);
  if (!state) return false;
  try {
    await webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: metrics.width,
      height: metrics.height,
      deviceScaleFactor: metrics.deviceScaleFactor,
      mobile: false,
    });
  } catch {
    return false;
  }
  state.deviceMetrics = { ...metrics };
  return true;
}

/** The override currently applied to this CDP session, or null. */
export function getDeviceMetrics(webContents: WebContents): DeviceMetrics | null {
  const state = attached.get(webContents);
  return state?.deviceMetrics ? { ...state.deviceMetrics } : null;
}

/**
 * Drop the override and let the page lay out against its real widget again.
 * A no-op when nothing is set, so a blanket clear on teardown costs one map
 * lookup rather than a CDP roundtrip.
 */
export async function clearDeviceMetrics(webContents: WebContents): Promise<boolean> {
  const state = attached.get(webContents);
  if (!state || !state.deviceMetrics) return false;
  try {
    await webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
  } catch {
    return false;
  }
  state.deviceMetrics = null;
  return true;
}

// ---------------------------------------------------------------------------
// Throttling: network, CPU and held requests
// ---------------------------------------------------------------------------
//
// All three are CDP-session scoped, like the device-metrics override above: they
// survive a navigation and end with the session. Each setter REPORTS failure,
// because an agent that believes a page is on Slow 4G when it is not will read
// every timing it measures wrong.
//
// Each reaches the page's frames too. A cross-site iframe is its own CDP target
// in its own renderer, so the page's session alone never slows it. While any
// throttle is in force the page auto-attaches its frames (`syncFrameSessions`),
// and every setter sends the same command to each frame session after the
// page's. Only the page's answer decides success: a frame can go away between
// the two sends, and a frame that missed one change gets the whole state again
// when it next attaches.

/** The network with no throttle: online, no added latency, no limit either way. */
export const NO_NETWORK_CONDITIONS: Readonly<NetworkConditions> = Object.freeze({
  offline: false,
  latencyMs: 0,
  downloadBytesPerSecond: -1,
  uploadBytesPerSecond: -1,
});

/** How long a setter waits for one frame's answer. Only the page's answer
 *  decides success, so a frame that never answers must not hold the call. */
const FRAME_COMMAND_WAIT_MS = 2000;

function networkConditionsPayload(conditions: Readonly<NetworkConditions> | null): Record<string, unknown> {
  const resolved = conditions ?? NO_NETWORK_CONDITIONS;
  return {
    offline: resolved.offline,
    latency: resolved.latencyMs,
    downloadThroughput: resolved.downloadBytesPerSecond,
    uploadThroughput: resolved.uploadBytesPerSecond,
  };
}

function fetchEnablePayload(rules: RequestHoldRule[]): Record<string, unknown> {
  return {
    patterns: rules.map((rule) => ({
      urlPattern: fetchPatternForSubstring(rule.urlContains),
      requestStage: 'Request',
    })),
  };
}

/** Send one command to the page's session (empty id) or a frame's. */
function sendToSession(
  webContents: WebContents,
  sessionId: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  return sessionId
    ? webContents.debugger.sendCommand(method, params ?? {}, sessionId)
    : webContents.debugger.sendCommand(method, params);
}

/**
 * Send one command to every frame session. Never throws, and never waits
 * longer than `FRAME_COMMAND_WAIT_MS` for a frame: Chromium can sit on a
 * command, and a throttle call or a session's release must not hang on it.
 */
async function sendToFrames(
  webContents: WebContents,
  state: AttachedState,
  method: string,
  params?: Record<string, unknown>,
): Promise<void> {
  await Promise.all(
    [...state.frameSessions.keys()].map(async (sessionId) => {
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sendToSession(webContents, sessionId, method, params),
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, FRAME_COMMAND_WAIT_MS);
          }),
        ]);
      } catch {
        // report-ok: the frame detached between the page's send and this one, and a frame that attaches later gets the whole state in configureFrameSession
      } finally {
        if (waitTimer !== undefined) clearTimeout(waitTimer);
      }
    }),
  );
}

function throttleInForce(state: AttachedState): boolean {
  return state.networkConditions !== null || state.cpuThrottlingRate !== 1 || state.requestHoldRules.length > 0;
}

/** Only iframes: a worker is not a page the user sees, and holding its
 *  requests was never asked for. */
const FRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: 'iframe', exclude: false }],
} as const;

/**
 * Attach the page's frames while anything is throttled, and let them go once
 * nothing is. Attaching existing frames and new ones alike is Chromium's: each
 * arrives as `Target.attachedToTarget`, and the listener configures it.
 * Returns false when the page refused, so the caller reports it.
 */
async function syncFrameSessions(webContents: WebContents, state: AttachedState): Promise<boolean> {
  const wanted = throttleInForce(state);
  if (wanted === state.frameAutoAttach) return true;
  if (wanted) {
    try {
      await webContents.debugger.sendCommand('Target.setAutoAttach', { ...FRAME_AUTO_ATTACH });
    } catch {
      // report-ok: returned false, and the throttle tool turns that into an error the agent sees
      return false;
    }
    state.frameAutoAttach = true;
    return true;
  }
  state.frameAutoAttach = false;
  try {
    await webContents.debugger.sendCommand('Target.setAutoAttach', {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  } catch {
    // report-ok: the frames are detached below either way, and a page that refused this has no throttle left for a new frame to need
  }
  // Only the page's own frames are detached here: a frame inside a frame
  // belongs to its parent's session and goes when its parent does.
  const pageFrames = [...state.frameSessions].filter(([, parentSessionId]) => parentSessionId === '').map(([sessionId]) => sessionId);
  state.frameSessions.clear();
  await Promise.all(
    pageFrames.map(async (sessionId) => {
      try {
        await webContents.debugger.sendCommand('Target.detachFromTarget', { sessionId });
      } catch {
        // report-ok: the frame already went away, which detached it
      }
    }),
  );
  return true;
}

/**
 * Give a frame that just attached every throttle in force, attach its own
 * frames, then let it run. Chromium holds a frame attached with
 * `waitForDebuggerOnStart` until we answer, so one never resumed hangs with
 * nothing on screen, and the page's own load waits on it: the same failure as
 * an unanswered paused request.
 *
 * So every command, the resume included, is SENT in one synchronous pass and
 * only then awaited. CDP runs one session's commands in the order they arrive,
 * so the throttles are in place before the frame runs a line, and no setting
 * that is slow to answer, or never answers, can hold the resume back. Awaiting
 * each setting before sending the next was the first shape, and it made every
 * frame's start depend on every answer.
 */
async function configureFrameSession(webContents: WebContents, state: AttachedState, sessionId: string): Promise<void> {
  if (webContents.isDestroyed()) return;
  // A frame announced as the throttle was lifted, or recorded before a lift
  // cleared the set, has nothing to be throttled by. It still waits for us, so
  // it is resumed, then let go. Read from the throttle itself, never
  // `frameAutoAttach`: Chromium announces the existing frames while it is still
  // answering `Target.setAutoAttach`, before that flag is set.
  if (!throttleInForce(state) || !state.frameSessions.has(sessionId)) {
    const parentSessionId = state.frameSessions.get(sessionId) ?? '';
    forgetFrameSession(state, sessionId);
    const releases: [string, string, Record<string, unknown>?][] = [
      [sessionId, 'Runtime.runIfWaitingForDebugger'],
      [parentSessionId, 'Target.detachFromTarget', { sessionId }],
    ];
    await Promise.all(
      releases.map(([targetSessionId, method, params]) => {
        try {
          return sendToSession(webContents, targetSessionId, method, params).catch(() => {
            // report-ok: the frame already went away, which resumed and detached it
          });
        } catch {
          // report-ok: a send that throws before it goes out means the guest or the frame's session is gone, which ended the wait on its own
          return Promise.resolve();
        }
      }),
    );
    return;
  }
  const commands: [string, Record<string, unknown>?][] = [
    // `Network` and `Console` put the frame's own requests and messages in
    // the page's rings, so an agent can see a held request arrive late and
    // what the frame logged because of it (#192's failure is a frame's
    // console.error).
    ['Network.enable'],
    ['Console.enable'],
  ];
  if (state.networkConditions) {
    commands.push(['Network.emulateNetworkConditions', networkConditionsPayload(state.networkConditions)]);
  }
  if (state.cpuThrottlingRate !== 1) {
    commands.push(['Emulation.setCPUThrottlingRate', { rate: state.cpuThrottlingRate }]);
  }
  if (state.requestHoldRules.length > 0) {
    commands.push(['Fetch.enable', fetchEnablePayload(state.requestHoldRules)]);
  }
  commands.push(['Target.setAutoAttach', { ...FRAME_AUTO_ATTACH }]);
  commands.push(['Runtime.runIfWaitingForDebugger']);
  const sent = commands.map(([method, params]) => {
    try {
      return sendToSession(webContents, sessionId, method, params).catch(() => {
        // report-ok: one setting a frame refused leaves that frame unthrottled on that axis only, and the resume was already sent
      });
    } catch {
      // report-ok: a send that throws before it goes out means the guest or the frame's session is gone, which ended the wait on its own
      return Promise.resolve();
    }
  });
  await Promise.all(sent);
}

/**
 * Throttle this session's network, or lift the throttle with null.
 *
 * `Network.emulateNetworkConditions` is the call DevTools' own throttling menu
 * made for years. `Network` is already enabled in `attachDebugger`, which this
 * command needs. A lift with nothing in force sends nothing.
 */
export async function setNetworkConditions(
  webContents: WebContents,
  conditions: NetworkConditions | null,
): Promise<boolean> {
  const state = attached.get(webContents);
  if (!state) return false;
  if (!conditions && !state.networkConditions) return true;
  const payload = networkConditionsPayload(conditions);
  try {
    await webContents.debugger.sendCommand('Network.emulateNetworkConditions', payload);
  } catch {
    // report-ok: returned false, and the throttle tool turns that into an error the agent sees
    return false;
  }
  state.networkConditions = conditions ? { ...conditions } : null;
  await sendToFrames(webContents, state, 'Network.emulateNetworkConditions', payload);
  return syncFrameSessions(webContents, state);
}

/**
 * Slow this session's renderer by `rate` (2 is twice as slow), or lift it
 * with 1. A lift with nothing in force sends nothing.
 */
export async function setCpuThrottlingRate(webContents: WebContents, rate: number): Promise<boolean> {
  const state = attached.get(webContents);
  if (!state) return false;
  if (rate === state.cpuThrottlingRate) return true;
  try {
    await webContents.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate });
  } catch {
    // report-ok: returned false, and the throttle tool turns that into an error the agent sees
    return false;
  }
  state.cpuThrottlingRate = rate;
  await sendToFrames(webContents, state, 'Emulation.setCPUThrottlingRate', { rate });
  return syncFrameSessions(webContents, state);
}

/**
 * A `Fetch` URL pattern matching any URL that contains `text`. Fetch patterns
 * take `*` and `?` as wildcards and a backslash as the escape, so all three are
 * escaped to keep the text literal.
 */
export function fetchPatternForSubstring(text: string): string {
  return `*${text.replace(/[\\*?]/g, (character) => `\\${character}`)}*`;
}

/**
 * Hold every request whose URL contains a rule's text for that rule's delay,
 * before it is sent. An empty list lifts the holds: every request held right
 * now goes on at once, then `Fetch` is disabled.
 *
 * Held at the Request stage rather than the Response stage: to the page the
 * two read the same (the response arrives `delayMs` later), and a request held
 * before it is sent needs no response body kept in the browser.
 *
 * The rules are recorded BEFORE `Fetch.enable` is sent, so a request paused the
 * moment interception starts already finds its rule. On a refusal the previous
 * rules are put back.
 */
export async function setRequestHolds(webContents: WebContents, rules: RequestHoldRule[]): Promise<boolean> {
  const state = attached.get(webContents);
  if (!state) return false;
  const previousRules = state.requestHoldRules;
  if (rules.length === 0) {
    if (previousRules.length === 0) return true;
    state.requestHoldRules = [];
    releasePendingHolds(webContents, state);
    try {
      await webContents.debugger.sendCommand('Fetch.disable');
    } catch {
      // report-ok: returned false, and the throttle tool turns that into an error the agent sees
      state.requestHoldRules = previousRules;
      return false;
    }
    await sendToFrames(webContents, state, 'Fetch.disable');
    return syncFrameSessions(webContents, state);
  }
  state.requestHoldRules = rules.map((rule) => ({ ...rule }));
  if (previousRules.length === 0) state.heldTotal = 0;
  const payload = fetchEnablePayload(rules);
  try {
    await webContents.debugger.sendCommand('Fetch.enable', payload);
  } catch {
    // report-ok: returned false, and the throttle tool turns that into an error the agent sees
    state.requestHoldRules = previousRules;
    return false;
  }
  await sendToFrames(webContents, state, 'Fetch.enable', payload);
  return syncFrameSessions(webContents, state);
}

/** What this session is throttled by, or null when CDP is not attached. */
export function getThrottleState(webContents: WebContents): ThrottleState | null {
  const state = attached.get(webContents);
  if (!state) return null;
  return {
    network: state.networkConditions ? { ...state.networkConditions } : null,
    cpuThrottlingRate: state.cpuThrottlingRate,
    requestHoldRules: state.requestHoldRules.map((rule) => ({ ...rule })),
    heldNow: state.pendingHolds.size,
    heldTotal: state.heldTotal,
    frameCount: state.frameSessions.size,
  };
}

function pendingHoldKey(sessionId: string, requestId: string): string {
  return `${sessionId}|${requestId}`;
}

/** Send one paused request on, on the session it was paused on. Never throws. */
async function continuePausedRequest(webContents: WebContents, sessionId: string, requestId: string): Promise<void> {
  try {
    if (webContents.isDestroyed()) return;
    await sendToSession(webContents, sessionId, 'Fetch.continueRequest', { requestId });
  } catch {
    // report-ok: the guest was destroyed or the session detached, and either one already ended the interception and sent the request on
  }
}

/** Send every held request on now, ahead of its timer. */
function releasePendingHolds(webContents: WebContents, state: AttachedState): void {
  for (const hold of state.pendingHolds.values()) {
    clearTimeout(hold.timer);
    void continuePausedRequest(webContents, hold.sessionId, hold.requestId);
  }
  state.pendingHolds.clear();
}

/** Forget a frame that went away, every frame that attached through it, and
 *  their hold timers: Chromium sent their paused requests on itself. */
function forgetFrameSession(state: AttachedState, sessionId: string): void {
  if (!state.frameSessions.delete(sessionId)) return;
  clearPendingHoldTimers(state, sessionId);
  for (const [childSessionId, parentSessionId] of [...state.frameSessions]) {
    if (parentSessionId === sessionId) forgetFrameSession(state, childSessionId);
  }
}

/** Drop the timers of every hold, or only those paused on one session. */
function clearPendingHoldTimers(state: AttachedState, sessionId?: string): void {
  for (const [key, hold] of state.pendingHolds) {
    if (sessionId !== undefined && hold.sessionId !== sessionId) continue;
    clearTimeout(hold.timer);
    state.pendingHolds.delete(key);
  }
}

interface ConsoleMessage {
  level?: string;
  text?: string;
  url?: string;
  line?: number;
}

function normalizeLevel(level: string | undefined): ConsoleEntry['level'] {
  switch (level) {
    case 'log':
    case 'warn':
    case 'error':
    case 'info':
    case 'debug':
    case 'verbose':
      return level;
    default:
      return 'log';
  }
}

export function getConsoleEntries(webContents: WebContents): ConsoleEntry[] {
  const state = attached.get(webContents);
  return state ? [...state.consoleRing] : [];
}

function normalizeDialogType(value: string | undefined): DialogEntry['type'] {
  return value === 'confirm' || value === 'prompt' || value === 'beforeunload' ? value : 'alert';
}

/** Dialogs this session intercepted and answered, oldest first. */
export function getDialogEntries(webContents: WebContents): DialogEntry[] {
  const state = attached.get(webContents);
  return state ? [...state.dialogRing] : [];
}

/**
 * Did this session dismiss a `beforeunload` at or after `sinceMs`? That is a
 * page keeping itself open. By timestamp rather than by ring length, because
 * the ring drops its oldest entry once full.
 */
export function dismissedBeforeunloadSince(webContents: WebContents, sinceMs: number): boolean {
  return getDialogEntries(webContents).some((entry) => (
    entry.type === 'beforeunload' && !entry.accepted && Date.parse(entry.ts) >= sinceMs
  ));
}

/**
 * Arm how the next dialog (or every later one) is answered.
 *
 * Armed AHEAD of the action rather than answered after it, because a pending
 * dialog blocks the renderer: the tool call that would answer it could not
 * run. So an agent that wants to get through a `confirm()` arms accept, then
 * clicks.
 */
export function setDialogResponse(webContents: WebContents, response: DialogResponse): boolean {
  const state = attached.get(webContents);
  if (!state) return false;
  state.dialogResponse = response;
  return true;
}

export function getDialogResponse(webContents: WebContents): DialogResponse | null {
  return attached.get(webContents)?.dialogResponse ?? null;
}

/**
 * Network activity this session saw, oldest first, settled requests followed
 * by anything still in flight.
 *
 * Pending requests are reported rather than hidden: a request that never
 * settles is usually the answer an agent is looking for (a dev server that
 * accepted the connection and went quiet), and omitting it would make the
 * list say the page finished loading when it did not.
 */
export function getNetworkEntries(webContents: WebContents): NetworkEntry[] {
  const state = attached.get(webContents);
  if (!state) return [];
  return [...state.networkRing, ...[...state.networkPending.values()].map((p) => p.entry)];
}

// ---------------------------------------------------------------------------
// Page / Screenshot
// ---------------------------------------------------------------------------

export interface ScreenshotOptions {
  format?: 'png' | 'jpeg';
  quality?: number;
  /** DIP (CSS pixels times the page zoom), document-relative. See `capture-bounds.ts`. */
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
  fullPage?: boolean;
  /** Paint outside the viewport. Defaults to `fullPage`. */
  captureBeyondViewport?: boolean;
}

/**
 * `Page.captureScreenshot` waits for a composited frame, so it NEVER RESOLVES
 * when the guest is not being composited: a minimized, hidden or fully
 * occluded host window, a `visibility: hidden` or offscreen subtree. On
 * Windows a locked screen counts as occluded, which is how an overnight
 * workflow's captures failed (task #952).
 *
 * Measured on Electron 41: minimized and occluded hosts both hang indefinitely,
 * while an `opacity: 0` subtree in a visible window still composites and
 * captures normally. Occlusion is not observable from the main process, so a
 * precondition check cannot cover every case and this bound is the real
 * guarantee: the call fails cleanly and the agent gets an actionable error
 * rather than a tool call that never returns.
 *
 * Re-measured on Electron 45.1.0 (Chromium 156), Windows, with a `<webview>`
 * guest: minimized, hidden and covered hosts all hang the capture, and so does
 * `webContents.capturePage`, so it is no fallback; `setBackgroundThrottling
 * (false)` changes nothing. A hung capture no longer wedges the guest: the next
 * `Runtime.evaluate` answered at once, and a capture once the window was
 * restored took 19 ms. Only turning off Chromium's occlusion tracking
 * (`disable-backgrounding-occluded-windows` and the `CalculateNativeWinOcclusion`
 * feature) let a covered host capture, in 22 ms, at the cost of a covered
 * window painting on; a minimized host still hung with it.
 *
 * `holdGuestRendering` closed that gap with no switch: it keeps the guest drawing
 * and the host's compositor running behind a covered or minimized app, with
 * nothing on screen. This bound now
 * answers a host hidden outright, and whatever the hold does not reach. Linux
 * was measured once each on X11 and Wayland on a CI runner, and only X11 runs as
 * a CI job (decision 44). macOS has not been measured.
 */
export const SCREENSHOT_TIMEOUT_MS = 5000;

/**
 * How many times one capture sends `Page.captureScreenshot` again after a new
 * document commits in the page, all inside the one `SCREENSHOT_TIMEOUT_MS`.
 *
 * A capture in flight when a new main-frame document commits never resolves.
 * Measured on Electron 45.6.1, Windows, in a minimized app: a reload, a
 * cross-site load and a client redirect that committed 5 to 40 ms into the
 * capture hung it to the bound every time, on a lane (16 of 16) and on a
 * `<webview>` pane (3 of 3), and a raw capture left 25 s never answered. The
 * page painted on, so no hold cures it: a repeating `capturePage` and a
 * repeating `invalidate()` around the capture both still timed out. A capture
 * sent again at the commit answered in 126 to 181 ms (14 of 14). A same-document
 * `pushState` does not commit and never hung (decision 44).
 */
export const MAX_CAPTURE_RESTARTS = 4;

/**
 * Whether a new document committed in the page while a timed-out capture
 * waited: none, some (each one restarted the capture), or more than
 * `MAX_CAPTURE_RESTARTS` (the last ones were not restarted).
 */
export type CaptureDocumentCommits = 'none' | 'restarted' | 'over_cap';

/** How a timeout reads the number of document commits its capture saw. */
function documentCommitsOutcome(commitCount: number): CaptureDocumentCommits {
  if (commitCount === 0) return 'none';
  return commitCount <= MAX_CAPTURE_RESTARTS ? 'restarted' : 'over_cap';
}

/** A fact about the page a timed-out capture was of. `unknown` when nothing could say. */
export type CapturePageFact = 'yes' | 'no' | 'unknown';

/**
 * How long the newest question to the page must have waited before its silence
 * counts as "not answering". A document that committed just before the bound gets
 * its question then, and a slow computer may need longer than that to answer one.
 */
export const PAGE_ANSWER_MIN_WAIT_MS = 1000;

/** Whether the main frame is still loading. Guarded: a throw in the capture's timer would leave it unsettled. */
function readPageLoading(webContents: WebContents): CapturePageFact {
  try {
    return webContents.isLoadingMainFrame() ? 'yes' : 'no';
  } catch {
    // report-ok: a guest being torn down cannot say, so the fact reads `unknown` and the caller still gets the timeout.
    return 'unknown';
  }
}

/**
 * Asks the page a constant question and remembers whether the newest one came
 * back. A capture never waits on it, and it changes nothing in the page.
 */
function createPageAnswerProbe(webContents: WebContents): { ask: () => void; read: () => CapturePageFact } {
  let newest: { askedAt: number; outcome: 'pending' | 'answered' | 'failed' } | null = null;
  return {
    ask: () => {
      const question: NonNullable<typeof newest> = { askedAt: Date.now(), outcome: 'pending' };
      newest = question;
      try {
        const answer = webContents.debugger.sendCommand('Runtime.evaluate', { expression: '1', returnByValue: true }) as Promise<unknown>;
        answer.then(
          () => { question.outcome = 'answered'; },
          // report-ok: the document it was sent to is gone or the debugger detached, which the capture itself answers for.
          () => { question.outcome = 'failed'; },
        );
      } catch {
        // report-ok: a detached debugger fails the capture's own send too, and that is the error the agent gets.
        question.outcome = 'failed';
      }
    },
    read: () => {
      if (!newest || newest.outcome === 'failed') return 'unknown';
      if (newest.outcome === 'answered') return 'yes';
      return Date.now() - newest.askedAt >= PAGE_ANSWER_MIN_WAIT_MS ? 'no' : 'unknown';
    },
  };
}

/** What the capture hold did, carried to the driver's report (never to the agent). */
export interface CaptureHoldDiagnostics {
  hold: CaptureHoldOutcome;
  hostState: CaptureHostState;
  /** Whether any of the host's hold calls had returned when the capture timed out. */
  hostHold: HoldSettlement;
  /** The same for the guest's. */
  guestHold: HoldSettlement;
  /** The CPU speed limit the OS last advertised, bucketed, read when the capture timed out. */
  cpuSpeedLimit: CpuSpeedLimitBucket;
  /** Whether a new document committed in the page while the capture waited. */
  documentCommits: CaptureDocumentCommits;
  /** Whether the page's main frame was still loading when the capture timed out. */
  pageLoading: CapturePageFact;
  /** Whether the page answered the newest question the capture asked it. */
  pageAnswered: CapturePageFact;
}

/** The agent's pointer to the tools a timed-out capture leaves working. */
const NON_PIXEL_TOOLS = 'Tools that do not need pixels, such as query_dom, query_all and click, still work, so verify through them instead.';

/**
 * A visible host, or a lane, whose OS holds the CPU under half speed. Seven
 * DESKTOP-46 events on three installs timed out this way on 0.63.0 to 0.67.0, with
 * the host's hold answered and the guest's mostly not. Efficiency mode on
 * Kangentic's own processes did not reproduce it on NVIDIA and AMD graphics: a
 * showing, a covered and a parked pane all captured under 120 ms, and Chromium
 * itself lifted the guest out of efficiency mode once the hold showed it (decision
 * 44). Every one of the seven ran on Intel integrated graphics, which is untested.
 *
 * A lane has no host, so it is told by `hold: no_host` (decision 44). The limit is
 * machine-wide, so having no window changes nothing. `hostState: none` alone is not
 * a lane: a host whose window cannot be read says it too, with `hold: skipped_hidden`.
 * That one and a minimized host are not this shape.
 *
 * The driver's `neededFrameWhileMacOsTreatedAppAsBackground` tells a lane by its
 * `surface` tag. The error's message is built here, where no surface is known, so
 * this reads the hold. The two agree on every surface `withGuest` drives, since a
 * pane's guest always has a host. Only the dev bridge, capturing Kangentic's own
 * window, reads `no_host` without a lane, and the driver never sees that one.
 */
export function isCpuLimitedTimeout(
  { hold, hostState, cpuSpeedLimit }: Pick<CaptureHoldDiagnostics, 'hold' | 'hostState' | 'cpuSpeedLimit'>,
): boolean {
  return cpuSpeedLimit === '<50' && (hostState === 'visible' || hold === 'no_host');
}

/**
 * A page still loading in a window that can draw. It may have no frame to give yet: a page held by
 * a stylesheet timed out in every try, and captured in under 50 ms once the stylesheet came
 * (decision 44). Its error tells the agent to wait and retry.
 *
 * Not for a host hidden outright, where no page can draw. A page that did not answer is told
 * apart first, since its own code is the likelier cause.
 */
export function isLoadingPageTimeout(
  { hostState, pageAnswered, pageLoading }: Pick<CaptureHoldDiagnostics, 'hostState' | 'pageAnswered' | 'pageLoading'>,
): boolean {
  return hostState !== 'hidden' && pageAnswered !== 'no' && pageLoading === 'yes';
}

export class ScreenshotNotComposited extends Error {
  readonly hold: CaptureHoldOutcome;
  readonly hostState: CaptureHostState;
  readonly hostHold: HoldSettlement;
  readonly guestHold: HoldSettlement;
  readonly cpuSpeedLimit: CpuSpeedLimitBucket;
  readonly documentCommits: CaptureDocumentCommits;
  readonly pageLoading: CapturePageFact;
  readonly pageAnswered: CapturePageFact;
  /**
   * The pty host's not-scheduled line count when the capture started, so the
   * driver can ask whether the OS left the host unrun inside the capture's
   * window (`hostSchedulingGap`). Not enumerable: it is an object, never a tag.
   */
  declare readonly hostGapMark: HostSchedulingGapMark;

  constructor(diagnostics: CaptureHoldDiagnostics, hostGapMark: HostSchedulingGapMark = hostSchedulingGap.mark()) {
    // The bound is interpolated, never restated: the agent-facing message, the
    // timer in `captureScreenshot`, and the test all have to move together when it changes.
    const seconds = SCREENSHOT_TIMEOUT_MS / 1000;
    let message: string;
    // The page's own state comes first, ahead of the navigations, the window and
    // the CPU. A page still waiting on a stylesheet draws nothing in a window that
    // is on screen, and the agent was told to bring the window back (measured,
    // decision 44). DESKTOP-8A's slow page was reported only as one that kept
    // navigating. Not for a host hidden outright, where no page can draw.
    if (diagnostics.hostState !== 'hidden' && diagnostics.pageAnswered === 'no') {
      // Names no tool as still working: every one that reads the page waits on it too.
      message = `The page did not answer while the screenshot waited, so its own code is probably still running, and no frame came within ${seconds}s. ${WAIT_THEN_RETRY}`;
    } else if (isLoadingPageTimeout(diagnostics)) {
      message = `The page was still loading, and no frame came within ${seconds}s. ${WAIT_THEN_RETRY} ${NON_PIXEL_TOOLS}`;
    } else if (diagnostics.documentCommits !== 'none') {
      // A page that kept loading new documents is the cause the capture saw,
      // whatever the window or the CPU were doing.
      message = `The page kept loading new documents while the screenshot waited, and no frame came within ${seconds}s. Retry once the page has finished navigating. ${NON_PIXEL_TOOLS}`;
    } else if (isCpuLimitedTimeout(diagnostics)) {
      // Checked before the plain branch below, since a CPU-limited timeout is
      // also on a visible host or a lane.
      message = `The Browser pane drew no frame within ${seconds}s while the computer was limiting the processor to under half its speed. ${NON_PIXEL_TOOLS}`;
    } else if (diagnostics.hostState === 'visible' || diagnostics.hostState === 'none') {
      // These make no claim about the window. Every Windows event of DESKTOP-46
      // timed out with the host on screen, and the agent told the user to bring
      // back a window already in front of them. A surface with no host window
      // (a lane, offscreen) has no window to bring back at all. Whether a retry
      // helps is unknown, so the message promises nothing about one.
      message = `The Browser pane drew no frame within ${seconds}s. ${NON_PIXEL_TOOLS}`;
    } else {
      message = `The Browser pane produced no frame within ${seconds}s, which means its window is not being composited. Retrying will not help until Kangentic is showing again. ${NON_PIXEL_TOOLS}`;
    }
    super(message);
    this.name = 'ScreenshotNotComposited';
    this.hold = diagnostics.hold;
    this.hostState = diagnostics.hostState;
    this.hostHold = diagnostics.hostHold;
    this.guestHold = diagnostics.guestHold;
    this.cpuSpeedLimit = diagnostics.cpuSpeedLimit;
    this.documentCommits = diagnostics.documentCommits;
    this.pageLoading = diagnostics.pageLoading;
    this.pageAnswered = diagnostics.pageAnswered;
    Object.defineProperty(this, 'hostGapMark', { value: hostGapMark, enumerable: false });
  }
}

export async function captureScreenshot(
  webContents: WebContents,
  options: ScreenshotOptions = {},
): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  let halfwayTimer: NodeJS.Timeout | undefined;
  let documentCommits = 0;
  let onDocumentCommit: (() => void) | undefined;
  // Taken as the capture starts, so a timeout asks only about a gap inside it.
  const hostGapMark = hostSchedulingGap.mark();
  const captureHold = holdGuestRendering(webContents);
  const pageAnswer = createPageAnswerProbe(webContents);
  const params = {
    format: options.format ?? 'png',
    quality: options.quality,
    clip: options.clip
      ? { ...options.clip, scale: options.clip.scale ?? 1 }
      : undefined,
    captureBeyondViewport: options.captureBeyondViewport ?? options.fullPage ?? false,
  };
  try {
    const result = await new Promise<{ data: string }>((resolve, reject) => {
      // Every attempt answers the one promise: the first to resolve wins, and the
      // newest attempt's rejection (the debugger detached, the guest gone) ends
      // the capture as it always did. A later answer lands on a settled promise.
      let latestAttempt = 0;
      const send = (): void => {
        latestAttempt += 1;
        const thisAttempt = latestAttempt;
        let pending: Promise<{ data: string }>;
        try {
          pending = webContents.debugger.sendCommand('Page.captureScreenshot', params) as Promise<{ data: string }>;
        } catch (error) {
          // A send that throws at once ends the capture as a rejection would. At
          // a commit this runs in an event listener, where a throw would escape.
          reject(error);
          return;
        }
        pending.then(resolve, (error: unknown) => {
          // report-ok: an attempt a newer one replaced is the document that went away; the newest attempt still answers.
          if (thisAttempt !== latestAttempt) return;
          reject(error);
        });
        // After the capture, so the question never delays it.
        pageAnswer.ask();
      };
      // `did-navigate` fires for a main-frame document commit only, never for a
      // same-document navigation, which never hung a capture.
      onDocumentCommit = (): void => {
        documentCommits += 1;
        if (documentCommits <= MAX_CAPTURE_RESTARTS) send();
        // Past the cap the last attempt stands, and the bound answers.
      };
      webContents.on('did-navigate', onDocumentCommit);
      send();
      // Asked again halfway. The reads before a capture mean the page has just
      // answered when it starts, so the first question alone reads `yes` for a
      // page that stops answering during the wait (measured, decision 44).
      halfwayTimer = setTimeout(() => pageAnswer.ask(), SCREENSHOT_TIMEOUT_MS / 2);
      timer = setTimeout(() => {
        // Read the settlement now, while the hold is still running: at its start
        // nothing had had time to return.
        const settlement = captureHold.settlement();
        reject(new ScreenshotNotComposited({
          hold: captureHold.outcome,
          hostState: captureHold.hostState,
          hostHold: settlement.host,
          guestHold: settlement.guest,
          cpuSpeedLimit: cpuSpeedLimitBucket(),
          documentCommits: documentCommitsOutcome(documentCommits),
          pageLoading: readPageLoading(webContents),
          pageAnswered: pageAnswer.read(),
        }, hostGapMark));
      }, SCREENSHOT_TIMEOUT_MS);
    });
    return result.data ?? null;
  } finally {
    if (onDocumentCommit) webContents.off('did-navigate', onDocumentCommit);
    captureHold.end();
    if (timer) clearTimeout(timer);
    if (halfwayTimer) clearTimeout(halfwayTimer);
  }
}

export interface LayoutMetrics {
  /** Layout viewport in CSS pixels (matches `window.innerWidth/Height`). */
  viewportWidth: number;
  viewportHeight: number;
  /** Device pixel ratio applied by `Page.captureScreenshot` to produce raster output. */
  deviceScaleFactor: number;
  /** Full document size in CSS pixels (used by `fullPage: true` capture). */
  contentWidth: number;
  contentHeight: number;
}

/**
 * Returns the layout viewport, device scale factor, and full content size.
 * Used by the screenshot response to surface scale metadata so the agent
 * can map image-space coordinates back to viewport-space without guessing.
 */
export async function getLayoutMetrics(webContents: WebContents): Promise<LayoutMetrics | null> {
  try {
    const result = (await webContents.debugger.sendCommand('Page.getLayoutMetrics')) as {
      cssLayoutViewport?: { clientWidth: number; clientHeight: number };
      layoutViewport?: { clientWidth: number; clientHeight: number };
      cssVisualViewport?: { scale?: number };
      visualViewport?: { scale?: number };
      cssContentSize?: { width: number; height: number };
      contentSize?: { width: number; height: number };
    };
    const viewport = result.cssLayoutViewport ?? result.layoutViewport;
    const content = result.cssContentSize ?? result.contentSize;
    if (!viewport) return null;
    const deviceScaleFactorResult = (await webContents.debugger.sendCommand('Runtime.evaluate', {
      expression: 'window.devicePixelRatio',
      returnByValue: true,
    })) as { result: { value?: number } };
    const deviceScaleFactor =
      typeof deviceScaleFactorResult.result.value === 'number'
        ? deviceScaleFactorResult.result.value
        : 1;
    return {
      viewportWidth: viewport.clientWidth,
      viewportHeight: viewport.clientHeight,
      deviceScaleFactor,
      contentWidth: content?.width ?? viewport.clientWidth,
      contentHeight: content?.height ?? viewport.clientHeight,
    };
  } catch {
    return null;
  }
}

/**
 * Parse PNG/JPEG header bytes to recover the rasterized image dimensions.
 * Avoids paying for a separate CDP roundtrip just to learn what we
 * already produced. PNG dimensions live at offset 16/20; JPEG SOF
 * markers carry them in the marker payload.
 */
export function decodeImageDimensions(
  format: 'png' | 'jpeg',
  buffer: Buffer,
): { width: number; height: number } | null {
  if (format === 'png') {
    if (buffer.length < 24) return null;
    if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < buffer.length - 9) {
    if (buffer[offset] !== 0xff) break;
    const marker = buffer[offset + 1];
    const segmentLength = buffer.readUInt16BE(offset + 2);
    const isStartOfFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isStartOfFrame) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + segmentLength;
  }
  return null;
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

interface DocumentRoot {
  root: { nodeId: number; backendNodeId: number };
}

interface QueriedNode {
  nodeId: number;
}

interface OuterHtml {
  outerHTML: string;
}

interface BoxModel {
  model: {
    width: number;
    height: number;
    border: number[];
    content: number[];
    margin: number[];
    padding: number[];
  };
}

/**
 * Selector spec parsed out of the user-supplied string. Supports the
 * standard CSS form plus convenience forms that match Playwright
 * vocabulary:
 *
 *   - `text="Cancel"` (or `text=Cancel`)         -> exact visible-text match
 *   - `text*="Cancel"` (or `text*=Cancel`)       -> substring visible-text match
 *   - `aria="Cancel"` (or `aria=Cancel`)         -> accessible name match
 *   - `:has-text("Cancel")`                       -> alias for text*=
 *   - `[role=dialog] button:has-text("Cancel")`   -> text*= among the elements
 *                                                    the CSS before it matches
 *
 * Anything that doesn't match those prefixes falls through to plain
 * CSS, so existing callers continue to work without changes.
 */
interface SelectorSpec {
  kind: 'css' | 'text' | 'text-contains' | 'aria';
  value: string;
  /**
   * `text-contains` only: the CSS written before a trailing `:has-text(...)`.
   * The text match runs over the elements it selects instead of the default
   * candidate pool, which is Playwright's meaning. It used to be dropped, so
   * `[role=dialog] button:has-text("Save")` matched a Save button anywhere.
   */
  scope?: string;
}

const TEXT_RE = /^text=(?:"([^"]*)"|'([^']*)'|(.+))$/;
const TEXT_CONTAINS_RE = /^text\*=(?:"([^"]*)"|'([^']*)'|(.+))$/;
const ARIA_RE = /^aria=(?:"([^"]*)"|'([^']*)'|(.+))$/;
const HAS_TEXT_RE = /:has-text\((?:"([^"]*)"|'([^']*)')\)/;

export function parseSelectorSpec(selector: string): SelectorSpec {
  const trimmed = selector.trim();
  let match = trimmed.match(TEXT_RE);
  if (match) return { kind: 'text', value: match[1] ?? match[2] ?? match[3] ?? '' };
  match = trimmed.match(TEXT_CONTAINS_RE);
  if (match) return { kind: 'text-contains', value: match[1] ?? match[2] ?? match[3] ?? '' };
  match = trimmed.match(ARIA_RE);
  if (match) return { kind: 'aria', value: match[1] ?? match[2] ?? match[3] ?? '' };
  match = trimmed.match(HAS_TEXT_RE);
  if (match) {
    const value = match[1] ?? match[2] ?? '';
    // A trailing `:has-text(...)` scopes the text match to the CSS before it.
    // One in the middle (`div:has-text("x") > button`) is not supported, and
    // keeps the old unscoped reading rather than guessing at a combinator.
    const matchIndex = match.index ?? 0;
    const isTrailing = matchIndex + match[0].length === trimmed.length;
    const scope = isTrailing ? hasTextScope(trimmed.slice(0, matchIndex)) : '';
    return scope ? { kind: 'text-contains', value, scope } : { kind: 'text-contains', value };
  }
  return { kind: 'css', value: trimmed };
}

/**
 * The scope CSS for the text written before a trailing `:has-text(...)`.
 * `button:has-text("x")` filters `button` itself. With whitespace or a
 * combinator before it, `:has-text` stands alone, as `*` does in CSS:
 * `[role=dialog] :has-text("x")` means elements inside the dialog, so the
 * scope is `[role=dialog] *`, never the dialog itself.
 */
function hasTextScope(prefix: string): string {
  const scope = prefix.trim();
  if (!scope) return '';
  return /[\s>+~]$/.test(prefix) ? `${scope} *` : scope;
}

/** The `document.querySelectorAll(...)` a text match walks: its scope, or the candidate pool. */
function textCandidatesJs(spec: SelectorSpec): string {
  return `document.querySelectorAll(${JSON.stringify(spec.scope ?? CANDIDATE_POOL_SELECTOR)})`;
}

interface EvaluateNodeResult {
  result: { objectId?: string; subtype?: string };
  exceptionDetails?: unknown;
}

async function resolveSelector(webContents: WebContents, selector: string): Promise<number | null> {
  const spec = parseSelectorSpec(selector);
  if (spec.kind === 'css') {
    const root = (await webContents.debugger.sendCommand('DOM.getDocument', {
      depth: 0,
    })) as DocumentRoot;
    const queried = (await webContents.debugger.sendCommand('DOM.querySelector', {
      nodeId: root.root.nodeId,
      selector: spec.value,
    })) as QueriedNode;
    return queried.nodeId || null;
  }
  const expression = buildSelectorExpression(spec);
  const evalResult = (await webContents.debugger.sendCommand('Runtime.evaluate', {
    expression,
    returnByValue: false,
  })) as EvaluateNodeResult;
  if (evalResult.exceptionDetails) return null;
  const objectId = evalResult.result?.objectId;
  if (!objectId || evalResult.result.subtype === 'null') return null;
  try {
    const nodeResult = (await webContents.debugger.sendCommand('DOM.requestNode', {
      objectId,
    })) as { nodeId: number };
    return nodeResult.nodeId || null;
  } finally {
    try {
      await webContents.debugger.sendCommand('Runtime.releaseObject', { objectId });
    } catch {
      // best-effort
    }
  }
}

/**
 * Whether a selector must name exactly one element a user could act on. The
 * primitives below default it to false, which is the old first-match reading:
 * the dev inspection bridge and every caller that does not ask keep it. The
 * shipped `kangentic_browser_*` tools pass true unless the agent opts out.
 */
export interface SelectorStrictness {
  strict?: boolean;
}

/**
 * Resolve the ONE element an action should target.
 *
 * Not strict: exactly `resolveSelector`, the first match in document order.
 *
 * Strict: one evaluate counts the matches a user could act on
 * (`buildActionableMatchesExpression`). One match comes back as the element
 * itself and is turned into a node id here, so the action lands on the element
 * that was counted. `DOM.querySelector` is never asked again, because its first
 * match can be a hidden duplicate that sits earlier in the document. Several
 * matches throw `AmbiguousSelectorError`, which `withGuest` reports as the
 * `ambiguous-selector` kind. When no match is actionable, the page answers with
 * the first match in document order, which is what `resolveSelector` would
 * pick, so strictness never turns a call that works today into a miss and a
 * miss costs one scan of the page, not two. A selector the page cannot
 * evaluate falls back to `resolveSelector`, which fails the way it always has.
 */
async function resolveActionTarget(
  webContents: WebContents,
  selector: string,
  strictness: SelectorStrictness = {},
): Promise<number | null> {
  if (!strictness.strict) return resolveSelector(webContents, selector);
  const spec = parseSelectorSpec(selector);
  const evalResult = (await webContents.debugger.sendCommand('Runtime.evaluate', {
    expression: buildActionableMatchesExpression(spec, AMBIGUOUS_CANDIDATE_LIMIT),
    returnByValue: false,
  })) as EvaluateNodeResult;
  const objectId = evalResult.result?.objectId;
  if (!objectId) {
    return evalResult.exceptionDetails ? resolveSelector(webContents, selector) : null;
  }
  // From here every path releases `objectId`, the thrown exception included.
  // The node branch repeats `resolveSelector`'s requestNode-then-release with
  // a `DOM.getDocument` first; keep the two in step.
  try {
    if (evalResult.exceptionDetails) return await resolveSelector(webContents, selector);
    if (evalResult.result.subtype === 'node') {
      // `DOM.requestNode` pushes a node id only once the DOM agent holds the
      // document, which a CSS resolve used to guarantee by calling
      // `DOM.getDocument` first. This path never did, so it asks here.
      await webContents.debugger.sendCommand('DOM.getDocument', { depth: 0 });
      const nodeResult = (await webContents.debugger.sendCommand('DOM.requestNode', {
        objectId,
      })) as { nodeId: number };
      return nodeResult.nodeId || null;
    }
    const described = (await webContents.debugger.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function () { return this; }',
      returnByValue: true,
    })) as { result?: { value?: { total?: unknown; candidates?: unknown } } };
    const ambiguity = described.result?.value;
    const candidates = parseSelectorCandidates(ambiguity?.candidates);
    // `total` reaches the agent's message, so a NaN or Infinity from a page
    // that patched the expression's builtins is read as no answer. A total of
    // two or more refuses even when no candidate survived the parse (on a deep
    // page every CSS path can pass CANDIDATE_SELECTOR_MAX_CHARS): acting on the
    // first match there is the silent pick strictness exists to stop.
    const total = ambiguity?.total;
    if (typeof total === 'number' && Number.isFinite(total) && total >= 2) {
      throw new AmbiguousSelectorError(selector, total, candidates);
    }
    return await resolveSelector(webContents, selector);
  } finally {
    try {
      await webContents.debugger.sendCommand('Runtime.releaseObject', { objectId });
    } catch {
      // report-ok: releasing a remote object the page may already have dropped; a miss leaks one handle until the page navigates
    }
  }
}

/**
 * Candidate pool for `text=` / `text*=` matching, shared by
 * `buildSelectorExpression` (first match) and `buildSelectorAllExpression`
 * (all matches) so the two paths cannot drift. Favors interactive / labeled
 * elements so a parent wrapper does not over-match; missing a candidate is
 * better than a benign over-match because the agent gets a clear "not found".
 */
const CANDIDATE_POOL_SELECTOR =
  'button, a, input, textarea, select, label, summary, [role], [aria-label], [aria-labelledby], [contenteditable="true"]';

/**
 * Content-named element pool for `aria=` matching: elements whose accessible
 * name derives from their text content per WAI-ARIA (button, link, heading,
 * etc.). Shared by both selector builders so the single-match and all-match
 * aria paths cannot drift.
 */
const ARIA_CONTENT_NAME_SELECTOR =
  'button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], h1, h2, h3, h4, h5, h6';

export function buildSelectorExpression(spec: SelectorSpec): string {
  const targetLiteral = JSON.stringify(spec.value);
  const candidatesJs = textCandidatesJs(spec);
  if (spec.kind === 'text') {
    return `(() => {
      const target = ${targetLiteral};
      for (const element of ${candidatesJs}) {
        const ariaLabel = element.getAttribute('aria-label');
        const visibleText = (ariaLabel ?? element.innerText ?? element.textContent ?? '').trim();
        if (visibleText === target) return element;
      }
      return null;
    })()`;
  }
  if (spec.kind === 'text-contains') {
    return `(() => {
      const target = ${targetLiteral};
      for (const element of ${candidatesJs}) {
        const ariaLabel = element.getAttribute('aria-label');
        const visibleText = (ariaLabel ?? element.innerText ?? element.textContent ?? '').trim();
        if (visibleText.includes(target)) return element;
      }
      return null;
    })()`;
  }
  // aria=: prefer aria-label, fall back to text content for unlabeled
  // elements whose name derives from their content per the WAI-ARIA spec
  // (button, link, heading, etc.).
  return `(() => {
    const target = ${targetLiteral};
    for (const element of document.querySelectorAll('[aria-label]')) {
      if ((element.getAttribute('aria-label') ?? '').trim() === target) return element;
    }
    for (const element of document.querySelectorAll(${JSON.stringify(ARIA_CONTENT_NAME_SELECTOR)})) {
      const visibleText = (element.innerText ?? element.textContent ?? '').trim();
      if (visibleText === target) return element;
    }
    return null;
  })()`;
}

/**
 * The expression that collects EVERY element matching `spec`, in document
 * order, as an array. It reads the match text from a `target` binding the
 * caller's wrapper declares. Shared by `buildSelectorAllExpression` and
 * `buildActionableMatchesExpression` so the two cannot disagree about what a
 * selector matches.
 */
function buildCollectExpression(spec: SelectorSpec): string {
  if (spec.kind === 'css') {
    return 'Array.from(document.querySelectorAll(target))';
  }
  if (spec.kind === 'text' || spec.kind === 'text-contains') {
    const comparison = spec.kind === 'text' ? 'visibleText === target' : 'visibleText.includes(target)';
    return `Array.from(${textCandidatesJs(spec)}).filter((element) => {
        const ariaLabel = element.getAttribute('aria-label');
        const visibleText = (ariaLabel ?? element.innerText ?? element.textContent ?? '').trim();
        return ${comparison};
      })`;
  }
  // aria=: aria-label matches first, then content-derived names, deduped.
  return `(() => {
        const matched = new Set();
        for (const element of document.querySelectorAll('[aria-label]')) {
          if ((element.getAttribute('aria-label') ?? '').trim() === target) matched.add(element);
        }
        for (const element of document.querySelectorAll(${JSON.stringify(ARIA_CONTENT_NAME_SELECTOR)})) {
          const visibleText = (element.innerText ?? element.textContent ?? '').trim();
          if (visibleText === target) matched.add(element);
        }
        return Array.from(matched);
      })()`;
}

/**
 * The expression strict resolution evaluates (`resolveActionTarget`). It keeps
 * only the matches a user could act on, then answers with:
 *
 *   - the ONE element, when exactly one remains (so the caller clicks the
 *     element it counted, never a re-resolved first match);
 *   - the first match in document order, when matches exist but none is
 *     actionable (the element `resolveSelector` would pick, so strictness never
 *     turns a working call into a miss), or `null` when nothing matches;
 *   - a plain `{ total, candidates }` object, when several do.
 *
 * "Could act on" means connected, laid out with a non-zero box, not
 * `visibility: hidden`, and not inside an `inert` subtree. A hidden mobile-nav
 * duplicate therefore does not make a selector ambiguous. `aria-hidden` is not
 * a filter: it hides an element from assistive technology, not from a click.
 *
 * For the text and aria kinds, a match that CONTAINS another match is dropped
 * in favour of the inner one. The candidate pool includes `[role]`, so a
 * `[role=dialog]` whose text includes "Save" matches `text*="Save"` beside its
 * own Save button. CSS matches are left alone: a nested CSS match is a
 * genuinely different element the caller's selector named. The containing
 * matches are found in one walk up from each match, not by comparing every
 * pair, so a broad text match on a large page stays linear.
 */
export function buildActionableMatchesExpression(spec: SelectorSpec, candidateLimit: number): string {
  const keptExpr = spec.kind === 'css'
    ? 'actionable'
    : `(() => {
      const ancestorsOfMatches = new Set();
      for (const element of actionable) {
        let ancestor = element.parentElement;
        while (ancestor && !ancestorsOfMatches.has(ancestor)) {
          ancestorsOfMatches.add(ancestor);
          ancestor = ancestor.parentElement;
        }
      }
      return actionable.filter((element) => !ancestorsOfMatches.has(element));
    })()`;
  return `(() => {
    const target = ${JSON.stringify(spec.value)};
    const all = ${buildCollectExpression(spec)};
    const actionable = all.filter((element) => {
      if (!element.isConnected) return false;
      if (element.getClientRects().length === 0) return false;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(element);
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (element.closest('[inert]')) return false;
      return true;
    });
    const kept = ${keptExpr};
    if (kept.length === 0) return all.length > 0 ? all[0] : null;
    if (kept.length === 1) return kept[0];
    const cssPath = (element) => {
      const segments = [];
      let node = element;
      while (node && node.nodeType === 1 && node !== document.documentElement) {
        if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
          segments.unshift('#' + CSS.escape(node.id));
          return segments.join(' > ');
        }
        const parent = node.parentElement;
        const tag = node.tagName.toLowerCase();
        if (!parent) {
          segments.unshift(tag);
          return segments.join(' > ');
        }
        const sameTag = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
        segments.unshift(sameTag.length > 1 ? tag + ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')' : tag);
        node = parent;
      }
      segments.unshift('html');
      return segments.join(' > ');
    };
    // A candidate the page cannot describe is null, never a throw: a form's
    // named controls shadow its own properties (<input name="tagName"> makes
    // form.tagName that input), and a throw here would read as an
    // unevaluable selector and fall back to the first match. The parser drops
    // a null entry, and a total of two or more still refuses.
    const candidates = kept.slice(0, ${candidateLimit}).map((element, index) => {
      try {
        return describeCandidate(element, index);
      } catch (error) {
        return null;
      }
    });
    return { total: kept.length, candidates };
    function describeCandidate(element, index) {
      const rect = element.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      let topmost = null;
      if (centerX >= 0 && centerY >= 0 && centerX < window.innerWidth && centerY < window.innerHeight) {
        const hit = document.elementFromPoint(centerX, centerY);
        topmost = !!hit && (hit === element || element.contains(hit));
      }
      const label = element.getAttribute('aria-label');
      const text = (label ?? element.innerText ?? element.textContent ?? '').replace(/\\s+/g, ' ').trim();
      return {
        index,
        tag: element.tagName.toLowerCase(),
        text: text.length > 80 ? text.slice(0, 80) : text,
        id: element.id || null,
        role: element.getAttribute('role'),
        ariaLabel: label,
        name: element.getAttribute('name'),
        inDialog: !!element.closest('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'),
        topmost,
        box: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        selector: cssPath(element),
      };
    }
  })()`;
}

/**
 * Build a single self-contained expression that measures EVERY element
 * matching `spec` (unlike `buildSelectorExpression`, which returns the
 * first match). Evaluated once via `Runtime.evaluate` so N elements cost
 * one CDP round-trip. `attributes` / `outerHTML` are included only when
 * requested to keep multi-element payloads lean. Pure + exported so the
 * collection logic is unit-testable without a live window.
 */
export function buildSelectorAllExpression(
  spec: SelectorSpec,
  opts: { includeHtml: boolean; includeAttributes: boolean; limit: number; htmlMaxChars: number },
): string {
  const collectExpr = buildCollectExpression(spec);
  return `(() => {
    const target = ${JSON.stringify(spec.value)};
    const LIMIT = ${opts.limit};
    const HTML_MAX = ${opts.htmlMaxChars};
    const INCLUDE_HTML = ${opts.includeHtml ? 'true' : 'false'};
    const INCLUDE_ATTRS = ${opts.includeAttributes ? 'true' : 'false'};
    const all = ${collectExpr};
    const total = all.length;
    const elements = all.slice(0, LIMIT).map((element, index) => {
      const rect = element.getBoundingClientRect();
      const entry = {
        index,
        tag: element.tagName.toLowerCase(),
        box: {
          x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left,
        },
      };
      if (INCLUDE_ATTRS) {
        const attributes = {};
        for (const attribute of element.attributes) attributes[attribute.name] = attribute.value;
        entry.attributes = attributes;
      }
      if (INCLUDE_HTML) {
        const html = element.outerHTML ?? '';
        entry.outerHTML = html.length > HTML_MAX ? html.slice(0, HTML_MAX) : html;
        if (html.length > HTML_MAX) entry.outerHTMLTruncated = true;
      }
      return entry;
    });
    return {
      selector: target,
      kind: ${JSON.stringify(spec.kind)},
      total,
      returned: elements.length,
      truncated: total > elements.length,
      elements,
    };
  })()`;
}

/**
 * Measure every element matching `selector` in one round-trip. Returns
 * the raw `runtimeEvaluate` envelope so callers can distinguish an
 * evaluation error (invalid selector) from an empty match set.
 */
export async function queryAllElements(
  webContents: WebContents,
  selector: string,
  opts: { includeHtml: boolean; includeAttributes: boolean; limit: number; htmlMaxChars: number },
): Promise<{ value: QueryAllResult | null; error: string | null }> {
  const spec = parseSelectorSpec(selector);
  const expression = buildSelectorAllExpression(spec, opts);
  return runtimeEvaluate<QueryAllResult>(webContents, expression);
}

export async function getOuterHtml(
  webContents: WebContents,
  selector: string,
): Promise<string | null> {
  const nodeId = await resolveSelector(webContents, selector);
  if (!nodeId) return null;
  return getOuterHtmlByNodeId(webContents, nodeId);
}

export async function getOuterHtmlByNodeId(
  webContents: WebContents,
  nodeId: number,
): Promise<string | null> {
  const result = (await webContents.debugger.sendCommand('DOM.getOuterHTML', {
    nodeId,
  })) as OuterHtml;
  return result.outerHTML ?? null;
}

export async function getBoundingBox(
  webContents: WebContents,
  selector: string,
): Promise<BoxModel['model'] | null> {
  const nodeId = await resolveSelector(webContents, selector);
  if (!nodeId) return null;
  return getBoundingBoxByNodeId(webContents, nodeId);
}

export async function getBoundingBoxByNodeId(
  webContents: WebContents,
  nodeId: number,
): Promise<BoxModel['model'] | null> {
  try {
    const result = (await webContents.debugger.sendCommand('DOM.getBoxModel', {
      nodeId,
    })) as BoxModel;
    return result.model;
  } catch {
    return null;
  }
}

/**
 * Public selector resolver. Useful when callers want to do multiple CDP
 * operations against the same element without re-running DOM.querySelector
 * each time. Returns null when the selector doesn't match.
 */
export async function resolveSelectorPublic(
  webContents: WebContents,
  selector: string,
): Promise<number | null> {
  return resolveSelector(webContents, selector);
}

export async function getComputedStyle(
  webContents: WebContents,
  selector: string,
): Promise<Record<string, string> | null> {
  const nodeId = await resolveSelector(webContents, selector);
  if (!nodeId) return null;
  try {
    const result = (await webContents.debugger.sendCommand(
      'CSS.getComputedStyleForNode',
      { nodeId },
    )) as { computedStyle: { name: string; value: string }[] };
    const out: Record<string, string> = {};
    for (const entry of result.computedStyle) out[entry.name] = entry.value;
    return out;
  } catch {
    return null;
  }
}

export async function getAccessibilityTree(
  webContents: WebContents,
): Promise<unknown> {
  try {
    return await webContents.debugger.sendCommand('Accessibility.getFullAXTree');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Input (mouse + keyboard)
// ---------------------------------------------------------------------------

export type MouseEventType = 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
export type MouseButton = 'none' | 'left' | 'middle' | 'right';

export interface MouseEventOptions {
  type: MouseEventType;
  x: number;
  y: number;
  button?: MouseButton;
  /**
   * The buttons held during the event (left = 1), as `PointerEvent.buttons`
   * reports them. Chromium does not track a press across CDP events, so a move
   * that leaves this out reports no button held, even mid-drag.
   */
  buttons?: number;
  clickCount?: number;
  /** `mouseWheel` only: the scroll delta in CSS pixels. Ignored otherwise. */
  deltaX?: number;
  deltaY?: number;
}

export async function dispatchMouseEvent(
  webContents: WebContents,
  options: MouseEventOptions,
): Promise<void> {
  // A wheel event is a POINTER event with no button, like a move: Chromium
  // rejects `Input.dispatchMouseEvent` outright if `mouseWheel` arrives
  // carrying `button: 'left'`, and the deltas are required rather than
  // optional for it.
  assertMayActOnPage('dispatchMouseEvent');
  const pressless = options.type === 'mouseMoved' || options.type === 'mouseWheel';
  await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: options.type,
    x: options.x,
    y: options.y,
    button: options.button ?? (pressless ? 'none' : 'left'),
    ...(options.buttons !== undefined ? { buttons: options.buttons } : {}),
    clickCount: options.clickCount ?? (pressless ? 0 : 1),
    ...(options.type === 'mouseWheel'
      ? { deltaX: options.deltaX ?? 0, deltaY: options.deltaY ?? 0 }
      : {}),
  });
}

/**
 * How long a mouse move waits for its acknowledgement before the sequence
 * carries on. Chromium queues a mouse move until the next animation frame, so
 * a visible window acknowledges it within one frame (16ms at 60Hz) and this
 * bound never fires there: the move still precedes the press by a frame and a
 * hover-gated element still renders open before the press lands, exactly as
 * before. A hidden window (minimized, or fully occluded, which is where a
 * preview an agent is driving usually sits) produces no frames, and the
 * acknowledgement then waits on a fallback timer instead. Measured on
 * Electron 41 with the window minimized: 5.0s per selector click, every one
 * reported as a timeout at the MCP layer even though each landed, while a
 * coordinate click (no move) took 1-3ms; a drag paid the same 5s per
 * intermediate step. The move stays queued after the bound and is dispatched
 * in order when the press or release flushes the queue, so nothing is lost.
 *
 * A bounded wait rather than no wait at all: un-awaited moves sent back to
 * back arrive inside one frame, where Chromium coalesces consecutive moves
 * into one, which would change what a drag-and-drop library sees in a VISIBLE
 * window. The bound leaves the visible case byte-identical.
 */
const MOUSE_MOVE_ACK_TIMEOUT_MS = 100;

/** A drag's moves hold the left button, the way a real drag reports it. */
const LEFT_HELD: Pick<MouseEventOptions, 'button' | 'buttons'> = { button: 'left', buttons: 1 };

async function dispatchMouseMoveBounded(
  webContents: WebContents,
  x: number,
  y: number,
  held: Pick<MouseEventOptions, 'button' | 'buttons'> = {},
): Promise<void> {
  // Before the swallowed promise below, so an observe-tier caller fails loudly
  // here rather than having its refusal eaten by the catch.
  assertMayActOnPage('dispatchMouseMoveBounded');
  // The catch is required: a move whose acknowledgement outlives the bound
  // can still reject later (the window closing mid-sequence), and by then
  // nothing awaits it, so it would surface as an unhandled rejection in main.
  const acknowledged = dispatchMouseEvent(webContents, { type: 'mouseMoved', x, y, ...held }).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, MOUSE_MOVE_ACK_TIMEOUT_MS);
  });
  try {
    await Promise.race([acknowledged, bounded]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Bring an element into the viewport before it is measured or clicked.
 *
 * REQUIRED, not an optimization. `Input.dispatchMouseEvent` takes coordinates
 * relative to the VIEWPORT, while `DOM.getBoxModel` measures in page space - so
 * for anything below the fold the click was dispatched at a y far outside the
 * viewport and simply never landed. Measured on a real page: an element 11,122px
 * down reported that exact y, the click reported success, and the page did not
 * react at all. That is the worst shape a bug can take here, because the tool
 * told the agent it had clicked.
 *
 * Best-effort: a node that cannot be scrolled (detached, `display: none`) just
 * leaves the caller measuring what it would have measured anyway, and the caller
 * still reports honestly from the box it gets back.
 */
async function scrollNodeIntoView(webContents: WebContents, nodeId: number): Promise<void> {
  // Outside the try: a scroll moves the page the user is looking at, so an
  // observe-tier caller is a defect to surface, not a best-effort miss.
  assertMayActOnPage('scrollNodeIntoView');
  try {
    await webContents.debugger.sendCommand('DOM.scrollIntoViewIfNeeded', { nodeId });
  } catch {
    // best-effort
  }
}

/** Centroid of a box-model content quad: x0,y0, x1,y1, x2,y2, x3,y3
 *  (top-left, top-right, bottom-right, bottom-left). */
function contentCentroid(box: BoxModel['model']): { x: number; y: number } | null {
  if (!box || !Array.isArray(box.content) || box.content.length < 8) return null;
  return {
    x: (box.content[0] + box.content[4]) / 2,
    y: (box.content[1] + box.content[5]) / 2,
  };
}

/**
 * Scroll an element into view and return the viewport centroid to click.
 * Returns null when the selector does not resolve or cannot be measured.
 */
async function resolveClickPoint(
  webContents: WebContents,
  selector: string,
  strictness: SelectorStrictness = {},
): Promise<{ x: number; y: number } | null> {
  const nodeId = await resolveActionTarget(webContents, selector, strictness);
  if (!nodeId) return null;
  await scrollNodeIntoView(webContents, nodeId);
  // Measured AFTER the scroll: the box is only meaningful once the element is
  // actually in the viewport the click coordinates address.
  const box = await getBoundingBoxByNodeId(webContents, nodeId);
  if (!box) return null;
  return contentCentroid(box);
}

/** The button a click presses. */
export type ClickButton = 'left' | 'right' | 'middle';

/** Each button's bit in `PointerEvent.buttons`. */
const BUTTON_MASK: Record<ClickButton, number> = { left: 1, right: 2, middle: 4 };

/**
 * Press and release one button at a viewport point.
 *
 * A left click sends exactly the two events it always has, with no `button`
 * or `buttons` field, so every page that worked before sees the same input.
 * A right or middle press names its button and holds its bit in `buttons`,
 * and the release names the button with nothing left held, which is what a
 * real pointer reports. A right press is what makes Chromium fire a real
 * `contextmenu` (on the press on macOS and Linux, on the release on Windows).
 */
export async function pressAndRelease(
  webContents: WebContents,
  point: { x: number; y: number },
  button: ClickButton = 'left',
): Promise<void> {
  assertMayActOnPage('pressAndRelease');
  if (button === 'left') {
    await dispatchMouseEvent(webContents, { type: 'mousePressed', x: point.x, y: point.y });
    await dispatchMouseEvent(webContents, { type: 'mouseReleased', x: point.x, y: point.y });
    return;
  }
  await dispatchMouseEvent(webContents, {
    type: 'mousePressed', x: point.x, y: point.y, button, buttons: BUTTON_MASK[button],
  });
  await dispatchMouseEvent(webContents, {
    type: 'mouseReleased', x: point.x, y: point.y, button, buttons: 0,
  });
}

export async function clickAtCenterOfSelector(
  webContents: WebContents,
  selector: string,
  strictness: SelectorStrictness = {},
  button: ClickButton = 'left',
): Promise<boolean> {
  const point = await resolveClickPoint(webContents, selector, strictness);
  if (!point) return false;
  // A `mouseMoved` before the press, which a real pointer always produces.
  // Without it a page never sees `mouseover` / `mouseenter`, so hover-gated UI
  // (dropdown menus, hover-revealed action buttons, tooltips) is not open when
  // the press arrives and the click hits whatever is underneath instead.
  await dispatchMouseMoveBounded(webContents, point.x, point.y);
  await pressAndRelease(webContents, point, button);
  return true;
}

/**
 * Move the pointer over an element without pressing.
 *
 * `click` already sends a `mouseMoved` before its press, for the same reason
 * this exists standalone: hover-gated UI (a dropdown, a tooltip, a
 * hover-revealed button) is not open until the pointer arrives. Verifying that
 * UI is a separate act from clicking it, and there was no way to do it.
 */
export async function hoverSelector(
  webContents: WebContents,
  selector: string,
  strictness: SelectorStrictness = {},
): Promise<boolean> {
  const point = await resolveClickPoint(webContents, selector, strictness);
  if (!point) return false;
  await dispatchMouseMoveBounded(webContents, point.x, point.y);
  return true;
}

/**
 * Scroll the page, or an element, by a wheel delta.
 *
 * The family had no scroll at all until a live agent run hit it: `eval`
 * (`window.scrollBy`) is gated off by default, and the only key that moved the
 * page was ArrowDown at about 40px a press, so "scroll down 600px" was fifteen
 * calls. `mouseWheel` is the primitive a real wheel produces, and it was
 * already MEASURED working against a guest during the lane spike (see
 * `browser-lane-manager.ts`) - it simply had no caller.
 *
 * Dispatched at an element's centroid when a selector is given, so a scrollable
 * panel scrolls rather than the page behind it. With no selector it goes to the
 * viewport centre, which is where a user's pointer effectively is for a page
 * scroll.
 */
export async function scrollBy(
  webContents: WebContents,
  options: { selector?: string; deltaX?: number; deltaY?: number } & SelectorStrictness,
): Promise<boolean> {
  let point: { x: number; y: number };
  if (options.selector) {
    const resolved = await resolveClickPoint(webContents, options.selector, { strict: options.strict });
    if (!resolved) return false;
    point = resolved;
  } else {
    const metrics = await getLayoutMetrics(webContents);
    // Falls back to a modest fixed point rather than refusing: a guest that
    // cannot report metrics can still be scrolled, and the centre of a small
    // viewport is inside every larger one.
    point = metrics
      ? { x: Math.round(metrics.viewportWidth / 2), y: Math.round(metrics.viewportHeight / 2) }
      : { x: 200, y: 200 };
  }
  await dispatchMouseEvent(webContents, {
    type: 'mouseWheel',
    x: point.x,
    y: point.y,
    deltaX: options.deltaX ?? 0,
    deltaY: options.deltaY ?? 0,
  });
  return true;
}

/**
 * Choose an option in a native `<select>`.
 *
 * Click cannot do this, which is why it needs its own primitive: the dropdown
 * a `<select>` opens is OS chrome drawn outside the page, so a synthesized
 * mouse press reaches the control and then has nothing to aim at. Any form
 * with a dropdown was untestable.
 *
 * Sets the value and fires `input` + `change`, which is what a real choice
 * produces and what every framework listens for. `Runtime.callFunctionOn`
 * against the resolved node rather than a page-wide evaluate, so this stays a
 * scoped DOM operation on one element and does NOT need the `eval` capability
 * - the same reasoning that lets `type` write text without it.
 */
export async function selectOptionOnSelector(
  webContents: WebContents,
  selector: string,
  choice: { value?: string; label?: string; index?: number },
  strictness: SelectorStrictness = {},
): Promise<{ ok: true; value: string } | { ok: false; reason: 'not-found' | 'not-a-select' | 'no-match' }> {
  assertMayActOnPage('selectOptionOnSelector');
  const nodeId = await resolveActionTarget(webContents, selector, strictness);
  if (!nodeId) return { ok: false, reason: 'not-found' };
  let objectId: string | undefined;
  try {
    const resolved = (await webContents.debugger.sendCommand('DOM.resolveNode', { nodeId })) as {
      object?: { objectId?: string };
    };
    objectId = resolved.object?.objectId;
  } catch {
    return { ok: false, reason: 'not-found' };
  }
  if (!objectId) return { ok: false, reason: 'not-found' };

  const declaration = `function (value, label, index) {
    if (this.tagName !== 'SELECT') return { ok: false, reason: 'not-a-select' };
    var options = Array.prototype.slice.call(this.options);
    var match = null;
    if (typeof index === 'number') match = options[index] || null;
    else if (typeof value === 'string') match = options.filter(function (o) { return o.value === value; })[0] || null;
    else if (typeof label === 'string') match = options.filter(function (o) { return o.text.trim() === label.trim(); })[0] || null;
    if (!match) return { ok: false, reason: 'no-match' };
    this.value = match.value;
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: match.value };
  }`;
  try {
    const result = (await webContents.debugger.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: declaration,
      arguments: [{ value: choice.value }, { value: choice.label }, { value: choice.index }],
      returnByValue: true,
    })) as { result?: { value?: { ok: boolean; reason?: string; value?: string } } };
    const value = result.result?.value;
    if (!value || !value.ok) {
      return { ok: false, reason: value?.reason === 'not-a-select' ? 'not-a-select' : 'no-match' };
    }
    return { ok: true, value: value.value ?? '' };
  } catch {
    return { ok: false, reason: 'not-found' };
  }
}

export async function dragFromTo(
  webContents: WebContents,
  fromSelector: string,
  toSelector: string,
  options: { steps?: number } & SelectorStrictness = {},
): Promise<boolean> {
  const strictness: SelectorStrictness = { strict: options.strict };
  // Same viewport-coordinate requirement as a click: measure only after both
  // ends are scrolled into view, or a drag involving anything below the fold
  // silently does nothing. Source first, then target, because scrolling to the
  // target can move the source - so the source is re-measured last, once the
  // page has settled where the drag will actually run.
  //
  // A node id is only valid until the next `DOM.getDocument`, which re-issues
  // every id, and a CSS resolve calls it each time. So the source id is
  // resolved twice: once to scroll it, and again after the target has been
  // resolved and scrolled, right before it is measured. Holding the first id
  // across the target's resolve made every two-selector drag fail with
  // "selector did not match" (the stale id's box read as null), which the
  // caller could not tell apart from a real miss.
  const scrolledFromNodeId = await resolveActionTarget(webContents, fromSelector, strictness);
  if (!scrolledFromNodeId) return false;
  await scrollNodeIntoView(webContents, scrolledFromNodeId);
  const toNodeId = await resolveActionTarget(webContents, toSelector, strictness);
  if (!toNodeId) return false;
  await scrollNodeIntoView(webContents, toNodeId);
  const toBox = await getBoundingBoxByNodeId(webContents, toNodeId);
  const fromNodeId = await resolveActionTarget(webContents, fromSelector, strictness);
  if (!fromNodeId) return false;
  const fromBox = await getBoundingBoxByNodeId(webContents, fromNodeId);
  const source = fromBox ? contentCentroid(fromBox) : null;
  const target = toBox ? contentCentroid(toBox) : null;
  if (!source || !target) return false;
  const sourceX = source.x;
  const sourceY = source.y;
  const targetX = target.x;
  const targetY = target.y;
  const steps = Math.max(2, options.steps ?? 10);

  // Every event names the buttons held through it. Without that the moves
  // report no button down, and a page that ends a drag on a buttonless move
  // (Kangentic's own resize gate does) sees the drag end at its first step.
  await dispatchMouseEvent(webContents, { type: 'mousePressed', x: sourceX, y: sourceY, buttons: 1 });
  for (let stepIndex = 1; stepIndex <= steps; stepIndex++) {
    const fraction = stepIndex / steps;
    // Bounded per step (see MOUSE_MOVE_ACK_TIMEOUT_MS): a ten-step drag in a
    // hidden window took 50s with each step awaiting its frame.
    await dispatchMouseMoveBounded(
      webContents,
      sourceX + (targetX - sourceX) * fraction,
      sourceY + (targetY - sourceY) * fraction,
      LEFT_HELD,
    );
  }
  await dispatchMouseEvent(webContents, { type: 'mouseReleased', x: targetX, y: targetY, buttons: 0 });
  return true;
}

/**
 * Drop OS files on an element, the way a drag out of the file manager lands.
 *
 * `Input.dispatchDragEvent` carries a `DragData` whose `files` are absolute
 * paths; Chromium turns them into the real `File` objects a page's `drop`
 * handler reads from `dataTransfer.files`, each backed by its path, which is
 * what Electron's `webUtils.getPathForFile` resolves. That is the one hop no
 * in-page simulation can reach: a `new File()` dispatched from script has no
 * path, and the bridge object is frozen, so it could never be faked.
 *
 * The three events mirror a real drag. `dragEnter` is what lets a page arm a
 * drop target at all (Kangentic's terminal overlay switches its
 * `pointer-events` on the document's `dragenter`), `dragOver` is what sets
 * the drop effect, and `drop` delivers the files. Each is dispatched at the
 * element's viewport centroid, after the scroll-into-view every other input
 * helper here performs, for the same below-the-fold reason.
 */
export async function dropFilesOnSelector(
  webContents: WebContents,
  selector: string,
  filePaths: readonly string[],
  strictness: SelectorStrictness = {},
): Promise<boolean> {
  assertMayActOnPage('dropFilesOnSelector');
  const point = await resolveClickPoint(webContents, selector, strictness);
  if (!point) return false;
  // dragOperationsMask 1 = copy, the operation a file-manager drag offers.
  const data = { items: [], files: [...filePaths], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
    await webContents.debugger.sendCommand('Input.dispatchDragEvent', {
      type,
      x: point.x,
      y: point.y,
      data,
    });
  }
  return true;
}

export interface KeyEventOptions {
  type: 'keyDown' | 'keyUp' | 'char' | 'rawKeyDown';
  text?: string;
  unmodifiedText?: string;
  key?: string;
  code?: string;
  windowsVirtualKeyCode?: number;
  modifiers?: number;
}

/**
 * Send one key event, or throw `KeyboardFocusNotInGuestError` without sending
 * it when keyboard focus is in the guest's host.
 *
 * Every key the driver sends passes through here (`typeText`,
 * `dispatchKeypress`, and the tools' own Backspace), so this is the one place
 * that stops an agent's key landing in the user's terminal. The check and the
 * `sendCommand` call run in the same turn with no `await` between them, so
 * focus cannot move between the answer and the hand-off. Each
 * event is checked, not just the first, so a user who clicks into their
 * terminal partway through a `type` stops the rest of the text rather than
 * receiving it. See `keyboard-focus.ts`.
 */
export async function dispatchKeyEvent(
  webContents: WebContents,
  options: KeyEventOptions,
): Promise<void> {
  assertMayActOnPage('dispatchKeyEvent');
  if (keyboardFocusIsInHost(webContents)) throw new KeyboardFocusNotInGuestError();
  await webContents.debugger.sendCommand('Input.dispatchKeyEvent', options);
}

/**
 * Type a string, one character at a time, as a real keyboard would.
 *
 * Each character is a `keyDown` CARRYING its text, then a `keyUp`, which is how
 * Chromium's own keyboard and Puppeteer deliver a keystroke. The keyDown fires
 * the page's `keydown` handlers first, so React inputs that filter keys,
 * search-as-you-type boxes, per-keystroke validation and editor hotkeys all
 * react, and it inserts the text only if no handler called `preventDefault`.
 *
 * DO NOT SPLIT THE TEXT ONTO A SEPARATE `char` EVENT. It was split once, as
 * keyDown (no text) / char (the text) / keyUp, on the reasoning that a keyDown
 * with text inserts by itself. Measured on Electron 41 against a live guest
 * (task #720), the split broke three things:
 *  - the `char` inserted even after a keydown handler cancelled the key, so a
 *    field that filters keys received them anyway;
 *  - a page that handles printable keys on keydown got every character TWICE.
 *    xterm.js does, which covers Kangentic's own terminal;
 *  - a newline lost its Enter: `"query\n"` submitted no form, and `"a\nb"`
 *    reached a textarea as `ab`.
 * Plain inputs, `input` events, contenteditable and non-ASCII text behaved the
 * same under both encodings.
 *
 * A newline is Enter carrying `\r`, the text a real Enter produces. A `\r\n`
 * pair is one newline, so a CRLF line ending presses Enter once and submits a
 * form once. Other special keys (Tab, arrows) go through `dispatchKeypress`,
 * which owns the virtual-key-code mapping.
 */
export async function typeText(webContents: WebContents, text: string): Promise<void> {
  for (const character of text.replace(/\r\n/g, '\n')) {
    const keyIdentity = printableKeyIdentity(character);
    const insertedText = character === '\n' ? '\r' : character;
    await dispatchKeyEvent(webContents, {
      type: 'keyDown',
      ...keyIdentity,
      text: insertedText,
      unmodifiedText: insertedText,
    });
    await dispatchKeyEvent(webContents, { type: 'keyUp', ...keyIdentity });
  }
}

/**
 * `key` / `code` / `windowsVirtualKeyCode` for a printable character, so a
 * page's `keydown` handler sees a plausible event rather than an empty one.
 *
 * Only letters, digits, and Enter get a real `code`. Everything else (symbols,
 * punctuation, non-Latin text) carries `key` alone, which is what handlers keying
 * off `event.key` read. A full physical-layout map would be a lie for any non-US
 * keyboard, so it is deliberately not attempted.
 *
 * NEVER derive a virtual-key code from the character code of punctuation. The
 * two only coincide for letters, digits and space; below 48 they land on
 * navigation keys (`.` is 46, VK_DELETE; `-` is 45, VK_INSERT; `(` is 40,
 * VK_DOWN), and Chromium honored those over the text: every `.` in a typed URL
 * or email arrived as Delete and inserted nothing.
 */
function printableKeyIdentity(character: string): {
  key: string;
  code?: string;
  windowsVirtualKeyCode?: number;
} {
  if (character === '\n' || character === '\r') {
    return { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  }
  const upper = character.toUpperCase();
  if (character >= 'a' && character <= 'z') {
    return { key: character, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  }
  if (character >= 'A' && character <= 'Z') {
    return { key: character, code: `Key${character}`, windowsVirtualKeyCode: character.charCodeAt(0) };
  }
  if (character >= '0' && character <= '9') {
    return { key: character, code: `Digit${character}`, windowsVirtualKeyCode: character.charCodeAt(0) };
  }
  if (character === ' ') return { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
  return { key: character };
}

/**
 * Parse a chord like `Ctrl+Shift+P` and dispatch the keyDown / keyUp
 * pair. Single-character segments fall through to `typeText` so
 * `dispatchKeypress('a')` types the letter.
 */
export async function dispatchKeypress(
  webContents: WebContents,
  combo: string,
): Promise<boolean> {
  const parsed = parseKeyCombo(combo);
  if (!parsed) return false;
  const { target, modifierFlags, special } = parsed;

  if (special) {
    // A key that produces text carries it on the keyDown, exactly as `typeText`
    // does, so Enter submits a form and starts a textarea line the way a real
    // Enter does. Without it Enter reached a form's input and submitted
    // nothing (measured, task #720). Only Shift keeps the text: any other
    // modifier makes the press a shortcut, which types nothing on a real
    // keyboard either.
    const producesText = special.text !== undefined && (modifierFlags & ~MODIFIER_FLAGS.Shift) === 0;
    await dispatchKeyEvent(webContents, {
      type: 'keyDown',
      key: special.key,
      code: special.code,
      windowsVirtualKeyCode: special.vk,
      modifiers: modifierFlags,
      ...(producesText ? { text: special.text, unmodifiedText: special.text } : {}),
    });
    await dispatchKeyEvent(webContents, {
      type: 'keyUp',
      key: special.key,
      code: special.code,
      windowsVirtualKeyCode: special.vk,
      modifiers: modifierFlags,
    });
    return true;
  }

  if (target.length === 1) {
    if (modifierFlags === 0) {
      await typeText(webContents, target);
      return true;
    }
    const upper = target.toUpperCase();
    // The real key's `code` and virtual-key code (`chordKeyIdentity`), so a chord
    // on a digit or a punctuation key reaches a page the way the physical press does.
    const { code, vk } = chordKeyIdentity(target);
    // Shift alone PRODUCES TEXT; Ctrl / Alt / Meta do not.
    //
    // Without this, `Shift+a` sent a keyDown/keyUp pair carrying no `text` and
    // typed nothing at all - silently, while the tool reported success. That
    // contradicts this function's own contract, where a bare `a` types the
    // letter. A shortcut chord (`Ctrl+a`, `Meta+s`) correctly stays text-free:
    // inserting a character there would be wrong.
    //
    // Scoped to ASCII letters deliberately. `Shift+1` is `!` on a US layout and
    // something else on most others, and this has no keyboard-layout map, so
    // guessing would be a lie. Use `kangentic_browser_type` for symbols.
    const isLetter = /^[a-zA-Z]$/.test(target);
    const isShiftedLetter = modifierFlags === MODIFIER_FLAGS.Shift && isLetter;
    const shiftedText = isShiftedLetter ? upper : null;
    // `key` follows the physical keyboard, not the spelling of the chord: a real
    // Ctrl+V press reports `key: 'v'`, and Ctrl+Shift+V reports `key: 'V'`.
    // Handlers compare on it (xterm's paste chord is `key === 'v'`, its
    // Ctrl+Shift+V form is `shiftKey && key === 'V'`), so `Ctrl+V` spelled with
    // a capital used to arrive as an unknown chord and do nothing, silently.
    const shiftHeld = (modifierFlags & MODIFIER_FLAGS.Shift) !== 0;
    const key = isLetter ? (shiftHeld ? upper : target.toLowerCase()) : target;
    await dispatchKeyEvent(webContents, {
      type: 'keyDown',
      key,
      ...(code ? { code } : {}),
      ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
      modifiers: modifierFlags,
      // On the keyDown, never on a separate `char`: see `typeText`.
      ...(shiftedText ? { text: shiftedText, unmodifiedText: shiftedText } : {}),
    });
    await dispatchKeyEvent(webContents, {
      type: 'keyUp',
      key,
      ...(code ? { code } : {}),
      ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
      modifiers: modifierFlags,
    });
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Runtime.evaluate
// ---------------------------------------------------------------------------

export async function runtimeEvaluate<T = unknown>(
  webContents: WebContents,
  expression: string,
  options: { awaitPromise?: boolean; returnByValue?: boolean } = {},
): Promise<{ value: T | null; error: string | null }> {
  try {
    const result = (await webContents.debugger.sendCommand('Runtime.evaluate', {
      expression,
      awaitPromise: options.awaitPromise ?? true,
      returnByValue: options.returnByValue ?? true,
    })) as { result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (result.exceptionDetails) {
      // `text` is only the word "Uncaught" for a thrown error: the error itself
      // is the exception's description.
      const { exception, text } = result.exceptionDetails;
      return { value: null, error: exception?.description ?? text ?? 'evaluation error' };
    }
    return { value: (result.result.value as T | undefined) ?? null, error: null };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
