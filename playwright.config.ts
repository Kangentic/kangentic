import { defineConfig } from '@playwright/test';
import { execFileSync } from 'node:child_process';

function isPortFree(port: number): boolean {
  try {
    // Connect as a client to catch listeners on both IPv4 and IPv6.
    // Uses execFileSync (no shell) to avoid Windows quote-escaping issues.
    execFileSync('node', [
      '-e',
      `var s=require("net").createConnection({port:${port},host:"localhost"},function(){s.end();process.exit(1)});s.on("error",function(){process.exit(0)})`,
    ], { timeout: 2000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function findFreePort(start: number): number {
  for (let port = start; port < start + 100; port++) {
    if (isPortFree(port)) return port;
  }
  throw new Error(`No free port found in range ${start}-${start + 99}`);
}

const isWorktree = __dirname.replace(/\\/g, '/').includes('.kangentic/worktrees/');
const explicitPort = parseInt(process.env.VITE_PORT || '', 10);
const inheritedPort = parseInt(process.env.PLAYWRIGHT_VITE_PORT || '', 10);
const vitePort = explicitPort || inheritedPort || findFreePort(isWorktree ? 5174 : 5173);
const reuseServer = !!explicitPort;

process.env.PLAYWRIGHT_VITE_PORT = String(vitePort);

// The UI tier loads the app one of two ways, and PLAYWRIGHT_VITE_PORT is where, either way.
// By default that port is the Vite dev server: no build step, and an edit shows on the next run.
// With KANGENTIC_UI_BUNDLE=1 it is a static server over the bundle scripts/build-ui-bundle.mjs
// wrote, which is how CI runs the tier: the dev server answers one request per source module, 759
// of them into a context with no cache, and that boot was most of what a UI test cost.
//
// A few specs need the dev server itself (they drive its HMR client, or stall a module by its
// source path). They read PLAYWRIGHT_VITE_DEV_PORT through tests/ui/dev-server.ts. In bundle mode
// that is a second server on its own port, and otherwise it is the same one.
const uiBundle = process.env.KANGENTIC_UI_BUNDLE === '1';
const inheritedDevServerPort = parseInt(process.env.PLAYWRIGHT_VITE_DEV_PORT || '', 10);
const devServerPort = uiBundle ? inheritedDevServerPort || findFreePort(vitePort + 1) : vitePort;

process.env.PLAYWRIGHT_VITE_DEV_PORT = String(devServerPort);

export default defineConfig({
  timeout: 60000,
  retries: 0,
  // Top-level cap on parallelism: a per-project `workers` can go BELOW this but
  // never above it (Playwright caps per-project to the global). 8 on CI so the
  // ui and electron shards can each run 8 workers; 4 locally. The electron
  // project also sets 8 (CI Linux) / 1 (Windows/local) below.
  workers: process.env.CI ? 8 : 4,
  // Sweep leaked app-under-test Electron instances before and after every run.
  // These hooks run once per invocation for every project filter, including
  // CI's `--project=ui` run on Linux, where the sweep finds nothing and is a
  // fast no-op that never throws. See tests/e2e/electron-janitor.ts.
  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  use: {
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'ui',
      testDir: './tests/ui',
      testMatch: '**/*.spec.ts',
      timeout: 15_000,
      // 3 workers (caps below the global 8): UI shards are headless Chromium
      // pages that gain ~nothing from more parallelism on a 4-vCPU runner (8 vs
      // 4 was ~93s vs ~96s), so worker count is a pure stability-vs-margin knob.
      // Above the runner's per-page headroom the event loop starves under
      // contention and timing-sensitive specs (Escape-to-close-dropdown in
      // new-task-dialog, the Changes-panel branch header) drop input and fail
      // even past the CI retry. 8 failed deterministically; 4 held until the
      // always-mounted app surface grew enough to tip it under load; 3 restores
      // the per-page headroom at a negligible wall-clock cost (the shards run
      // in parallel). The electron project keeps 8 - its per-file launch overlap
      // is the real win there.
      //
      // Measured again on 2026-11-17 with CI on the static bundle, three runs at
      // 4 workers against two at 3 on the same shard plan. The eleven test steps
      // summed to 2,300, 2,309 and 2,639s at 4 and to 2,461 and 2,701s at 3: 6%
      // on the means, inside the spread between two runs of one count. One of
      // the three runs at 4 had a flaky test, a layout read one frame early
      // (edit-automation-guards.spec.ts, since fixed), and none of five runs at
      // 3 did. A flake is a red shard under --fail-on-flaky-tests, so 3 stays.
      workers: 3,
      // CI-only single retry. It does not let a flake pass: ci.yml runs this
      // project with --fail-on-flaky-tests, so a test that passes only on its
      // retry still fails the shard. The retry is what tells a flake from a
      // steady failure in the log, and `trace: 'on-first-retry'` records the
      // trace to de-flake it from. Mirrors the `electron` project. Local runs
      // keep retries: 0.
      retries: process.env.CI ? 1 : 0,
      use: {
        browserName: 'chromium',
        headless: true,
      },
    },
    {
      name: 'electron',
      testDir: './tests/e2e',
      testMatch: '**/*.spec.ts',
      // Windows cannot run concurrent electron.launch(), and a local run (any OS)
      // should not spawn a swarm of app windows - so workers=1 there. On CI's
      // headless Linux runners (xvfb) concurrent launches are safe, so use 8 to
      // parallelize the per-file app launch/teardown overhead within each shard
      // (capped by the top-level `workers: 8` above - both must allow it). A
      // shard that lands more files than that starts a serial 2nd wave (~25s/file
      // of app launch + teardown). Windows/local stay at 1 (no concurrent
      // electron.launch()). Per-file teardown is I/O-bound and overlaps cleanly;
      // per-pid temp-dir isolation keeps launches safe.
      workers: process.env.CI && process.platform !== 'win32' ? 8 : 1,
      // Slowest legitimate test is ~15s; 45s gives ~3x headroom while still
      // catching hangs faster than the global 60s default. The 45s budget
      // also covers `afterAll` Electron app close + PTY cleanup, which can
      // hit ~25-35s on Windows under suite load. Specs that legitimately
      // need longer (multi-phase restart scenarios) opt in via `test.slow()`.
      timeout: 45_000,
      // Retries are CI-only. Local /test runs do not pay 2x cost on the
      // occasional Windows Electron debug-pipe flake. On CI the retry tells a
      // flake from a steady failure and records its trace, and ci.yml's
      // --fail-on-flaky-tests fails the shard either way.
      retries: process.env.CI ? 1 : 0,
    },
    {
      // Marketing stills and videos, and the scene rig demo/posters.mjs drives on
      // every release. 60s because a scene's own budget is 30s on its own (a 20s ready
      // wait plus a 10s wait for its ready element, tests/captures/helpers/scene-page.ts)
      // and a cold CI runner pays a module load on top; the two video captures set
      // their own 300s. The CI retry mirrors the ui, electron, and demo projects, and
      // relies on CAPTURE_OUTPUT_ROOT to land a retried shot in the same directory
      // (tests/captures/helpers/output-dir.ts). It is scoped in practice by the
      // poster job's file filter, not by this project: nothing on CI runs the whole
      // project, and a job that did would also retry the two five-minute videos.
      // workers stays 1: the held gestures' poses (a drag, the hover held through the
      // board's link dwell) are pointer sequences played frame by frame in the page,
      // and a starved worker drops frames the drag sensors read.
      name: 'captures',
      testDir: './tests/captures',
      testMatch: '**/*.capture.ts',
      timeout: 60_000,
      workers: 1,
      retries: process.env.CI ? 1 : 0,
      use: {
        browserName: 'chromium',
        headless: true,
      },
    },
    {
      // Web demo smoke tier: boots the STATIC build in dist/demo (written by
      // `npm run build:demo`) through demo/static-server.mjs, which the spec
      // starts itself in beforeAll on an ephemeral port. It has NO entry in the
      // shared `webServer` below on purpose: that block starts for every project
      // filter, so a dist/demo server there would break the ui tier (and every
      // local `--project=ui` run) whenever the demo build is absent. The spec
      // surfaces a missing build as one named error instead. Every test owns its
      // page and each worker starts its own server, so nothing stops the tests
      // running side by side. fullyParallel is what makes one spec file more
      // than one group; without it the workers below would sit idle. 3 on CI for
      // the reason the ui project gives (the job's time is real-time playback, not
      // CPU, so it divides by workers), and the tests that play on a clock are
      // what would starve first: --fail-on-flaky-tests makes that a red, not a
      // quiet retry. 1 locally, where a run shares the machine with the app. The
      // CI retry mirrors the ui and electron projects.
      name: 'demo',
      testDir: './tests/demo',
      testMatch: '**/*.spec.ts',
      timeout: 30_000,
      fullyParallel: true,
      workers: process.env.CI ? 3 : 1,
      retries: process.env.CI ? 1 : 0,
      use: {
        browserName: 'chromium',
        headless: true,
        // The site frame's size, which every terminal recording was made for (demo/README.md,
        // geometry): a boot replayed into a wider or narrower terminal is not the same frame.
        viewport: { width: 1600, height: 1000 },
      },
    },
  ],
  webServer: [
    {
      // --strictPort: findFreePort only probes, so two worktrees running UI specs at once can
      // both pick the same port. Without it Vite quietly binds the next port up while
      // Playwright waits on the probed one, and the run tests the OTHER worktree's renderer.
      // Strict, the loser exits and the run fails loudly instead of passing on foreign code.
      // --bypass-lock: Vite 8.4's CLI refuses a second dev server with the same root, config
      // and mode. Two scoped UI runs in one checkout each start their own server on their own
      // port, so the second would exit naming the first's PID.
      command: `npx vite --port ${devServerPort} --strictPort --bypass-lock`,
      port: devServerPort,
      reuseExistingServer: reuseServer,
      timeout: 60000,
      // Playwright drops a webServer's stdout by default, and Vite writes every line that explains a
      // page reloading itself to stdout: "page reload", "new dependencies optimized" and "server
      // restarted". Two release runs read a log without them as proof that nothing reloaded (see
      // gotoVite in tests/ui/helpers.ts). Piped, they print as [WebServer] lines in every run.
      stdout: 'pipe' as const,
    },
    // Bundle mode only: the static server the specs load the app from. It exits at once, naming
    // `npm run build:ui-bundle`, when the bundle is not there. Never reused: a server left over
    // from another run would be serving another build.
    ...(uiBundle
      ? [{
          command: `node scripts/serve-ui-bundle.mjs --port ${vitePort}`,
          port: vitePort,
          reuseExistingServer: false,
          timeout: 60000,
          stdout: 'pipe' as const,
        }]
      : []),
  ],
  // On CI: `list` only, so each shard's job log prints a line per test as it runs.
  // The per-shard logs ARE the results - there is no merged-report job (see
  // .github/workflows/ci.yml). Locally: human-readable list + on-demand HTML.
  reporter: process.env.CI
    ? [['list']]
    : [
        ['list'],
        ['html', { outputFolder: 'tests/reports', open: 'never' }],
      ],
});
