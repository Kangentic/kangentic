/**
 * Starts the newest working home copy from the installed Linux package.
 *
 * The package is the only thing that can start a copy. Ubuntu lets a program use
 * Chromium's sandbox by the AppArmor profile of the file it runs from, the deb
 * installs that profile for `/opt/Kangentic/kangentic`, and a program it starts
 * keeps it. The same copy started from a shell refuses to run
 * (docs/releases/deployment.md, "Linux auto-update").
 *
 * This code stays frozen in `/opt` while newer copies come and go, so what it
 * reads and writes is a contract with every later release
 * (.claude/rules/linux-home-install.md). It runs from the launch entry, before
 * the app is loaded: it opens no config, takes no single-instance lock and sends
 * nothing.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childProcessEnv, SANDBOX_HELPER_ENV_KEY } from '../shared/child-env';
import { readBaseInstall } from './base-install';
import {
  chooseHomeVersion,
  DISCARD_NOTE_NAME,
  homeVersionOf,
  isSameBase,
  readHomeInstallRecord,
  recordClosedOnPurpose,
  recordCrashed,
  recordStart,
  unpackedVersions,
  versionFolder,
  withoutVersions,
  writeHomeInstallRecord,
} from './home-install-record';

/** How often the package looks for the copy's window. */
const CONFIRM_POLL_MS = 250;
/** Past this the package stops waiting. The copy keeps running, and its start still counts as unconfirmed. */
const CONFIRM_LIMIT_MS = 120_000;

/** Signals another program sends to end the app, such as a logout. They say nothing about the copy. */
const OUTSIDE_STOP_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set(['SIGTERM', 'SIGINT', 'SIGHUP']);

export interface Handoff {
  root: string;
  version: string;
  /** The copy's program. */
  executable: string;
  environment: Record<string, string>;
}

/** The base's own sandbox helper, when the package manager made it usable: root's, and setuid. */
function setuidHelper(baseFolder: string): string | null {
  const helper = path.join(baseFolder, 'chrome-sandbox');
  try {
    const stats = fs.statSync(helper);
    return stats.uid === 0 && (stats.mode & 0o4001) === 0o4001 ? helper : null;
  } catch {
    // report-ok: a package without the helper leaves the copy to user namespaces, as Chromium does itself
    return null;
  }
}

/**
 * The copy to start for this launch, its start already on record, or null when
 * the package opens itself: no copy, one that is already running this code, or a
 * package this computer has replaced since.
 */
export function prepareHandoff(options: { executable: string; root: string }): Handoff | null {
  const { executable, root } = options;
  if (homeVersionOf(executable, root) !== null || !fs.existsSync(root)) return null;
  const base = readBaseInstall(executable);
  if (!base) return null;
  try {
    let record = readHomeInstallRecord(root);
    const discardNote = path.join(root, DISCARD_NOTE_NAME);
    const isDiscarded = fs.existsSync(discardNote);
    if (isDiscarded || !isSameBase(record.base, base)) {
      record = withoutVersions(record, base);
      writeHomeInstallRecord(root, record);
      // sync-write-ok: after the record, so a discard cut short is done again
      if (isDiscarded) fs.rmSync(discardNote, { force: true });
    }
    const version = chooseHomeVersion(record, unpackedVersions(root), base.version);
    if (version === null) return null;
    // Before the start: a copy that takes the computer down with it must not be tried forever.
    writeHomeInstallRecord(root, recordStart(record, version));
    const helper = setuidHelper(path.dirname(executable));
    return {
      root,
      version,
      executable: path.join(versionFolder(root, version), path.basename(executable)),
      environment: { ...childProcessEnv(), ...(helper ? { [SANDBOX_HELPER_ENV_KEY]: helper } : {}) },
    };
  } catch (error) {
    // report-ok: the reporter is part of the app this runs before. The package opens instead.
    console.error('[LAUNCH] Could not read or save the home copies, opening the installed version:', error);
    return null;
  }
}

/** What the waiting package does next: end, or start over so the next copy (or the package) gets its turn. */
export type HandoffOutcome = 'exit' | 'relaunch';

/** Start the copy and wait until it has a window, ends, or takes too long. */
export function runHandoff(handoff: Handoff, startArguments: readonly string[]): Promise<HandoffOutcome> {
  const { root, version } = handoff;
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(handoff.executable, [...startArguments], {
      detached: true,
      stdio: 'inherit',
      env: handoff.environment,
    });
    const startedAt = Date.now();
    let isSettled = false;

    const settle = (outcome: HandoffOutcome): void => {
      if (isSettled) return;
      isSettled = true;
      clearInterval(poll);
      child.unref();
      resolve(outcome);
    };

    const poll = setInterval(() => {
      // The copy clears its own count when its window is ready.
      const isConfirmed = readHomeInstallRecord(root).versions[version]?.unconfirmedStarts === 0;
      if (isConfirmed || Date.now() - startedAt > CONFIRM_LIMIT_MS) settle('exit');
    }, CONFIRM_POLL_MS);

    const endedEarly = (isCrash: boolean): void => {
      if (isSettled) return;
      try {
        const record = readHomeInstallRecord(root);
        // The record is gone or was reset under us: nothing to say about this version.
        if (record.versions[version]) {
          writeHomeInstallRecord(root, isCrash ? recordCrashed(record, version) : recordClosedOnPurpose(record, version));
        }
        settle(isCrash ? 'relaunch' : 'exit');
      } catch (error) {
        // report-ok: the reporter is part of the app this runs before. The start is on
        // record already, so ending here cannot start the same copy without limit.
        console.error('[LAUNCH] Could not save how the update ended:', error);
        settle('exit');
      }
    };
    child.once('error', (error) => {
      console.error('[LAUNCH] Could not start the update, opening an earlier version:', error);
      endedEarly(true);
    });
    child.once('exit', (exitCode, signal) => {
      const wasStoppedFromOutside = signal !== null && OUTSIDE_STOP_SIGNALS.has(signal);
      const isCrash = exitCode !== 0 && !wasStoppedFromOutside;
      if (isCrash) console.error(`[LAUNCH] The update ended before its window opened (${signal ?? exitCode}), opening an earlier version`);
      endedEarly(isCrash);
    });
  });
}
