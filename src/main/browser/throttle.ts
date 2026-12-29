import { webContents as electronWebContents, type WebContents } from 'electron';
import {
  getThrottleState,
  NO_NETWORK_CONDITIONS,
  setCpuThrottlingRate,
  setNetworkConditions,
  setRequestHolds,
  type NetworkConditions,
  type RequestHoldRule,
  type ThrottleState,
} from './cdp/cdp';
import {
  forgetThrottleOwner,
  rememberThrottleOwner,
  webContentsIdsWithThrottleForSession,
} from './throttle-store';

/**
 * Slow a Browser surface down the way a slow visitor's machine would, so an
 * agent can reproduce a bug that only shows when a page loads late.
 *
 * Three axes, each independent, each lasting until it is lifted:
 *   - the network, by DevTools' own presets or a custom profile;
 *   - the CPU, by a slowdown factor (DevTools offers 4x and 6x);
 *   - named requests, held for a fixed time before they are sent.
 *
 * The third is the one DevTools lacks and the one that found kangentic.com
 * #192: a scene's drag raced the viewer's layout, and only holding the board
 * files 1.5 s made the race lose. A network profile slows every request alike,
 * which shifts both sides of a race instead of one.
 *
 * The throttles live on the CDP session (`cdp.ts`), so they survive a
 * navigation and end when the session does. A pop-out or a dock moves the page
 * into a new guest, which starts with none. Who set them is kept in
 * `throttle-store.ts`, so the agent's session ending lifts them.
 */

export const NETWORK_PRESETS = ['none', 'fast-4g', 'slow-4g', '3g', 'offline'] as const;
export type NetworkPreset = (typeof NETWORK_PRESETS)[number];

export const MAX_CPU_SLOWDOWN = 20;
export const MAX_REQUEST_HOLD_MS = 60_000;
export const MAX_REQUEST_HOLD_RULES = 10;
export const MAX_NETWORK_LATENCY_MS = 60_000;
export const MAX_NETWORK_KBPS = 1_000_000;

/**
 * DevTools' presets, with its own numbers (devtools-frontend
 * `front_end/core/sdk/NetworkManager.ts`): the advertised rate times an
 * adjustment factor, and the target round trip times a latency factor.
 */
const PRESET_CONDITIONS: Record<Exclude<NetworkPreset, 'none'>, NetworkConditions> = {
  // 9 Mbps down, 1.5 Mbps up, 60 ms target round trip.
  'fast-4g': {
    offline: false,
    latencyMs: 60 * 2.75,
    downloadBytesPerSecond: (9 * 1000 * 1000) / 8 * 0.9,
    uploadBytesPerSecond: (1.5 * 1000 * 1000) / 8 * 0.9,
  },
  // 1.6 Mbps down, 750 kbps up, 150 ms target round trip. DevTools called this
  // "Fast 3G" until 2024.
  'slow-4g': {
    offline: false,
    latencyMs: 150 * 3.75,
    downloadBytesPerSecond: (1.6 * 1000 * 1000) / 8 * 0.9,
    uploadBytesPerSecond: (750 * 1000) / 8 * 0.9,
  },
  // 500 kbps each way, 400 ms target round trip. DevTools' "3G", once "Slow 3G".
  '3g': {
    offline: false,
    latencyMs: 400 * 5,
    downloadBytesPerSecond: (500 * 1000) / 8 * 0.8,
    uploadBytesPerSecond: (500 * 1000) / 8 * 0.8,
  },
  // Spelled out rather than spread from `NO_NETWORK_CONDITIONS`, so this table
  // reads nothing from `cdp.ts` at load.
  offline: { offline: true, latencyMs: 0, downloadBytesPerSecond: -1, uploadBytesPerSecond: -1 },
};

export interface ThrottleRequest {
  network?: NetworkPreset;
  latencyMs?: number;
  downloadKbps?: number;
  uploadKbps?: number;
  cpuSlowdown?: number;
  delays?: RequestHoldRule[];
}

export interface NetworkProfileReport {
  /** The DevTools preset these numbers are, or `custom`. */
  preset: Exclude<NetworkPreset, 'none'> | 'custom';
  offline: boolean;
  latencyMs: number;
  /** Null when that direction has no limit. */
  downloadKbps: number | null;
  uploadKbps: number | null;
}

export interface ThrottleInForce {
  network: NetworkProfileReport | null;
  cpuSlowdown: number;
  delays: RequestHoldRule[];
}

export interface ThrottleOutcome {
  inForce: ThrottleInForce;
  /** Requests held right now, and held since the current delays were set. */
  held: { now: number; total: number };
  /** Out-of-process iframes the throttle reaches as sessions of their own.
   *  They attach as Chromium reports them, so the count a call returns can
   *  trail by a moment; a bare call reads it again. */
  frames: number;
  note: string;
}

function kbpsToBytesPerSecond(kbps: number): number {
  return (kbps * 1000) / 8;
}

function bytesPerSecondToKbps(bytesPerSecond: number): number | null {
  if (bytesPerSecond < 0) return null;
  return Math.round((bytesPerSecond * 8) / 100) / 10;
}

function isSameConditions(first: NetworkConditions, second: NetworkConditions): boolean {
  return (
    first.offline === second.offline &&
    first.latencyMs === second.latencyMs &&
    first.downloadBytesPerSecond === second.downloadBytesPerSecond &&
    first.uploadBytesPerSecond === second.uploadBytesPerSecond
  );
}

function describeNetwork(conditions: NetworkConditions): NetworkProfileReport {
  const presetEntry = (Object.entries(PRESET_CONDITIONS) as [Exclude<NetworkPreset, 'none'>, NetworkConditions][])
    .find(([, preset]) => isSameConditions(preset, conditions));
  return {
    preset: presetEntry ? presetEntry[0] : 'custom',
    offline: conditions.offline,
    latencyMs: conditions.latencyMs,
    downloadKbps: bytesPerSecondToKbps(conditions.downloadBytesPerSecond),
    uploadKbps: bytesPerSecondToKbps(conditions.uploadBytesPerSecond),
  };
}

/**
 * The network profile a request asks for, or undefined when it does not touch
 * the network. Starts from the named preset, or from what is in force when no
 * preset is named, so `{ latencyMs: 1000 }` on Slow 4G is Slow 4G with a longer
 * round trip. A profile equal to no throttle is a lift (null).
 */
export function resolveNetworkConditions(
  request: ThrottleRequest,
  current: NetworkConditions | null,
): NetworkConditions | null | undefined {
  const touchesNetwork =
    request.network !== undefined ||
    request.latencyMs !== undefined ||
    request.downloadKbps !== undefined ||
    request.uploadKbps !== undefined;
  if (!touchesNetwork) return undefined;
  const base =
    request.network === undefined
      ? current ?? NO_NETWORK_CONDITIONS
      : request.network === 'none'
        ? NO_NETWORK_CONDITIONS
        : PRESET_CONDITIONS[request.network];
  const resolved: NetworkConditions = {
    offline: base.offline,
    latencyMs: request.latencyMs ?? base.latencyMs,
    downloadBytesPerSecond:
      request.downloadKbps === undefined ? base.downloadBytesPerSecond : kbpsToBytesPerSecond(request.downloadKbps),
    uploadBytesPerSecond:
      request.uploadKbps === undefined ? base.uploadBytesPerSecond : kbpsToBytesPerSecond(request.uploadKbps),
  };
  return isSameConditions(resolved, NO_NETWORK_CONDITIONS) ? null : resolved;
}

function refusal(what: string): Error {
  return new Error(
    `Chromium refused the ${what} for this surface. The debugger may have been detached (opening DevTools on the pane does that). Call kangentic_browser_throttle with no arguments to see what is in force.`,
  );
}

function describeState(state: ThrottleState | null): ThrottleInForce | null {
  if (!state) return null;
  if (!state.network && state.cpuThrottlingRate === 1 && state.requestHoldRules.length === 0) return null;
  return {
    network: state.network ? describeNetwork(state.network) : null,
    cpuSlowdown: state.cpuThrottlingRate,
    delays: state.requestHoldRules,
  };
}

/** What is in force on this surface, or null when nothing is. */
export function describeThrottle(webContents: WebContents): ThrottleInForce | null {
  return describeState(getThrottleState(webContents));
}

function outcomeFor(webContents: WebContents): ThrottleOutcome {
  const state = getThrottleState(webContents);
  const described = describeState(state);
  return {
    inForce: described ?? { network: null, cpuSlowdown: 1, delays: [] },
    held: { now: state?.heldNow ?? 0, total: state?.heldTotal ?? 0 },
    frames: state?.frameCount ?? 0,
    note: described
      ? 'In force until you lift it, your session ends, the page moves to a new surface (kangentic_browser_pop_out and kangentic_browser_dock start one with no throttle), or the user clicks or types in the page. It reaches the page and its iframes, cross-site ones included, and while it is in force kangentic_browser_network and kangentic_browser_console list the iframes\' requests and messages too. A worker\'s own fetches are not held. Pass reset: true when you are done, since the user sees this pane slowed too.'
      : 'Nothing is throttled on this surface.',
  };
}

function requestNamesAnAxis(request: ThrottleRequest): boolean {
  return (
    request.network !== undefined ||
    request.latencyMs !== undefined ||
    request.downloadKbps !== undefined ||
    request.uploadKbps !== undefined ||
    request.cpuSlowdown !== undefined ||
    request.delays !== undefined
  );
}

/**
 * Apply the axes a request names and keep the rest. Throws when Chromium
 * refuses one, after the axes before it were applied, so the message tells the
 * agent to read the state back.
 */
export async function applyThrottle(
  webContents: WebContents,
  request: ThrottleRequest,
  ownerSessionId: string | null,
): Promise<ThrottleOutcome> {
  const current = getThrottleState(webContents);
  const network = resolveNetworkConditions(request, current?.network ?? null);
  try {
    if (network !== undefined && !(await setNetworkConditions(webContents, network))) {
      throw refusal('network throttle');
    }
    if (request.cpuSlowdown !== undefined && !(await setCpuThrottlingRate(webContents, request.cpuSlowdown))) {
      throw refusal('CPU slowdown');
    }
    if (request.delays !== undefined && !(await setRequestHolds(webContents, request.delays))) {
      throw refusal('request holds');
    }
  } finally {
    // Recorded after a refusal too, because the axes before it stay in force
    // and the session's end must still lift them. Never on a bare read, which
    // must not take a throttle from the session that set it.
    if (requestNamesAnAxis(request)) {
      if (describeThrottle(webContents)) rememberThrottleOwner(webContents.id, ownerSessionId);
      else forgetThrottleOwner(webContents.id);
    }
  }
  return outcomeFor(webContents);
}

/** Lift all three axes. */
export async function clearThrottle(webContents: WebContents): Promise<ThrottleOutcome> {
  const network = await setNetworkConditions(webContents, null);
  const cpu = await setCpuThrottlingRate(webContents, 1);
  const holds = await setRequestHolds(webContents, []);
  if (!network || !cpu || !holds) throw refusal('reset');
  forgetThrottleOwner(webContents.id);
  return outcomeFor(webContents);
}

/**
 * Lift what this guest is throttled by, from a lifecycle path. Never throws: a
 * throttle that fails to lift must not stop a session ending.
 */
async function releaseThrottle(webContents: WebContents): Promise<void> {
  forgetThrottleOwner(webContents.id);
  if (webContents.isDestroyed()) return;
  await setNetworkConditions(webContents, null);
  await setCpuThrottlingRate(webContents, 1);
  await setRequestHolds(webContents, []);
}

/**
 * Lift every throttle an agent session set, when that session ends. A pane is
 * the user's and outlives the agent, so a throttle left behind is a pane that
 * stays slow with nothing on screen to say why.
 */
export async function releaseThrottlesForSession(sessionId: string): Promise<void> {
  // Every guest at once, so one guest slow to answer never holds back another.
  await Promise.all(
    webContentsIdsWithThrottleForSession(sessionId).map(async (webContentsId) => {
      const guest = electronWebContents.fromId(webContentsId);
      if (!guest) {
        forgetThrottleOwner(webContentsId);
        return;
      }
      await releaseThrottle(guest);
    }),
  );
}
