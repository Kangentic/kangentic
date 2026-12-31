const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { ensureNodeModules, npmCiInvocation, stopInstall } = require('./ensure-node-modules');
const { worktreeViteCacheDir, worktreeViteConfig } = require('./worktree-vite-config');
const { EXTERNAL_SCRIPTS, copyExternalScripts } = require('./copy-external-scripts');
const { buildArtifactViewer } = require('./build-artifact-viewer');
const { writeCursorRules } = require('./cursor-rules');
const { compileCatalogsForMainInBackground } = require('./i18n-catalogs');
const { writeExitRecord } = require('./preview-exit-record');
const { createStalenessChecker, hashBundleContents, hashWrittenBundles } = require('./main-bundle-staleness');
const {
  previewGitCeilingDirectories,
  stoppingMarkerPathFor,
  isWorktreeRemovalStop,
  moveIntoTrash,
  listTrashDirs,
  spawnTrashDeleter,
} = require('./preview-isolation');

const projectDir = path.resolve(__dirname, '..');

// Parse CLI flags
const portArg = process.argv.find(a => a.startsWith('--port='));
const port = portArg ? parseInt(portArg.split('=')[1], 10) : 5173;
const ephemeral = process.argv.includes('--ephemeral');
const fresh = process.argv.includes('--fresh');
// --background: launched by worktree-preview.js with no terminal. Electron's
// first launch then opens minimized and never activated, so the preview cannot
// take the user's foreground (#1302). An in-app restart comes back minimized
// only when the window was minimized as the app asked for it (the restart
// request's DEV_RESTART_BACKGROUND_LINE); a window the user restored comes back
// shown. Both literals are hand-duplicated from src/main/background-launch.ts,
// which this CommonJS script cannot import;
// tests/unit/background-launch-parity.test.ts pins them together.
const background = process.argv.includes('--background');
const BACKGROUND_LAUNCH_ARG = '--kangentic-background-launch';
const DEV_RESTART_BACKGROUND_LINE = 'background';

// PID file: this process (not the launcher's terminal/shell, which is several
// process-tree hops away and not what you actually want to kill) is the real
// long-running dev server - it hosts Vite in-process and owns the Electron
// child, so its PID is the one tooling needs to identify and later tear down
// a specific preview instance. Keyed by port so multiple simultaneous
// previews from the same worktree (different ports) never collide. Written
// as early as possible (module scope, before the slow Vite/esbuild work
// below) so a launcher polling for it doesn't wait on the build.
const pidFilePath = path.join(projectDir, '.kangentic', `preview-${port}.pid`);
try {
  fs.mkdirSync(path.dirname(pidFilePath), { recursive: true });
  fs.writeFileSync(pidFilePath, String(process.pid));
} catch (pidWriteError) {
  console.warn('[dev] could not write preview PID file:', pidWriteError);
}

// Graceful-stop channel: tooling that needs to tear down this preview (e.g.
// a restart after a main-process change) creates this file instead of
// `taskkill /F`. A forced kill exits non-zero, which Windows Terminal's
// default closeOnExit=graceful treats as a crash and leaves a dead
// "[process exited with code 1]" tab behind after every restart. Polling for
// the file lets dev.js run its normal cleanup and exit 0, so the hosting
// terminal tab closes itself. Written by
// `node scripts/worktree-preview.js --stop` (see stopPreview there).
const stopFilePath = path.join(projectDir, '.kangentic', `preview-${port}.stop`);
// Stopping marker: written the moment a stop, a closed terminal, or a closed
// window reaches this process, and removed with the PID file at the end of
// cleanup(). The launcher reads it to wait for this preview instead of refusing
// a relaunch (scripts/preview-isolation.js, findOtherPreviewInstances).
const stoppingMarkerPath = stoppingMarkerPathFor(projectDir, port);
try {
  fs.rmSync(stopFilePath, { force: true });
  fs.rmSync(stoppingMarkerPath, { force: true });
} catch {
  // best-effort: a stale stop file from a crashed instance must not
  // immediately stop this one; ignore removal failures.
}

function markStopping() {
  try {
    fs.mkdirSync(path.dirname(stoppingMarkerPath), { recursive: true });
    fs.writeFileSync(stoppingMarkerPath, String(process.pid));
  } catch {
    // best-effort: without it a relaunch is refused rather than waited for
  }
}

// Set when a task's leftover reap wrote the stop file
// (scripts/preview-isolation.js, isWorktreeRemovalStop): the task is ending and
// its worktree is removed next, so cleanup() deletes nothing. The detached
// trash deleter it would start carries the task's tag and works outside the
// worktree, which made the reap read the tab's shell as shared, and its open
// files failed that removal.
let worktreeRemovalFollows = false;

const stopWatcher = setInterval(() => {
  if (fs.existsSync(stopFilePath)) {
    worktreeRemovalFollows = isWorktreeRemovalStop(stopFilePath);
    console.log(`[dev] Stop requested via stop file - shutting down${worktreeRemovalFollows ? ' (the worktree is being removed)' : ''}`);
    markStopping();
    clearInterval(stopWatcher);
    // Ask Electron to quit through its own quit path first; cleanup() kills
    // whatever is still running once that has either finished or timed out.
    requestGracefulElectronQuit().finally(() => cleanup(0));
  }
}, 500);
// Never keep the process alive just to watch for stops.
stopWatcher.unref();

// Restart channel, the other direction. A setting that only applies at startup
// (Graphics acceleration) restarts the app. This process owns the Electron
// child and closes Vite when it exits, so an app.relaunch() would start an
// Electron with no dev server behind it. Instead Electron writes this file and
// quits normally (src/main/app-relaunch.ts), and the 'close' handler in
// spawnElectron() rebuilds main, preload and the workers (restartElectron) and
// launches it again with Vite still running. The path reaches
// Electron as a --dev-restart-file= argument, not an env var. A stale file
// from a crashed instance is removed so it cannot turn this instance's first
// exit into a restart.
const restartFilePath = path.join(projectDir, '.kangentic', `dev-${port}.restart`);
try {
  fs.rmSync(restartFilePath, { force: true });
} catch {
  // best-effort, as for the stop file above
}

/** The request, once, when Electron asked to be restarted, else null.
 *  `inBackground` is true when the window was minimized as the app asked
 *  (DEV_RESTART_BACKGROUND_LINE, #1302), so the restart comes back minimized.
 *  Removing the file is what makes it once: if the removal fails, the request
 *  is refused rather than risk restarting on every later exit. */
function consumeRestartRequest() {
  if (!fs.existsSync(restartFilePath)) return null;
  let contents = '';
  try {
    contents = fs.readFileSync(restartFilePath, 'utf8');
  } catch {
    // An unreadable request is still a request; it shows the window normally.
  }
  try {
    fs.rmSync(restartFilePath, { force: true });
    return { inBackground: contents.split(/\r?\n/).includes(DEV_RESTART_BACKGROUND_LINE) };
  } catch (removeError) {
    console.warn('[dev] Restart requested but the request file could not be removed; exiting instead:', removeError.message);
    return null;
  }
}

// A kill (TerminateProcess on Windows) skips Electron's before-quit entirely:
// the synchronous cleanup never runs, PTY children are orphaned, session
// records stay 'running', and the run reads as abrupt on the next launch. The
// dev-only inspection bridge (loopback, port in the lockfile it writes)
// exposes POST /quit, which runs app.quit() and so the whole real quit path.
// Bounded: the app's own hard failsafe fires at 6s and the launcher's --stop
// force-kills at 45s (STOP_GRACE_MS in worktree-preview.js), so 8s covers a
// normal quit (under 2s, with a live PTY drain at most 3s more: 1.5s, plus
// the 1.5s exit-sequence grace a just-spawned agent's kill waits out inside
// the drain) and still yields before the launcher escalates.
const GRACEFUL_QUIT_DEADLINE_MS = 8000;

function requestGracefulElectronQuit() {
  return new Promise((resolve) => {
    if (!electronProc) {
      resolve(false);
      return;
    }
    let port = null;
    try {
      const lockfile = JSON.parse(fs.readFileSync(path.join(projectDir, '.kangentic', 'preview.lock'), 'utf-8'));
      port = lockfile.port;
    } catch {
      // No inspection bridge (setting off, or not started yet): fall back to the kill.
    }
    if (typeof port !== 'number') {
      console.log('[dev] No inspection bridge to ask for a graceful quit; killing Electron');
      resolve(false);
      return;
    }
    // Electron's 'close' fires cleanup(code) on its own (see the spawn below),
    // which exits this process; the timer only matters when the quit stalls.
    const timer = setTimeout(() => {
      console.warn(`[dev] Electron did not quit within ${GRACEFUL_QUIT_DEADLINE_MS}ms of the graceful request; killing it`);
      resolve(false);
    }, GRACEFUL_QUIT_DEADLINE_MS);
    electronProc.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
    const request = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/quit', headers: { 'content-length': 0 } },
      (response) => {
        response.resume();
        console.log(`[dev] Asked Electron to quit through the inspection bridge (HTTP ${response.statusCode})`);
      },
    );
    request.on('error', (error) => {
      clearTimeout(timer);
      console.warn('[dev] Graceful quit request failed; killing Electron:', error.message);
      resolve(false);
    });
    request.end();
  });
}

// Detect Electron executable path per-platform. Electron 42+ downloads its
// binary on first use instead of in a postinstall, and requiring the package is
// what does that: it returns the binary's path, fetching it first when an
// install skipped scripts (`npm ci --ignore-scripts`) or the root postinstall
// failed. POSIX launches through the package's cli.js, which downloads the same
// way. start() calls this after the dependency check, never at load: the
// package would otherwise come from the tree `npm ci` is about to replace, and
// a checkout with no node_modules yet would fail here instead of installing.
function resolveElectronExecutable() {
  return process.platform === 'win32'
    ? require(path.join(projectDir, 'node_modules', 'electron'))
    : path.join(projectDir, 'node_modules', '.bin', 'electron');
}

let electronExe = null;

const esbuildCommon = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron', 'better-sqlite3', 'node-pty', 'sherpa-onnx-node', 'sqlite-vec', '@huggingface/transformers', 'koffi', 'libheif-js'],
  conditions: ['require'],
  define: {
    'MAIN_WINDOW_VITE_DEV_SERVER_URL': JSON.stringify(`http://localhost:${port}`),
    'MAIN_WINDOW_VITE_NAME': JSON.stringify('main_window'),
    // Build-time constant gating dev-only code (src/devtools/, devtools MCP
    // tools, dev-only Developer settings sections). esbuild's dead-code
    // elimination drops `if (__KANGENTIC_DEV__) { ... }` blocks in production
    // builds where this is `false`. See scripts/build.js for the prod value.
    '__KANGENTIC_DEV__': 'true',
    // A dev run is never an official build. See isOfficialBuild in scripts/build.js.
    '__KANGENTIC_OFFICIAL_BUILD__': 'false',
  },
  sourcemap: true,
};

let viteServer = null;
let electronProc = null;
// Held so cleanup() can end it: a stop that lands while it runs would
// otherwise exit this process and leave the child bundling into the worktree.
let prebundleProc = null;
// The `npm ci` the dependency check runs, held for the same reason: left
// running past this process, it would still be writing node_modules when the
// next launch checks it.
let installProc = null;

/** Runs `npm ci` in this checkout and resolves with its exit code, or 1 when it
 *  could not start. scripts/ensure-node-modules.js decides whether it runs.
 *  Its output lands in this terminal, as the server's own does. */
function runDependencyInstall() {
  return new Promise((resolve) => {
    const { command, args, shell } = npmCiInvocation();
    const child = spawn(command, args, { cwd: projectDir, shell, stdio: 'inherit', windowsHide: true });
    installProc = child;
    child.on('close', (exitCode) => {
      if (installProc === child) installProc = null;
      resolve(exitCode ?? 1);
    });
    child.on('error', (spawnError) => {
      if (installProc === child) installProc = null;
      console.warn('[dev] could not start npm ci:', spawnError);
      resolve(1);
    });
  });
}

/** Runs scripts/vite-prebundle.js for this worktree and resolves with its exit
 *  code, or 1 when it could not start. Its output lands in this terminal, as
 *  the server's own does. */
function runDependencyPrebundle() {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(__dirname, 'vite-prebundle.js'), projectDir, String(port)],
      { stdio: 'inherit', windowsHide: true },
    );
    prebundleProc = child;
    child.on('close', (exitCode) => {
      if (prebundleProc === child) prebundleProc = null;
      resolve(exitCode ?? 1);
    });
    child.on('error', (spawnError) => {
      if (prebundleProc === child) prebundleProc = null;
      console.warn('[dev] could not start the dependency pre-bundle:', spawnError);
      resolve(1);
    });
  });
}

/** Every bundle the Electron side runs: main, preload, the utility-process
 *  workers and the pty host. Each worker is built next to the main bundle so it
 *  resolves at __dirname in dev too, as in scripts/build.js. */
const MAIN_BUNDLES = [
  // What Electron starts (package.json `main`), which loads the main bundle.
  { label: 'launch entry', entry: 'src/main/entry.ts', outfile: '.vite/build/entry.js' },
  { label: 'main', entry: 'src/main/index.ts', outfile: '.vite/build/index.js' },
  { label: 'preload', entry: 'src/preload/preload.ts', outfile: '.vite/build/preload.js' },
  // The Browser guest's preload (src/main/browser/guest-session-policy.ts).
  { label: 'guest preload', entry: 'src/preload/guest-preload.ts', outfile: '.vite/build/guest-preload.js' },
  // Conversation-memory embedding worker.
  { label: 'embed worker', entry: 'src/main/retrieval/embedder/embed-worker.ts', outfile: '.vite/build/embed-worker.js' },
  // Untracked-file line-count worker.
  { label: 'line-count worker', entry: 'src/main/git/line-count/line-count-worker.ts', outfile: '.vite/build/line-count-worker.js' },
  // Worktree copy worker.
  { label: 'worktree-copy worker', entry: 'src/main/git/worktree-copy/worktree-copy-worker.ts', outfile: '.vite/build/worktree-copy-worker.js' },
  // Dictation (sherpa-onnx) worker, see DESKTOP-X.
  { label: 'dictation worker', entry: 'src/main/transcription/dictation-worker.ts', outfile: '.vite/build/dictation-worker.js' },
  // Retrieval worker.
  { label: 'retrieval worker', entry: 'src/main/retrieval/worker/retrieval-worker.ts', outfile: '.vite/build/retrieval-worker.js' },
  // Its checkpoint thread.
  { label: 'retrieval checkpoint thread', entry: 'src/main/retrieval/worker/checkpoint-thread/checkpoint-thread-entry.ts', outfile: '.vite/build/retrieval-checkpoint-thread.js' },
  // The artifact picture thread: an HEIC, or the pixels of a board's picture, to a PNG.
  { label: 'artifact picture thread', entry: 'src/main/artifacts/local/picture/picture-thread-entry.ts', outfile: '.vite/build/artifact-picture-thread.js' },
  // The pty host, its spawn worker and its transcript worker.
  { label: 'pty host', entry: 'src/main/pty/host/pty-host-entry.ts', outfile: '.vite/build/pty-host.js' },
  { label: 'pty host spawn worker', entry: 'src/main/pty/host/spawn-worker/spawn-worker-entry.ts', outfile: '.vite/build/pty-host-spawn-worker.js' },
  { label: 'pty host transcript worker', entry: 'src/main/pty/host/transcript-worker/transcript-worker-entry.ts', outfile: '.vite/build/pty-host-transcript-worker.js' },
].map((bundle) => ({
  ...bundle,
  entry: path.join(projectDir, bundle.entry),
  outfile: path.join(projectDir, bundle.outfile),
}));

/** The unbundled bridge and plugin scripts, by the copy Electron's agents run
 *  (`outfile`) and the source it is copied from. They are not esbuild outputs,
 *  so the staleness check hashes the source against the copy. */
const EXTERNAL_SCRIPT_FILES = EXTERNAL_SCRIPTS.map((script) => ({
  label: `${script.name} script`,
  source: path.join(projectDir, script.src),
  outfile: path.join(projectDir, '.vite', 'build', script.destDir, script.destFile),
}));

/** The staleness check's esbuild contexts, one per bundle, made on its first
 *  build and reused so each check is an incremental rebuild, not a cold one. */
let staleCheckContexts = null;

function staleCheckContextsFor(esbuild) {
  if (!staleCheckContexts) {
    staleCheckContexts = Promise.all(MAIN_BUNDLES.map((bundle) => esbuild.context({
      ...esbuildCommon,
      entryPoints: [bundle.entry],
      outfile: bundle.outfile,
      write: false,
      // The staleness build runs beside a live app: its errors are the source
      // mid-edit, which the next save fixes, so it keeps them out of the log.
      logLevel: 'silent',
    })));
    staleCheckContexts.catch(() => {
      staleCheckContexts = null;
    });
  }
  return staleCheckContexts;
}

function disposeStaleCheckContexts() {
  const contexts = staleCheckContexts;
  staleCheckContexts = null;
  contexts?.then((contextList) => {
    for (const context of contextList) void context.dispose();
  }, () => {});
}

/** Builds every MAIN_BUNDLES entry with esbuild. Needs nothing from Vite, so
 *  start() runs it alongside the server. With `write` false nothing reaches
 *  disk and it resolves each bundle's output hash by label instead, plus each
 *  external script's source hash: that is the staleness check's build
 *  (scripts/main-bundle-staleness.js). Every bundle finishes before a failure
 *  is raised, so nothing reads the build folder while a bundle is still being
 *  written. */
async function buildMainBundles(write = true) {
  // Required here, after start()'s dependency check, not at load. A shim loaded
  // from the tree `npm ci` then replaced would start the new esbuild binary and
  // fail its host/binary version check, and a checkout with no node_modules yet
  // would fail before the check could install one.
  const esbuild = require('esbuild');
  const builds = write
    ? MAIN_BUNDLES.map((bundle) => esbuild.build({
      ...esbuildCommon,
      entryPoints: [bundle.entry],
      outfile: bundle.outfile,
    }))
    : (await staleCheckContextsFor(esbuild)).map((context) => context.rebuild());
  const settled = await Promise.allSettled(builds);
  const failure = settled.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  if (write) return null;
  const hashes = new Map();
  MAIN_BUNDLES.forEach((bundle, bundleIndex) => {
    const output = settled[bundleIndex].value.outputFiles.find((file) => path.resolve(file.path) === path.resolve(bundle.outfile));
    hashes.set(bundle.label, output ? hashBundleContents(output.contents) : null);
  });
  const sourceHashes = hashWrittenBundles(EXTERNAL_SCRIPT_FILES.map((script) => ({ label: script.label, outfile: script.source })));
  for (const [label, hash] of sourceHashes) hashes.set(label, hash);
  return hashes;
}

/** Hashes of what Electron is running: the bundles and the copied external
 *  scripts, read from disk after each build and copy. */
let runningBundleHashes = new Map();

function hashRunningBuild() {
  return hashWrittenBundles([...MAIN_BUNDLES, ...EXTERNAL_SCRIPT_FILES]);
}

/** Source trees the Electron bundles are built from. A change in one runs the
 *  in-memory build; only a changed OUTPUT raises the notice. */
const MAIN_SOURCE_DIRS = ['src/main', 'src/preload', 'src/shared', 'src/artifact-viewer', 'src/devtools', 'packages/protocol/src']
  .map((relativeDir) => path.join(projectDir, relativeDir))
  .filter((sourceDir) => fs.existsSync(sourceDir));

/** The Vite events the renderer's Restart notice listens on
 *  (src/renderer/utils/dev-restart.ts). The query lets a window that loads
 *  after the change ask for the current answer. */
const MAIN_STALE_EVENT = 'kangentic:main-stale';
const MAIN_STALE_QUERY_EVENT = 'kangentic:main-stale-query';

const mainStaleness = createStalenessChecker({
  buildFreshHashes: () => buildMainBundles(false),
  getRunningHashes: () => runningBundleHashes,
  onStaleChange: (staleLabels) => {
    if (staleLabels.length > 0) {
      console.log(`[dev] Running build is stale (${staleLabels.join(', ')}); the app offers a restart`);
    }
    viteServer?.ws.send(MAIN_STALE_EVENT, { bundles: staleLabels });
  },
});

const mainSourceWatchers = [];

/** Watches the main-process sources for the staleness check. Best-effort: a
 *  watch that cannot start only means no notice. */
function watchMainSources() {
  viteServer.ws.on(MAIN_STALE_QUERY_EVENT, (_data, client) => {
    client.send(MAIN_STALE_EVENT, { bundles: mainStaleness.current() });
  });
  for (const sourceDir of MAIN_SOURCE_DIRS) {
    try {
      const watcher = fs.watch(sourceDir, { recursive: true }, () => mainStaleness.noteSourceChange());
      watcher.on('error', (watchError) => {
        console.warn(`[dev] Stopped watching ${sourceDir} for main-process changes:`, watchError.message);
      });
      mainSourceWatchers.push(watcher);
    } catch (watchError) {
      console.warn(`[dev] Could not watch ${sourceDir} for main-process changes:`, watchError.message);
    }
  }
}

function stopWatchingMainSources() {
  mainStaleness.dispose();
  disposeStaleCheckContexts();
  for (const watcher of mainSourceWatchers.splice(0)) {
    try {
      watcher.close();
    } catch {
      // already closed
    }
  }
}

/**
 * The app asked for a restart (src/main/app-relaunch.ts). Build everything a
 * boot builds first, so the restart runs the code on disk: without this it came
 * back on the build from `npm start`, and a merge that touched main or preload
 * stayed out of reach until a full stop and start. A failed build logs and
 * restarts anyway: a bundle that failed keeps its previous output (esbuild
 * writes nothing for it) while the rest take their new one, so a restart never
 * ends the dev server.
 */
async function restartElectron(electronArgs, spawnEnv, { inBackground = false } = {}) {
  console.log('[dev] Restart requested by the app - rebuilding main, preload and the workers');
  console.time('[dev] esbuild (restart)');
  let rebuilt = false;
  try {
    await buildMainBundles();
    rebuilt = true;
  } catch (buildError) {
    console.error('[dev] Rebuild failed; a bundle that failed keeps its previous build:', buildError.message);
  }
  console.timeEnd('[dev] esbuild (restart)');
  try {
    copyExternalScripts(projectDir);
  } catch (copyError) {
    console.warn('[dev] Could not copy external scripts for the restart:', copyError.message);
  }
  try {
    await buildArtifactViewer(projectDir);
  } catch (viewerError) {
    console.warn('[dev] Could not build the artifact viewer for the restart:', viewerError.message);
  }
  // Electron runs what is on disk now, a partly failed build included.
  runningBundleHashes = hashRunningBuild();
  await compileCatalogsForMainInBackground(projectDir);
  // A stop that landed during the rebuild wins: the user asked to stop.
  if (cleaningUp || awaitingElectronExit) {
    if (!cleaningUp) cleanup(0);
    return;
  }
  // Only a build that landed is current. After a failed one Electron runs the
  // old bundles, so the notice stays for the next restart to clear.
  if (rebuilt) mainStaleness.markCurrent();
  console.log('[dev] Launching Electron again');
  spawnElectron(electronArgs, spawnEnv, { inBackground });
}

async function start() {
  // First, before anything loads from node_modules: install when the tree no
  // longer matches package-lock.json and nothing holds it, or say why not
  // (scripts/ensure-node-modules.js). After the PID file above, so a launcher
  // waiting for that file never waits on an install. A failed `npm ci` rejects
  // into the catch at the bottom, which stops the launch.
  await ensureNodeModules(projectDir, { runInstall: runDependencyInstall });
  electronExe = resolveElectronExecutable();

  // Ephemeral preview: prepare the data dir and START pre-cloning Project 1 NOW so
  // the (slow) git clone overlaps the Vite/esbuild build below. The main process then
  // ADOPTS the existing clone instead of cloning on launch, so the board appears at
  // build-speed rather than after a post-launch clone.
  const positionalArgs = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const targetDir = positionalArgs[0] || (fresh ? null : projectDir);
  const resolvedTarget = targetDir ? path.resolve(targetDir) : projectDir;
  const ephemeralDataDir = ephemeral ? path.join(resolvedTarget, '.kangentic', 'data') : null;
  let previewClonePromise = Promise.resolve();
  if (ephemeral && ephemeralDataDir) {
    // Fresh data dir every boot so a previous (possibly crashed) preview's clones
    // never persist. The node_modules junction lives OUTSIDE .kangentic/ and clones
    // are source-only (no junctions), so this rm is safe.
    // force suppresses ENOENT but not EBUSY/EPERM from a still-locked handle a
    // previous (crashed) preview left behind; retry briefly, then degrade to a
    // warning rather than crashing the dev server before the build starts.
    //
    // This runs for --fresh TOO. It used to be skipped there, which made --fresh the one
    // mode that INHERITED whatever the last preview left behind: the flag exists to test
    // the first-launch experience, and it was the only launch that could not show it.
    //
    // Trash an earlier exit moved aside (see cleanup()) and whose detached deleter never
    // finished is handed to a fresh deleter, off the boot path.
    for (const leftoverTrashDir of listTrashDirs(path.dirname(ephemeralDataDir))) {
      spawnTrashDeleter(leftoverTrashDir);
    }
    try {
      fs.rmSync(ephemeralDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (rmError) {
      console.warn('[dev] could not fully clear the ephemeral data dir (a previous preview may still hold a lock):', rmError);
    }
    fs.mkdirSync(ephemeralDataDir, { recursive: true });
  }
  if (ephemeral && !fresh && ephemeralDataDir) {
    // Record the running version as already seen on the Updates page, for the same
    // reason hasCompletedFirstRun suppresses the onboarding walkthrough.
    // Writing config.json here is itself what makes it necessary: the app's own
    // fresh-install seed (src/main/index.ts) gates on the file NOT existing, so it is
    // skipped, the marker merges in as '' from DEFAULT_CONFIG, that never matches the
    // running version, and every preview boot opens on the Updates page instead of the
    // board. Read from package.json so it tracks whatever
    // app.getVersion() will report, matching how tests/e2e/helpers.ts derives it.
    // --fresh deliberately gets neither seed: that mode exists to test the real
    // first-launch experience, where the app's own seed does run.
    const previewAppVersion = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf-8')).version;
    // Announcements need the same treatment for the same reason. Read-state lives in
    // an archive sidecar inside this wiped data dir, so every boot started empty, the
    // first poll appended each active announcement as unread, and the News badge
    // came back. Seeded from the COMMITTED feed, which is the document the
    // poll fetches (ANNOUNCEMENTS_URL is this file on main); appendToArchive keeps the
    // readAt of an id it has already archived, so the 10s poll cannot relight it.
    //
    // Two deliberate gaps. This script is plain CJS and cannot import
    // selectActiveAnnouncements, so every entry is stamped regardless of minVersion /
    // platforms and a preview may list one real targeting would have filtered. And an
    // announcement added to main after this worktree branched is absent here, so it
    // arrives unread; that self-corrects on a rebase.
    const previewAnnouncementsArchiveFile = path.join(ephemeralDataDir, 'announcements-archive.json');
    try {
      const feed = JSON.parse(fs.readFileSync(path.join(projectDir, 'announcements.json'), 'utf-8'));
      const seenAt = new Date().toISOString();
      const archive = (Array.isArray(feed.announcements) ? feed.announcements : [])
        .map((announcement) => ({ announcement, firstSeenAt: seenAt, readAt: seenAt }));
      // A bare array, which is the on-disk shape readArchive expects; an object
      // wrapper parses as empty and would silently undo the whole seed.
      fs.writeFileSync(previewAnnouncementsArchiveFile, JSON.stringify(archive, null, 2));
    } catch (announcementsSeedError) {
      // Best-effort, exactly like the pre-clone below: a missing or malformed feed
      // costs a relit badge, never a preview boot.
      console.warn('[dev] could not seed the preview announcements archive:', announcementsSeedError);
    }
    // The Artifacts view's Design agent, at the tier every preview column runs at
    // (PREVIEW_MODEL and PREVIEW_EFFORT in src/devtools/main/ephemeral-projects.ts).
    const previewDesignAgent = { agent: 'claude', model: 'haiku', effort: 'low' };
    fs.writeFileSync(path.join(ephemeralDataDir, 'config.json'), JSON.stringify({
      hasCompletedFirstRun: true,
      lastWhatsNewShownVersion: previewAppVersion,
      artifacts: { designAgent: previewDesignAgent },
    }, null, 2));
    const preClone = (cloneDir) => new Promise((resolve) => {
      const cloneProc = spawn('git', ['clone', '--no-checkout', '--local', resolvedTarget, cloneDir], { stdio: 'inherit', windowsHide: true });
      cloneProc.on('close', () => resolve());
      cloneProc.on('error', (cloneErr) => { console.warn('[dev] preview pre-clone failed:', cloneErr); resolve(); });
    });
    // Pre-clone Project 1 + Project 2 in parallel; both overlap the build below.
    previewClonePromise = Promise.all([
      preClone(path.join(ephemeralDataDir, 'preview-projects', 'project-1')),
      preClone(path.join(ephemeralDataDir, 'preview-projects', 'project-2')),
    ]);
  }

  // Start the esbuild builds first, so they overlap everything Vite does
  // below, a worktree's dependency pre-bundle included: that child runs to
  // completion before the server is created, and on a cold cache it is the
  // longest step of the boot.
  console.time('[dev] esbuild');
  const mainBundlesBuilt = buildMainBundles();
  // Marked handled now so a build that fails while Vite is still starting
  // reaches start()'s catch through the await below, not the
  // unhandledRejection handler.
  mainBundlesBuilt.catch(() => {});
  // Main's catalogs (.vite/build/locales), beside the esbuild builds. A PO edit
  // reaches main on the next `npm start`; the renderer hot-applies its own.
  const mainCatalogsCompiled = compileCatalogsForMainInBackground(projectDir);

  // 1. Start Vite dev server using JS API
  console.time('[dev] vite createServer');
  const { createServer } = await import('vite');
  const isWorktree = projectDir.replace(/\\/g, '/').includes('.kangentic/worktrees/');

  // Per-server Vite dep cache. Computed BEFORE createServer, which creates the
  // directory during boot, so the cold-cache message below stays accurate (the
  // old placement checked existsSync AFTER createServer had already made it).
  // A worktree server keeps its own cache out of the junction-shared
  // node_modules (see worktreeViteCacheDir in worktree-vite-config.js).
  const viteCacheDir = isWorktree
    ? worktreeViteCacheDir(projectDir)
    : path.join(projectDir, 'node_modules', '.vite');
  const coldCache = !fs.existsSync(viteCacheDir);

  if (isWorktree) {
    // Bundle the renderer's dependencies in a child that exits, so this
    // long-lived server starts on a warm cache instead of keeping the bundle's
    // memory (see vite-prebundle.js for the measurement). A failed child costs
    // only that memory: the server below bundles in-process, as it used to.
    console.time('[dev] dependency pre-bundle');
    const prebundleExitCode = await runDependencyPrebundle();
    console.timeEnd('[dev] dependency pre-bundle');
    if (prebundleExitCode !== 0) {
      console.warn(`[dev] Dependency pre-bundle exited ${prebundleExitCode}; the dev server will bundle in-process.`);
    }
    viteServer = await createServer(await worktreeViteConfig(projectDir, port));
  } else {
    viteServer = await createServer({
      configFile: path.join(projectDir, 'vite.config.mts'),
      server: { port, strictPort: true },
    });
  }
  await viteServer.listen();
  console.timeEnd('[dev] vite createServer');
  console.log(`[dev] Vite dev server running at http://localhost:${port}`);

  // 2. Wait for the esbuild builds started above, then warm up Vite's
  //    renderer module graph. transformRequest forces Vite's dependency
  //    optimizer to complete before Electron loads the page, preventing
  //    the renderer from blocking on mid-load re-optimization.
  await mainBundlesBuilt;
  console.timeEnd('[dev] esbuild');
  console.log('[dev] Main + preload + embed, line-count, worktree-copy, dictation and retrieval workers and the pty host built');
  // Before Electron starts, so main reads this session's catalogs. Never fails
  // the boot: a failed compile has warned, and main then runs in English.
  await mainCatalogsCompiled;

  // Copy external scripts (bridges + adapter plugins) next to the bundle, the
  // same step scripts/build.js runs. Without this, dev runs whatever stale copy
  // a prior `npm run build` left in `.vite/build/`, silently shadowing live
  // source. Shared copy list keeps dev and prod identical. See
  // .claude/rules/external-scripts-parity.md.
  copyExternalScripts(projectDir);
  console.log('[dev] Copied external scripts (bridges + adapter plugins)');
  // The canvas viewer page the loopback artifact server serves (#1370), the
  // same step scripts/build.js runs. A failure only warns: the Artifacts view
  // shows its error, and the rest of the app runs.
  try {
    await buildArtifactViewer(projectDir);
    console.log('[dev] Built the artifact viewer page');
  } catch (viewerError) {
    console.warn('[dev] Could not build the artifact viewer:', viewerError.message);
  }
  runningBundleHashes = hashRunningBuild();

  // Cursor's copy of .claude/rules/ and .claude/agents/ (scripts/cursor-rules.js),
  // refreshed on every start so a pull that changed a rule or agent reaches
  // Cursor without a reinstall. A failure only warns: a rule or agent the
  // translator cannot carry must not stop the dev server, and
  // tests/unit/cursor-rules.test.ts fails on it in CI.
  try {
    const cursorRules = writeCursorRules(projectDir);
    if (cursorRules.written + cursorRules.removed > 0) {
      console.log(`[dev] Refreshed Cursor rules and agents (${cursorRules.written} written, ${cursorRules.removed} removed)`);
    }
  } catch (cursorRulesError) {
    console.warn('[dev] could not refresh .cursor/:', cursorRulesError);
  }

  // The MCP server is now hosted in-process by Electron main (see
  // src/main/agent/mcp-http-server.ts), so we no longer need to bundle a
  // standalone mcp-server.js or pre-write a project-level mcp-config.json
  // here. The main process writes <project>/.kangentic/mcp-config.json
  // on every project open with the live HTTP URL + per-launch token,
  // which is what `claude --mcp-config .kangentic/mcp-config.json`
  // consumes from outside Kangentic.
  // A worktree's cold cache was already filled by the pre-bundle above.
  if (coldCache && !isWorktree) {
    console.log('[dev] Vite cache is cold -- warming up will take longer while Vite optimizes dependencies...');
  }
  console.time('[dev] warmup');
  await viteServer.transformRequest('/src/renderer/index.tsx');
  console.timeEnd('[dev] warmup');

  // 3. Launch Electron. targetDir / resolvedTarget / ephemeralDataDir were computed
  //    at the top of start(), where the ephemeral data dir was prepared and the
  //    Project 1 pre-clone was kicked off to overlap the build above.
  const electronArgs = [projectDir];
  if (targetDir) {
    electronArgs.push(`--cwd=${path.resolve(targetDir)}`);
  }

  // Preview instances get their own user data directory to avoid disk cache
  // conflicts with the primary Electron instance, and their own data directory
  // so preview databases don't pollute the real app. Both live inside
  // .kangentic/ which is already cleaned up on ephemeral exit.
  let spawnEnv = process.env;
  if (ephemeral) {
    const userDataDir = path.join(resolvedTarget, '.kangentic', 'electron-data');
    electronArgs.push(`--user-data-dir=${userDataDir}`);
    electronArgs.push('--ephemeral');
    // GIT_CEILING_DIRECTORIES: the preview projects live inside this worktree, so git
    // started in one whose `.git` is missing would otherwise act on the worktree itself.
    // Electron, its git calls and its agent terminals all inherit this env. See
    // scripts/preview-isolation.js.
    spawnEnv = {
      ...process.env,
      KANGENTIC_DATA_DIR: ephemeralDataDir,
      GIT_CEILING_DIRECTORIES: previewGitCeilingDirectories(ephemeralDataDir, process.env.GIT_CEILING_DIRECTORIES),
    };
  }

  // Ensure the Project 1 pre-clone (started before the build) is on disk before
  // Electron launches, so the main process adopts it instead of cloning on boot.
  await previewClonePromise;

  spawnElectron(electronArgs, spawnEnv, { inBackground: background });
  watchMainSources();
}

function spawnElectron(electronArgs, spawnEnv, { inBackground = false } = {}) {
  const launchArgs = inBackground ? [BACKGROUND_LAUNCH_ARG] : [];
  electronProc = spawn(electronExe, [...electronArgs, ...launchArgs, `--dev-restart-file=${restartFilePath}`], {
    cwd: projectDir,
    stdio: 'inherit',
    env: spawnEnv,
  });

  const electronLaunchedAt = Date.now();
  electronProc.on('close', (code) => {
    console.log(`[dev] Electron exited with code ${code}`);
    // Electron asked to be restarted (see restartFilePath). Checked before
    // the banner and before cleanup(), because cleanup() closes Vite and, for
    // an ephemeral preview, deletes .kangentic/ with the preview's data in it.
    // The PID file holds THIS process's pid, so it stays valid across the
    // respawn for worktree-preview.js. A Ctrl+C or closed terminal that
    // landed while the restart was pending wins: the user asked to stop.
    const restartRequest = !cleaningUp && !awaitingElectronExit ? consumeRestartRequest() : null;
    if (restartRequest) {
      void restartElectron(electronArgs, spawnEnv, restartRequest);
      return;
    }
    // A near-instant code-0 exit from a NON-ephemeral launch is almost always
    // the single-instance lock: another Kangentic (usually the installed app)
    // already holds it, so main/index.ts calls app.exit(0) silently and the
    // second-instance handler FOCUSES that other instance. To the person who
    // just ran npm start, that looks exactly like a successful dev launch
    // while they are actually using the other build (2026-08-28: days of
    // "dogfooding main" happened on the 08-23 installed build this way, which
    // is how already-fixed terminal regressions kept being reported as
    // unfixed). Ephemeral previews skip the lock, so this branch cannot fire
    // for them.
    if (!ephemeral && code === 0 && Date.now() - electronLaunchedAt < 5000) {
      console.error('');
      console.error('[dev] *** Electron exited immediately: another Kangentic instance');
      console.error('[dev] *** (usually the installed app) holds the single-instance lock.');
      console.error('[dev] *** The window that just came to the foreground is THAT instance,');
      console.error('[dev] *** NOT this dev build. Quit it first (check the tray and Task');
      console.error('[dev] *** Manager background processes), then run npm start again.');
      console.error('');
    }
    cleanup(code || 0);
  });
}

let cleaningUp = false;

function cleanup(exitCode) {
  // Re-entrancy guard. Today the process.exit() at the end wins the race
  // against any second trigger, but only incidentally: adding a single await
  // above it would let the electronProc 'close' event (or an exception raised
  // while cleaning up) re-enter and write a SECOND, contradictory exit record.
  if (cleaningUp) return;
  cleaningUp = true;
  // Written synchronously: stdout to a pipe is asynchronous on Windows, so a
  // console.log this close to process.exit() can be dropped, which is how the
  // cleanup's own progress lines went missing from every captured log.
  logSync(`[dev] cleanup:start exitCode=${exitCode}`);

  // FIRST action, with nothing but the re-entrancy guard above it: the
  // ephemeral cleanup below removes the worktree's entire .kangentic/
  // directory (including the PID file), so a --wait watcher polling for
  // "PID file gone" must already find this record on disk by the time that
  // happens, or it misclassifies a clean exit as vanished. See
  // scripts/preview-exit-record.js and the --wait loop in
  // scripts/worktree-preview.js.
  writeExitRecord(projectDir, port, { pid: process.pid, exitCode });
  markStopping();
  stopWatchingMainSources();

  if (prebundleProc) {
    prebundleProc.kill();
    prebundleProc = null;
  }
  if (installProc) {
    stopInstall(installProc);
    installProc = null;
  }
  if (viteServer) {
    viteServer.close().catch(() => {});
    viteServer = null;
  }
  if (electronProc) {
    electronProc.kill();
    electronProc = null;
  }
  // With the junction approach, dev.js runs from the worktree itself so
  // projectDir IS the worktree. Detect worktree by checking if the path
  // contains .kangentic/worktrees/ rather than comparing directories.
  const isWorktreeCheckout = projectDir.replace(/\\/g, '/').includes('.kangentic/worktrees/');
  try {
    fs.rmSync(stopFilePath, { force: true });
  } catch {
    // best-effort
  }
  // Ephemeral mode: clear the worktree's .kangentic/ and .vite/ on exit. Deleting
  // the two repo clones in place took about 7s on Windows, and the preview read
  // as running the whole time. So everything is RENAMED into a trash folder in
  // .kangentic/ (instant on one drive) and a detached process deletes it after
  // this one exits. Kept out of the move: the PID file and the stopping marker,
  // which tell the launcher this preview is still shutting down, earlier trash
  // a previous exit's deleter is still working on, and the Vite dependency
  // cache. That cache is this worktree's own (worktreeViteCacheDir), so keeping
  // it shares nothing with another server, and a relaunch starts warm instead
  // of bundling every dependency again.
  let trashDir = null;
  if (ephemeral && isWorktreeCheckout && worktreeRemovalFollows) {
    // The worktree goes next, with everything in it. If its removal fails,
    // the next preview boot clears the data dir and sweeps any trash.
    logSync('[dev] Ephemeral cleanup skipped: the task is removing this worktree');
  } else if (ephemeral) {
    if (isWorktreeCheckout) {
      const kanDir = path.join(projectDir, '.kangentic');
      const viteDir = path.join(projectDir, '.vite');
      trashDir = path.join(kanDir, `trash-${process.pid}-${Date.now()}`);
      const keptNames = new Set([path.basename(pidFilePath), path.basename(stoppingMarkerPath), path.basename(worktreeViteCacheDir(projectDir))]);
      let kangenticEntries = [];
      try {
        kangenticEntries = fs.readdirSync(kanDir)
          .filter((entryName) => !keptNames.has(entryName) && !entryName.startsWith('trash-'))
          .map((entryName) => path.join(kanDir, entryName));
      } catch {
        // already gone
      }
      const moveStartedAt = Date.now();
      const leftBehind = moveIntoTrash([...kangenticEntries, viteDir], trashDir);
      logSync(`[dev] Ephemeral cleanup: moved ${kangenticEntries.length + 1 - leftBehind.length} entries to ${trashDir} in ${Date.now() - moveStartedAt}ms`);
      // A held handle (or a second drive) can refuse the rename. Delete those in
      // place, the slow way this cleanup always used to take.
      for (const dir of leftBehind) {
        const removeStartedAt = Date.now();
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          logSync(`[dev] Ephemeral cleanup: removed ${dir} in place in ${Date.now() - removeStartedAt}ms`);
        } catch (removeError) {
          // Best-effort, but say so: a silent miss here left a stale
          // .kangentic/ behind with no trace of why.
          logSync(`[dev] Ephemeral cleanup: could not remove ${dir}: ${removeError.message}`);
        }
      }
    }
  }
  // Last, so a launcher waiting on this preview never starts another one while
  // this cleanup is still running.
  try {
    fs.rmSync(stoppingMarkerPath, { force: true });
    fs.rmSync(pidFilePath, { force: true });
  } catch {
    // best-effort
  }
  // After the PID file and marker are gone, because the deleter's last step
  // removes .kangentic/ only when nothing else is left in it.
  if (trashDir && fs.existsSync(trashDir)) spawnTrashDeleter(trashDir);
  logSync('[dev] cleanup:done');
  process.exit(exitCode);
}

/** Synchronous stdout write for the lines that precede process.exit(). */
function logSync(line) {
  try {
    fs.writeSync(1, `${line}\n`);
  } catch {
    // stdout is gone (terminal closed): nothing to say it to.
  }
}

// Ctrl+C and a closed terminal reach Electron as well as this process, since
// it shares this console (stdio: 'inherit'). Electron handles both itself: it
// records a clean exit and quits (src/main/index.ts). Killing it at once, as
// cleanup() does, raced that write, so the run read as abrupt on the next
// launch. So wait a moment for Electron to exit on its own; its 'close'
// handler then runs cleanup(). A second Ctrl+C skips the wait. SIGTERM comes
// from tooling aimed at this process alone, so it keeps the immediate cleanup.
const CONSOLE_SIGNAL_ELECTRON_EXIT_WAIT_MS = 3000;
let awaitingElectronExit = false;

function cleanupOnceElectronExits() {
  markStopping();
  if (awaitingElectronExit || !electronProc || electronProc.exitCode !== null) {
    cleanup(0);
    return;
  }
  awaitingElectronExit = true;
  const timer = setTimeout(() => {
    console.warn(`[dev] Electron did not exit within ${CONSOLE_SIGNAL_ELECTRON_EXIT_WAIT_MS}ms of the signal; killing it`);
    cleanup(0);
  }, CONSOLE_SIGNAL_ELECTRON_EXIT_WAIT_MS);
  electronProc.once('close', () => clearTimeout(timer));
}

process.on('SIGINT', () => cleanupOnceElectronExits());
process.on('SIGTERM', () => cleanup(0));
// Closing the preview's terminal WINDOW delivers SIGHUP (on Windows, Node maps
// the console CTRL_CLOSE_EVENT to it, with a ~10s grace window before the OS
// terminates unconditionally; on unix, terminal close sends a real SIGHUP).
// Without this handler the dev server survived a closed terminal as an orphan
// still holding its port and Electron child, and left a stale PID file behind
// for the next launch to misreport. The wait above plus cleanup() stays well
// inside the grace window (sync kills + fs removals).
process.on('SIGHUP', () => cleanupOnceElectronExits());

// A post-start crash (a rejected promise in a Vite callback, a throw from an
// event listener registered during start()) otherwise takes Node's default
// fatal path, which never runs cleanup() and so never writes an exit record.
// A --wait watcher would then read the absence of a record as 'vanished'
// (force-killed) instead of 'crashed', pointing the user at the wrong cause.
function exitOnFatal(label, fatalError) {
  console.error(`[dev] ${label}:`, fatalError);
  cleanup(1);
  // cleanup() short-circuits when it is already running, and its own
  // process.exit() then never fires. Exit here too, so a throw raised from
  // inside cleanup (the case these handlers exist to catch) cannot leave a
  // half-cleaned dev server alive still holding the port.
  process.exit(1);
}
process.on('uncaughtException', (uncaughtError) => exitOnFatal('Uncaught exception', uncaughtError));
process.on('unhandledRejection', (rejectionReason) => exitOnFatal('Unhandled rejection', rejectionReason));

start().catch((err) => {
  console.error('[dev] Fatal error:', err);
  cleanup(1);
});
