import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { POP_OUT_SURFACES } from '../../src/shared/pop-out/pop-out';
import { IPC } from '../../src/shared/ipc-channels';

/**
 * Enforces .claude/rules/pop-out-surface-registry.md: every OS BrowserWindow goes
 * through the pop-out engine's two sanctioned creation sites, and every PopOutKind
 * has both a shared metadata entry and a renderer registration.
 *
 * The renderer half is checked by static text scan (not by importing the *-surface.tsx
 * modules), since those transitively pull in the full React/chart dependency tree -
 * exactly what the SurfaceDescriptor design keeps out of this lightweight unit test.
 * Mirrors tests/unit/central-embedding-engine-boundary.test.ts's scan-and-collect shape.
 */

const REPO_ROOT = path.resolve(__dirname, '../..');
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx']);
/**
 * The only files allowed to construct an OS BrowserWindow.
 *
 * The third entry is a deliberate carve-out, not creep. A browser LANE is an
 * OFFSCREEN window (`show: false`, `offscreen: true`): it is never presented to
 * the user, never persists bounds, never appears in `POP_OUT_SURFACES`, and has
 * no renderer-side surface descriptor - so routing it through the pop-out
 * manager would mean teaching that manager about a window it can never show.
 * It has its own lifecycle (owned by the agent session that opened it) and its
 * own synchronous teardown, in BOTH `shutdown.ts` and the main window's
 * `closed` handler - the second is not redundant: an offscreen window still
 * counts in `getAllWindows()`, so a lane outliving the main window stops
 * `window-all-closed` firing and `shutdown.ts` then never runs at all. Adding a
 * FOURTH entry needs the same kind of justification, not an appeal to this one,
 * and needs a main-window teardown of its own.
 */
const ALLOWED_BROWSER_WINDOW_FILES = new Set([
  'src/main/index.ts',
  'src/main/pop-out/pop-out-window-manager.ts',
  'src/main/browser/browser-lane-manager.ts',
]);

/** Drop whole-line `//` comments, so a commented-out call cannot satisfy a text check. */
function stripLineComments(source: string): string {
  return source.replace(/^[ \t]*\/\/.*$/gm, '');
}

function collectSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('pop-out surface registry', () => {
  it('constructs BrowserWindow only from the main window or the pop-out manager', () => {
    const offenders: string[] = [];
    const scanRoot = path.join(REPO_ROOT, 'src/main');
    for (const filePath of collectSourceFiles(scanRoot)) {
      const relPath = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
      if (ALLOWED_BROWSER_WINDOW_FILES.has(relPath)) continue;
      const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
      lines.forEach((line, index) => {
        if (/\bnew BrowserWindow\s*\(/.test(line)) {
          offenders.push(`${relPath}:${index + 1}`);
        }
      });
    }
    expect(
      offenders,
      `Only ${[...ALLOWED_BROWSER_WINDOW_FILES].join(', ')} may construct a BrowserWindow - ` +
      `every other window must go through the pop-out registry. Offenders:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('every declared pop-out fan-out channel is a real IPC constant', () => {
    const validChannels = new Set(Object.values(IPC));
    const offenders: string[] = [];
    for (const [kind, meta] of Object.entries(POP_OUT_SURFACES)) {
      if (meta.channels.length === 0) {
        offenders.push(`${kind}: declares zero fan-out channels`);
        continue;
      }
      for (const channel of meta.channels) {
        if (!validChannels.has(channel)) {
          offenders.push(`${kind}: channel "${channel}" is not a member of IPC`);
        }
      }
    }
    expect(offenders, `Invalid pop-out surface channel declarations:\n${offenders.join('\n')}`).toEqual([]);
  });

  /**
   * Every pop-out mounts its own push-to-talk (`WindowDictation` in the shared
   * root), and its chip shows first-use model download progress. A surface
   * that forgot the channel would sit on "Listening" with no progress while a
   * model downloads. The partial and final text are not fanned: main sends
   * those to the one window that started the session.
   */
  it('every pop-out surface receives dictation model progress', () => {
    const missing = Object.entries(POP_OUT_SURFACES)
      .filter(([, meta]) => !meta.channels.includes(IPC.TRANSCRIBE_MODEL_PROGRESS))
      .map(([kind]) => kind);
    expect(missing, 'spread DICTATION_CHANNELS into these surfaces').toEqual([]);
    // Its push-to-talk reads `enabled` and the hotkey from config, so a surface
    // without the config push keeps the binding it opened with.
    const missingConfig = Object.entries(POP_OUT_SURFACES)
      .filter(([, meta]) => !meta.channels.includes(IPC.CONFIG_CHANGED))
      .map(([kind]) => kind);
    expect(missingConfig, 'declare IPC.CONFIG_CHANGED in these surfaces').toEqual([]);
    for (const meta of Object.values(POP_OUT_SURFACES)) {
      expect(meta.channels).not.toContain(IPC.TRANSCRIBE_PARTIAL);
      expect(meta.channels).not.toContain(IPC.TRANSCRIBE_FINAL);
    }
  });

  /**
   * A pop-out renderer gets a main push ONLY if its surface declares the
   * channel (`broadcast` -> `windowsForChannel`), and it never mounts App.tsx,
   * so it has none of App's subscriptions either. Both halves have to be
   * present or the window silently shows stale state.
   *
   * The monitor surface is the case that bit: `PopOutMonitorRoot` mounts
   * `MonitorDetailLayer`, so a task detail - and its Browser pill - renders in
   * that window. The pill's alive dot reads the set of tasks holding their one
   * browser surface OFFSCREEN, which only main can see. Without the channel the
   * pill reads dark for a browser that exists, which is the invisibility the
   * whole offscreen-surface push was built to remove.
   */
  it('the monitor surface receives the offscreen-browser set, and seeds it itself', () => {
    expect(
      POP_OUT_SURFACES.monitor.channels,
      'the monitor pop-out hosts task details, so it needs the offscreen-surface push',
    ).toContain(IPC.BROWSER_OFFSCREEN_SURFACES);

    // The push alone is not enough: an offscreen surface can predate this
    // window by hours, so the bootstrap reads the set once as well. Checked by
    // text scan for the same reason the rest of this file is - importing the
    // surface module pulls the whole React tree in.
    const source = fs.readFileSync(
      path.join(__dirname, '../../src/renderer/pop-out/surfaces/monitor-surface.tsx'),
      'utf8',
    );
    expect(source, 'monitor-surface must seed the offscreen set on mount').toContain(
      'loadBrowserOffscreenTasks',
    );
    expect(source, 'monitor-surface must subscribe to the offscreen push').toContain(
      'onOffscreenSurfaces',
    );
  });

  it('every PopOutKind has both a shared metadata entry and a renderer registration', () => {
    const sharedKinds = Object.keys(POP_OUT_SURFACES).sort();

    const surfacesDir = path.join(REPO_ROOT, 'src/renderer/pop-out/surfaces');
    const surfaceFiles = fs.readdirSync(surfacesDir).filter((name) => name.endsWith('-surface.tsx'));

    const rendererKinds: string[] = [];
    const exportedDescriptorNames: string[] = [];
    for (const fileName of surfaceFiles) {
      const source = fs.readFileSync(path.join(surfacesDir, fileName), 'utf-8');
      // [a-z-]: kind literals may be hyphenated ('changes-file'); a bare [a-z]+
      // would stop at the hyphen, silently drop the kind from rendererKinds, and
      // fail the parity assertion below with a confusing shared-vs-renderer diff.
      const kindMatch = source.match(/kind:\s*'([a-z][a-z-]*)'/);
      if (kindMatch) rendererKinds.push(kindMatch[1]);
      const exportMatch = source.match(/export const (\w+):\s*SurfaceDescriptor/);
      if (exportMatch) exportedDescriptorNames.push(exportMatch[1]);
    }

    expect(
      rendererKinds.sort(),
      `POP_OUT_SURFACES (src/shared/pop-out/pop-out.ts) kinds must match the kinds declared across ` +
      `src/renderer/pop-out/surfaces/*-surface.tsx. shared=[${sharedKinds.join(',')}] renderer=[${rendererKinds.sort().join(',')}]`,
    ).toEqual(sharedKinds);

    const indexSource = fs.readFileSync(path.join(surfacesDir, 'index.ts'), 'utf-8');
    const registeredNames = [...indexSource.matchAll(/registerSurface\((\w+)\)/g)].map((match) => match[1]);
    const missingRegistrations = exportedDescriptorNames.filter((name) => !registeredNames.includes(name));
    expect(
      missingRegistrations,
      `Surface descriptor(s) exported but never passed to registerSurface() in ` +
      `src/renderer/pop-out/surfaces/index.ts: ${missingRegistrations.join(', ')}`,
    ).toEqual([]);
  });

  /**
   * The Critical bug this pins (fixed 2026-08): a browser LANE is an OFFSCREEN
   * BrowserWindow, but it is still counted by Electron's own
   * `BrowserWindow.getAllWindows()`. If the main window closes while a lane
   * survives, `window-all-closed` never fires, so `app.quit()` never fires,
   * so `before-quit` never fires - and `before-quit` is the ONLY thing that
   * runs `syncShutdownCleanup` (which is where `destroyAllLanes()` ALSO
   * lives, per the test above). Without a teardown on the main window's own
   * close, the app cannot quit at all: PTYs are never killed, session
   * records never marked suspended, DBs never closed.
   *
   * The teardown must be on 'closed', not 'close': destroying the window
   * tears down its <webview> guests, which is what fires the pane hand-off
   * (browser-lane-handoff.ts) that would otherwise construct a BRAND NEW
   * lane after the window is gone. 'close' handlers run before those guests
   * are torn down; 'closed' runs once they already are.
   */
  it('destroys every browser lane from mainWindow "closed" (not "close"), so a fresh lane cannot be constructed after teardown starts', () => {
    const indexSource = fs.readFileSync(path.join(REPO_ROOT, 'src/main/index.ts'), 'utf-8');

    const closedHandlerMatch = indexSource.match(/mainWindow\.on\('closed',\s*\(\)\s*=>\s*\{([^}]*)\}\)/);
    expect(
      closedHandlerMatch,
      `Expected to find a mainWindow.on('closed', () => { ... }) handler in src/main/index.ts`,
    ).not.toBeNull();
    expect(closedHandlerMatch?.[1] ?? '').toContain('destroyAllLanes()');

    const closeHandlerMatch = indexSource.match(/mainWindow\.on\('close',\s*\(\)\s*=>\s*\{([^}]*)\}\)/);
    expect(
      closeHandlerMatch,
      `Expected to find a mainWindow.on('close', () => { ... }) handler in src/main/index.ts`,
    ).not.toBeNull();
    // The 'close' handler owns popOutWindowManager.destroyAll() only - if
    // destroyAllLanes() moves there, the <webview> guests it tears down are
    // still alive at that point and the hand-off would resurrect a lane.
    expect(closeHandlerMatch?.[1] ?? '').not.toContain('destroyAllLanes()');
  });

  /**
   * A warm pop-out is a hidden window, so it is the same hazard as a lane: left
   * alive after the main window, it holds the window count above zero and the
   * app cannot quit. The 'close' sweep alone leaves a gap. The main window's
   * renderer is still alive between 'close' and 'closed', and an ask from it in
   * that gap could have a warm window built after the first sweep. So the
   * manager is swept in both, and told through `canPrewarm` never to build one
   * once the main window is going. src/main/index.ts cannot be imported, so
   * this reads its text.
   */
  it('sweeps the pop-out manager from mainWindow "close" and "closed", and tells it when a warm window may be built', () => {
    const indexSource = stripLineComments(fs.readFileSync(path.join(REPO_ROOT, 'src/main/index.ts'), 'utf-8'));

    const closeHandlerMatch = indexSource.match(/mainWindow\.on\('close',\s*\(\)\s*=>\s*\{([^}]*)\}\)/);
    expect(closeHandlerMatch?.[1] ?? '').toContain('popOutWindowManager.destroyAll()');
    const closedHandlerMatch = indexSource.match(/mainWindow\.on\('closed',\s*\(\)\s*=>\s*\{([^}]*)\}\)/);
    expect(
      closedHandlerMatch?.[1] ?? '',
      `mainWindow.on('closed') must call popOutWindowManager.destroyAll() too: a warm window built after the 'close' sweep is swept only there`,
    ).toContain('popOutWindowManager.destroyAll()');

    const configureCall = indexSource.match(/popOutWindowManager\.configure\(\{[\s\S]*?\n {2}\}\);/);
    expect(configureCall, 'Expected a popOutWindowManager.configure({ ... }) call in src/main/index.ts').not.toBeNull();
    expect(configureCall?.[0] ?? '').toMatch(/canPrewarm:[^\n]*isShuttingDown\(\)/);
  });

  /**
   * A kind marked `prewarm` has one window built before its params exist. Two
   * things follow. The webview switch is fixed when a window is built, so a
   * kind that needs a webview cannot be built ahead. And the warm window's page
   * has nothing to do but the kind's `prewarm`, so a kind without one would keep
   * a renderer alive that prepared nothing.
   */
  it('every prewarm kind needs no webview and has a renderer prewarm step', () => {
    const prewarmKinds = Object.entries(POP_OUT_SURFACES).filter(([, meta]) => meta.prewarm === true);
    // The scan below proves nothing if no kind is warm.
    expect(prewarmKinds.map(([kind]) => kind)).toContain('changes-file');

    for (const [kind, meta] of prewarmKinds) {
      expect(meta.needsWebview, `${kind} is prewarm, so it cannot need a webview`).toBe(false);
      const surfaceSource = stripLineComments(fs.readFileSync(
        path.join(REPO_ROOT, 'src/renderer/pop-out/surfaces', `${kind}-surface.tsx`),
        'utf-8',
      ));
      expect(surfaceSource, `${kind}-surface.tsx must declare a prewarm step`).toMatch(/^\s*prewarm:/m);
    }
  });

  /**
   * On Windows a dev window shown before `applyDevTaskbarIdentity` runs gets a
   * separate Electron-logo taskbar button. So every window that is shown to the
   * user must take the identity before its first show. src/main/index.ts cannot
   * be imported, so this is a source-text check keyed on the allowed set: a new
   * BrowserWindow site must call it or be listed here as exempt.
   */
  it('every user-visible BrowserWindow site applies the dev taskbar identity before its first show', () => {
    // A browser lane is `show: false` and offscreen: it never appears in the taskbar.
    const EXEMPT_FROM_TASKBAR_IDENTITY = new Set(['src/main/browser/browser-lane-manager.ts']);

    for (const relPath of ALLOWED_BROWSER_WINDOW_FILES) {
      if (EXEMPT_FROM_TASKBAR_IDENTITY.has(relPath)) continue;
      const source = stripLineComments(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf-8'));
      const constructionIndex = source.search(/\bnew BrowserWindow\s*\(/);
      expect(constructionIndex, `${relPath} must construct a BrowserWindow`).toBeGreaterThan(-1);
      const callIndex = source.indexOf('applyDevTaskbarIdentity(', constructionIndex);
      expect(
        callIndex,
        `${relPath} must call applyDevTaskbarIdentity( after its new BrowserWindow(, or be listed as exempt`,
      ).toBeGreaterThan(constructionIndex);
    }

    const indexSource = stripLineComments(fs.readFileSync(path.join(REPO_ROOT, 'src/main/index.ts'), 'utf-8'));
    const mainConstruction = indexSource.indexOf('mainWindow = new BrowserWindow(');
    const identityCall = indexSource.indexOf('applyDevTaskbarIdentity(mainWindow)');
    const firstShowHook = indexSource.indexOf("mainWindow.once('ready-to-show'");
    expect(mainConstruction, 'main window construction').toBeGreaterThan(-1);
    expect(identityCall, 'main window must take the dev taskbar identity').toBeGreaterThan(mainConstruction);
    expect(firstShowHook, 'main window ready-to-show hook').toBeGreaterThan(identityCall);
  });
});
