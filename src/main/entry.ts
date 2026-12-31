/**
 * The first code of every packaged and dev launch (package.json `main`). On Linux
 * it may start an update from the user's home folder instead of this build
 * (linux-home-install/launch-handoff.ts). Everywhere else it loads the app.
 *
 * It is a bundle of its own because the app's own startup is not free of side
 * effects: loading the config migrates and saves it, and a package that is many
 * releases old must not do that to files a newer copy wrote.
 *
 * Keep it small, and import nothing that reads or writes the user's data.
 */
import { app } from 'electron';
import path from 'node:path';
import { versionsRoot } from './linux-home-install/home-install-record';
import { prepareHandoff, runHandoff, type Handoff } from './linux-home-install/launch-handoff';

function handoffForThisLaunch(): Handoff | null {
  if (process.platform !== 'linux' || !app.isPackaged) return null;
  // A test runs this exact build.
  if (process.env.NODE_ENV === 'test') return null;
  return prepareHandoff({ executable: process.execPath, root: versionsRoot() });
}

const handoff = handoffForThisLaunch();

if (handoff === null) {
  // In this same turn: index.ts sets command-line switches that Chromium reads
  // before the app is ready. The path is built so esbuild leaves the call alone.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require(path.join(__dirname, 'index.js'));
} else {
  // This process has nothing to show, so it stays out of the copy's profile and off the GPU.
  const waitingProfile = path.join(handoff.root, '.launch-profile');
  app.setPath('userData', waitingProfile);
  app.setPath('sessionData', waitingProfile);
  app.disableHardwareAcceleration();
  void runHandoff(handoff, process.argv.slice(1)).then((outcome) => {
    if (outcome === 'relaunch') app.relaunch();
    app.exit(0);
  }).catch((error: unknown) => {
    // report-ok: the reporter is part of the app this runs before. A relaunch could
    // repeat this forever, and staying open would leave a process with no window.
    console.error('[LAUNCH] Could not hand over to the update:', error);
    app.exit(1);
  });
}
