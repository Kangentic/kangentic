// The once-per-version decisions behind the two update toasts (task #1264): the
// "A new update" toast for a downloaded version (decision 2A), and "Updated to
// vX" after the restart that installed one (decision 5A). Kept pure (no React,
// no stores, no window) so they are reachable from the node unit tier.

import type { UpdatePhase } from '../../shared/types';

export interface UpdatedToastLaunchState {
  /** From config-store's `appVersion`. Null until loadAppVersion() resolves. */
  appVersion: string | null;
  /** From config-store's `loading`. True until the first config fetch lands. */
  configLoading: boolean;
  /** AppConfig.lastWhatsNewShownVersion: the version last told about. Empty when never recorded. */
  lastWhatsNewShownVersion: string;
}

/**
 * What the launch check should do this tick.
 *
 * - `wait`   - state has not settled. `appVersion` is null for the first tick
 *              after mount and `configLoading` starts true, so an eager check
 *              would report a spurious version change on every boot.
 * - `skip`   - nothing changed since the version last told about.
 * - `open`   - the running version changed: toast it, and record it.
 *
 * A fresh install never opens: main seeds the key to the running version. An
 * empty key on an existing install (one from before the key) opens once, with
 * no version to name as the previous one.
 */
export function shouldShowUpdatedToast(state: UpdatedToastLaunchState): 'wait' | 'skip' | 'open' {
  if (state.configLoading || state.appVersion === null) return 'wait';
  if (state.lastWhatsNewShownVersion === state.appVersion) return 'skip';
  return 'open';
}

export interface NewUpdateToastState {
  configLoading: boolean;
  phase: UpdatePhase;
  /** The downloaded version, if any. */
  pendingVersion: string | undefined;
  /** AppConfig.lastSeenReleaseNotesVersion: the newest pending version already toasted. */
  lastSeenReleaseNotesVersion: string;
  /** The Updates page is showing, so it already shows the update. */
  pageOpen: boolean;
}

/**
 * What the "A new update to Kangentic is available" toast should do (decision 2A).
 *
 * - `none`   - nothing new to tell, or config has not loaded yet.
 * - `record` - a new version is ready but the page already shows it: mark it told.
 * - `toast`  - a new version is ready: show the toast (or update it in place) and mark it told.
 */
export function newUpdateToastDecision(state: NewUpdateToastState): 'none' | 'record' | 'toast' {
  if (state.configLoading || !state.pendingVersion) return 'none';
  if (state.phase !== 'ready' && state.phase !== 'waiting') return 'none';
  if (state.lastSeenReleaseNotesVersion === state.pendingVersion) return 'none';
  return state.pageOpen ? 'record' : 'toast';
}
