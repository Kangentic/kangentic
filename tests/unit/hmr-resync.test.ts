import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { hasOptOutMarker } from './helpers/opt-out-marker';
import { IPC } from '../../src/shared/ipc-channels';
import { POP_OUT_SURFACES } from '../../src/shared/pop-out/pop-out';

// Ensures every IPC-backed Zustand store is re-synced in the HMR handler.
//
// When Vite HMR replaces a module, its Zustand store reverts to defaults.
// The vite:afterUpdate handler in App.tsx must call each store's load/sync
// method to restore state from the main process. This test fails if a store
// has a load or sync method but that method isn't called in the HMR block.
//
// Exclusions: toast-store is client-only (no IPC load method).

const STORES_DIR = path.resolve(__dirname, '../../src/renderer/stores');
const APP_TSX = path.resolve(__dirname, '../../src/renderer/App.tsx');

// Methods that are project-scoped (called on project switch, not on HMR re-sync).
// These depend on a specific project being open and would be redundant or harmful
// to call globally in the HMR handler -- loadBoard and loadConfig already re-fetch
// the current project's data.
const EXCLUDED_METHODS = new Set([
  'loadArchivedTasks', // only loaded when archive panel is opened
  'loadProjectOverrides', // called internally by loadConfig
  'loadShortcuts',     // called internally by loadBoard
  'loadStill',         // one overview card's picture, kept per save and asked for by the card itself
]);

/**
 * Holds one source file to a list of the relative modules it may import. Fails
 * on an import the list does not name, and on a listed module the file no
 * longer imports, so the list cannot drift from the file either way.
 */
function expectOnlyListedImports(check: {
  /** The file whose own imports are read, relative to the repository root. */
  file: string;
  /** The allowlist's name in the test, for the failure messages. */
  listName: string;
  /** Each relative module the file may import, with what it is. */
  allowlist: Record<string, string>;
  /** An import the file is known to have, so the scan cannot pass on nothing. */
  knownImport: string;
  /** What an unlisted import costs in dev, and what to do about it. */
  unlistedHelp: string;
}): void {
  const source = fs.readFileSync(path.resolve(__dirname, '../..', check.file), 'utf-8');
  const relativeImports = [...source.matchAll(/^import\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/gm)]
    .map((match) => match[1]);
  // The scan must be reading real imports, or the two checks below pass on nothing.
  expect(relativeImports).toContain(check.knownImport);

  const unlisted = relativeImports.filter((specifier) => !(specifier in check.allowlist));
  expect(
    unlisted,
    `${check.file} imports a module this test does not list.\n` +
    `${check.unlistedHelp}\n` +
    unlisted.map((specifier) => `  - ${specifier}`).join('\n'),
  ).toHaveLength(0);

  const stale = Object.keys(check.allowlist).filter((specifier) => !relativeImports.includes(specifier));
  expect(
    stale,
    `${check.listName} lists modules ${check.file} no longer imports:\n` +
    stale.map((specifier) => `  - ${specifier}`).join('\n'),
  ).toHaveLength(0);
}

describe('HMR store re-sync', () => {
  it('App.tsx HMR handler calls load/sync for every IPC-backed store', () => {
    const appSource = fs.readFileSync(APP_TSX, 'utf-8');

    // Extract the HMR block: everything between import.meta.hot.on('vite:afterUpdate'
    // and the closing of that callback.
    const hmrMatch = appSource.match(/import\.meta\.hot\.on\('vite:afterUpdate',\s*\(\)\s*=>\s*\{([\s\S]*?)\}\);/);
    expect(hmrMatch, 'Could not find vite:afterUpdate HMR handler in App.tsx').toBeTruthy();
    const hmrBlock = hmrMatch![1];

    // Scan top-level store files + per-store slice subfolders for
    // load*/sync* method definitions. The slice split means methods live
    // in e.g. board-store/board-hydration-slice.ts, not board-store.ts
    // directly - the test must recurse into those subfolders to preserve
    // coverage.
    const storeSourcePaths: string[] = [];
    for (const entry of fs.readdirSync(STORES_DIR, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('-store.ts')) {
        storeSourcePaths.push(path.join(STORES_DIR, entry.name));
      } else if (entry.isDirectory() && entry.name.endsWith('-store')) {
        for (const sliceEntry of fs.readdirSync(path.join(STORES_DIR, entry.name))) {
          if (sliceEntry.endsWith('.ts')) {
            storeSourcePaths.push(path.join(STORES_DIR, entry.name, sliceEntry));
          }
        }
      }
    }
    const missingMethods: string[] = [];

    // The re-sync runs once per burst of updates, inside the scheduler's callback
    // (src/renderer/utils/hmr-resync-scheduler.ts). A call written above the
    // callback runs on EVERY update instead: a fast-forward of the main checkout
    // sends hundreds, which was 8,935 IPC calls in 12.7 s.
    const scheduleCall = 'hmrResyncScheduler.schedule(';
    const scheduleIndex = hmrBlock.indexOf(scheduleCall);
    expect(scheduleIndex, `Could not find ${scheduleCall} in the vite:afterUpdate handler`).toBeGreaterThanOrEqual(0);
    const perUpdateBlock = hmrBlock.slice(0, scheduleIndex);
    const perUpdateMethods: string[] = [];

    for (const storeSourcePath of storeSourcePaths) {
      const storeSource = fs.readFileSync(storeSourcePath, 'utf-8');
      // Match method definitions like "loadBoard: async () =>" or "syncSessions: async () =>"
      const methodRegex = /^\s+(load\w+|sync\w+):\s*async/gm;
      let match;
      while ((match = methodRegex.exec(storeSource)) !== null) {
        const methodName = match[1];
        if (EXCLUDED_METHODS.has(methodName)) continue;
        const relativePath = path.relative(STORES_DIR, storeSourcePath).replace(/\\/g, '/');
        if (!hmrBlock.includes(`.${methodName}(`)) {
          missingMethods.push(`${relativePath} -> ${methodName}()`);
        }
        if (perUpdateBlock.includes(`.${methodName}(`)) {
          perUpdateMethods.push(`${relativePath} -> ${methodName}()`);
        }
      }
    }

    expect(
      missingMethods,
      `IPC-backed store methods missing from HMR handler in App.tsx.\n` +
      `Add these calls inside the ${scheduleCall}...) callback of the vite:afterUpdate block,\n` +
      `or add to EXCLUDED_METHODS with a comment:\n` +
      missingMethods.map((m) => `  - ${m}`).join('\n'),
    ).toHaveLength(0);

    expect(
      perUpdateMethods,
      `Store re-sync calls written above ${scheduleCall}...) in App.tsx run on every Vite update.\n` +
      `Move them inside the callback, so a burst of updates re-syncs once:\n` +
      perUpdateMethods.map((m) => `  - ${m}`).join('\n'),
    ).toHaveLength(0);
  });

  // The content area stays empty until the launch check has run, and only App's mount runs
  // it. An updater store that arrives with `launchChecked` false in a running session (a new
  // instance, or a pinned one given the key by a refresh) blanks the board until a reload.
  // A pop-out window runs no App.tsx. A store it keeps current from pushes misses every push
  // sent while an update applied, so its own re-sync has to read that store again.
  it('each pop-out surface re-syncs every store its pushes write', () => {
    const surfacesDir = path.resolve(__dirname, '../../src/renderer/pop-out/surfaces');
    const missing: string[] = [];
    let surfacesWithPushes = 0;
    for (const fileName of fs.readdirSync(surfacesDir).filter((name) => name.endsWith('-surface.tsx'))) {
      const source = fs.readFileSync(path.join(surfacesDir, fileName), 'utf-8');
      const resyncMatch = source.match(/hmrResync:\s*\(\)\s*=>\s*\{([\s\S]*?)\n {2}\},/);
      expect(resyncMatch, `Could not find hmrResync in ${fileName}`).toBeTruthy();
      const resyncBody = resyncMatch![1];
      const pushWrites = source.replace(resyncBody, '').matchAll(/use(\w+)Store\.getState\(\)\.(?:apply|upsert|update|remove|mark|set)\w*\(/g);
      const stores = new Set([...pushWrites].map((match) => match[1]));
      if (stores.size > 0) surfacesWithPushes += 1;
      for (const store of stores) {
        if (!new RegExp(`use${store}Store\\.getState\\(\\)\\.(?:load|sync)\\w*\\(`).test(resyncBody)) missing.push(`${fileName} -> use${store}Store`);
      }
    }
    // The scan reads the surfaces' text: with no push found, it would pass for nothing.
    expect(surfacesWithPushes).toBeGreaterThan(2);
    expect(missing, `A pop-out surface writes these stores from pushes but its hmrResync never loads them:\n${missing.join('\n')}`).toEqual([]);
  });

  // The store-write scan above cannot see this one: the workflow push goes to
  // handleChanged, and an open workflow pane reads its detail through its own call.
  it('each pop-out surface that hears workflow changes reads its watched workflows again', () => {
    const surfacesDir = path.resolve(__dirname, '../../src/renderer/pop-out/surfaces');
    const readSurface = (fileName: string) => fs.readFileSync(path.join(surfacesDir, fileName), 'utf-8');
    const subscribing = fs.readdirSync(surfacesDir)
      .filter((name) => name.endsWith('-surface.tsx'))
      .filter((name) => /\bworkflows\.onChanged\(/.test(readSurface(name)))
      .sort();
    // The registry names the same surfaces, so a scan that stopped matching fails here.
    const declaring = Object.values(POP_OUT_SURFACES)
      .filter((surface) => surface.channels.includes(IPC.WORKFLOW_CHANGED))
      .map((surface) => `${surface.kind}-surface.tsx`)
      .sort();
    expect(declaring.length).toBeGreaterThan(0);
    expect(subscribing).toEqual(declaring);

    const missing = subscribing.filter((fileName) => {
      const resyncMatch = readSurface(fileName).match(/hmrResync:\s*\(\)\s*=>\s*\{([\s\S]*?)\n {2}\},/);
      expect(resyncMatch, `Could not find hmrResync in ${fileName}`).toBeTruthy();
      return !/\.loadWatchedDetails\(/.test(resyncMatch![1].replace(/\/\/.*$/gm, ''));
    });
    expect(missing).toEqual([]);
  });

  // The handler only runs under a Vite dev server, so this reads App.tsx's text.
  it('App.tsx finishes the launch check in the re-sync, so a refreshed updater store never blanks the board', () => {
    const appSource = fs.readFileSync(APP_TSX, 'utf-8');
    const handlerStart = appSource.indexOf("import.meta.hot.on('vite:afterUpdate'");
    expect(handlerStart, 'Could not find vite:afterUpdate HMR handler in App.tsx').toBeGreaterThanOrEqual(0);
    const scheduleStart = appSource.indexOf('hmrResyncScheduler.schedule(', handlerStart);
    expect(scheduleStart).toBeGreaterThan(handlerStart);
    expect(appSource.slice(scheduleStart)).toContain('useUpdaterStore.getState().finishLaunchCheck(');
  });

  // The hold is load-bearing: Vite applies updates one at a time and a single update
  // took up to 1.4 s, so without a vite:beforeUpdate listener holding the pending ask,
  // the 500 ms quiet timer fires mid-burst and the app re-syncs twice per burst
  // (.claude/rules/hmr-patterns.md). The listener only runs under a Vite dev server, so
  // this reads App.tsx's text, as the test above does. Red-green: delete the listener or
  // its holdWhileUpdating() call and this fails.
  it('App.tsx holds a pending re-sync from a vite:beforeUpdate listener on the shared scheduler', () => {
    const appSource = fs.readFileSync(APP_TSX, 'utf-8');

    const beforeUpdateMatch = appSource.match(/import\.meta\.hot\.on\('vite:beforeUpdate',\s*\(\)\s*=>\s*\{([\s\S]*?)\}\);/);
    expect(beforeUpdateMatch, 'Could not find a vite:beforeUpdate listener in App.tsx').toBeTruthy();
    expect(beforeUpdateMatch![1]).toContain('hmrResyncScheduler.holdWhileUpdating()');

    // The hold and the re-sync must reach the same scheduler, the imported singleton.
    expect(appSource).toMatch(/import\s*\{[^}]*\bhmrResyncScheduler\b[^}]*\}\s*from\s*'\.\/utils\/hmr-resync-scheduler'/);
    expect(appSource).toContain('hmrResyncScheduler.schedule(');
  });

  // The renderer entry has no importer and accepts nothing, so Vite answers an
  // edit to it, or to a plain module it imports, with a full page reload. That
  // destroys every live Browser pane guest and every import.meta.hot.data pin.
  // On 2026-11-23 the entry gained an import of lib/ipc-error.ts, a module some
  // fifty files import and that is edited every few weeks, and from then on each
  // of its edits reloaded the dogfood app (measured with
  // scripts/hmr-guest-probe.mjs). So a new entry import is a decision, listed here
  // with what it is. Prefer a small leaf over a module that is edited often.
  //
  // This reads the entry's own imports only. A module reached through one of them
  // reloads the page too when nothing between accepts it; that part is measured
  // with the probe, not scanned.
  it('the renderer entry imports only the modules listed for it', () => {
    const ENTRY_IMPORTS: Record<string, string> = {
      './App': 'the app root, a component module and so a Fast Refresh boundary',
      './i18n': 'activates the session language before the first render',
      '../shared/i18n/locales': 'the source locale constant',
      './components/ErrorBoundary': 'the root boundary, a component module',
      './pop-out/read-descriptor': 'tells a pop-out window from the main one',
      './pop-out/PopOutSurfaceRoot': 'the pop-out root, a component module',
      './error-reporting': 'installs the error handlers before anything renders',
      '../shared/error-reporting/reported-failure-marker': 'a small leaf with rejectionMessage; lib/ipc-error.ts re-exports it and must not be imported here',
      './index.css': 'the stylesheet, which Vite hot-swaps on its own',
    };
    expectOnlyListedImports({
      file: 'src/renderer/index.tsx',
      listName: 'ENTRY_IMPORTS',
      allowlist: ENTRY_IMPORTS,
      knownImport: './App',
      unlistedHelp:
        `An edit to a plain module the entry imports reloads the whole dev app. Import a small leaf\n` +
        `instead, or add the module to ENTRY_IMPORTS with what it is:`,
    });
  });

  // The whole-window boundary is a class, and Fast Refresh remounts a class
  // whenever its module is re-evaluated. It wraps the whole window, so that
  // remount takes every task window and every Browser pane guest with it: a
  // comment-only edit to ErrorBoundary.tsx destroys the guest (measured with
  // scripts/hmr-guest-probe.mjs --file src/renderer/components/ErrorBoundary.tsx).
  // An edit to a plain module it imports re-evaluates it the same way, so its
  // imports are listed here too. It imported lib/ipc-error.ts until 2026-11-23;
  // the text that needs that module is now drawn by RootRestartFailure, a function
  // component whose own module takes the update.
  it('the whole-window boundary imports only the modules listed for it', () => {
    const BOUNDARY_IMPORTS: Record<string, string> = {
      '../error-reporting': 'a type only, erased at build',
      '../utils/focused-terminals': 'releases the window\'s terminal focus when the boundary catches',
      './RootRestartFailure': 'a function component, so its module accepts its own updates',
    };
    expectOnlyListedImports({
      file: 'src/renderer/components/ErrorBoundary.tsx',
      listName: 'BOUNDARY_IMPORTS',
      allowlist: BOUNDARY_IMPORTS,
      knownImport: './RootRestartFailure',
      unlistedHelp:
        `An edit to a plain module the class boundary imports remounts the whole window in dev.\n` +
        `Draw what needs it from a function component in its own module, or list it in BOUNDARY_IMPORTS:`,
    });
  });

  // Catch new top-level mutable module state under stores/ and utils/ that
  // would silently reset on every Fast Refresh. Each such declaration must
  // either preserve itself via `import.meta.hot.dispose(` (the canonical
  // pattern in task-slice.ts, session-store.ts, hmr-flag.ts, etc.) or
  // opt out with an `// hmr-safe:` directive comment that names the reason.
  //
  // Per-variable invariant: a file having ANY dispose() block is not enough.
  // The specific variable name must appear inside the dispose callback body
  // (e.g. `data.myVar = myVar`). A blanket file-level `hasDispose` check is
  // a false-negative: it passes files where a variable is never stashed even
  // though a sibling variable is. We extract the dispose callback body and
  // require the literal token for each unprotected `let` to appear there.
  it('top-level mutable module state has HMR preservation or opt-out', () => {
    const UTILS_DIR = path.resolve(__dirname, '../../src/renderer/utils');
    const WINDOW_MANAGER_DIR = path.resolve(__dirname, '../../src/renderer/window-manager');
    // src/renderer/pop-out/ holds renderer modules too (the surface registry, the
    // popOut:changed consumer). Nothing in it needs preservation today, but it was
    // outside this scan until a push handler landed there, so the next module-scope
    // let/Map added would have shipped with no Pattern A guard.
    const POP_OUT_DIR = path.resolve(__dirname, '../../src/renderer/pop-out');
    const sourceFiles: string[] = [];
    const collect = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collect(full);
        else if (entry.isFile() && entry.name.endsWith('.ts')) sourceFiles.push(full);
      }
    };
    collect(STORES_DIR);
    collect(UTILS_DIR);
    collect(WINDOW_MANAGER_DIR);
    collect(POP_OUT_DIR);

    // Match any top-level `let` declaration (column-0 = module scope, since
    // intra-function locals are indented). The dispose-block check and the
    // per-line opt-out directive below decide whether each match is OK.
    // Standalone `null`/`undefined` initializers are excluded because there's
    // nothing to preserve until the first reassignment, and that reassignment
    // path is responsible for triggering its own preservation if needed.
    const letPattern = /^let\s+(\w+)\b[^=]*=\s*(.+?);?\s*$/gm;
    // A `const` binding can still hold MUTABLE module state: a Map/Set seeded
    // from hot.data is mutated in place for the module's whole life, so it needs
    // preservation exactly as a `let` does. A `let`-only scan silently loses the
    // declaration the moment someone converts a scalar counter into a keyed Map
    // (which is how task-slice.ts's per-task `moveGenerations` dropped out).
    // Deliberately narrow: it requires BOTH `import.meta.hot` and a collection
    // constructor, so the many Pattern-E `const preservedXStore = hot.data.x`
    // bindings (pinned by direct assignment, not a dispose stash) are not swept
    // in, and plain `const` constants are untouched.
    const hotCollectionPattern =
      /^const\s+(\w+)\b[^=]*=\s*(import\.meta\.hot[^;]*new (?:Map|Set|WeakMap)[^;]*);?\s*$/gm;
    const TRIVIAL_INITIALIZERS = new Set(['null', 'undefined', 'false', 'true']);

    // Extract all dispose callback bodies from the source. A file may have
    // multiple dispose blocks; we collect all of them and check each variable
    // against the union.
    function extractDisposeBodies(source: string): string {
      // Match `import.meta.hot.dispose((data) => { ... })` with arbitrary
      // whitespace. We need to find the matching closing brace; a simple
      // non-greedy [\s\S]*? works well enough for the code patterns in this
      // repo where dispose blocks are short and not deeply nested.
      const disposePattern = /import\.meta\.hot\.dispose\s*\(\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\}\s*\)/g;
      const bodies: string[] = [];
      let disposeMatch;
      while ((disposeMatch = disposePattern.exec(source)) !== null) {
        bodies.push(disposeMatch[1]);
      }
      return bodies.join('\n');
    }

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const source = fs.readFileSync(file, 'utf-8');
      const lines = source.split('\n');
      const disposeBodies = extractDisposeBodies(source);

      let match;
      for (const declarationPattern of [letPattern, hotCollectionPattern]) {
      declarationPattern.lastIndex = 0;
      while ((match = declarationPattern.exec(source)) !== null) {
        const name = match[1];
        const initializer = match[2].trim();
        if (TRIVIAL_INITIALIZERS.has(initializer)) continue;

        const matchIndex = match.index;
        const lineNumber = source.slice(0, matchIndex).split('\n').length;
        // Per-declaration opt-out via `// hmr-safe: <reason>` on the same line
        // or in the comment block directly above.
        if (hasOptOutMarker(lines, lineNumber - 1, 'hmr-safe')) continue;

        // Per-variable check: the variable name must appear in at least one
        // dispose callback body (e.g. `data.name = name` or `data[name]`).
        // A file-level hasDispose is insufficient - it would pass files where
        // a sibling variable is stashed but this particular one is not.
        if (disposeBodies.length > 0 && new RegExp(`\\b${name}\\b`).test(disposeBodies)) continue;

        // No dispose body references this variable AND no hmr-safe opt-out:
        // this is a violation.
        if (disposeBodies.length === 0) {
          // No dispose block at all in the file.
          const relativePath = path.relative(path.resolve(__dirname, '../..'), file).replace(/\\/g, '/');
          violations.push(`${relativePath}:${lineNumber} -> let ${name} = ${initializer}`);
        } else {
          // Has a dispose block but this variable is not stashed inside it.
          const relativePath = path.relative(path.resolve(__dirname, '../..'), file).replace(/\\/g, '/');
          violations.push(`${relativePath}:${lineNumber} -> let ${name} = ${initializer} (not stashed in dispose)`);
        }
      }
      }
    }

    expect(
      violations,
      `Top-level mutable module state lacks HMR preservation.\n` +
      `Either add an import.meta.hot.dispose() block that stashes the value into hot.data,\n` +
      `or annotate the declaration with "// hmr-safe: <reason>" if reset-on-HMR is intentional:\n` +
      violations.map((v) => `  - ${v}`).join('\n'),
    ).toHaveLength(0);
  });

  // dnd-kit's per-droppable subscriptions go stale across Vite Fast Refresh
  // while the surrounding DndContext keeps running. The fix is to re-key the
  // DndContext on every HMR cycle so the dnd-kit manager remounts cleanly.
  // This test guards against a new <DndContext> being added without that key
  // and silently regressing the dev-mode dropzone animation (or similar).
  it('every <DndContext> has key={...HmrGeneration...} for dev-mode parity', () => {
    const RENDERER_DIR = path.resolve(__dirname, '../../src/renderer');
    const sourceFiles: string[] = [];
    const collect = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collect(full);
        else if (entry.isFile() && /\.(tsx|jsx)$/.test(entry.name)) sourceFiles.push(full);
      }
    };
    collect(RENDERER_DIR);

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const rawSource = fs.readFileSync(file, 'utf-8');
      // Strip block + line comments so doc references like
      // `// Force every <DndContext> to remount...` don't false-positive.
      // We preserve line breaks (only strip content within them) so reported
      // line numbers below stay accurate.
      const source = rawSource
        .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix) => prefix + ' '.repeat(match.length - prefix.length));
      // Locate every <DndContext ...> opening tag. Two forms: same-line
      // `<DndContext ...>` and multi-line. We capture from the opening `<`
      // to the closing `>` (non-greedy) and look for a `key=` attribute in
      // that span.
      const dndContextPattern = /<DndContext\b([\s\S]*?)>/g;
      let match;
      while ((match = dndContextPattern.exec(source)) !== null) {
        const attrSpan = match[1];
        const lineNumber = source.slice(0, match.index).split('\n').length;
        // The convention is `key={hmrGeneration}` (the result of
        // useHmrGeneration()). We accept any `key=` referencing a name
        // ending in HmrGeneration to leave room for renames, but reject
        // a missing key entirely.
        const hasHmrKey = /key=\{[^}]*[Hh]mrGeneration[^}]*\}/.test(attrSpan);
        if (hasHmrKey) continue;

        const relativePath = path.relative(path.resolve(__dirname, '../..'), file).replace(/\\/g, '/');
        violations.push(`${relativePath}:${lineNumber} -> <DndContext> without key={hmrGeneration}`);
      }
    }

    expect(
      violations,
      `<DndContext> sites missing the HMR generation key.\n` +
      `Add: const hmrGeneration = useHmrGeneration(); ... <DndContext key={hmrGeneration} ...>\n` +
      `See src/renderer/utils/hmr-generation.ts and .claude/rules/hmr-patterns.md:\n` +
      violations.map((v) => `  - ${v}`).join('\n'),
    ).toHaveLength(0);
  });

  // Pattern E (single-instance store boundary). A Zustand store whose only
  // runtime export is the non-component hook is not a React Fast Refresh
  // boundary: a re-eval (a slice edit, or an edit to a store it imports) can
  // construct a SECOND store instance while a mounted view stays subscribed to
  // the first. That is the agent/MCP-created-task split-brain (the card lands in
  // the store but the board never re-renders until a full reload). Each such
  // store must pin its instance - read it from import.meta.hot.data, write it
  // back, and self-accept, so an edit to the store's own code hands the update on
  // to its importers. See .claude/rules/hmr-patterns.md.
  // Entries name the hot.data KEY, not just the file. A wildcard `\w+` read check
  // passes vacuously on any store that ALSO reads other hot.data values: session-store
  // reads its Pattern A stash (`import.meta.hot?.data?.spawnProgress` and others),
  // which would satisfy a wildcard even with the instance pin deleted outright.
  //
  // `selfAccepts` is per-store, because the self-accept is UNSAFE for a store inside
  // an import cycle: Vite answers an `invalidate()` raised from a cycle with a full
  // page reload, which destroys live Browser pane guests. session-store sits in an
  // intrinsic cycle (-> terminal-arrival-focus -> dictation-target -> back) and so
  // pins WITHOUT self-accepting. See .claude/rules/hmr-patterns.md, and
  // tests/unit/renderer-store-import-cycles.test.ts for the cycle guard itself.
  //
  // `refreshes` is the Pattern E refresh: on a re-eval, the pin hands the preserved
  // instance the new initializer (`refreshPinnedStore`), so an action a merge adds
  // reaches the live store with no reload (#1052's `requestBrowserNavigate` did
  // not). A store that refreshes keeps its mutable module state in one shared
  // object (`sharedModuleState`), so it may have no module-scope `let`: two
  // evaluations would each hold their own copy, and the old action still in
  // flight would write one while its replacement reads the other. A store that
  // does not refresh says why.
  it('instance-pinned stores read, write, self-accept, and release their listeners in one dispose (Pattern E)', () => {
    type PatternEStore =
      | { file: string; key: string; selfAccepts: boolean; refreshes: true }
      | { file: string; key: string; selfAccepts: boolean; refreshes: false; noRefreshReason: string };
    const PATTERN_E_STORES: ReadonlyArray<PatternEStore> = [
      { file: 'board-store.ts', key: 'boardStore', selfAccepts: true, refreshes: true },
      { file: 'backlog-store.ts', key: 'backlogStore', selfAccepts: true, refreshes: true },
      { file: 'project-store.ts', key: 'projectStore', selfAccepts: true, refreshes: true },
      { file: 'session-store.ts', key: 'sessionStore', selfAccepts: false, refreshes: true },
      { file: 'dictation-store.ts', key: 'dictationStore', selfAccepts: true, refreshes: true },
      { file: 'agent-drive-store.ts', key: 'agentDriveStore', selfAccepts: true, refreshes: true },
      { file: 'usage-dashboard-store.ts', key: 'usageDashboardStore', selfAccepts: true, refreshes: true },
      { file: 'pop-out-store.ts', key: 'popOutStore', selfAccepts: true, refreshes: true },
      { file: 'updater-store.ts', key: 'updaterStore', selfAccepts: true, refreshes: true },
      { file: 'monitor-store.ts', key: 'monitorStore', selfAccepts: true, refreshes: true },
      { file: 'announcements-store.ts', key: 'announcementsStore', selfAccepts: true, refreshes: true },
      { file: 'knowledge-graph-store.ts', key: 'knowledgeGraphStore', selfAccepts: true, refreshes: true },
      { file: 'workflow-store.ts', key: 'workflowStore', selfAccepts: true, refreshes: true },
      { file: 'workflows-page-store.ts', key: 'workflowsPageStore', selfAccepts: true, refreshes: true },
      { file: 'leftover-processes-store.ts', key: 'leftoverProcessesStore', selfAccepts: true, refreshes: true },
      { file: 'config-store.ts', key: 'configStore', selfAccepts: true, refreshes: true },
      { file: 'ssh-store.ts', key: 'sshStore', selfAccepts: true, refreshes: false, noRefreshReason: 'Holds a module-scope request counter and does not call refreshPinnedStore, so an action a merge adds reaches it on the next reload.' },
      { file: 'accounts-store.ts', key: 'accountsStore', selfAccepts: true, refreshes: true },
      { file: 'pr-sign-in-store.ts', key: 'prSignInStore', selfAccepts: true, refreshes: true },
      { file: 'local-artifacts-store.ts', key: 'localArtifactsStore', selfAccepts: true, refreshes: true },
    ];
    // Blank out comments but keep every newline, so a line number reported below
    // still matches the file and prose that mentions `hot.dispose` is never counted.
    const stripComments = (rawSource: string): string => rawSource
      .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix: string) => prefix + ' '.repeat(match.length - prefix.length));

    // Return the full text of every `import.meta.hot.dispose(...)` (or `hot?.dispose`)
    // call, from the opening paren to its matching close. It counts parens instead of
    // braces, so a nested `if (...) { ... }` in the callback cannot cut the body short.
    const extractDisposeCallbacks = (codeOnlySource: string): string[] => {
      const registrationPattern = /import\.meta\.hot\??\.dispose\s*\(/g;
      const callbacks: string[] = [];
      let registration: RegExpExecArray | null;
      while ((registration = registrationPattern.exec(codeOnlySource)) !== null) {
        const callbackStart = registration.index + registration[0].length;
        let cursor = callbackStart;
        let depth = 1;
        while (cursor < codeOnlySource.length && depth > 0) {
          const character = codeOnlySource[cursor];
          if (character === '(') depth += 1;
          else if (character === ')') depth -= 1;
          cursor += 1;
        }
        callbacks.push(codeOnlySource.slice(callbackStart, cursor));
      }
      return callbacks;
    };

    const violations: string[] = [];
    for (const store of PATTERN_E_STORES) {
      const { file: fileName, key, selfAccepts: mustSelfAccept } = store;
      const source = fs.readFileSync(path.join(STORES_DIR, fileName), 'utf-8');
      const codeOnlySource = stripComments(source);

      if (store.refreshes) {
        // The preserved binding is the one the pin read from hot.data.<key>.
        const preservedRead = new RegExp(`const (\\w+)[^=\\n]*=\\s*import\\.meta\\.hot\\?\\.data\\?\\.${key}\\b`).exec(codeOnlySource);
        const preservedName = preservedRead?.[1];
        const callsRefresh = preservedName !== undefined
          && new RegExp(`refreshPinnedStore\\(\\s*${preservedName}\\s*,`).test(codeOnlySource);
        if (!callsRefresh) {
          violations.push(`${fileName} (key: ${key}) -> refreshes is true, but no refreshPinnedStore(${preservedName ?? '<preserved>'}, ...) call`);
        }
        // Its module state, the slice folder included, rides one shared object.
        const sliceDirectory = path.join(STORES_DIR, fileName.replace(/\.ts$/, ''));
        const moduleFiles = [path.join(STORES_DIR, fileName)];
        if (fs.existsSync(sliceDirectory)) {
          for (const sliceFile of fs.readdirSync(sliceDirectory)) {
            if (sliceFile.endsWith('.ts')) moduleFiles.push(path.join(sliceDirectory, sliceFile));
          }
        }
        for (const moduleFile of moduleFiles) {
          const rawLines = fs.readFileSync(moduleFile, 'utf-8').split('\n');
          // A column-0 const holding a fresh Map, Set or AbortController is module
          // state that splits across evaluations just as a `let` does. A const
          // destructured FROM a sharedModuleState object does not match.
          const mutableConstPattern = /^const\s+(\w+)\s*=\s*new (Map|Set|AbortController)\(/;
          rawLines.forEach((line, lineIndex) => {
            const mutableConst = mutableConstPattern.exec(line);
            if (!mutableConst) return;
            if (hasOptOutMarker(rawLines, lineIndex, 'hmr-safe')) return;
            const relativePath = path.relative(STORES_DIR, moduleFile).replace(/\\/g, '/');
            violations.push(
              `${relativePath}:${lineIndex + 1} -> module-scope const ${mutableConst[1]} = new ${mutableConst[2]}() in a refreshing store; `
              + 'move it into the module\'s sharedModuleState object, or mark it "// hmr-safe: <reason>"',
            );
          });
          const moduleCode = stripComments(fs.readFileSync(moduleFile, 'utf-8'));
          const moduleLetPattern = /^let\s+(\w+)/gm;
          let moduleLet: RegExpExecArray | null;
          while ((moduleLet = moduleLetPattern.exec(moduleCode)) !== null) {
            const lineNumber = moduleCode.slice(0, moduleLet.index).split('\n').length;
            const relativePath = path.relative(STORES_DIR, moduleFile).replace(/\\/g, '/');
            violations.push(
              `${relativePath}:${lineNumber} -> module-scope let ${moduleLet[1]} in a refreshing store; `
              + 'move it into the module\'s sharedModuleState object',
            );
          }
        }
      } else {
        expect(store.noRefreshReason.length, `${fileName} needs a reason it does not refresh`).toBeGreaterThan(20);
        if (/refreshPinnedStore\(/.test(codeOnlySource)) {
          violations.push(`${fileName} -> refreshes is false, but the file calls refreshPinnedStore; update the entry`);
        }
      }
      const readsPreserved = new RegExp(`import\\.meta\\.hot\\?\\.data\\?\\.${key}\\b`).test(source);
      const writesPreserved = new RegExp(`import\\.meta\\.hot\\.data\\.${key}\\s*=`).test(source);
      const selfAccepts = /import\.meta\.hot\.accept\s*\(/.test(source);
      if (!readsPreserved || !writesPreserved || selfAccepts !== mustSelfAccept) {
        violations.push(
          `${fileName} (key: ${key}) -> reads:${readsPreserved} writes:${writesPreserved} `
          + `accepts:${selfAccepts} (expected accepts:${mustSelfAccept})`,
        );
      }
      // A pinned instance outlives the module that subscribed to it, so a bare
      // module-scope `useXStore.subscribe(...)` gains one more listener on every
      // update. Capture the unsubscriber and release it in import.meta.hot.dispose.
      // This regex matches only the unassigned column-0 form. The release check
      // below covers an assigned one.
      const bareSubscribe = /^use\w+Store\.subscribe\(/m.exec(source);
      if (bareSubscribe) {
        const lineNumber = source.slice(0, bareSubscribe.index).split('\n').length;
        violations.push(
          `${fileName}:${lineNumber} -> module-scope subscribe on a pinned store is never released; `
          + 'assign its unsubscriber and call it in import.meta.hot.dispose',
        );
      }

      // Vite keeps ONE dispose callback per module. A later `hot.dispose` call replaces
      // the earlier one in a map, so the first callback never runs. Two registrations
      // in a pinned store therefore switch off whichever teardown was registered first,
      // and its listener stacks up on every update. Keep every stash and teardown in a
      // single callback. Scoped to the pinned stores on purpose.
      const disposeCallbacks = extractDisposeCallbacks(codeOnlySource);
      if (disposeCallbacks.length > 1) {
        violations.push(
          `${fileName} -> ${disposeCallbacks.length} import.meta.hot.dispose registrations; `
          + 'Vite keeps only the last one per module, so merge them into one callback',
        );
      }

      // Capturing an unsubscriber is not enough. A `const unsubscribeX = useXStore.subscribe(...)`
      // that no dispose ever calls still stacks one listener per update, exactly like
      // the bare form. Every captured name must be called inside the dispose callback.
      const disposeText = disposeCallbacks.join('\n');
      const capturedSubscribePattern = /^(?:const|let)\s+(\w+)\s*=\s*use\w+Store\.subscribe\(/gm;
      let capturedSubscribe: RegExpExecArray | null;
      while ((capturedSubscribe = capturedSubscribePattern.exec(codeOnlySource)) !== null) {
        const unsubscriberName = capturedSubscribe[1];
        const isReleased = new RegExp(`\\b${unsubscriberName}\\s*(?:\\?\\.)?\\(`).test(disposeText);
        if (!isReleased) {
          const lineNumber = codeOnlySource.slice(0, capturedSubscribe.index).split('\n').length;
          violations.push(
            `${fileName}:${lineNumber} -> ${unsubscriberName}() is never called in import.meta.hot.dispose; `
            + 'a captured unsubscriber that is not released still stacks a listener per update',
          );
        }
      }
    }

    // window-store.ts (under window-manager/store/, not the Zustand stores/ dir) is
    // also a Pattern E boundary: it builds THREE layer instances and pins ALL of
    // them (boardWindowManager + commandWindowManager + monitorWindowManager) in
    // import.meta.hot.data, then self-accepts. Guard them here so a later edit that
    // drops a pin is caught mechanically, not only at runtime (a split-brain second
    // store makes that layer's windows vanish on every save while dogfooding). It
    // reads via `const HMR_DATA = import.meta.hot?.data`, so the read check is
    // looser than the stores/ ones above.
    const WINDOW_MANAGER_STORE = path.resolve(
      __dirname,
      '../../src/renderer/window-manager/store/window-store.ts',
    );
    const windowStoreSource = fs.readFileSync(WINDOW_MANAGER_STORE, 'utf-8');
    const windowStoreReads = /import\.meta\.hot\?\.data/.test(windowStoreSource);
    const windowStoreWritesBoard = /import\.meta\.hot\.data\.boardWindowManager\s*=/.test(windowStoreSource);
    const windowStoreWritesCommand = /import\.meta\.hot\.data\.commandWindowManager\s*=/.test(windowStoreSource);
    const windowStoreWritesMonitor = /import\.meta\.hot\.data\.monitorWindowManager\s*=/.test(windowStoreSource);
    const windowStoreWritesKnowledgeGraph = /import\.meta\.hot\.data\.knowledgeGraphWindowManager\s*=/.test(windowStoreSource);
    const windowStoreAccepts = /import\.meta\.hot\.accept\s*\(/.test(windowStoreSource);
    // The refresh runs per pinned layer, with that layer's own id counters, so a
    // refreshed action never mints an id an older one already handed out.
    const windowStoreRefreshes = /refreshPinnedStore\(\s*pinned\.store\s*,\s*windowStoreInitializer\(\s*options\s*,\s*pinned\.sequences\s*\)/
      .test(stripComments(windowStoreSource));
    if (
      !windowStoreReads
      || !windowStoreWritesBoard
      || !windowStoreWritesCommand
      || !windowStoreWritesMonitor
      || !windowStoreWritesKnowledgeGraph
      || !windowStoreAccepts
      || !windowStoreRefreshes
    ) {
      violations.push(
        `window-manager/store/window-store.ts -> reads:${windowStoreReads} writesBoard:${windowStoreWritesBoard} writesCommand:${windowStoreWritesCommand} writesMonitor:${windowStoreWritesMonitor} writesKnowledgeGraph:${windowStoreWritesKnowledgeGraph} accepts:${windowStoreAccepts} refreshes:${windowStoreRefreshes}`,
      );
    }

    expect(
      violations,
      `Pattern E stores must pin their Zustand instance across HMR.\n` +
      `Each must read import.meta.hot?.data?.<key>, assign import.meta.hot.data.<key> = useXStore,\n` +
      `and call import.meta.hot.accept(() => import.meta.hot.invalidate()).\n` +
      `Register at most one import.meta.hot.dispose per store, and call every captured subscribe\n` +
      `unsubscriber in it. A refreshing store calls refreshPinnedStore(<preserved>, <initializer>)\n` +
      `and keeps its module state in sharedModuleState, never in a module-scope let.\n` +
      `See .claude/rules/hmr-patterns.md (Pattern E):\n` +
      violations.map((v) => `  - ${v}`).join('\n'),
    ).toHaveLength(0);
  });
});
