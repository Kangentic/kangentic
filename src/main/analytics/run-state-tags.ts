/**
 * What the machine and the app's window were doing when an event was sent, as
 * eight fixed-enum tags, nine on macOS, that `beforeSendEvent` puts on every
 * event that is not a native crash (`error-reporting.ts`).
 *
 * Sentry DESKTOP-46 took three releases to learn three of these for one report:
 * `since_wake`, then the host window, then `cpu_speed_limit`. Each was added to
 * that reporter after an event came back unable to say whether the machine had
 * just woken, the window was covered, or the CPU was held down. Here they ride
 * every event, so the next timeout, stall or missing frame says so the first time.
 *
 * - `since_wake`: how long since the last unlock or resume this run.
 * - `cpu_speed_limit`: the latest limit the OS advertised (`unknown` on Linux).
 * - `run_uptime`: how long this run has been up.
 * - `main_window`: `visible`, `minimized`, `hidden`, `none` (no window yet, or
 *   it was destroyed), or `unknown` (nothing registered a window to read).
 * - `app_focused`: whether any Kangentic window holds the OS focus.
 * - `background_for`: `focused`, or how long since a Kangentic window last
 *   held the focus (`focus-clock.ts`), or `never` this run. Sentry DESKTOP-63
 *   and DESKTOP-43 fired in the background and could not say for how long.
 * - `focused_for`: `background`, or how long since a Kangentic window took the
 *   focus (`focus-clock.ts`). Sentry DESKTOP-4C: a hook and an agent start both
 *   landed seconds after the window came back from minutes away.
 * - `app_nap_activity`: whether the App Nap opt-out was held: main's `held` or
 *   `none`, `unsupported` (not macOS, or nothing registered), or `failed` (the
 *   native call could not run in main, the pty host or the retrieval worker,
 *   which each hold their own). Each worker's own state rides its own report
 *   (`pty_host.hostAppNapActivity`, `utility_process.appNapActivity`).
 *   See `src/main/platform/app-nap-activity.ts`.
 * - `thermal_state` (macOS only): the OS's thermal state when the event is sent,
 *   `nominal`, `fair`, `serious`, `critical` or `unknown`. Sentry DESKTOP-83:
 *   `cpu_speed_limit` reads `unknown` on every Mac event, because Electron sends
 *   `speed-limit-change` there only when the limit changes, so no Mac report could
 *   say whether the CPU was held down. `powerMonitor.getCurrentThermalState()`
 *   answers at any time. Other platforms have no such read and send no tag.
 *
 * No electron import: `src/main/index.ts` registers the window, App Nap and
 * thermal reads, as it stamps the wake and focus clocks. Every value is a fixed
 * word, never a title or a path.
 */

import { cpuSpeedLimitBucket } from '../browser/cpu-speed-limit';
import { sinceWakeBucket } from '../browser/wake-clock';
import { backgroundForBucket, focusedForBucket, lastAppBlurAt } from './focus-clock';
import { currentRunUptimeBucket } from './run-uptime';
import type { AppNapActivityState } from '../platform/app-nap-activity';

export type MainWindowState = 'visible' | 'minimized' | 'hidden' | 'none' | 'unknown';

/** The part of a `BrowserWindow` a state read needs. */
export interface WindowStateReadable {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
}

export interface RunStateSource {
  /** The main window, or null before it exists and after it closes. */
  mainWindow(): WindowStateReadable | null;
  /** Whether any of the app's windows is the OS's focused window. */
  appFocused(): boolean;
}

let source: RunStateSource | null = null;

/** Register the window reads. Called once from `src/main/index.ts`. */
export function setRunStateSource(next: RunStateSource | null): void {
  source = next;
}

function readMainWindowState(): MainWindowState {
  if (!source) return 'unknown';
  try {
    const window = source.mainWindow();
    if (!window || window.isDestroyed()) return 'none';
    if (window.isMinimized()) return 'minimized';
    return window.isVisible() ? 'visible' : 'hidden';
  } catch {
    // report-ok: a window torn down mid-read; the tag reads unknown and the event still goes.
    return 'unknown';
  }
}

/** Whether a Kangentic window holds the OS focus, or null when it cannot be read. */
function readFocusedNow(): boolean | null {
  if (!source) return null;
  try {
    return source.appFocused();
  } catch {
    // report-ok: a window torn down mid-read; the tags read unknown and the event still goes.
    return null;
  }
}

function appFocusedWord(focusedNow: boolean | null): 'yes' | 'no' | 'unknown' {
  if (focusedNow === null) return 'unknown';
  return focusedNow ? 'yes' : 'no';
}

let appNapActivitySource: (() => AppNapActivityState) | null = null;
/**
 * Set when the pty host's or the retrieval worker's activity failed: that
 * process is not covered, whatever main holds. It stays set for the rest of
 * the run, a restart included, as the failed activity does.
 */
let appNapOtherProcessFailed = false;

/** Register the App Nap read. Called once from `src/main/index.ts`. */
export function setAppNapActivitySource(next: (() => AppNapActivityState) | null): void {
  appNapActivitySource = next;
  if (next === null) appNapOtherProcessFailed = false;
}

/**
 * The pty host or the retrieval worker relayed an App Nap failure
 * (`pty-host-report.ts`, `retrieval-client.ts`) or failed its self-check.
 */
export function noteAppNapProcessFailure(): void {
  appNapOtherProcessFailed = true;
}

function readAppNapActivity(): AppNapActivityState {
  if (!appNapActivitySource) return 'unsupported';
  if (appNapOtherProcessFailed) return 'failed';
  try {
    return appNapActivitySource();
  } catch {
    // report-ok: read inside beforeSend, where a throw drops the event; the tag says failed instead.
    return 'failed';
  }
}

/**
 * True when no Kangentic window holds the OS focus now and none held it at any moment since
 * `sinceMs` (epoch ms): the app never held the focus this run, or its last blur was at or before
 * `sinceMs`. False when the focus cannot be read. Sentry DESKTOP-4R: a login that changed in such a
 * window was not typed into a Kangentic session at this computer (`AccountService`). Never throws.
 */
export function appUnfocusedSince(sinceMs: number): boolean {
  if (readFocusedNow() !== false) return false;
  const blurAt = lastAppBlurAt();
  return blurAt === null || blurAt <= sinceMs;
}

export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown';

const THERMAL_STATES: ReadonlySet<string> = new Set<ThermalState>(['nominal', 'fair', 'serious', 'critical', 'unknown']);

let thermalStateSource: (() => string) | null = null;

/** Register the thermal read, or clear it. `registerThermalStateSource` is the caller. */
export function setThermalStateSource(next: (() => string) | null): void {
  thermalStateSource = next;
}

/** The part of Electron's `powerMonitor` the thermal read needs. */
export interface ThermalStateReadable {
  getCurrentThermalState(): string;
}

/**
 * Register the thermal read on macOS, the one platform where Electron has it. Elsewhere it
 * registers nothing, so the tag stays off the event. Called once from `src/main/index.ts`.
 */
export function registerThermalStateSource(powerMonitor: ThermalStateReadable, platform: NodeJS.Platform): void {
  setThermalStateSource(platform === 'darwin' ? () => powerMonitor.getCurrentThermalState() : null);
}

/** The thermal state as one of its fixed words, or null with no source registered. */
function readThermalState(): ThermalState | null {
  if (!thermalStateSource) return null;
  try {
    const state = thermalStateSource();
    // A word Electron adds later reads unknown, so the tag stays a fixed word.
    return THERMAL_STATES.has(state) ? state as ThermalState : 'unknown';
  } catch {
    // report-ok: read inside beforeSend, where a throw drops the event; the tag says unknown instead.
    return 'unknown';
  }
}

/** The tags, read now: eight, and `thermal_state` where it can be read. Never throws. */
export function runStateTags(now: number = Date.now()): Record<string, string> {
  const focusedNow = readFocusedNow();
  const thermalState = readThermalState();
  return {
    since_wake: sinceWakeBucket(now),
    cpu_speed_limit: cpuSpeedLimitBucket(),
    run_uptime: currentRunUptimeBucket(now),
    main_window: readMainWindowState(),
    app_focused: appFocusedWord(focusedNow),
    background_for: backgroundForBucket(now, focusedNow),
    focused_for: focusedForBucket(now, focusedNow),
    app_nap_activity: readAppNapActivity(),
    ...(thermalState !== null ? { thermal_state: thermalState } : {}),
  };
}
