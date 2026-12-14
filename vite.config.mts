import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { lingui } from '@lingui/vite-plugin';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import rendererOptimizeDeps from './scripts/renderer-optimize-deps.json' with { type: 'json' };
import { refreshHookSignatures } from './scripts/vite-refresh-hook-signatures.mjs';
import { linguiCatalogHotUpdate } from './scripts/vite-lingui-catalog-hmr.mjs';

// fileURLToPath(import.meta.url) rather than a __dirname shim: this config is
// bundled/evaluated as ESM.
const configDir = path.dirname(fileURLToPath(import.meta.url));
const isWorktree = configDir.replace(/\\/g, '/').includes('.kangentic/worktrees/');

// Sentry sourcemap upload is a RELEASE-ONLY build step: it activates only when
// an upload token is present (a CI/release secret, never committed - the repo
// is public) AND the build is authorized to upload (CI, or an explicit
// KANGENTIC_SENTRY_UPLOAD=1; see sentryUploadAuthorized below). KANGENTIC_SENTRY_TOKEN is the scoped name (matching the
// KANGENTIC_TELEMETRY convention, and immune to another repo's generic env);
// SENTRY_AUTH_TOKEN stays accepted as the conventional CI fallback. Everything
// is server-side after upload: hidden sourcemaps are generated, uploaded with
// debug IDs, then deleted from the output, so nothing ships in the artifact
// and there is zero runtime or bundle cost (docs/telemetry/error-reporting.md, "Sourcemaps and debug files").
// Trimmed truthiness, NOT `??`: GitHub Actions still injects an `env:` key whose
// `${{ secrets.X }}` expression came back empty, so an unset secret arrives as
// '' rather than undefined, and `??` would hand back that empty string instead
// of trying SENTRY_AUTH_TOKEN. Kept in step with resolveSentryAuthToken in
// scripts/build.js, which is where the unit test for this pick lives (a config
// module cannot be re-imported per case).
const sentryAuthToken = [process.env.KANGENTIC_SENTRY_TOKEN, process.env.SENTRY_AUTH_TOKEN]
  .find((value) => typeof value === 'string' && value.trim() !== '')
  ?.trim();
// A token alone is not intent: the dogfooding machine carries one as a user
// environment variable, so a local build would upload an unreleased tree. CI
// (release.yml) or an explicit KANGENTIC_SENTRY_UPLOAD=1 authorizes it. Kept in
// step with isSentryUploadAuthorized in scripts/build.js, where the unit test for
// this check lives; vite-config-sentry-guards.test.ts runs both over one table
// and fails when they disagree.
const continuousIntegration = (process.env.CI ?? '').trim().toLowerCase();
const sentryUploadAuthorized = (continuousIntegration !== '' && continuousIntegration !== 'false' && continuousIntegration !== '0')
  || (process.env.KANGENTIC_SENTRY_UPLOAD ?? '').trim() === '1';
const uploadSourcemaps = Boolean(sentryAuthToken) && sentryUploadAuthorized;
/**
 * The runtime release name, `Kangentic@<version>`: what @sentry/electron builds
 * by default from productName and app version, and therefore what every event
 * reports. Left unset the bundler plugin falls back to GITHUB_SHA and files the
 * maps under a name no event ever carries.
 *
 * Read from package.json rather than npm_package_version, which is only
 * populated for a process spawned by an npm script, and read lazily so the dev
 * server does not pay for it on every config load.
 */
function resolveSentryReleaseName(): string {
  const packageJsonPath = path.join(configDir, 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: unknown };
  // Fail rather than file the maps under `Kangentic@undefined`, which uploads
  // cleanly, reports success, and matches no event ever emitted.
  if (typeof packageJson.version !== 'string' || packageJson.version === '') {
    throw new Error(
      `[vite] Refusing to build: ${packageJsonPath} has no usable "version", so the Sentry `
      + 'release name would be "Kangentic@undefined" and no event would ever match the uploaded '
      + 'sourcemaps.',
    );
  }
  return `Kangentic@${packageJson.version}`;
}

/**
 * Refuse to build rather than skip the upload in silence.
 *
 * sentryVitePlugin computes `isDevMode = process.env.NODE_ENV === 'development'`
 * when it is CONSTRUCTED, and a dev-mode plugin logs its skip at debug level,
 * deletes the sourcemaps in its finally block regardless, and lets the build
 * exit 0. A release built that way is indistinguishable from a good one until
 * an error arrives with minified frames.
 *
 * Asserts NODE_ENV IS 'production' rather than that it is not 'development', so
 * that every value other than the one that works is rejected, including unset.
 *
 * What it actually catches is an AMBIENT non-production NODE_ENV: a shell or IDE
 * that exports 'development', or a parent process that set it. A genuinely bare
 * `npx vite build` is NOT the trigger - vite's own resolveConfig defaults
 * NODE_ENV to 'production' for the build command before it loads this file
 * (`if (!isNodeEnvSet) process.env.NODE_ENV = defaultNodeEnv`, which runs ahead
 * of loadConfigFromFile), so the guard reads production and stays quiet there.
 * Mirrors assertUploadCanActuallyRun in scripts/build.js.
 */
function resolveSentryVitePlugins() {
  if (process.env.NODE_ENV !== 'production') {
    throw new Error(
      '[vite] Refusing to build: a Sentry upload token is set, but NODE_ENV is '
      + `${JSON.stringify(process.env.NODE_ENV)} rather than "production", so sentryVitePlugin `
      + 'would silently skip the upload and delete the renderer sourcemaps anyway, shipping a '
      + 'release with unreadable stacks and a green build log. Build through scripts/build.js, '
      + 'which pins NODE_ENV, rather than invoking vite directly.',
    );
  }
  // Loaded here so only a release build pays for the plugin. Required, not
  // imported, so the plugin's CommonJS build runs, whose `require('sentry')` is
  // what tests/unit/sentry-upload-gate.test.ts replaces to keep it off the network.
  const requireFromConfig = createRequire(import.meta.url);
  const { sentryVitePlugin } = requireFromConfig('@sentry/vite-plugin') as typeof import('@sentry/vite-plugin');
  const { createSourcemapUploadLedger, createViteUploadGate } = requireFromConfig('./scripts/sentry-upload-gate.js');
  const uploadLedger = createSourcemapUploadLedger();
  return [
    sentryVitePlugin({
      org: 'kangentic',
      project: 'desktop',
      authToken: sentryAuthToken,
      telemetry: false,
      release: { name: resolveSentryReleaseName() },
      // A token was supplied, so an upload was intended. The plugin's default
      // handler logs and continues, which ships a release whose renderer stacks
      // are unreadable while the job still reports success. Fail the build.
      errorHandler: (error: Error) => { throw error; },
      // The renderer is a client build, so the step never applies; off keeps one
      // policy with scripts/build.js and registers no inert plugin.
      injectModuleVersions: false,
      sourcemaps: {
        filesToDeleteAfterUpload: ['.vite/build/renderer/**/*.map'],
        resolveSourceMap: uploadLedger.resolveSourceMap,
      },
    }),
    // After the Sentry plugin, so it reads the ledger once the upload is done.
    // An upload that matches nothing only warns, which errorHandler never sees.
    createViteUploadGate(uploadLedger),
  ];
}

export default defineConfig(({ mode }) => ({
  // Worktree checkouts share the main repo's physical node_modules via a
  // junction (src/main/git/node-modules-link.ts). A server started from a
  // worktree with THIS config (Playwright's webServer for UI tests, or a manual
  // `npx vite`) resolves a different config hash than the main `npm start`
  // server and would invalidate/rewrite the live server's dep cache at the
  // default <root>/node_modules/.vite. Give it a worktree-local cache instead.
  // Deliberately distinct from the worktree dev server's cache
  // (.kangentic/vite-cache, scripts/worktree-vite-config.js): the two configs resolve differently, so sharing one
  // directory would just recreate the cross-server clobbering inside the
  // worktree (a UI-test run would poison a live preview). Non-worktree servers
  // (main dev, CI) keep the default cache. Guarded by
  // tests/unit/renderer-optimize-deps-parity.test.ts.
  ...(isWorktree
    ? { cacheDir: path.join(configDir, '.kangentic', 'vite-cache-tests') }
    : {}),
  // Build-time constant gating dev-only renderer code (DevtoolsBootstrap,
  // DevToolsSections). `mode === 'production'` happens during `npm run build`,
  // dropping the conditional blocks from the production renderer bundle.
  // The dev path (Vite's dev server, started via scripts/dev.js) sets the
  // same constant in scripts/worktree-vite-config.js for worktrees, or via
  // this function for non-worktree dev.
  define: {
    __KANGENTIC_DEV__: JSON.stringify(mode !== 'production'),
  },
  plugins: [
    tailwindcss(),
    react(),
    // Lingui: compiles the macros (<Trans>, msg) natively and each PO catalog to a
    // module. Every renderer config registers it (vite-refresh-hook-signatures.test.ts).
    ...lingui({ macroTransform: true, configPath: path.join(configDir, 'lingui.config.ts') }),
    // Dev-only: gives the renderer's custom hooks Fast Refresh signatures, so
    // a hook-list change remounts its caller instead of crashing it (#912).
    ...refreshHookSignatures(),
    // Dev-only: an edited PO catalog updates the text in place instead of
    // reloading the page and its Browser pane guests.
    ...linguiCatalogHotUpdate(),
    ...(uploadSourcemaps && mode === 'production' ? resolveSentryVitePlugins() : []),
  ],
  resolve: {
    alias: {
      '@shared': '/src/shared',
      '@kangentic/protocol': '/packages/protocol/src',
    },
  },
  server: {
    watch: {
      // Ignore non-renderer directories to prevent unnecessary HMR triggers.
      // .kangentic/ contains worktrees and session data, .claude/ has agent configs,
      // docs/ and tests/ are markdown/test files that don't affect the renderer.
      ignored: ['**/.kangentic/**', '**/.claude/**', '**/.codex/**', '**/.aider/**', '**/.qwen/**', '**/docs/**', '**/tests/**', '**/kangentic.json', '**/kangentic.local.json'],
    },
  },
  // Renderer deps pre-bundled at dev-server boot. The list lives in
  // scripts/renderer-optimize-deps.json so the inline worktree config in
  // scripts/worktree-vite-config.js (which cannot load this file) shares it. Two invariants, both
  // enforced by tests/unit/renderer-optimize-deps-parity.test.ts:
  // 1. Every DEEP import of a listed package used by the renderer must be listed
  //    too. A dep first met after boot triggers a mid-session re-optimization;
  //    the Changes panel's lazy monaco graph hit this and died with "Failed to
  //    fetch dynamically imported module".
  // 2. @monaco-editor/react stays OUT: pre-bundling wraps it in Vite's CJS-ESM
  //    interop and hands it a React whose hooks dispatcher is null (useState
  //    crash in DiffEditor, commit 5bb2e089). As native ESM its react imports
  //    rewrite to the shared pre-bundled react.
  optimizeDeps: {
    include: rendererOptimizeDeps,
  },
  build: {
    // Hidden maps (no sourceMappingURL comment) exist only long enough for the
    // Sentry plugin above to upload and delete them; see uploadSourcemaps.
    // Keep this line. Left unset, the plugin turns hidden maps on itself and takes
    // each one out of the bundle before it is written, so the upload gate finds no
    // map beside the entry chunk and fails the release build
    // (tests/unit/sentry-upload-gate.test.ts runs both).
    ...(uploadSourcemaps && mode === 'production' ? { sourcemap: 'hidden' as const } : {}),
    // Electron loads from disk, so large DOWNLOAD sizes are not a concern -
    // but parse/eval at cold start is. Named vendor chunks serve two goals:
    // keep the always-loaded xterm out of the main bundle, and give
    // scripts/build.js's assertVendorChunksLazy a stable name to verify
    // recharts stays out of the entry's static import closure (it is only
    // reachable through the lazy StatsDashboardBody boundary; the name match
    // cannot hit first-party sources - the chart wrappers live at
    // stats/charts/Kng*.tsx).
    //
    // The react group is LOAD-BEARING, not an optimization: rolldown's
    // manualChunks grouping absorbs shared dependencies (react's CJS interop,
    // Vite's preload helper) into a named group that references them -
    // react-dom's CJS module landed in the recharts chunk, which made the
    // ENTRY statically import it and silently defeated the lazy boundary
    // (the whole chunk parses at startup). Claiming react/react-dom/scheduler
    // into their own chunk (which the entry statically needs anyway) severs
    // that eager edge.
    //
    // monaco-editor deliberately has NO manualChunks entry: a named monaco
    // group absorbed those same shared modules and became a STATIC import of
    // the entry, parsing all ~4MB of monaco at every cold start and silently
    // defeating the lazy ChangesPanel boundary. Natural chunking puts monaco
    // in lazy chunks (editor api + per-language) reached only through the
    // ChangesPanel dynamic import. assertVendorChunksLazy fails the build if
    // monaco (or recharts) ever re-enters the entry's static closure.
    rolldownOptions: {
      output: {
        manualChunks(id: string) {
          // `use-sync-external-store` rides with React: recharts uses its shim,
          // and as a CJS module it carries React's interop into whichever group
          // claims it. In any lazy group that made the entry import that group
          // statically (measured: the whole group joined the entry's closure).
          // Here it costs a few KB the entry loads with React anyway.
          //
          // `zustand` rides with React for the same reason. React Flow 13 nests
          // no copy of its own and imports the one the app's stores use. Left
          // unclaimed, that shared copy went into the xyflow group, and every
          // chunk that holds a store imported the group statically
          // (assertVendorChunksLazy failed the build). The entry loads zustand
          // with its stores anyway.
          if (/node_modules[\\/](react|react-dom|scheduler|use-sync-external-store|zustand)[\\/]/.test(id)) return 'react-vendor';
          if (id.includes('@xterm/xterm') || id.includes('@xterm/addon-webgl') || id.includes('@xterm/addon-search')) return 'xterm';
          // The d3 modules recharts and React Flow both use. Unclaimed, the
          // recharts group absorbed them and React Flow imported them from it, so
          // opening Workflows parsed the whole recharts chunk (403 KB). Pure ESM,
          // so this group carries nothing else; only the two lazy views reach it.
          if (/node_modules[\\/](d3-color|d3-interpolate)[\\/]/.test(id)) return 'chart-shared';
          if (id.includes('recharts')) return 'recharts';
          // three + camera-controls, grouped so assertVendorChunksLazy has a
          // stable name to check. Both are reachable ONLY through
          // LazyKnowledgeGraph; the name match cannot hit first-party sources,
          // which live under components/knowledge-graph/.
          if (/node_modules[\\/](three|camera-controls)[\\/]/.test(id)) return 'three';
          // React Flow and its system package, reachable ONLY through
          // LazyWorkflowsView, so assertVendorChunksLazy can check it by name.
          if (/node_modules[\\/]@xyflow[\\/]/.test(id)) return 'xyflow';
        },
      },
    },
    chunkSizeWarningLimit: 3000,
  },
}));
