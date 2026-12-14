// What the app tells the user about its own updates, and when: the launch that
// opens on the Updates page (task #1425), the releases that page marks as new to
// them, and the "A new update" toast (task #1264). Kept pure (no React, no
// stores, no window) so they are reachable from the node unit tier.

import { compareVersions } from '../../shared/release/version-compare';
import type { UpdatePhase } from '../../shared/types';

export interface LaunchState {
  /** The running version. Null when it could not be read. */
  appVersion: string | null;
  /** AppConfig.lastWhatsNewShownVersion: the version the user last left the page on. Empty when never recorded. */
  lastSeenVersion: string;
}

/**
 * Whether this launch opens on the Updates page: the running version is not the
 * one the user last saw the page for.
 *
 * A fresh install never does: main seeds the key to the running version. An
 * empty key on an existing install (one from before the key) does, once.
 */
export function landsOnUpdates({ appVersion, lastSeenVersion }: LaunchState): boolean {
  return appVersion !== null && lastSeenVersion !== appVersion;
}

/**
 * The version the New to you tag counts from. After an update it is the version
 * the user came from, so a release they skipped past is tagged too. Otherwise
 * it is the running one: no landing, none recorded, or a downgrade.
 */
export function newSinceVersion(previousVersion: string | null, runningVersion: string): string {
  if (!previousVersion || !runningVersion) return runningVersion;
  return compareVersions(previousVersion, runningVersion) < 0 ? previousVersion : runningVersion;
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
  /** The page is up because the launch opened on it, so nobody may be looking yet. */
  landing: boolean;
}

/**
 * What the "A new update to Kangentic is available" toast should do (decision 2A).
 *
 * - `none`   - nothing new to tell, config has not loaded yet, or the launch
 *              opened on the page and the user has not left it. Leaving settles it.
 * - `record` - a new version is ready but the page already shows it: mark it told.
 * - `toast`  - a new version is ready: show the toast (or update it in place) and mark it told.
 */
export function newUpdateToastDecision(state: NewUpdateToastState): 'none' | 'record' | 'toast' {
  if (state.configLoading || state.landing || !state.pendingVersion) return 'none';
  if (state.phase !== 'ready' && state.phase !== 'waiting') return 'none';
  if (state.lastSeenReleaseNotesVersion === state.pendingVersion) return 'none';
  return state.pageOpen ? 'record' : 'toast';
}
