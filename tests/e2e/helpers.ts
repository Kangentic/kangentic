import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execSync, spawn } from 'node:child_process';
import type { Session, Swimlane, Task } from '../../src/shared/types';

export type AgentName = 'claude' | 'codex' | 'gemini' | 'cursor' | 'warp' | 'opencode' | 'kimi' | 'qwen' | 'droid' | 'grok' | 'antigravity';

// --- Test data isolation ---
// Each test run uses its own data directory so E2E tests never pollute
// the real user data at %APPDATA%/kangentic (or ~/.config/kangentic).
//
// Both the project temp dir and the data dir are keyed on process.pid so that
// concurrent Playwright workers (workers=4 on CI) never share a filesystem
// path. This mirrors the ensureGitTemplate() isolation pattern: each worker
// owns its own subtree under the parent, wipes only its own subtree, and never
// races with a sibling. Stale subdirs from prior runs (different PIDs)
// accumulate but are small and are cleaned by global teardown on Linux.
const TEST_DATA_ROOT = path.join(__dirname, '..', '.test-data', `worker-${process.pid}`);

/**
 * Get an isolated data directory for a specific test suite.
 * Keyed on process.pid so concurrent workers never share a path.
 * Removes stale data from previous runs, then recreates the directory.
 */
/**
 * Resolve a mock agent CLI path for the CURRENT platform.
 *
 * Always use this instead of joining a fixture path by hand. On Windows a bare
 * `.js` file is not executable: when node-pty spawns it, the shell has no
 * association for `.js` and Windows pops the "Select an app to open this .js file"
 * dialog instead of running anything. The agent then never starts, so the session
 * has no PTY and produces no output - and a spec asserting on "no output" can pass
 * for entirely the wrong reason while the developer's screen fills with modal
 * dialogs, one per run.
 *
 * Every mock in `tests/fixtures` ships a `.cmd` sibling that shells out to node for
 * exactly this reason. `tests/unit/e2e-mock-cli-platform.test.ts` fails any spec
 * that hand-rolls the path without the win32 branch.
 *
 * @param mockName Fixture basename with no extension, e.g. `mock-claude`.
 */
export function resolveMockAgentPath(mockName: string): string {
  const fixturesDir = path.join(__dirname, '..', 'fixtures');
  if (process.platform === 'win32') {
    return path.join(fixturesDir, `${mockName}.cmd`);
  }
  const jsPath = path.join(fixturesDir, `${mockName}.js`);
  // POSIX needs the executable bit for the shebang to be honoured; harmless to
  // re-apply on every run.
  fs.chmodSync(jsPath, 0o755);
  return jsPath;
}

export function getTestDataDir(suiteName: string): string {
  const dir = path.join(TEST_DATA_ROOT, suiteName);
  // Remove stale data (global DB, configs) from previous runs
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The `CODEX_HOME` `launchApp` gives a run with this data dir. A spec that plants a
 * Codex rollout writes it under `<this>/sessions`, where the app reads.
 */
export function codexHomeForDataDir(dataDir: string): string {
  return path.join(dataDir, 'codex-home');
}

/**
 * The `CLAUDE_CONFIG_DIR` `launchApp` gives a run with this data dir, unless the
 * caller passes its own. Kangentic's trust writes and the mock's transcripts land
 * there, never in the developer's ~/.claude.json, which local runs had filled with
 * thousands of `tests/.tmp` entries.
 */
export function claudeHomeForDataDir(dataDir: string): string {
  return path.join(dataDir, 'claude-home');
}

/**
 * Remove the test data directory for a specific suite.
 */
export function cleanupTestDataDir(suiteName: string): void {
  const dir = path.join(TEST_DATA_ROOT, suiteName);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // May not exist
  }
}

// Cached git template - initialized once per worker process and copied
// per createTempProject() call. Replaces ~150-300ms of git init + git commit
// per call with a fast directory copy. The template lives outside the per-test
// .tmp tree so it's not wiped by individual test cleanup.
const TEMPLATE_PARENT = path.join(__dirname, '..', '.tmp-template');
const TEMPLATE_DIR = path.join(TEMPLATE_PARENT, `worker-${process.pid}`);

// Per-worker root for temp project directories. Keyed on process.pid so that
// concurrent Playwright workers (workers=4 on CI) never share a path and
// cannot race on rmSync/cpSync. Mirrors the TEMPLATE_DIR / TEST_DATA_ROOT
// isolation pattern.
const TMP_PROJECT_ROOT = path.join(__dirname, '..', '.tmp', `worker-${process.pid}`);
let templateInitialized = false;

// Structural completeness check for the git template: a bare `existsSync(TEMPLATE_DIR)`
// is true as soon as `mkdirSync` runs, before `git init` / `git commit` have written
// anything into `.git/objects`. That let a fast-path caller (or a caller racing an
// in-progress first init) trust a half-built template and hand a broken `.git` dir to
// `fs.cpSync`, producing an ENOENT on `.git/objects` inside the copy destination. Checking
// for `.git/objects` specifically (created by `git init`, populated by the first commit)
// is a cheap proxy for "git init + commit actually finished".
function isGitTemplateComplete(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git', 'objects'));
}

function ensureGitTemplate(): string {
  if (templateInitialized && isGitTemplateComplete(TEMPLATE_DIR)) return TEMPLATE_DIR;
  // Only remove OUR own PID-specific subdirectory. Do NOT rmSync the entire
  // TEMPLATE_PARENT: with workers=4 on CI, multiple worker processes call
  // ensureGitTemplate concurrently and each owns a unique pid-keyed dir under
  // the parent. Wiping the parent races with sibling workers who have already
  // created their dirs and may be mid-way through `git init`, causing
  // `fs.cpSync(template, tmpDir)` in createTempProject to fail or copy an
  // empty tree - which is the root cause of the 0ms beforeAll failures seen
  // under workers=4. Stale dirs from prior runs (different PIDs) accumulate
  // but are small (~400KB each) and are cleaned up by the next run's
  // `npm run build` or global teardown on Linux.
  try { fs.rmSync(TEMPLATE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  fs.mkdirSync(TEMPLATE_DIR, { recursive: true });
  // `-b main` pins the initial branch name. Without it, the branch comes from
  // the machine's `init.defaultBranch`: dev machines set `main` (so this was
  // green locally) but a fresh CI runner defaults to `master`, and the app then
  // fails to create a worktree off `main` ("invalid reference: main").
  execSync('git init -b main', { cwd: TEMPLATE_DIR, stdio: 'ignore' });
  // Pass identity inline with `-c` so the commit does not depend on a global
  // git user being configured. Dev machines have one (so this was green
  // locally), but a fresh CI runner does not, which made `git commit` fail and
  // every E2E test error at 0ms during setup.
  execSync('git -c user.email=ci@kangentic.test -c user.name=kangentic commit --allow-empty -m "init"', { cwd: TEMPLATE_DIR, stdio: 'ignore' });
  templateInitialized = true;
  return TEMPLATE_DIR;
}

// Temp project directory for tests - always starts fresh.
// Path is keyed on process.pid (via TMP_PROJECT_ROOT) so concurrent workers
// never collide on rmSync/cpSync even when two describes use the same testName.
export function createTempProject(testName: string): string {
  const tmpDir = path.join(TMP_PROJECT_ROOT, testName);
  // Remove stale data from previous runs to avoid session saturation
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  // Copy from the cached git template instead of running git init + commit
  // every call. fs.cpSync recursively copies including the .git directory.
  //
  // fs.cpSync's recursive walk can transiently ENOENT on a directory it just
  // created on the destination side (its mkdir/readdir report whichever path
  // they were acting on, so the error can name a destination path even though
  // the underlying cause is elsewhere) under heavy parallel I/O on a loaded CI
  // filesystem. cpSync is synchronous and this template is tiny (~400KB, a
  // single empty commit), so a tight retry is cheap; three attempts absorbs a
  // transient hiccup without masking a real, persistent failure (which will
  // still throw after the retries are exhausted). ensureGitTemplate() is
  // called INSIDE the loop (not once above it) so that if the template itself
  // is ever found incomplete on a retry, isGitTemplateComplete() rebuilds it
  // instead of the retry reusing a possibly-stale template reference.
  const MAX_COPY_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt++) {
    try {
      const template = ensureGitTemplate();
      fs.cpSync(template, tmpDir, { recursive: true });
      break;
    } catch (error) {
      const isEnoent = error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
      if (!isEnoent || attempt === MAX_COPY_ATTEMPTS) throw error;
      // Clear any partial copy before retrying so we don't leave a half-copied
      // tree if the retry also fails, and so the next cpSync starts clean.
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  return tmpDir;
}

export function cleanupTempProject(testName: string): void {
  const tmpDir = path.join(TMP_PROJECT_ROOT, testName);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // May not exist
  }
}

// App launcher
export async function launchApp(options?: {
  cwd?: string;
  dataDir?: string;
  extraEnv?: Record<string, string>;
}): Promise<{ app: ElectronApplication; page: Page }> {
  const mainEntry = path.join(__dirname, '../../.vite/build/index.js');

  if (!fs.existsSync(mainEntry)) {
    throw new Error(
      `Build not found at ${mainEntry}. Run "node scripts/build.js" first.`,
    );
  }

  // Always isolate test data. Use explicit dataDir if provided, otherwise
  // generate one from the Playwright worker index to avoid collisions.
  const dataDir = options?.dataDir || getTestDataDir(`worker-${process.pid}`);

  // hasCompletedFirstRun is now legacy (kept for schema/fixture compatibility;
  // no onboarding UI reads it). Written true regardless, cheap and harmless.
  //
  // onboardedProjectIds is deliberately NOT seeded, because it cannot be: E2E
  // creates its project through the app at runtime, so its id does not exist
  // when this config is written. The list therefore starts empty, and the
  // onboarding gate is install-scoped (it auto-opens only while the list is
  // empty), so exactly the FIRST project created in a worker's dataDir raises
  // the checklist - not every project, as this comment used to claim. That is
  // handled where it can be - createProject() calls dismissOnboardingChecklist()
  // after its reload - rather than here, since a config seed cannot reference an
  // id that does not exist yet.
  //
  // Also suppress all desktop notifications + toasts so killing mock sessions
  // during tests (e.g. archive flows, exit handling) doesn't fire spurious
  // "Session crashed" desktop notifications on the developer's machine. Tests
  // may pre-write their own config.json (e.g. with mock Claude CLI paths), so
  // merge rather than overwrite.
  // Also record the running version as already told about. Without this the
  // marker merges in as '' from DEFAULT_CONFIG, which does not match
  // app.getVersion(), and the app opens on the Updates page, over the board. A test
  // fixture is an ESTABLISHED install, not a user who just upgraded. The app is
  // launched from a bare entry file with no package.json beside it, so
  // app.getVersion() reports Electron's own version, and that is what is seeded.
  // The display language is pinned to English through config, and the
  // first-launch language suggestion marked answered, so the text assertions never
  // depend on the machine's OS language. A test that pre-writes either keeps it.
  const configPath = path.join(dataDir, 'config.json');
  const appVersion = JSON.parse(
    fs.readFileSync(require.resolve('electron/package.json'), 'utf-8'),
  ).version as string;
  const notificationDefaults = {
    desktop: { onAgentIdle: false, onAgentCrash: false, onPlanComplete: false },
    toasts: { onAgentIdle: false, onAgentCrash: false, onPlanComplete: false, durationSeconds: 5, maxCount: 5 },
    cooldownSeconds: 60,
  };
  try {
    const existing = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    let changed = false;
    if (!existing.hasCompletedFirstRun) {
      existing.hasCompletedFirstRun = true;
      changed = true;
    }
    if (!existing.notifications) {
      existing.notifications = notificationDefaults;
      changed = true;
    }
    if (existing.lastWhatsNewShownVersion !== appVersion) {
      existing.lastWhatsNewShownVersion = appVersion;
      changed = true;
    }
    if (existing.displayLanguage === undefined) {
      existing.displayLanguage = 'en';
      changed = true;
    }
    if (existing.hasAnsweredLanguageSuggestion === undefined) {
      existing.hasAnsweredLanguageSuggestion = true;
      changed = true;
    }
    if (changed) fs.writeFileSync(configPath, JSON.stringify(existing));
  } catch {
    fs.writeFileSync(configPath, JSON.stringify({
      hasCompletedFirstRun: true,
      notifications: notificationDefaults,
      lastWhatsNewShownVersion: appVersion,
      displayLanguage: 'en',
      hasAnsweredLanguageSuggestion: true,
    }));
  }

  const args = [mainEntry];
  if (options?.cwd) {
    args.push(`--cwd=${options.cwd}`);
  }
  // On a headless Linux CI runner (xvfb) Chromium's sandbox cannot initialize,
  // so Electron fails to launch without --no-sandbox. Windows, macOS, and local
  // Linux desktops are unaffected (the e2e suite historically ran only on
  // Windows). Guard it to linux so it never weakens the dev-machine runs.
  if (process.platform === 'linux') {
    args.push('--no-sandbox');
  }

  // Retry the whole launch-AND-first-window sequence with backoff. Two distinct
  // transients land here and they need the same handling:
  //
  //  - electron.launch() THROWS. Windows fails to attach the debugger pipe
  //    under resource pressure or AV scans. Fast, so retrying is cheap.
  //  - launch() RESOLVES but the window never arrives. On a loaded CI runner
  //    (8 electron workers per shard) the app can take longer to open its first
  //    window than firstWindow() will wait.
  //
  // firstWindow() used to sit outside this loop on its Playwright default of
  // 30s, so the second case got no retry at all: one slow window failed the
  // whole hook, which is the observed flake (grok-activity-detection, CI run
  // 34301585231, "Timeout 30000ms exceeded while waiting for event window",
  // alongside a cluster of 25s close force-kills on the same shard).
  //
  // The killAppProcess() on the failure path is belt-and-braces, not the fix:
  // Playwright does dispose the app at worker teardown, so a launched-but-
  // windowless process is not orphaned for the whole run (measured - the
  // janitor reports zero leaks either way). Killing it here just releases the
  // process now instead of at worker teardown, which is worth doing when the
  // reason we are retrying at all is that the runner is short on capacity.
  //
  // The same handling covers a third transient: launch() and firstWindow() both
  // succeed but the page then never reaches `load` or never renders the app
  // shell in time. The post-window readiness wait (`load`, then the shell
  // selector) used to sit after this loop with a 30s Playwright default for
  // `load`, so one slow load failed the whole hook with no retry (observed on
  // CI as "page.waitForLoadState: Timeout 30000ms exceeded" in
  // agent-activity-special-modes.spec.ts, which only passed on the CI retry).
  // Readiness now lives inside each attempt, so a stuck renderer gets the same
  // kill-and-relaunch as a missing window. `load` is kept rather than dropped:
  // the shell selector alone would also pass on a page that is still loading.
  //
  // Budget: this runs in beforeAll, which gets the electron project's 45s test
  // timeout, and callers spend the remainder on createProject and the like. So
  // the whole launch-to-shell phase shares one deadline (launchPhaseBudgetMs),
  // every wait is clamped to what is left of it, and a retry only starts when
  // the leftover can fit a useful attempt. Three long attempts can therefore
  // never blow the hook's budget by themselves. A healthy launch takes a few
  // seconds and never touches these caps.
  const maxLaunchAttempts = 3;
  const baseRetryDelayMs = 1500;
  const firstWindowTimeoutMs = 12_000;
  const shellReadyTimeoutMs = 12_000;
  const launchPhaseBudgetMs = 35_000;
  const minimumAttemptBudgetMs = 9_000;
  const minimumWaitTimeoutMs = 1_000;
  const launchStartedAt = Date.now();
  // Playwright treats a timeout of 0 as "wait forever", so never go below a floor.
  const boundedTimeoutMs = (capMs: number, deadlineAt: number): number =>
    Math.max(minimumWaitTimeoutMs, Math.min(capMs, deadlineAt - Date.now()));
  const launchPhaseDeadlineAt = launchStartedAt + launchPhaseBudgetMs;
  // When HEADED=1 (user-invoked), maximize so the user can watch.
  // Otherwise (CI/automated), just let it run at default size.
  const isHeaded = process.env.HEADED === '1' || process.env.HEADED === 'true';

  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  let lastLaunchError: Error | undefined;
  let attemptsMade = 0;

  for (let attempt = 1; attempt <= maxLaunchAttempts; attempt++) {
    attemptsMade = attempt;
    let pendingApp: ElectronApplication | undefined;
    try {
      fs.mkdirSync(claudeHomeForDataDir(dataDir), { recursive: true });
      pendingApp = await electron.launch({
        args,
        env: {
          ...process.env,
          // Before the caller's env, so a spec that tests Claude accounts can name its own home.
          CLAUDE_CONFIG_DIR: claudeHomeForDataDir(dataDir),
          ...(options?.extraEnv ?? {}),
          // Test-essential keys go LAST so callers cannot accidentally
          // override them via extraEnv.
          NODE_ENV: 'test',
          ELECTRON_DISABLE_GPU: '1',
          KANGENTIC_DATA_DIR: dataDir,
          // mock-kimi.js and the adapter both read it, so a run's Kimi sessions
          // stay in its data dir and leave with it.
          KIMI_CODE_HOME: path.join(dataDir, 'kimi-code-home'),
          // The same for Codex: its trust entries, hooks and rollouts stay in the
          // run's data dir instead of the developer's real ~/.codex.
          CODEX_HOME: codexHomeForDataDir(dataDir),
        },
        colorScheme: 'dark',
      });
      const pendingPage = await pendingApp.firstWindow({
        timeout: boundedTimeoutMs(firstWindowTimeoutMs, launchPhaseDeadlineAt),
      });

      await watchProcessDeaths(pendingApp, pendingPage);

      await pendingApp.evaluate(({ BrowserWindow }, headed) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (headed) {
          win.maximize();
        } else {
          // Ensure window is large enough for DnD tests even when not headed.
          // Move off-screen so it doesn't steal focus or cover user's work.
          // Drag tests use adjacent-only drags to avoid coordinate issues.
          win.setSize(1920, 1080);
          win.setPosition(-2000, -2000);
        }
      }, isHeaded);

      // Both readiness waits share one deadline so their sum stays bounded.
      const shellReadyDeadlineAt = Math.min(Date.now() + shellReadyTimeoutMs, launchPhaseDeadlineAt);
      // Wait for the full page to load (scripts, styles, etc.)
      await pendingPage.waitForLoadState('load', {
        timeout: boundedTimeoutMs(shellReadyTimeoutMs, shellReadyDeadlineAt),
      });
      // Wait for React to actually render the app shell
      await pendingPage.waitForSelector('text=Kangentic', {
        timeout: boundedTimeoutMs(shellReadyTimeoutMs, shellReadyDeadlineAt),
      });

      // Publish only a fully ready attempt, so a failed attempt can never leave
      // its page behind for the caller.
      app = pendingApp;
      page = pendingPage;
      break;
    } catch (error) {
      lastLaunchError = error as Error;
      // If launch() resolved and a later step failed, that process is still
      // running. Release it now rather than at worker teardown. Skip the
      // graceful close: an app that never became ready is the case whose
      // close() hangs.
      if (pendingApp) await killAppProcess(pendingApp);

      const elapsedMs = Date.now() - launchStartedAt;
      const retryDelayMs = baseRetryDelayMs * attempt;
      const budgetLeft = launchPhaseBudgetMs - elapsedMs - retryDelayMs >= minimumAttemptBudgetMs;
      if (attempt < maxLaunchAttempts && budgetLeft) {
        console.error(`electron launch attempt ${attempt} failed after ${elapsedMs}ms, retrying in ${retryDelayMs}ms: ${lastLaunchError.message}`);
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      if (!budgetLeft) {
        console.error(`electron launch attempt ${attempt} failed after ${elapsedMs}ms, out of launch-phase budget: ${lastLaunchError.message}`);
      }
      break;
    }
  }

  if (!app || !page) {
    throw new Error(`electron did not reach a rendered app shell after ${attemptsMade} of ${maxLaunchAttempts} attempts (launch, first window, load, shell): ${lastLaunchError?.message}`);
  }

  return { app, page };
}

const PROCESS_DEATH_TAG = '[E2E process-gone]';

/**
 * Print why a renderer or child process died, into the test output.
 *
 * Playwright reports a dead renderer only as "Target crashed". The app records
 * the reason and exit code in a crash file, but that lives in the test's data
 * or project directory, which the spec deletes and CI does not upload. So main
 * logs each death under a tag, with the free system memory at that moment,
 * and this prints the tagged lines: `oom` with little memory free points at a
 * crowded runner, `crashed` with plenty free points at Electron itself.
 *
 * Best-effort: a failure to install the listeners must not fail the launch.
 */
async function watchProcessDeaths(app: ElectronApplication, page: Page): Promise<void> {
  app.on('console', (message) => {
    // Not startsWith: main prefixes every console line with a timestamp.
    const text = message.text();
    if (text.includes(PROCESS_DEATH_TAG)) console.error(text);
  });
  page.on('crash', () => console.error(`${PROCESS_DEATH_TAG} Playwright saw the page crash`));
  try {
    await app.evaluate(({ app: electronApp, webContents }, tag) => {
      // On Linux (CI's runner) `free` is MemFree, which excludes page cache and reads near
      // zero on a healthy machine; `available` (MemAvailable, Linux only) is the pressure
      // figure. JSON.stringify drops it where it is undefined.
      const memoryKb = (): { freeMemoryKb: number; availableMemoryKb?: number } => {
        const info = process.getSystemMemoryInfo();
        return { freeMemoryKb: info.free, availableMemoryKb: info.available };
      };
      const watch = (contents: Electron.WebContents): void => {
        contents.on('render-process-gone', (_event, details) => {
          console.error(`${tag} renderer ${JSON.stringify({ ...details, url: contents.getURL(), ...memoryKb() })}`);
        });
      };
      for (const contents of webContents.getAllWebContents()) watch(contents);
      electronApp.on('web-contents-created', (_event, contents) => watch(contents));
      electronApp.on('child-process-gone', (_event, details) => {
        console.error(`${tag} child ${JSON.stringify({ ...details, ...memoryKb() })}`);
      });
    }, PROCESS_DEATH_TAG);
  } catch (error) {
    console.warn(`${PROCESS_DEATH_TAG} could not install the death listeners:`, error);
  }
}

/**
 * Resilient app teardown for E2E afterAll hooks.
 *
 * Wraps `app.close()` in a 25-second race. If Electron's graceful shutdown
 * stalls (e.g. a hung PTY child blocks before-quit under CI load, or a worker
 * process crash leaves the app without its IPC pipe), this helper force-kills
 * the Electron process tree instead of letting the afterAll hook time out and
 * fail the entire worker (the CI failure mode this was written to fix).
 *
 * The 25s budget is chosen to be well within the project-level 45s test
 * timeout: a graceful shutdown rarely exceeds 5-8s, so 25s gives Electron
 * ample time for a clean exit while still leaving 20s margin for the timeout
 * budget and any subsequent afterAll cleanup (temp-dir removal, etc.).
 *
 * Normal path cost: zero. `Promise.race` resolves as soon as `app.close()`
 * settles, which is before the timeout promise even schedules its callback in
 * the normal case. The timeout promise is created unconditionally but never
 * resolves on the fast path.
 *
 * Force-kill is cross-platform:
 *   - Windows: `taskkill /PID <pid> /T /F` (walks the child tree, matches
 *     the existing janitor / zombie-reaper pattern in electron-janitor.ts and
 *     src/main/git/zombie-reaper.ts).
 *   - POSIX (Linux/macOS): `process.kill(pid, 'SIGKILL')`. Chromium GPU and
 *     network-utility children receive SIGTERM from the kernel when the main
 *     dies (they are not tree-killed explicitly on POSIX, but those children
 *     self-exit when their parent is gone). This is the same behavior as the
 *     global teardown janitor on Linux CI.
 *
 * This is a TEST-SIDE fix only. It does not touch any product shutdown code
 * in src/main/ (the synchronous before-quit path is intentionally synchronous
 * per .claude/rules/synchronous-shutdown.md).
 */
export async function closeApp(app: ElectronApplication | undefined): Promise<void> {
  if (!app) return;

  // 25s is the force-kill deadline. Well under the 45s electron project timeout.
  const CLOSE_TIMEOUT_MS = 25_000;

  let didTimeout = false;

  const timeoutPromise = new Promise<void>((resolve) => {
    setTimeout(() => {
      didTimeout = true;
      resolve();
    }, CLOSE_TIMEOUT_MS);
  });

  await Promise.race([app.close(), timeoutPromise]);

  if (!didTimeout) {
    // Normal path: app.close() resolved before the timeout.
    return;
  }

  // Force-kill path: app.close() hung. Get the PID from the Electron process
  // handle and kill it cross-platform.
  console.warn(
    '[E2E closeApp] app.close() did not resolve within ' +
      `${CLOSE_TIMEOUT_MS}ms - force-killing Electron process`,
  );

  await killAppProcess(app);
}

/**
 * Kill the Electron process behind `app` immediately, skipping the graceful
 * `app.close()` race.
 *
 * closeApp() waits CLOSE_TIMEOUT_MS before reaching for this, which is right at
 * teardown but far too slow inside launchApp's retry loop: an app that never
 * produced a window is exactly the app whose close() hangs, so waiting the full
 * race there would spend the hook's whole timeout budget on a process we have
 * already given up on.
 */
async function killAppProcess(app: ElectronApplication): Promise<void> {
  // `process()` THROWS rather than returning undefined once Playwright has torn
  // down its handle, which is exactly what happens when the app died on its own
  // while `app.close()` was still hanging - the case this force-kill path exists
  // for. Uncaught, that turns a teardown into a failed test: it surfaces as
  // "Cannot read properties of undefined (reading '_object')" attributed to
  // whichever test ran last, which is a flake, not a product regression.
  // Treat it as the same "nothing left to kill" state the !pid branch handles.
  let pid: number | undefined;
  try {
    pid = app.process()?.pid;
  } catch (error) {
    console.warn('[E2E closeApp] Electron process handle already gone - nothing to kill:', error);
    return;
  }

  if (!pid) {
    console.warn('[E2E closeApp] Could not obtain Electron PID - nothing to kill');
    return;
  }

  if (process.platform === 'win32') {
    // taskkill /T walks the child tree, /F is force-kill. Mirrors the pattern
    // in electron-janitor.ts and src/main/git/zombie-reaper.ts.
    await new Promise<void>((resolve) => {
      const taskkillProcess = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      taskkillProcess.on('close', () => resolve());
      taskkillProcess.on('error', (error) => {
        console.warn(`[E2E closeApp] taskkill failed for pid=${pid}:`, error);
        resolve();
      });
      // Taskkill is near-instantaneous; cap it at 3s to avoid a second hang.
      setTimeout(resolve, 3000);
    });
  } else {
    // POSIX: SIGKILL the main process. GPU/network-utility children
    // self-exit when the main dies (no explicit tree-kill needed).
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      // Process may have already exited between the race and here.
      console.warn(`[E2E closeApp] SIGKILL failed for pid=${pid}:`, error);
    }
  }
}

/**
 * Whether a pid names a live process. Signal 0 is the standard probe on POSIX and
 * Node supports it on Windows (libuv checks STILL_ACTIVE). EPERM means the process
 * exists but belongs to someone else, which is still alive.
 *
 * On Linux a process that has exited but whose parent has not reaped it still
 * answers signal 0. A process re-parented to an init that never reaps (a
 * container's PID 1 can be such a process) would read as alive forever, so a
 * zombie counts as dead.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    const stat = readLinuxProcessStat(pid);
    // Gone between the signal and the read, or exited and awaiting its reaper.
    if (!stat || stat.state === 'Z' || stat.state === 'X') return false;
  }
  return true;
}

/**
 * State, parent pid and start time from /proc/<pid>/stat (fields 3, 4 and 22),
 * or null when unreadable. The start time, in clock ticks since boot, tells a
 * process apart from a later one that reused its pid.
 */
export function readLinuxProcessStat(pid: number): { state: string; parentPid: number; startTicks: string } | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    // The command name is parenthesised and may itself contain spaces or parens,
    // so split after the LAST closing paren. Field 3 is then index 0.
    const afterCommand = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: afterCommand[0], parentPid: parseInt(afterCommand[1], 10), startTicks: afterCommand[19] };
  } catch {
    return null;
  }
}

/**
 * closeApp, then wait until the Electron main process is actually gone.
 *
 * For a spec that closes an app and then relaunches against the SAME data dir,
 * or opens that dir's project database directly. It replaces the fixed 1 to 2 s
 * sleep those specs used to leave after closeApp, which stood in for exactly
 * this: the old process, and with it every handle it held on config.json and
 * the SQLite files, being gone before the next phase starts. A sleep guessed
 * that duration; the pid says it.
 *
 * The pid is read BEFORE the close, because `app.process()` throws once
 * Playwright has torn its handle down.
 */
export async function closeAppAndWaitForExit(
  app: ElectronApplication | undefined,
  timeoutMs = 10_000,
): Promise<void> {
  if (!app) return;
  let pid: number | undefined;
  try {
    pid = app.process()?.pid;
  } catch {
    pid = undefined;
  }
  await closeApp(app);
  if (!pid) return;
  const closedPid = pid;
  await expect
    .poll(() => isProcessAlive(closedPid), {
      timeout: timeoutMs,
      intervals: [100, 250, 500],
      message: `Electron main process ${closedPid} was still alive after closeApp`,
    })
    .toBe(false);
}

// Wait for the board to load (swimlanes visible)
export async function waitForBoard(page: Page): Promise<void> {
  await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('[data-swimlane-name="Planning"]').waitFor({ state: 'visible', timeout: 5000 });
}

// Create a project via IPC (native dialog can't be automated in E2E)
export async function createProject(page: Page, _name: string, projectPath: string): Promise<void> {
  // Call openByPath directly - creates the project if needed and opens it
  await page.evaluate((p: string) => window.electronAPI.projects.openByPath(p), projectPath);
  // Reload so the renderer picks up the new current project
  await page.reload();
  await dismissOnboardingChecklist(page);
  await waitForBoard(page);
}

/**
 * Dismiss the onboarding checklist the first project on a fresh dataDir auto-opens.
 *
 * Required at this tier, not merely tidy: E2E creates its projects through the app at
 * runtime, so their ids cannot be pre-seeded into `onboardedProjectIds` when the config
 * file is written. The list starts empty, and the checklist is a focus-trapping modal whose
 * backdrop swallows pointer events over the board. Skipping it persists, so it cannot come
 * back mid-test.
 *
 * Onboarding is install-scoped (`AppLayout` gates the auto-open on the list being EMPTY, not
 * on per-project membership), so only the first project in a worker's shared dataDir raises
 * it. Every later call here is a not-coming path that pays the wait below for nothing. The UI
 * tier avoids that by asking the config store first (`tests/ui/helpers.ts`); porting that here
 * needs care, because `__zustandStores` is not reliably present in the E2E context - see the
 * defensive skip in `session-rapid-moves.spec.ts`.
 */
export async function dismissOnboardingChecklist(page: Page): Promise<void> {
  const checklist = page.locator('[data-testid="onboarding-checklist"]');
  // Deliberately short. The checklist opens from an effect that runs as soon as the
  // project and config have hydrated, so if it is coming it is here well inside a second.
  // The wait is also the NOT-coming path (a project already marked onboarded, which the
  // shared Electron instance produces on a repeat open), and a 5s timeout there would be
  // paid silently on every such test across all E2E shards.
  await checklist.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
  if (await checklist.isVisible().catch(() => false)) {
    await page.locator('[data-testid="onboarding-skip"]').click();
    await checklist.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  }
}

// Create a task via the UI in the To Do column (the only column with an "Add task" button).
export async function createTask(
  page: Page,
  title: string,
  description: string = '',
): Promise<void> {
  const column = page.locator('[data-swimlane-name="To Do"]');
  const addButton = column.locator('text=Add task');
  await addButton.click();

  const titleInput = page.locator('input[placeholder="Task title"]');
  await titleInput.fill(title);

  if (description) {
    const descInput = page.locator('[data-testid="task-description"]');
    await descInput.fill(description);
  }

  const createButton = page.getByRole('button', { name: 'Create', exact: true });
  await createButton.click();
  // Wait for the dialog to fully unmount before returning. BaseDialog plays
  // a 100ms exit animation, then onAnimationEnd unmounts. Under full-suite
  // load this can exceed the old 300ms fixed sleep, leaving the backdrop
  // intercepting the next "Add task" click in back-to-back createTask calls.
  // Scope the wait to NewTaskDialog's "New Task" header so it does not
  // accidentally match other dialogs that share the title-input placeholder.
  await page.getByRole('heading', { name: 'New Task', exact: true }).waitFor({ state: 'detached', timeout: 3000 });
}

/**
 * Resolve the platform-appropriate mock CLI fixture path for an agent.
 * Used by E2E specs that need to point an agent's cliPath at a mock binary
 * (e.g. mock-claude, mock-codex, mock-gemini).
 */
/**
 * Remove the grok session store for a test cwd. mock-grok.js writes real
 * session files under `$GROK_HOME/sessions/<encodeURIComponent(cwd)>/`
 * (defaulting to `~/.grok`, the same resolution the real CLI uses), keyed
 * by the test's temp project dir, so wiping that one encoded directory
 * never touches user sessions. Honors GROK_HOME so a test that redirects
 * the store cleans up the same root the mock wrote to.
 */
export function cleanupGrokSessionsForCwd(cwd: string): void {
  const grokHomeOverride = process.env.GROK_HOME;
  const grokHome = grokHomeOverride && grokHomeOverride.trim().length > 0
    ? grokHomeOverride
    : path.join(os.homedir(), '.grok');
  const target = path.join(grokHome, 'sessions', encodeURIComponent(path.resolve(cwd)));
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function mockAgentPath(agent: AgentName): string {
  const fixturesDir = path.join(__dirname, '..', 'fixtures');
  if (process.platform === 'win32') {
    return path.join(fixturesDir, `mock-${agent}.cmd`);
  }
  const jsPath = path.join(fixturesDir, `mock-${agent}.js`);
  fs.chmodSync(jsPath, 0o755);
  return jsPath;
}

/**
 * Set the current project's default agent via IPC, then reload so the
 * renderer picks up the change.
 */
export async function setProjectDefaultAgent(page: Page, agent: AgentName): Promise<void> {
  await page.evaluate(async (agentName) => {
    const current = await window.electronAPI.projects.getCurrent();
    if (current?.id) {
      await window.electronAPI.projects.setDefaultAgent(current.id, agentName);
    }
  }, agent);
  await page.reload();
  await waitForBoard(page);
}

/**
 * Poll all live session scrollback for a marker substring. Returns the
 * combined scrollback text once the marker appears, or throws on timeout.
 */
export async function waitForScrollback(page: Page, marker: string, timeoutMs = 15000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const scrollback = await page.evaluate(async () => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      const texts: string[] = [];
      for (const session of sessions) {
        texts.push(await window.electronAPI.sessions.getScrollback(session.id));
      }
      return texts.join('\n---SESSION_BOUNDARY---\n');
    });
    if (scrollback.includes(marker)) return scrollback;
    await page.waitForTimeout(500);
  }
  throw new Error(`Timed out waiting for scrollback containing: ${marker}`);
}

/** Result of {@link waitForTaskScrollback}: the session that produced the
 *  marker, and the scrollback text that satisfied it. */
export interface TaskScrollbackResult {
  sessionId: string;
  scrollback: string;
}

/**
 * Poll ONE task's own session for scrollback containing marker, rather than
 * joining every live session the way {@link waitForScrollback} does.
 *
 * Scoping to the specific task's session is required whenever a spec's
 * Electron app (and therefore its set of live PTY sessions) is shared across
 * multiple tests or attempts in one file. Without it, a CI retry that reuses
 * the same worker - and therefore the same still-alive app - can be
 * satisfied by a DIFFERENT session's marker: a sibling test's session, or
 * (worse) the failed attempt's OWN leftover session, which has simply had
 * more wall-clock time to warm up in the background while later tests in the
 * file ran. That leftover-session risk is compounded whenever the caller
 * reuses the same task title across attempts, since `tasks.list()` can then
 * resolve a lookup back onto the stale task instead of the freshly created
 * one - callers should give each attempt a title that is unique per retry
 * (e.g. include `test.info().retry`) so this never happens.
 *
 * Returns both the session id (so a follow-up assertion, e.g. an
 * activity-state poll, can stay scoped to the same session) and the
 * scrollback text that satisfied the marker.
 */
export async function waitForTaskScrollback(
  page: Page,
  taskId: string,
  marker: string,
  timeoutMs = 15000,
): Promise<TaskScrollbackResult> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await page.evaluate(async (id) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      const session = sessions.find((candidate) => candidate.taskId === id);
      if (!session) return null;
      const scrollback = await window.electronAPI.sessions.getScrollback(session.id);
      return { sessionId: session.id, scrollback };
    }, taskId);
    if (result && result.scrollback.includes(marker)) return result;
    await page.waitForTimeout(500);
  }
  throw new Error(`Timed out waiting for task ${taskId}'s session scrollback containing: ${marker}`);
}

/**
 * Tell the app a task's mock agent has started, as Claude's SessionStart hook does.
 *
 * The mock CLIs print markers and draw nothing a real Claude's launch would, and they run no
 * hooks, so the app never learns their agent started. A message sent to such a session is held
 * until it does (`SessionManager.agentStartPending`), as it is for a real Claude that is still
 * booting, and a Browser pane Send is refused with "still starting". A spec that sends to a mock
 * agent calls this first, so the send meets a started agent.
 *
 * Writes the line the event bridge writes for the hook into the session's `events.jsonl`, which
 * lives under the project folder given, and returns once the app has read it.
 */
export async function markAgentStarted(page: Page, projectDir: string, taskId: string): Promise<string> {
  const sessionId = await page.evaluate(async (id) => {
    const sessions: Session[] = await window.electronAPI.sessions.list();
    return sessions.find((candidate) => candidate.taskId === id)?.id ?? null;
  }, taskId);
  if (!sessionId) throw new Error(`Task ${taskId} has no session to mark started`);
  const sessionDir = path.join(projectDir, '.kangentic', 'sessions', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.appendFileSync(
    path.join(sessionDir, 'events.jsonl'),
    JSON.stringify({ ts: Date.now(), type: 'session_start' }) + '\n',
  );
  await expect.poll(
    () => page.evaluate(async (id) => {
      const events = await window.electronAPI.sessions.getEvents(id);
      return events.some((event) => event.type === 'session_start');
    }, sessionId),
    { timeout: 10000, intervals: [100, 250, 500], message: 'the app never read the session_start line' },
  ).toBe(true);
  return sessionId;
}

/**
 * Poll for a session belonging to `taskId` to reach status='running' via IPC,
 * without touching scrollback content. Returns its sessionId.
 *
 * Prefer this over {@link waitForTaskScrollback} when a test only needs proof
 * that the task's session actually spawned (e.g. to grab its sessionId for a
 * follow-up activity-state assertion) and does not need to observe any
 * particular scrollback content.
 *
 * `PtyBufferManager` (`src/main/pty/buffer/pty-buffer-manager.ts`) detects a
 * fresh session's TUI takeover - the first NORMAL-buffer full-screen clear
 * (`\x1b[2J`) after any printable output - and, the moment that clear streams
 * through `onData()`, stamps `tuiStartIndex` at that byte offset so
 * `getScrollback()` strips everything before it. This is EAGER (fires on
 * write, inside `onData`), not a lazily-cached read-time scan: once that
 * clear has been written into the buffer, every `getScrollback()` call from
 * then on - no matter when it happens - returns the stripped view. This is
 * intentional production behavior (it hides pre-TUI shell noise from the
 * replay), but it means an agent whose startup marker prints BEFORE its
 * TUI's first repaint (Codex and Cursor both print `MOCK_*_SESSION:<id>`
 * before their `MOCK_*_TUI_REDRAWS` mock's first `\x1b[2J`, on a fixed
 * ~500ms interval) only has a marker readable in scrollback during the
 * window between spawn and that first clear landing. A scrollback-marker
 * poll that happens to make its first successful read inside that window
 * passes immediately; one whose setup (or first poll tick) pushes past that
 * window - e.g. under CI load - finds the marker already and permanently
 * stripped, and spins for its full timeout even though the session spawned
 * successfully. That reads exactly like a spawn-timing race (intermittent,
 * worse under load, full-timeout failure with an instant pass on retry's
 * fresh session/buffer) but is actually racing a fixed mock redraw timer,
 * not spawn completion. Session existence via IPC is unaffected by that
 * stripping, so it is the durable signal here.
 */
export async function waitForTaskSession(
  page: Page,
  taskId: string,
  timeoutMs = 15000,
): Promise<{ sessionId: string }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const sessionId: string | null = await page.evaluate(async (id) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      const session = sessions.find((candidate) => candidate.taskId === id && candidate.status === 'running');
      return session?.id ?? null;
    }, taskId);
    if (sessionId) return { sessionId };
    await page.waitForTimeout(200);
  }
  throw new Error(`Timed out waiting for task ${taskId}'s session to reach status='running'`);
}

/**
 * Poll `sessions.list()` until `predicate` holds or `timeoutMs` passes. A
 * manual loop over page.evaluate, which awaits its async body: an async
 * predicate handed to page.waitForFunction returns a Promise, which is truthy,
 * so it resolved on the first tick and these helpers never waited at all.
 */
async function pollSessions(
  page: Page,
  predicate: 'some-running' | 'none-running',
  timeoutMs: number,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const anyRunning = await page.evaluate(async () => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      return sessions.some((session) => session.status === 'running');
    });
    if (predicate === 'some-running' ? anyRunning : !anyRunning) return;
    await page.waitForTimeout(200);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${predicate === 'some-running' ? 'a running session' : 'no running session'}`);
}

/** Wait until at least one session reports status='running' via IPC. */
export async function waitForRunningSession(page: Page, timeoutMs = 15000): Promise<void> {
  await pollSessions(page, 'some-running', timeoutMs);
}

/** Wait until no session reports status='running' (suspend/exit completion). */
export async function waitForNoRunningSession(page: Page, timeoutMs = 15000): Promise<void> {
  await pollSessions(page, 'none-running', timeoutMs);
}

/**
 * Wait until this task's session is no longer running (suspended/exited).
 * Scoped to one task so a shared-Electron suite is not coupled to other
 * tasks' still-alive mocks (e.g. a previous case's resumed keep-alive PTY).
 * Treats "no session for the task" as not-running.
 */
export async function waitForTaskSessionNotRunning(page: Page, taskId: string, timeoutMs = 15000): Promise<void> {
  // Manual poll via page.evaluate (which reliably awaits its async body),
  // mirroring waitForScrollback. page.waitForFunction with an async predicate
  // can treat the returned Promise as truthy and resolve on the first tick.
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // Any of the task's rows, not the first: an exited row listed ahead of a
    // resumed one read as "not running" while the new session still ran.
    const running = await page.evaluate(async (taskId) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      return sessions.some((candidate) => candidate.taskId === taskId && candidate.status === 'running');
    }, taskId);
    if (!running) return;
    await page.waitForTimeout(200);
  }
  throw new Error(`Timed out waiting for task ${taskId} session to stop running`);
}

/**
 * Poll until this task's session reports the expected captured agent session
 * ID. This is the conditional wait that replaces fixed post-plant sleeps: it
 * asserts the capture pipeline actually round-tripped the ID onto the live
 * session before the test suspends and resumes.
 *
 * Implemented as a manual poll via page.evaluate (which reliably awaits its
 * async body). page.waitForFunction with an async predicate can treat the
 * returned Promise as a truthy value and resolve on the first tick without
 * ever observing a false condition - which silently no-ops this wait.
 */
export async function waitForAgentSessionId(
  page: Page,
  taskId: string,
  expectedId: string,
  timeoutMs = 15000,
): Promise<void> {
  const start = Date.now();
  let lastSeen: string | null = null;
  while (Date.now() - start < timeoutMs) {
    lastSeen = await page.evaluate(async (taskId) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      return sessions.find((candidate) => candidate.taskId === taskId)?.agentSessionId ?? null;
    }, taskId);
    if (lastSeen === expectedId) return;
    await page.waitForTimeout(200);
  }
  throw new Error(
    `Timed out waiting for agentSessionId=${expectedId} on task ${taskId} (last seen: ${lastSeen})`,
  );
}

/** Look up the task ID for a given title via IPC. */
export async function getTaskIdByTitle(page: Page, title: string): Promise<string> {
  const taskId = await page.evaluate(async (taskTitle) => {
    const tasks: Task[] = await window.electronAPI.tasks.list();
    return tasks.find((task) => task.title === taskTitle)?.id ?? null;
  }, title);
  if (!taskId) throw new Error(`No task found with title: ${title}`);
  return taskId;
}

/** Look up swimlane IDs by name and role. */
export async function getSwimlaneIds(page: Page): Promise<{ planning: string; done: string }> {
  const swimlaneIds = await page.evaluate(async () => {
    const swimlanes: Swimlane[] = await window.electronAPI.swimlanes.list();
    const planning = swimlanes.find((swimlane) => swimlane.name === 'Planning');
    const done = swimlanes.find((swimlane) => swimlane.role === 'done');
    return { planning: planning?.id ?? null, done: done?.id ?? null };
  });
  if (!swimlaneIds.planning || !swimlaneIds.done) {
    throw new Error('Could not find Planning and/or Done swimlanes');
  }
  return { planning: swimlaneIds.planning, done: swimlaneIds.done };
}

/** Move a task to a target swimlane via IPC (no UI drag). */
export async function moveTaskIpc(page: Page, taskId: string, targetSwimlaneId: string): Promise<void> {
  await page.evaluate(async ({ taskId: id, targetSwimlaneId: swimlaneId }) => {
    await window.electronAPI.tasks.move({
      taskId: id,
      targetSwimlaneId: swimlaneId,
      targetPosition: 0,
    });
  }, { taskId, targetSwimlaneId });
}

/** One SESSION_PTY_RESIZED echo recorded by armPtyEchoRecorder. */
export interface PtyEchoEntry {
  cols: number;
  rows: number;
  origin: string;
}

/**
 * Subscribe an append-only recorder to the SESSION_PTY_RESIZED broadcast for
 * one session, via the real preload bridge (production-safe: the bridge is not
 * tree-shaken, unlike the devtools globals). Re-arming replaces any previous
 * recorder. Read with readPtyEchoes / settledPtyEchoes.
 */
export async function armPtyEchoRecorder(page: Page, sessionId: string): Promise<void> {
  await page.evaluate((echoSessionIdFilter) => {
    const globalScope = window as unknown as {
      __ptyEchoes?: Array<{ cols: number; rows: number; origin: string }>;
      __ptyEchoUnsubscribe?: () => void;
    };
    globalScope.__ptyEchoes = [];
    globalScope.__ptyEchoUnsubscribe?.();
    globalScope.__ptyEchoUnsubscribe = window.electronAPI.sessions.onPtyResized(
      (echoSessionId, cols, rows, origin) => {
        if (echoSessionId !== echoSessionIdFilter) return;
        globalScope.__ptyEchoes!.push({ cols, rows, origin });
      },
    );
  }, sessionId);
}

/** Every echo the recorder has seen so far, in arrival order. */
export async function readPtyEchoes(page: Page): Promise<PtyEchoEntry[]> {
  return page.evaluate(() => {
    const echoes = (window as unknown as { __ptyEchoes?: Array<{ cols: number; rows: number; origin: string }> })
      .__ptyEchoes ?? [];
    return echoes.slice();
  });
}

/** Poll until the echo log stops growing (two consecutive 500ms reads agree)
 *  and is non-empty, then return it. */
export async function settledPtyEchoes(page: Page, timeoutMs: number, message?: string): Promise<PtyEchoEntry[]> {
  let lastLength = -1;
  await expect
    .poll(async () => {
      const echoes = await readPtyEchoes(page);
      if (echoes.length === 0) return 'empty';
      if (echoes.length === lastLength) return 'stable';
      lastLength = echoes.length;
      return 'changing';
    }, {
      message:
        message
        ?? 'The PTY-dims echo log never settled non-empty - either no real grid change '
        + 'occurred here, or the SESSION_PTY_RESIZED broadcast is broken.',
      timeout: timeoutMs,
      intervals: [500],
    })
    .toBe('stable');
  return readPtyEchoes(page);
}

/** Every width the TUI fixture has drawn a frame at (its RULER-<cols>- marker),
 *  in scrollback order. */
export function rulerWidths(scrollback: string): number[] {
  return Array.from(scrollback.matchAll(/RULER-(\d+)-/g)).map((match) => parseInt(match[1], 10));
}
