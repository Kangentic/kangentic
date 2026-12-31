const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { copyExternalScripts } = require('./copy-external-scripts');
const { buildArtifactViewer } = require('./build-artifact-viewer');
const { assertNodeSupportsLingui, checkCatalogs, compileCatalogsForMain } = require('./i18n-catalogs');
const { createSourcemapUploadLedger, createEsbuildUploadGate } = require('./sentry-upload-gate');

const projectDir = path.resolve(__dirname, '..');

// Set BEFORE anything imports vite or the Sentry bundler plugins.
//
// Both Sentry plugins share createSentryBuildPluginManager, which computes
// `isDevMode = process.env.NODE_ENV === 'development'` ONCE, at plugin
// CONSTRUCTION time, and then silently skips the upload: it logs "Running in
// development mode. Will not upload sourcemaps." at debug level only, deletes
// the maps anyway in its finally block, and lets the build exit 0. Nothing in a
// normal build log records that it happened.
//
// Left to itself NODE_ENV is 'development' by the time the config factory runs,
// so this is not a hypothetical: measured against this worktree, a build with a
// valid token uploaded ZERO sourcemap bundles, and the same build with
// NODE_ENV=production uploaded them. The missing CI secret was only the first of
// two independent reasons no release has ever had readable renderer stacks;
// this was the second, and it would have outlived fixing the secret.
//
// Setting it is also just correct: this script only ever produces a production
// bundle. The dev server does not run through here, and the E2E devtools build
// keeps its own KANGENTIC_BUILD_DEV flag.
process.env.NODE_ENV = 'production';

// `KANGENTIC_BUILD_DEV=1` keeps the devtools / inspection bridge tree in the
// produced bundle. Off by default so `npm run build` still produces a
// production-shaped artifact; on for E2E runs that exercise the dev-only
// inspection bridge endpoints (devtools-inspection.spec.ts) since the bridge
// must be physically present in the binary the test launches.
const keepDevtools = process.env.KANGENTIC_BUILD_DEV === '1';

// Sentry sourcemap upload for the main + preload bundles, release-only: it
// activates only when an upload token is present (a CI/release secret) AND the
// build is authorized to upload (isSentryUploadAuthorized below: CI, or an
// explicit KANGENTIC_SENTRY_UPLOAD=1). The renderer half lives in
// vite.config.mts behind the same gate.
// KANGENTIC_SENTRY_TOKEN is the scoped name; SENTRY_AUTH_TOKEN stays accepted
// as the conventional CI fallback. Maps are generated as separate files
// (esbuild 'external' = no sourceMappingURL comment), uploaded with debug
// IDs, then deleted, so nothing ships.
/**
 * Pick the upload token from the environment.
 *
 * Trimmed truthiness, NOT `??`. GitHub Actions still injects an `env:` key whose
 * `${{ secrets.X }}` expression came back empty, so an unset secret arrives as
 * the empty string rather than as undefined. `??` only falls through on
 * null/undefined, so `KANGENTIC_SENTRY_TOKEN ?? SENTRY_AUTH_TOKEN` returned ''
 * and the documented CI fallback could never fire. Returns undefined when
 * neither is usable, so `Boolean()` below reads the same either way.
 *
 * Exported for test: both call sites read process.env at module scope, so the
 * pick cannot be exercised through the gate itself.
 */
function resolveSentryAuthToken(env) {
  for (const name of ['KANGENTIC_SENTRY_TOKEN', 'SENTRY_AUTH_TOKEN']) {
    const value = env[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/**
 * Whether this build may upload at all, separately from having a token.
 *
 * A token alone is not intent. The dogfooding machine carries
 * KANGENTIC_SENTRY_TOKEN as a USER environment variable (the /sentry skill reads
 * Sentry with it), so every local `npm run build` before an E2E run, a /test pass
 * or a packaged smoke uploaded sourcemaps and node-pty debug files for an
 * unreleased working tree, filed under the current release's name. Releases build
 * in CI (release.yml), where GitHub Actions sets CI=true, so the upload is
 * authorized there; a local build uploads only with an explicit
 * KANGENTIC_SENTRY_UPLOAD=1. The skip is announced either way (see
 * announceSentryUploadMode), so it can never be silent.
 *
 * Exported for test. Mirrored in vite.config.mts for the renderer half.
 */
function isSentryUploadAuthorized(env) {
  const ci = typeof env.CI === 'string' ? env.CI.trim().toLowerCase() : '';
  if (ci !== '' && ci !== 'false' && ci !== '0') return true;
  return typeof env.KANGENTIC_SENTRY_UPLOAD === 'string' && env.KANGENTIC_SENTRY_UPLOAD.trim() === '1';
}

/** The repository whose release workflow makes official builds. */
const OFFICIAL_REPOSITORY = 'Kangentic/kangentic';

/**
 * Whether this is a build our release workflow is making, which is the only kind
 * that sends usage events and error reports by default
 * (src/main/analytics/build-origin.ts, GitHub #1401).
 *
 * It takes a variable of its own, which only release.yml's build step sets. CI is
 * true in every fork and in package-smoke.yml, and KANGENTIC_SENTRY_UPLOAD is
 * something a local build may set, so neither says who made the build. The
 * repository check keeps a fork that runs our workflow file unofficial.
 *
 * Exported for test.
 */
function isOfficialBuild(env) {
  return env.KANGENTIC_OFFICIAL_BUILD === '1' && env.GITHUB_REPOSITORY === OFFICIAL_REPOSITORY;
}

/** Say which kind of build this is, on every build, and why when it is not official. */
function announceBuildOrigin(env = process.env) {
  if (isOfficialBuild(env)) {
    console.log('[build] Build origin: official (sends usage events and error reports by default)');
    return;
  }
  const reason = env.KANGENTIC_OFFICIAL_BUILD === '1'
    ? `KANGENTIC_OFFICIAL_BUILD=1, but GITHUB_REPOSITORY is not ${OFFICIAL_REPOSITORY}`
    : 'KANGENTIC_OFFICIAL_BUILD is not 1';
  console.log(`[build] Build origin: unofficial (${reason}; sends nothing by default)`);
}

const sentryAuthToken = resolveSentryAuthToken(process.env);
const uploadSourcemaps = Boolean(sentryAuthToken) && isSentryUploadAuthorized(process.env);
// One Sentry project receives both the sourcemaps and the native debug files.
const SENTRY_ORG = 'kangentic';
const SENTRY_PROJECT = 'desktop';
/**
 * Events report `Kangentic@<version>` (the @sentry/electron default, built from
 * productName and app version), so the artifacts must be filed under the same
 * name. Left unset, the bundler plugin falls back to GITHUB_SHA and the release
 * carries maps its own Releases page cannot show. Symbolication itself rides on
 * debug ids either way.
 *
 * Read lazily, matching resolveSentryReleaseName in vite.config.mts, so merely
 * requiring this module for one of its exported helpers does no file IO.
 */
function resolveSentryReleaseName() {
  const { version } = require('../package.json');
  // Fail rather than file the maps under `Kangentic@undefined`, which uploads
  // cleanly, reports success, and matches no event ever emitted. Mirrors the
  // same guard in vite.config.mts.
  if (typeof version !== 'string' || version === '') {
    throw new Error(
      '[build] Refusing to build: package.json has no usable "version", so the Sentry release '
      + 'name would be "Kangentic@undefined" and no event would ever match the uploaded symbols.',
    );
  }
  return `Kangentic@${version}`;
}

/**
 * Refuse to construct an upload plugin that we know will decline to upload.
 *
 * Asserts NODE_ENV IS 'production', deliberately, rather than that it is not
 * 'development'. The negative form would be dead code here: this module pins
 * NODE_ENV to 'production' at load, so nothing between that line and this call
 * can make the negative test fail. The positive form still fails if someone
 * deletes that assignment, or if a future entry point builds these plugins
 * without going through this script. That is the shape the original bug had -
 * not a wrong value, but nobody setting the right one.
 *
 * The plugins treat NODE_ENV === 'development' as "skip, quietly": debug-level
 * log, maps deleted anyway, exit 0. That is indistinguishable from success in a
 * release log, which is how two releases shipped unreadable. A token was
 * supplied, so an upload was intended; stop rather than produce a green build
 * with nothing uploaded. vite.config.mts carries the same guard for the
 * renderer half.
 */
function assertUploadCanActuallyRun() {
  if (process.env.NODE_ENV !== 'production') {
    throw new Error(
      '[build] Refusing to build: a Sentry upload token is set, but NODE_ENV is '
      + `${JSON.stringify(process.env.NODE_ENV)} rather than "production". The Sentry bundler `
      + 'plugins skip their upload unless it is set, logging only at debug level and deleting the '
      + 'sourcemaps anyway, so the release would ship with unreadable stacks and a green build '
      + 'log. scripts/build.js pins it at module load; something has removed or overwritten that.',
    );
  }
}

/**
 * Say which way the gate went, on every build. Printing nothing when the token
 * is absent is what let v0.38.0 and v0.37.0 ship with no symbols at all and no
 * trace of it in the release logs, so silence is the bug being fixed here.
 */
function announceSentryUploadMode() {
  if (uploadSourcemaps) {
    console.log(`[build] Sentry symbol upload: enabled (release ${resolveSentryReleaseName()})`);
  } else if (sentryAuthToken) {
    console.log('[build] Sentry symbol upload: skipped (a token is set, but this is a local build; '
      + 'uploads run in CI, or set KANGENTIC_SENTRY_UPLOAD=1)');
  } else {
    console.log('[build] Sentry symbol upload: skipped (no KANGENTIC_SENTRY_TOKEN or SENTRY_AUTH_TOKEN)');
  }
}

// The uploadSourcemaps guard gates the require below (the function itself runs
// eagerly at module load), so unit tests that require this module for
// assertVendorChunksLazy never load the Sentry toolchain when no token is set.
//
// Exported for test: the release name and errorHandler override are otherwise
// only checked indirectly through the plugin options object esbuild never
// exposes.
function resolveSentryEsbuildPlugins() {
  if (!uploadSourcemaps) return [];
  assertUploadCanActuallyRun();
  const { sentryEsbuildPlugin } = require('@sentry/esbuild-plugin');
  // Every bundle shares this one plugin array, and so this one ledger.
  const uploadLedger = createSourcemapUploadLedger();
  return [
    sentryEsbuildPlugin({
      org: SENTRY_ORG,
      project: SENTRY_PROJECT,
      authToken: sentryAuthToken,
      telemetry: false,
      release: { name: resolveSentryReleaseName() },
      // A token was supplied, so an upload was intended. Let the failure reach
      // the build instead of logging past it: the plugin's default handler
      // warns and continues, which ships an unreadable release while the
      // release job still reports success.
      errorHandler: (error) => { throw error; },
      // Every bundle is platform node, which the plugin reads as a server build,
      // so it would otherwise bake our dependency list into index.js.
      injectModuleVersions: false,
      sourcemaps: {
        filesToDeleteAfterUpload: ['.vite/build/*.map'],
        resolveSourceMap: uploadLedger.resolveSourceMap,
      },
    }),
    // After the Sentry plugin, so it reads the ledger once the upload is done.
    // An upload that matches nothing only warns, which errorHandler never sees.
    createEsbuildUploadGate(uploadLedger),
  ];
}

/**
 * Upload node-pty's shipped Windows PDBs to Sentry as debug files, under the
 * same token gate as the sourcemaps above. Kangentic ships node-pty's npm
 * prebuilds (conpty.node, conpty_console_list.node) unchanged, and
 * the tarball carries their PDBs next to them, so the debug ids in a native
 * crash's module list match these files exactly. Without the upload a crash
 * inside conpty.node arrives as raw addresses (DESKTOP-C had to be resolved
 * offline with dbghelp); with it, Sentry symbolicates to function and line.
 *
 * Windows leg only: the release matrix builds on three platforms and the
 * files are identical on each, so one upload is enough. The `require` sits
 * behind the gate for the same reason as resolveSentryEsbuildPlugins.
 *
 * A failed upload FAILS the build. It used to warn and continue, on the reasoning
 * that the files only make a FUTURE crash readable. That reasoning assumed the
 * warning would be read, and v0.38.0 proved otherwise: the upload never ran at
 * all and nothing in the release log said so. A token being present means an
 * upload was intended, so the only two acceptable outcomes are "uploaded" and
 * "the release stopped". The `sentry` SDK rejects with a `SentryError` on a
 * non-zero exit, which covers a refused token, a file the server failed to
 * process (in CI the command waits for processing), and a bad flag. One outcome
 * exits 0 anyway: a scan that finds no debug files resolves
 * `{ uploaded: false }` with only a warning. That is the same "green build, no
 * symbols" result, so anything but `uploaded: true` throws too.
 *
 * Debug files are keyed by build id, not by release, so this upload is
 * unaffected by the release name and takes no release argument.
 */
async function uploadNativeDebugFiles() {
  if (!uploadSourcemaps || process.platform !== 'win32') return;
  const prebuildsDir = path.join(projectDir, 'node_modules', 'node-pty', 'prebuilds');
  const debugFileDirs = ['win32-x64', 'win32-arm64']
    .map((arch) => path.join(prebuildsDir, arch))
    .filter((dir) => fs.existsSync(dir));
  if (debugFileDirs.length === 0) {
    // Not a skip. Reaching here means a token was supplied AND this is the win32
    // leg, so an upload was intended and there is nothing to upload - the same
    // "green build, no symbols" outcome as a failed upload, which is what
    // DESKTOP-C had to be symbolicated by hand around. Fail like the catch below.
    throw new Error(
      '[build] No node-pty Windows prebuilds found under '
      + `${prebuildsDir}, so there are no debug files to upload; refusing to ship a release `
      + 'whose native frames cannot symbolicate. Check that node-pty installed its win32 '
      + 'prebuilds (a partial or pruned npm ci drops them).',
    );
  }
  // The `sentry` package is Sentry's CLI (it replaced @sentry/cli, whose 4.x is
  // this same code under the old name). `token` wins over a stored `sentry`
  // login on the build machine. `org` and `project` are the SDK's documented
  // target options. The CLI keeps the --org and --project flags only as hidden
  // compatibility shims, so the target rides here instead. `limitToTarget: false`
  // keeps the SDK's agent-scoping guard out of a script that names one org and
  // project, so they act as plain defaults. The env opts this CLI run out of
  // usage telemetry, as the bundler plugins already are.
  const { createSentrySDK } = require('sentry');
  const sentrySdk = createSentrySDK({
    token: sentryAuthToken,
    org: SENTRY_ORG,
    project: SENTRY_PROJECT,
    limitToTarget: false,
    env: { ...process.env, SENTRY_CLI_NO_TELEMETRY: '1' },
  });
  try {
    const uploadResult = await sentrySdk.run('debug-files', 'upload', ...debugFileDirs);
    if (uploadResult?.uploaded !== true) {
      throw new Error(
        '[build] node-pty debug-file upload found no debug files in '
        + `${debugFileDirs.join(', ')}, so nothing reached Sentry.`,
      );
    }
  } catch (error) {
    console.error('[build] node-pty debug-file upload FAILED; refusing to ship a release whose native frames cannot symbolicate.');
    throw error;
  }
  console.log(`[build] Uploaded node-pty debug files to Sentry from ${debugFileDirs.length} prebuild dir(s)`);
}

/**
 * Fails the build unless the heavy lazy-only vendors (recharts behind
 * LazyStatsDashboard, monaco behind the lazy ChangesPanel, three behind
 * LazyKnowledgeGraph) stayed OUT of the renderer entry's static import closure.
 * Rolldown's chunking has silently defeated these boundaries before (a
 * manualChunks group absorbed react's CJS interop and became a static import of
 * the entry, parsing the whole vendor at every cold start), so this is the
 * build-time backstop. Invariants:
 *   1. A `recharts-*.js` chunk EXISTS in assets/ (proves the manualChunks
 *      name in vite.config.mts did not silently rot on a future upgrade).
 *   2. Walking the Vite manifest's static `imports` closure from the entry
 *      never reaches that chunk.
 *   3. No chunk in that static closure CONTAINS monaco (marker-string scan;
 *      monaco has no named chunk by design - see vite.config.mts), and some
 *      lazy chunk does (proving the markers still detect monaco at all).
 *   4. The same existence + closure pair for `three-*.js`. This one is the most
 *      exposed of the three: `PopOutKnowledgeGraphRoot` IS statically reachable from the
 *      entry through the pop-out surface registry, so the ONLY thing keeping
 *      three lazy is that it imports the graph through `LazyKnowledgeGraph`. A
 *      stray static import there would be invisible in dev and would parse all
 *      of three at every cold start in production.
 *   5. The same pair for `xyflow-*.js` (React Flow), reachable only through
 *      LazyWorkflowsView, so the board and the web demo pay nothing for the
 *      Workflows canvas until the view first opens.
 *   6. No chunk in that static closure CONTAINS parse5 (marker-string scan),
 *      and some lazy chunk does. parse5 is the HTML parser behind the Changes
 *      panel's markdown document preview, reached only through the dynamic
 *      import in src/renderer/utils/markdown-document-plugins.ts; every other
 *      markdown surface (transcripts, descriptions, the web demo's board)
 *      renders without it.
 * Falls back to asserting index.html carries no reference to the recharts
 * chunk if the manifest is ever unavailable.
 */
function assertVendorChunksLazy(rendererOutDir) {
  const assetsDir = path.join(rendererOutDir, 'assets');
  const assetFiles = fs.readdirSync(assetsDir);
  const rechartsChunk = assetFiles.find((name) => name.startsWith('recharts-') && name.endsWith('.js'));
  if (!rechartsChunk) {
    throw new Error(
      '[build] No recharts-*.js chunk in the renderer output. Either recharts became statically '
      + 'bundled into another chunk (check the manualChunks entry in vite.config.mts) or the '
      + 'dependency layout changed; the lazy-stats bundle assertion cannot run.',
    );
  }

  const manifestPath = path.join(rendererOutDir, '.vite', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.warn('[build] No Vite manifest found; falling back to the index.html reference check');
    const indexHtml = fs.readFileSync(path.join(rendererOutDir, 'index.html'), 'utf8');
    if (indexHtml.includes(rechartsChunk)) {
      throw new Error(`[build] index.html references ${rechartsChunk} - recharts leaked into the startup path`);
    }
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entryKeys = Object.keys(manifest).filter((key) => manifest[key].isEntry);
  if (entryKeys.length === 0) {
    throw new Error('[build] Vite manifest has no entry chunk; cannot verify the lazy vendor splits');
  }
  const staticallyReachable = new Set();
  const queue = [...entryKeys];
  while (queue.length > 0) {
    const key = queue.pop();
    if (staticallyReachable.has(key) || !manifest[key]) continue;
    staticallyReachable.add(key);
    for (const dependency of manifest[key].imports ?? []) queue.push(dependency);
  }
  const staticFiles = new Set([...staticallyReachable].map((key) => manifest[key].file));

  const rechartsFile = `assets/${rechartsChunk}`;
  if (staticFiles.has(rechartsFile)) {
    throw new Error(
      `[build] ${rechartsChunk} is in the entry's STATIC import closure. Something imports recharts `
      + '(or a stats module that pulls it) statically from the startup path - route it through the '
      + 'LazyStatsDashboard boundary instead.',
    );
  }

  const threeChunk = assetFiles.find((name) => name.startsWith('three-') && name.endsWith('.js'));
  if (!threeChunk) {
    throw new Error(
      '[build] No three-*.js chunk in the renderer output. Either three became statically bundled '
      + 'into another chunk (check the manualChunks entry in vite.config.mts) or the dependency '
      + 'layout changed; the lazy Knowledge Graph bundle assertion cannot run.',
    );
  }
  const threeFile = `assets/${threeChunk}`;
  if (staticFiles.has(threeFile)) {
    throw new Error(
      `[build] ${threeChunk} is in the entry's STATIC import closure. Something imports three `
      + '(or a Knowledge Graph module that pulls it) statically from the startup path. The usual cause '
      + 'is PopOutKnowledgeGraphRoot, which IS statically reachable from the entry via the pop-out surface '
      + 'registry - it must reach the scene through the LazyKnowledgeGraph boundary, never directly.',
    );
  }

  const xyflowChunk = assetFiles.find((name) => name.startsWith('xyflow-') && name.endsWith('.js'));
  if (!xyflowChunk) {
    throw new Error(
      '[build] No xyflow-*.js chunk in the renderer output. Either React Flow became statically bundled '
      + 'into another chunk (check the manualChunks entry in vite.config.mts) or the dependency layout '
      + 'changed; the lazy Workflows view bundle assertion cannot run.',
    );
  }
  const xyflowFile = `assets/${xyflowChunk}`;
  if (staticFiles.has(xyflowFile)) {
    throw new Error(
      `[build] ${xyflowChunk} is in the entry's STATIC import closure. Something imports @xyflow/react `
      + '(or a Workflows view module that pulls it) statically from the startup path - route it '
      + 'through the LazyWorkflowsView boundary instead.',
    );
  }

  // 6. Opening Workflows must not parse recharts. React Flow and recharts share
  //    d3 modules; unclaimed, the recharts group absorbed them and React Flow
  //    imported them from it (403 KB on every first open of Workflows). The
  //    `chart-shared` group in vite.config.mts holds them, and it must stay out
  //    of the entry's closure too.
  const xyflowKey = Object.keys(manifest).find((key) => manifest[key].file === xyflowFile);
  if (xyflowKey) {
    const fromXyflow = new Set();
    const pending = [xyflowKey];
    while (pending.length > 0) {
      const key = pending.pop();
      if (fromXyflow.has(key) || !manifest[key]) continue;
      fromXyflow.add(key);
      for (const dependency of manifest[key].imports ?? []) pending.push(dependency);
    }
    if ([...fromXyflow].some((key) => manifest[key].file === rechartsFile)) {
      throw new Error(
        `[build] ${xyflowChunk} statically imports ${rechartsChunk}, so opening Workflows parses recharts. `
        + 'A module both use was absorbed into the recharts group: claim it in the chart-shared group '
        + '(pure ESM) or the react-vendor group (CJS) in vite.config.mts.',
      );
    }
  }
  const chartSharedChunk = assetFiles.find((name) => name.startsWith('chart-shared-') && name.endsWith('.js'));
  if (chartSharedChunk && staticFiles.has(`assets/${chartSharedChunk}`)) {
    throw new Error(
      `[build] ${chartSharedChunk} is in the entry's STATIC import closure. A CJS module in the chart-shared `
      + 'group carries React\'s interop with it; claim CJS modules into react-vendor instead.',
    );
  }

  // Every startup-path candidate's source, read once for the two marker scans below.
  const chunkSources = new Map(
    assetFiles
      .filter((name) => name.endsWith('.js') && !name.includes('worker'))
      .map((name) => [name, fs.readFileSync(path.join(assetsDir, name), 'utf8')]),
  );

  // lucide's whole icon map (about 1,800 glyphs, 2.3 MB of a web demo frame's heap) loads only
  // through the dynamic import in src/renderer/utils/icon-registry.ts, when the icon picker opens
  // or a column names an icon outside the core set. The marker is an icon no renderer file imports
  // by name (tests/unit/swimlane-icons.test.ts pins that), so finding it in a static-closure chunk
  // means some import pulled the whole map back onto the startup path.
  const ICON_MAP_MARKER = 'ferris-wheel';
  const iconCatalogChunk = assetFiles.find((name) => name.startsWith('icon-catalog-') && name.endsWith('.js'));
  if (!iconCatalogChunk) {
    throw new Error(
      '[build] No icon-catalog-*.js chunk in the renderer output. Either src/renderer/utils/icon-catalog.ts '
      + 'was renamed or it is now imported statically and merged into another chunk; the lazy icon map '
      + 'assertion cannot run.',
    );
  }
  if (staticFiles.has(`assets/${iconCatalogChunk}`)) {
    throw new Error(
      `[build] ${iconCatalogChunk} is in the entry's STATIC import closure. Load the icon map only through `
      + 'loadIconCatalog() in src/renderer/utils/icon-registry.ts, never by a static import.',
    );
  }
  let iconMarkerSeenSomewhere = false;
  for (const [chunkFile, source] of chunkSources) {
    if (!source.includes(ICON_MAP_MARKER)) continue;
    iconMarkerSeenSomewhere = true;
    if (staticFiles.has(`assets/${chunkFile}`)) {
      throw new Error(
        `[build] ${chunkFile} is in the entry's STATIC import closure but holds lucide's whole icon map `
        + `(it names "${ICON_MAP_MARKER}"). Something imports lucide-react's \`icons\` (or a namespace or `
        + 'dynamic-icons entry) on the startup path; only src/renderer/utils/icon-catalog.ts may.',
      );
    }
  }
  if (!iconMarkerSeenSomewhere) {
    throw new Error(
      `[build] No chunk names the icon "${ICON_MAP_MARKER}" - the lazy icon map assertion has gone blind `
      + '(the marker icon was renamed in a lucide upgrade?). Pick another icon no renderer file imports '
      + 'by name and update ICON_MAP_MARKER here and in tests/unit/swimlane-icons.test.ts.',
    );
  }

  // Monaco: marker-string scan. These literals appear in monaco's editor
  // sources and nowhere in first-party code; web workers are separate
  // entries loaded inside worker contexts, not part of the startup path.
  const MONACO_MARKERS = ['editorViewZones', 'monaco-editor'];
  let monacoSeenSomewhere = false;
  for (const [chunkFile, source] of chunkSources) {
    const containsMonaco = MONACO_MARKERS.some((marker) => source.includes(marker));
    if (!containsMonaco) continue;
    monacoSeenSomewhere = true;
    if (staticFiles.has(`assets/${chunkFile}`)) {
      throw new Error(
        `[build] ${chunkFile} is in the entry's STATIC import closure but contains monaco. `
        + 'Monaco must only be reachable through the lazy ChangesPanel boundary - do NOT give it a '
        + 'manualChunks group (see vite.config.mts), and check for a new static import of '
        + 'monaco-editor or @monaco-editor/react from the startup path.',
      );
    }
  }
  if (!monacoSeenSomewhere) {
    throw new Error(
      '[build] No chunk contains the monaco marker strings - the lazy-monaco assertion has gone '
      + 'blind (markers rotted on a monaco upgrade?). Update MONACO_MARKERS in scripts/build.js.',
    );
  }

  // parse5: one of its tokenizer error codes, a literal no first-party code
  // writes. Like monaco it has no named chunk, so it is found by content.
  const PARSE5_MARKER = 'missing-whitespace-between-doctype-public-and-system-identifiers';
  let parse5SeenSomewhere = false;
  for (const [chunkFile, source] of chunkSources) {
    if (!source.includes(PARSE5_MARKER)) continue;
    parse5SeenSomewhere = true;
    if (staticFiles.has(`assets/${chunkFile}`)) {
      throw new Error(
        `[build] ${chunkFile} is in the entry's STATIC import closure but contains parse5. `
        + 'The markdown document pipeline (rehype-raw and the sanitizer) loads only through '
        + 'loadDocumentPlugins() in src/renderer/utils/markdown-document-plugins.ts; check for a '
        + 'static import of markdown-document-pipeline.ts or of a rehype package.',
      );
    }
  }
  if (!parse5SeenSomewhere) {
    throw new Error(
      `[build] No chunk contains the parse5 marker "${PARSE5_MARKER}" - the lazy markdown pipeline `
      + 'assertion has gone blind (the error code was renamed in a parse5 upgrade?). Pick another of '
      + 'its tokenizer error codes and update PARSE5_MARKER in scripts/build.js.',
    );
  }
  console.log(`[build] Verified ${rechartsChunk}, ${threeChunk}, ${xyflowChunk}, ${iconCatalogChunk}, all monaco chunks and the parse5 chunk are reachable only via dynamic import`);
}

const esbuildCommon = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron', 'better-sqlite3', 'node-pty', 'sherpa-onnx-node', 'sqlite-vec', '@huggingface/transformers', 'koffi', 'libheif-js'],
  conditions: ['require'],
  define: {
    'MAIN_WINDOW_VITE_DEV_SERVER_URL': JSON.stringify(''),
    'MAIN_WINDOW_VITE_NAME': JSON.stringify('main_window'),
    // Build-time constant gating dev-only code. `false` in production drops
    // src/devtools/ entirely from the production main + preload bundles
    // via esbuild's dead-code elimination. See scripts/dev.js for the dev value.
    '__KANGENTIC_DEV__': keepDevtools ? 'true' : 'false',
    // Whether usage events and error reports are on by default. Always set, so
    // the bundle carries one origin marker: build/verify-build-origin.js fails a
    // package that carries both.
    '__KANGENTIC_OFFICIAL_BUILD__': isOfficialBuild(process.env) ? 'true' : 'false',
  },
  sourcemap: uploadSourcemaps ? 'external' : false,
  minify: true,
  plugins: resolveSentryEsbuildPlugins(),
};

/**
 * Build the main-process esbuild bundles: one at a time when the build uploads
 * to Sentry, in parallel otherwise.
 *
 * The esbuild Sentry plugin uploads from each build's onEnd through the
 * `sentry` package, which it drives in-process, and that package keeps ONE
 * module-global env. Every command installs its own copy carrying the token,
 * org and project, then puts `process.env` back in a `finally`. Two uploads in
 * flight at once share that slot, so the first to finish strips the token from
 * the other, which fails "Not authenticated". v0.49.0's first release run
 * failed that way on all five platforms, each after one to six of the seven
 * bundles had uploaded. Within one build the plugin's commands already run one
 * after another, so running the builds in turn is the whole fix. A build that
 * uploads nothing keeps its bundles parallel.
 *
 * Exported for test, with the build function injected so a test can count
 * overlapping builds without running esbuild.
 */
async function runEsbuildBundles(bundleOptions, buildBundle, { sequential }) {
  if (!sequential) {
    await Promise.all(bundleOptions.map((options) => buildBundle(options)));
    return;
  }
  for (const options of bundleOptions) {
    await buildBundle(options);
  }
}

async function build() {
  announceSentryUploadMode();
  announceBuildOrigin();
  // The i18n catalogs first, since the check costs seconds and a stale catalog
  // ships raw message IDs: a production renderer keeps only each message's ID.
  // This is the release gate too, since release.yml builds through here. The
  // compile writes main's catalogs (.vite/build/locales), which esbuild cannot
  // import from the PO files.
  assertNodeSupportsLingui();
  checkCatalogs(projectDir);
  compileCatalogsForMain(projectDir, { strict: true });
  console.log('[build] Running tsc --noEmit type check...');
  execSync('npx tsc --noEmit', { cwd: projectDir, stdio: 'inherit' });
  console.log('[build] Type check passed');

  // Remove any stale `.vite/renderer/` dev-server cache left by `npm start`.
  // The runtime main-process loader prefers the esbuild layout
  // (`.vite/build/renderer/`) but falls back to `.vite/renderer/` when the
  // former is absent, so a lingering dev cache on a dogfooding machine
  // could still shadow a freshly-built bundle in edge cases. Clearing it
  // here guarantees the production layout is the only one the built app
  // can resolve.
  const staleDevRendererDir = path.join(projectDir, '.vite/renderer');
  if (fs.existsSync(staleDevRendererDir)) {
    fs.rmSync(staleDevRendererDir, { recursive: true, force: true });
    console.log('[build] Removed stale .vite/renderer/ dev cache');
  }

  console.log(
    `[build] Building renderer with Vite (main-process devtools ${keepDevtools ? 'INCLUDED' : 'tree-shaken'})...`,
  );
  const { build: viteBuild } = await import('vite');
  const rendererOutDir = path.join(projectDir, '.vite/build/renderer/main_window');
  await viteBuild({
    configFile: path.join(projectDir, 'vite.config.mts'),
    base: './',
    build: {
      outDir: rendererOutDir,
      emptyOutDir: true,
      // Emit .vite/manifest.json (a few KB, ships harmlessly inside the
      // build dir) so assertRechartsIsLazy can walk the entry's static
      // import closure.
      manifest: true,
    },
  });
  console.log('[build] Renderer built');
  assertVendorChunksLazy(rendererOutDir);

  console.log(
    `[build] Building main + preload with esbuild (${uploadSourcemaps ? 'one bundle at a time, for the Sentry upload' : 'in parallel'})...`,
  );
  const bundleOptions = [
    // What Electron starts (package.json `main`). It loads index.js, or on Linux
    // starts an update from the home folder (src/main/entry.ts).
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/entry.ts')],
      outfile: path.join(projectDir, '.vite/build/entry.js'),
    },
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/index.ts')],
      outfile: path.join(projectDir, '.vite/build/index.js'),
    },
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/preload/preload.ts')],
      outfile: path.join(projectDir, '.vite/build/preload.js'),
    },
    // The Browser guest's preload, registered on each guest Session by
    // src/main/browser/guest-session-policy.ts. It keeps a sign-in page's
    // passkey autofill request from opening the OS dialog (decision 51).
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/preload/guest-preload.ts')],
      outfile: path.join(projectDir, '.vite/build/guest-preload.js'),
    },
    // The conversation-memory embedding worker runs in an Electron
    // utilityProcess, so it is bundled as its own entry next to the main
    // bundle. `@huggingface/transformers` stays external (resolved from
    // node_modules at runtime) so its bundled onnxruntime-web wasm assets
    // resolve to real files.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/retrieval/embedder/embed-worker.ts')],
      outfile: path.join(projectDir, '.vite/build/embed-worker.js'),
    },
    // The untracked-file line-count worker also runs in an Electron
    // utilityProcess (see src/main/git/line-count/line-count-client.ts), so
    // it is bundled as its own entry next to the main bundle.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/git/line-count/line-count-worker.ts')],
      outfile: path.join(projectDir, '.vite/build/line-count-worker.js'),
    },
    // The worktree copy worker runs a large folder or glob copy in an Electron
    // utilityProcess (see src/main/git/worktree-copy/worktree-copy-client.ts).
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/git/worktree-copy/worktree-copy-worker.ts')],
      outfile: path.join(projectDir, '.vite/build/worktree-copy-worker.js'),
    },
    // The dictation (sherpa-onnx) engine also runs in an Electron
    // utilityProcess (see src/main/transcription/dictation-client.ts /
    // DESKTOP-X), so it is bundled as its own entry next to the main
    // bundle. `sherpa-onnx-node` stays external (already in
    // esbuildCommon.external), resolved from node_modules at runtime so the
    // native addon it loads resolves to a real on-disk path.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/transcription/dictation-worker.ts')],
      outfile: path.join(projectDir, '.vite/build/dictation-worker.js'),
    },
    // The retrieval index (search, the Knowledge Graph's map, indexing) runs
    // in an Electron utilityProcess (see src/main/retrieval/retrieval-client.ts),
    // so none of its database work blocks the main process. `better-sqlite3`
    // stays external, resolved from the unpacked node_modules at runtime.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/retrieval/worker/retrieval-worker.ts')],
      outfile: path.join(projectDir, '.vite/build/retrieval-worker.js'),
    },
    // The retrieval worker's checkpoint thread (a worker thread inside the
    // worker): every WAL checkpoint, on its own better-sqlite3 connection, so a
    // long one never holds the worker's request loop. better-sqlite3 stays
    // external, resolved from the unpacked node_modules like the worker's own.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/retrieval/worker/checkpoint-thread/checkpoint-thread-entry.ts')],
      outfile: path.join(projectDir, '.vite/build/retrieval-checkpoint-thread.js'),
    },
    // The artifact picture thread (a worker thread in main): one HEIC, or
    // the pixels of one board's picture, to a PNG. libheif-js stays external, an
    // LGPL package shipped unmodified and unpacked, never bundled into this file.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/artifacts/local/picture/picture-thread-entry.ts')],
      outfile: path.join(projectDir, '.vite/build/artifact-picture-thread.js'),
    },
    // The pty host (`kangentic-pty-host` utility process): every node-pty
    // instance and the per-chunk work on its output. node-pty and
    // better-sqlite3 stay external, resolved from the unpacked node_modules.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/pty/host/pty-host-entry.ts')],
      outfile: path.join(projectDir, '.vite/build/pty-host.js'),
    },
    // The pty host's spawn worker (a worker thread inside the host): every
    // child process the host starts, off the thread that carries terminal I/O.
    // It loads only node: built-ins, so it bundles whole.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/pty/host/spawn-worker/spawn-worker-entry.ts')],
      outfile: path.join(projectDir, '.vite/build/pty-host-spawn-worker.js'),
    },
    // The pty host's transcript worker (a second worker thread inside the
    // host): every project database the raw transcripts open and write, off the
    // thread that carries terminal I/O. better-sqlite3 stays external, resolved
    // from the unpacked node_modules.
    {
      ...esbuildCommon,
      entryPoints: [path.join(projectDir, 'src/main/pty/host/transcript-worker/transcript-worker-entry.ts')],
      outfile: path.join(projectDir, '.vite/build/pty-host-transcript-worker.js'),
    },
  ];
  await runEsbuildBundles(bundleOptions, (options) => esbuild.build(options), { sequential: uploadSourcemaps });
  console.log('[build] Main + preload + embed, line-count, worktree-copy, dictation and retrieval workers, the retrieval checkpoint thread, the artifact picture thread, the pty host and its spawn and transcript workers built');

  // Copy external scripts (bridges + adapter plugins) that run outside the
  // esbuild bundle as raw .js/.mjs and must sit next to the bundle. The copy
  // list is the single source of truth in scripts/copy-external-scripts.js,
  // shared with scripts/dev.js so the two can never drift. See
  // .claude/rules/external-scripts-parity.md.
  copyExternalScripts(projectDir);
  console.log('[build] Copied external scripts (bridges + adapter plugins)');

  // The canvas viewer page the loopback artifact server serves (#1370). Shared
  // with scripts/dev.js through scripts/build-artifact-viewer.js.
  await buildArtifactViewer(projectDir, { minify: true });
  console.log('[build] Built the artifact viewer page');

  // The kangentic MCP server now runs in-process inside Electron main
  // (see src/main/agent/mcp-http-server.ts), so we no longer bundle a
  // standalone mcp-server.js for Claude Code to spawn as a child.

  // Release-only (token-gated) and Windows-only: see uploadNativeDebugFiles.
  await uploadNativeDebugFiles();

  console.log('[build] Done! Output in .vite/build/');
}

// Only run the build when this script is invoked directly (`node
// scripts/build.js`, which is what `npm run build` does) - never as a side
// effect of `require`ing the module. This lets tests/unit/*.test.ts pull in
// `assertVendorChunksLazy` for direct unit coverage without kicking off a
// real multi-minute tsc + Vite + esbuild build as an import side effect.
if (require.main === module) {
  build().catch((err) => {
    console.error('[build] Failed:', err);
    process.exit(1);
  });
}

module.exports = {
  assertVendorChunksLazy,
  uploadNativeDebugFiles,
  resolveSentryAuthToken,
  isSentryUploadAuthorized,
  announceSentryUploadMode,
  isOfficialBuild,
  announceBuildOrigin,
  assertUploadCanActuallyRun,
  resolveSentryEsbuildPlugins,
  runEsbuildBundles,
};
