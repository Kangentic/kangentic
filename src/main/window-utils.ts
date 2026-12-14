import path from 'node:path';
import fs from 'node:fs';
import { app, nativeTheme, screen, type BrowserWindow } from 'electron';
import { PATHS } from './config/paths';
import { DEFAULT_CONFIG, THEME_BACKGROUNDS, resolveTheme } from '../shared/types';
import type { AppConfig, ThemeChoice } from '../shared/types';
import type { PopOutKind } from '../shared/pop-out/pop-out';
import type { ConfigManager } from './config/config-manager';

/**
 * Resolve the launch background from the config file's theme choice, the same way the
 * renderer resolves what it paints (`resolveTheme`): a follow-system config reads the
 * OS appearance off `nativeTheme`. The global file only; no project is open yet.
 */
export function resolveBackgroundColor(): string {
  try {
    const raw = fs.readFileSync(PATHS.configFile, 'utf-8');
    const saved = JSON.parse(raw) as Partial<ThemeChoice>;
    const choice: ThemeChoice = {
      theme: saved.theme ?? DEFAULT_CONFIG.theme,
      themeFollowsSystem: saved.themeFollowsSystem ?? DEFAULT_CONFIG.themeFollowsSystem,
      themeLight: saved.themeLight ?? DEFAULT_CONFIG.themeLight,
      themeDark: saved.themeDark ?? DEFAULT_CONFIG.themeDark,
    };
    const theme = resolveTheme(choice, nativeTheme.shouldUseDarkColors);
    if (theme in THEME_BACKGROUNDS) {
      return THEME_BACKGROUNDS[theme];
    }
  } catch {
    // Config file missing or malformed - use default
  }
  return '#18181b';
}

/** Resolve the application icon path based on platform and packaging state. */
export function resolveIconPath(): string {
  const iconFilename = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  return app.isPackaged
    ? path.join(process.resourcesPath, iconFilename)
    : path.join(app.getAppPath(), 'node_modules', '@kangentic', 'branding', 'resources', 'desktop', iconFilename);
}

/** The process AUMID of an unpackaged build. */
export const DEV_PROCESS_AUMID = 'com.kangentic.dev';

/**
 * Give a dev window its own Windows taskbar ID. Call it before the window's first show.
 *
 * Electron writes `Electron.lnk` for the process AUMID with no icon. A window that shares
 * that AUMID matches the shortcut, and the match outranks `setIcon`, so the taskbar button
 * shows the Electron logo. No shortcut matches this ID, so the window's own icon paints. A
 * bare `appId` is enough, and windows with the same ID share one taskbar group. A window
 * with its own taskbar button that skips this call gets a separate Electron-logo button.
 *
 * A packaged window stays on the process AUMID, `com.kangentic.app`, which matches the
 * installer's shortcut and any pin. The process AUMID is left alone in dev because toasts
 * use it. `setAppDetails` is Windows only.
 */
export function applyDevTaskbarIdentity(window: BrowserWindow): void {
  if (process.platform === 'win32' && !app.isPackaged) {
    window.setAppDetails({ appId: 'com.kangentic.dev.window' });
  }
}

/** Resolve the renderer's built index.html for a given Vite build name (production
 *  loadFile path, no dev server). Prefers the esbuild layout (`./renderer/`); falls back
 *  to the legacy Forge layout (`../renderer/`) if the standalone path is missing (a stale
 *  `.vite/renderer/` dev-cache directory can survive a fresh `npm run build`). Shared by
 *  the main window and every pop-out window so both resolve identically. */
export function resolveRendererIndexPath(viteName: string): string {
  const standalonePath = path.join(__dirname, `renderer/${viteName}/index.html`);
  const legacyPath = path.join(__dirname, `../renderer/${viteName}/index.html`);
  return fs.existsSync(standalonePath) ? standalonePath : legacyPath;
}

/**
 * Compute the main window's OS/taskbar title.
 *
 * Pure: the caller resolves `appLabel` ("Kangentic (dev)" vs "Kangentic") from the
 * build-time `__KANGENTIC_DEV__` constant AT THE CALL SITE, not in here. Two reasons:
 * that identifier is an esbuild `define` and does not exist as a runtime global under
 * vitest; and, more load-bearingly, esbuild's dead-code elimination folds a direct
 * `__KANGENTIC_DEV__ ? 'Kangentic (dev)' : 'Kangentic'` reference to the `false` branch
 * and drops the "(dev)" string literal from the production bundle entirely - but only
 * at the reference site itself. Moving that ternary in here would make it read a plain
 * `boolean` parameter instead, which esbuild cannot fold across the module boundary, so
 * the literal would ship (dead, unreachable, but present) in every production build.
 * Keep the ternary inline at the call site in index.ts; this function only composes the
 * already-resolved label with the worktree/preview logic.
 *
 * `resolvePreviewTaskTitle` is a thunk so it is invoked only when a worktree is actually
 * detected, preserving the original call site's laziness (that resolver does a real, if
 * best-effort, DB lookup).
 *
 * Outside a worktree, the title is just `appLabel` - in production that already matches
 * what index.html's static <title> shows, so setTitle restates rather than changes that
 * case.
 *
 * Inside a worktree, a resolved preview task label (`#<id> - <title>`) wins outright with
 * NO `appLabel` prefix - Windows already groups the thumbnail under the Kangentic taskbar
 * group, so repeating the app name there only pushes the part that identifies the window
 * past the edge of the thumbnail. Otherwise it falls back to "<appLabel> - #<id>", with the
 * number read from the worktree's task row (`resolveWorktreeTaskNumber`, also a thunk, also
 * a DB read). A folder name is not the number: a task that adopted a spare worktree lives in
 * `spare_<8 hex>` for good. Only when the row cannot be read does the folder itself show: a
 * purely-numeric folder (the task's display_id) as "#<id>", anything else verbatim.
 */
export function computeWindowTitle(
  appLabel: string,
  cwd: string | null,
  resolvePreviewTaskTitle: () => string | null,
  resolveWorktreeTaskNumber: () => number | null = () => null,
): string {
  const worktreeMatch = cwd ? cwd.replace(/\\/g, '/').match(/\.kangentic\/worktrees\/([^/]+)/) : null;
  if (!worktreeMatch) return appLabel;
  const previewLabel = resolvePreviewTaskTitle();
  if (previewLabel) return previewLabel;
  const taskNumber = resolveWorktreeTaskNumber();
  if (taskNumber !== null) return `${appLabel} - #${taskNumber}`;
  const folderName = worktreeMatch[1];
  const folderLabel = /^\d+$/.test(folderName) ? `#${folderName}` : folderName;
  return `${appLabel} - ${folderLabel}`;
}

/** Read saved window bounds from config, with screen-boundary validation. */
export function resolveWindowBounds(): { x: number; y: number; width: number; height: number; maximized: boolean } | null {
  try {
    const raw = fs.readFileSync(PATHS.configFile, 'utf-8');
    const config = JSON.parse(raw) as Partial<AppConfig>;
    if (!config.restoreWindowPosition || !config.windowBounds) return null;
    const { x, y, width, height } = config.windowBounds;
    if (width < 400 || height < 300) return null;
    // Verify the window overlaps at least one display (e.g. external monitor disconnected)
    const displays = screen.getAllDisplays();
    const overlapsDisplay = displays.some((display) => {
      const { x: displayX, y: displayY, width: displayWidth, height: displayHeight } = display.bounds;
      return x < displayX + displayWidth && x + width > displayX
        && y < displayY + displayHeight && y + height > displayY;
    });
    if (!overlapsDisplay) return null;
    return { x, y, width, height, maximized: config.windowMaximized ?? false };
  } catch {
    return null;
  }
}

/** Read saved bounds for a detached pop-out surface (keyed by kind), with the same
 *  screen-boundary validation as resolveWindowBounds (falls back to the surface's default
 *  bounds when the saved display no longer overlaps any connected display). */
export function resolvePopOutBounds(kind: PopOutKind): { x: number; y: number; width: number; height: number; maximized: boolean } | null {
  try {
    const raw = fs.readFileSync(PATHS.configFile, 'utf-8');
    const config = JSON.parse(raw) as Partial<AppConfig>;
    if (!config.restoreWindowPosition) return null;
    const saved = config.popOutBounds?.[kind];
    if (!saved) return null;
    const { x, y, width, height } = saved.bounds;
    if (width < 320 || height < 240) return null;
    const displays = screen.getAllDisplays();
    const overlapsDisplay = displays.some((display) => {
      const { x: displayX, y: displayY, width: displayWidth, height: displayHeight } = display.bounds;
      return x < displayX + displayWidth && x + width > displayX
        && y < displayY + displayHeight && y + height > displayY;
    });
    if (!overlapsDisplay) return null;
    return { x, y, width, height, maximized: saved.maximized };
  } catch {
    return null;
  }
}

/** Debounced-caller-safe write of a pop-out surface's bounds. Read-merge-write so sibling
 *  kinds are preserved regardless of AppConfig merge semantics for the popOutBounds
 *  dictionary. Mirrors the maximized/non-maximized split of the main window's saveBounds. */
export function savePopOutBounds(kind: PopOutKind, win: BrowserWindow, configManager: ConfigManager): void {
  if (win.isDestroyed() || win.isMinimized()) return;
  const current = configManager.load().popOutBounds ?? {};
  if (win.isMaximized()) {
    const previous = current[kind];
    if (!previous) return;
    configManager.save({ popOutBounds: { ...current, [kind]: { ...previous, maximized: true } } });
    return;
  }
  const bounds = win.getBounds();
  const displayId = screen.getDisplayMatching(bounds).id;
  configManager.save({ popOutBounds: { ...current, [kind]: { bounds, displayId, maximized: false } } });
}
