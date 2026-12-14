/**
 * Unit tests for PopOutWindowManager.open() (src/main/pop-out/pop-out-window-manager.ts) -
 * the only other place besides createWindow() allowed to construct a real OS BrowserWindow
 * (see .claude/rules/pop-out-surface-registry.md). Electron's BrowserWindow / nativeImage /
 * screen, and the window-utils bounds/icon helpers, are mocked so this suite is pure Node.
 * POP_OUT_SURFACES, resolveSurfaceTitle, and cascadePopOutPosition are the REAL,
 * already-unit-tested pure modules (see pop-out-cascade.test.ts), so these tests pin only
 * the wiring between them and the constructed window, not their own math.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PopOutChangesFileParams } from '../../src/shared/pop-out/pop-out';

// vi.mock() calls are hoisted above every other statement in this file, so any
// outer variable a factory references must be declared through vi.hoisted() -
// otherwise the factory would run before its own `const` initializer.
const { mockApplyDevTaskbarIdentity, mockResolveBackgroundColor, mockResolveIconPath, mockResolveRendererIndexPath, mockResolvePopOutBounds, mockSavePopOutBounds, mockTrackFeatureUsed, mockIsErrorReportingActive, mockReportHandledError } = vi.hoisted(() => ({
  mockReportHandledError: vi.fn(),
  mockApplyDevTaskbarIdentity: vi.fn(),
  mockResolveBackgroundColor: vi.fn(() => '#18181b'),
  mockResolveIconPath: vi.fn(() => '/mock/icon.png'),
  mockResolveRendererIndexPath: vi.fn(() => '/mock/renderer/index.html'),
  mockResolvePopOutBounds: vi.fn(
    (): { x: number; y: number; width: number; height: number; maximized: boolean } | null => null,
  ),
  mockSavePopOutBounds: vi.fn(),
  mockTrackFeatureUsed: vi.fn(),
  mockIsErrorReportingActive: vi.fn(() => false),
}));

vi.mock('../../src/main/window-utils', () => ({
  applyDevTaskbarIdentity: mockApplyDevTaskbarIdentity,
  resolveBackgroundColor: mockResolveBackgroundColor,
  resolveIconPath: mockResolveIconPath,
  resolveRendererIndexPath: mockResolveRendererIndexPath,
  resolvePopOutBounds: mockResolvePopOutBounds,
  savePopOutBounds: mockSavePopOutBounds,
}));
vi.mock('../../src/main/analytics/usage', () => ({
  trackFeatureUsed: mockTrackFeatureUsed,
}));
vi.mock('../../src/main/platform/show-minimized-inactive', () => ({
  showMinimizedInactive: vi.fn(),
}));
vi.mock('../../src/main/analytics/error-reporting', () => ({
  isErrorReportingActive: mockIsErrorReportingActive,
  reportHandledError: mockReportHandledError,
}));

const { MOCK_WORK_AREA, MOCK_DEFAULT_POSITION, mockGetAllDisplays } = vi.hoisted(() => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  return {
    MOCK_WORK_AREA: workArea,
    MOCK_DEFAULT_POSITION: { x: 110, y: 90 },
    mockGetAllDisplays: vi.fn(
      (): Array<{ bounds: typeof workArea; workArea: typeof workArea }> => [{ bounds: workArea, workArea }],
    ),
  };
});

vi.mock('electron', () => {
  const { EventEmitter } = require('node:events');

  let nextWebContentsId = 1;

  class MockWebContents extends EventEmitter {
    id = nextWebContentsId++;
    send = vi.fn();
    loadingMainFrame = false;
    isLoadingMainFrame = vi.fn(() => this.loadingMainFrame);
  }

  class MockBrowserWindow extends EventEmitter {
    /** Every window constructed, in order, so a test can reach the warm one,
     *  which open() never returns. Emptied by the tests that read it. */
    static instances: MockBrowserWindow[] = [];
    options: Record<string, unknown>;
    webContents: MockWebContents;
    setTitle = vi.fn();
    setBackgroundColor = vi.fn();
    // Electron tells the window's own listeners about a programmatic resize too.
    setBounds = vi.fn((bounds: { x: number; y: number; width: number; height: number }) => {
      this.bounds = { ...bounds };
      this.emit('resize');
    });
    setIcon = vi.fn();
    loadURL = vi.fn();
    loadFile = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    show = vi.fn();
    showInactive = vi.fn();
    minimize = vi.fn(() => {
      this.minimized = true;
    });
    maximize = vi.fn(() => {
      this.maximized = true;
    });
    setPosition = vi.fn((x: number, y: number) => {
      this.bounds = { ...this.bounds, x, y };
    });
    private destroyed = false;
    private minimized = false;
    private maximized = false;
    private bounds: { x: number; y: number; width: number; height: number };

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      this.webContents = new MockWebContents();
      MockBrowserWindow.instances.push(this);
      this.bounds = {
        x: typeof options.x === 'number' ? options.x : MOCK_DEFAULT_POSITION.x,
        y: typeof options.y === 'number' ? options.y : MOCK_DEFAULT_POSITION.y,
        width: typeof options.width === 'number' ? options.width : 900,
        height: typeof options.height === 'number' ? options.height : 700,
      };
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }
    isMinimized(): boolean {
      return this.minimized;
    }
    isMaximized(): boolean {
      return this.maximized;
    }
    getBounds() {
      return this.bounds;
    }
    close(): void {
      this.destroy();
    }
    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    nativeImage: { createFromPath: vi.fn(() => ({})) },
    screen: {
      getDisplayMatching: vi.fn(() => ({ workArea: MOCK_WORK_AREA })),
      getAllDisplays: mockGetAllDisplays,
    },
    // Read by readDisplayServer on Linux, where CI runs.
    app: { commandLine: { getSwitchValue: vi.fn(() => '') } },
  };
});

import { app, BrowserWindow, screen } from 'electron';
import {
  PopOutWindowManager,
  PREWARM_BUILD_DELAY_MS,
  PREWARM_FAILURE_LIMIT,
  PREWARM_LINGER_MS,
} from '../../src/main/pop-out/pop-out-window-manager';
import { POP_OUT_SURFACES, POPOUT_ARG_PREFIX, POPOUT_WARM_ARG_PREFIX, resolveSurfaceTitle } from '../../src/shared/pop-out/pop-out';
import { cascadePopOutPosition } from '../../src/main/pop-out/cascade';
import { initMainI18n } from '../../src/main/i18n/main-i18n';
import { readLocaleArgument } from '../../src/shared/i18n/locales';
import { IPC } from '../../src/shared/ipc-channels';
import { showMinimizedInactive } from '../../src/main/platform/show-minimized-inactive';

/** Shape of the mocked BrowserWindow beyond the real Electron interface, so
 *  tests can inspect the constructor options and the position/maximize spies
 *  without importing the mock class itself. */
interface MockBrowserWindowLike {
  options: Record<string, unknown>;
  setPosition: ReturnType<typeof vi.fn>;
  maximize: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  getBounds: () => { x: number; y: number; width: number; height: number };
  emit: (event: string, ...args: unknown[]) => boolean;
}

function asMockWindow(win: unknown): MockBrowserWindowLike {
  return win as unknown as MockBrowserWindowLike;
}

function makeChangesFileParams(overrides: Partial<PopOutChangesFileParams> = {}): PopOutChangesFileParams {
  return {
    taskId: 'task-1',
    projectId: 'project-1',
    filePath: 'src/component.tsx',
    projectPath: 'C:\\Users\\dev\\repo',
    baseBranch: 'main',
    status: 'M',
    binary: false,
    taskDisplayId: 1,
    taskTitle: 'Sample task',
    ...overrides,
  };
}

describe('PopOutWindowManager.open()', () => {
  let manager: PopOutWindowManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    manager = new PopOutWindowManager();
    const openContext: Parameters<typeof manager.configure>[0] = {
      devServerUrl: null,
      viteName: 'main_window',
      preloadPath: '/mock/preload.js',
      onOpenSetChanged: vi.fn(),
      getConfigManager: vi.fn(),
    } as unknown as Parameters<typeof manager.configure>[0];
    manager.configure(openContext);
  });

  it('returns null at the maxInstances cap for "changes-file" (the 9th open), while every below-cap open returns a window', () => {
    expect(POP_OUT_SURFACES['changes-file'].maxInstances).toBe(8);

    const openedWindows = [];
    for (let fileIndex = 0; fileIndex < 8; fileIndex += 1) {
      const params = makeChangesFileParams({ filePath: `src/file-${fileIndex}.tsx` });
      const win = manager.open('changes-file', params);
      expect(win, `open #${fileIndex + 1} (below cap) should return a window`).not.toBeNull();
      openedWindows.push(win);
    }

    const ninthParams = makeChangesFileParams({ filePath: 'src/file-8.tsx' });
    const ninthWindow = manager.open('changes-file', ninthParams);
    expect(ninthWindow).toBeNull();
  });

  it('gives a pop-out the dev taskbar identity before it is shown', () => {
    const popOutWindow = asMockWindow(manager.open('changes-file', makeChangesFileParams()));
    popOutWindow.emit('ready-to-show');

    expect(mockApplyDevTaskbarIdentity).toHaveBeenCalledWith(popOutWindow);
    expect(popOutWindow.show).toHaveBeenCalledTimes(1);
    expect(mockApplyDevTaskbarIdentity.mock.invocationCallOrder[0])
      .toBeLessThan(popOutWindow.show.mock.invocationCallOrder[0]);
  });

  it('ends a held push-to-talk in the pop-out that lost OS focus, and in no other window', () => {
    // Each pop-out runs its own push-to-talk, and a release after the window
    // lost focus lands anywhere and tells nobody.
    const blurred = manager.open('browser', { taskId: 'task-1', projectId: 'project-1' });
    const other = manager.open('browser', { taskId: 'task-2', projectId: 'project-1' });
    const sendOf = (win: unknown) => (win as { webContents: { send: ReturnType<typeof vi.fn> } }).webContents.send;

    asMockWindow(blurred).emit('blur');

    expect(sendOf(blurred)).toHaveBeenCalledWith(IPC.TRANSCRIBE_WINDOW_BLUR);
    expect(sendOf(other)).not.toHaveBeenCalledWith(IPC.TRANSCRIBE_WINDOW_BLUR);
  });

  it('applies the cascade offset via setPosition for the 2nd window of a kind, but not for the 1st', () => {
    const firstParams = makeChangesFileParams({ filePath: 'src/first.tsx' });
    const firstWindow = asMockWindow(manager.open('changes-file', firstParams));
    expect(firstWindow.setPosition).not.toHaveBeenCalled();

    const secondParams = makeChangesFileParams({ filePath: 'src/second.tsx' });
    const secondWindow = asMockWindow(manager.open('changes-file', secondParams));

    const expectedPosition = cascadePopOutPosition(
      { ...MOCK_DEFAULT_POSITION, width: 900, height: 700 },
      1,
      MOCK_WORK_AREA,
    );
    expect(secondWindow.setPosition).toHaveBeenCalledWith(expectedPosition.x, expectedPosition.y);
  });

  it('an open that names no opener maximizes on reveal only when the saved state says so', () => {
    mockResolvePopOutBounds.mockReturnValue(null);
    const noSavedBoundsWindow = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/no-saved-bounds.tsx' })));
    noSavedBoundsWindow.emit('ready-to-show');
    expect(noSavedBoundsWindow.maximize).not.toHaveBeenCalled();

    mockResolvePopOutBounds.mockReturnValue({ x: 10, y: 10, width: 900, height: 700, maximized: true });
    const savedMaximizedWindow = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/saved-maximized.tsx' })));
    savedMaximizedWindow.emit('ready-to-show');
    expect(savedMaximizedWindow.maximize).toHaveBeenCalledTimes(1);
  });

  it('reports only a main-frame did-fail-load that is not ERR_ABORTED, and the earlier events do not use the listener up', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const popOutWindow = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/fail-load.tsx' })));
    const webContents = (popOutWindow as unknown as { webContents: { emit: (event: string, ...args: unknown[]) => boolean } }).webContents;

    // A subframe failure, then Chromium's ERR_ABORTED on the main frame: neither is the page failing.
    webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://localhost/frame', false);
    webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://localhost/page', true);
    expect(mockReportHandledError).not.toHaveBeenCalled();
    expect(popOutWindow.show).not.toHaveBeenCalled();

    webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///mock/renderer/index.html', true);
    expect(mockReportHandledError).toHaveBeenCalledTimes(1);
    const [sent, tags] = mockReportHandledError.mock.calls[0] as [Error, Record<string, string>];
    expect(tags).toMatchObject({ kind: 'changes-file', error_code: '-6' });
    expect(JSON.stringify([sent.message, tags])).not.toContain('file:///');
    expect(popOutWindow.show).toHaveBeenCalledTimes(1);
  });

  it('does not maximize on reveal when saved bounds exist and are not maximized', () => {
    mockResolvePopOutBounds.mockReturnValue({ x: 10, y: 10, width: 900, height: 700, maximized: false });
    const savedBoundsParams = makeChangesFileParams({ filePath: 'src/saved-bounds.tsx' });
    const savedBoundsWindow = asMockWindow(manager.open('changes-file', savedBoundsParams));
    savedBoundsWindow.emit('ready-to-show');
    expect(savedBoundsWindow.maximize).not.toHaveBeenCalled();
  });

  it('sets the BrowserWindow title to resolveSurfaceTitle(meta, params)', () => {
    const params = makeChangesFileParams({ filePath: 'src/titled.tsx', taskDisplayId: 42, taskTitle: 'Fix the thing' });
    const win = asMockWindow(manager.open('changes-file', params));

    const expectedTitle = resolveSurfaceTitle(POP_OUT_SURFACES['changes-file'], params);
    expect(win.options.title).toBe(expectedTitle);
  });

  it('throws when opening "changes-file" without a string filePath', () => {
    const paramsWithoutFilePath = {
      taskId: 'task-1',
      projectId: 'project-1',
    } as unknown as PopOutChangesFileParams;

    // Matches the guard's own error text, not just any throw - resolveTitle's
    // `filePath.split('/')` would ALSO throw (a TypeError on undefined) if the
    // dedicated guard were removed, so a bare `.toThrow()` would pass either
    // way and prove nothing about the guard itself.
    expect(() => manager.open('changes-file', paramsWithoutFilePath)).toThrow(/requires a filePath param/);
  });

  /**
   * A project-scoped surface takes a project and no task. Neither the task nor
   * the global check catches a bad one: params with no project id pass the
   * global check, and params naming a task pass as a task's.
   */
  describe('the project-scoped "command-terminal" surface', () => {
    it('opens one window per project, titled by the project name', () => {
      const win = asMockWindow(manager.open('command-terminal', { projectId: 'project-1', projectName: 'Kangentic' }));

      expect(win.options.title).toBe('Command Terminal - Kangentic');
      expect(manager.open('command-terminal', { projectId: 'project-1', projectName: 'Renamed' })).toBe(win);
      expect(manager.listOpenKeys()).toEqual(['command-terminal:project-1']);
    });

    it.each([
      ['no project id', { projectName: 'Kangentic' }],
      ['an empty project id', { projectId: '', projectName: 'Kangentic' }],
      ['a task', { projectId: 'project-1', projectName: 'Kangentic', taskId: 'task-1' }],
      ['no params', {}],
    ])('throws for params with %s', (_case, params) => {
      expect(() => manager.open('command-terminal', params as never)).toThrow(/requires \{ projectId, projectName \}/);
    });

    describe('focus(kind, params, session): revealing a terminal in the open window', () => {
      const params = { projectId: 'project-1', projectName: 'Kangentic' };
      const terminal = { id: 'session-1', projectId: 'project-1', commandTerminalSlot: 'slot-2' } as never;
      type WindowWithContents = MockBrowserWindowLike & {
        webContents: { send: ReturnType<typeof vi.fn>; loadingMainFrame: boolean };
        focus: ReturnType<typeof vi.fn>;
      };

      it('sends the session to the window at once when its page is loaded, then focuses it', () => {
        const win = manager.open('command-terminal', params) as unknown as WindowWithContents;
        win.webContents.send.mockClear();
        win.focus.mockClear();

        expect(manager.focus('command-terminal', params, terminal)).toBe(true);

        expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC.POPOUT_COMMAND_TERMINAL_REVEAL, terminal);
        expect(win.focus).toHaveBeenCalledTimes(1);
      });

      it('holds the reveal until did-finish-load while the page is still loading, and sends it once', () => {
        const win = manager.open('command-terminal', params) as unknown as WindowWithContents;
        win.webContents.send.mockClear();
        win.webContents.loadingMainFrame = true;

        expect(manager.focus('command-terminal', params, terminal)).toBe(true);
        expect(win.webContents.send).not.toHaveBeenCalledWith(IPC.POPOUT_COMMAND_TERMINAL_REVEAL, expect.anything());

        (win.webContents as unknown as { emit: (event: string) => boolean }).emit('did-finish-load');
        (win.webContents as unknown as { emit: (event: string) => boolean }).emit('did-finish-load');
        const reveals = win.webContents.send.mock.calls.filter((call) => call[0] === IPC.POPOUT_COMMAND_TERMINAL_REVEAL);
        expect(reveals).toEqual([[IPC.POPOUT_COMMAND_TERMINAL_REVEAL, terminal]]);
      });

      it('drops a held reveal when the page fails to load, so a later load shows no stale terminal', () => {
        const win = manager.open('command-terminal', params) as unknown as WindowWithContents;
        win.webContents.send.mockClear();
        win.webContents.loadingMainFrame = true;
        manager.focus('command-terminal', params, terminal);

        const contents = win.webContents as unknown as { emit: (event: string) => boolean };
        contents.emit('did-fail-load');
        contents.emit('did-finish-load');
        const reveals = win.webContents.send.mock.calls.filter((call) => call[0] === IPC.POPOUT_COMMAND_TERMINAL_REVEAL);
        expect(reveals).toEqual([]);
      });

      it('sends no reveal for a plain focus, and returns false for a window that is not open', () => {
        const win = manager.open('command-terminal', params) as unknown as WindowWithContents;
        win.webContents.send.mockClear();
        expect(manager.focus('command-terminal', params)).toBe(true);
        expect(win.webContents.send).not.toHaveBeenCalledWith(IPC.POPOUT_COMMAND_TERMINAL_REVEAL, expect.anything());

        expect(manager.focus('command-terminal', { projectId: 'other', projectName: 'Other' }, terminal)).toBe(false);
      });
    });
  });

  /**
   * `--kangentic-error-reporting` is how the renderer's Sentry.init() call
   * agrees with main's single Sentry decision (mirrors createWindow() in
   * index.ts). A pop-out window that omits it while error reporting is
   * active would silently ship with no renderer Sentry.
   */
  describe('renderer boot flags (additionalArguments)', () => {
    function additionalArgumentsOf(win: unknown): string[] {
      const options = asMockWindow(win).options as { webPreferences?: { additionalArguments?: string[] } };
      return options.webPreferences?.additionalArguments ?? [];
    }

    it('includes --kangentic-error-reporting when Sentry is active, alongside the descriptor arg', () => {
      mockIsErrorReportingActive.mockReturnValue(true);
      const params = makeChangesFileParams({ filePath: 'src/error-reporting-on.tsx' });
      const win = manager.open('changes-file', params);

      const args = additionalArgumentsOf(win);
      expect(args).toContain('--kangentic-error-reporting');
      // The flag must not clobber the existing descriptor argument the pop-out
      // renderer reads its kind/params from.
      expect(args.some((arg) => arg.startsWith(POPOUT_ARG_PREFIX))).toBe(true);
    });

    it('omits the flag when Sentry did not initialize', () => {
      mockIsErrorReportingActive.mockReturnValue(false);
      const params = makeChangesFileParams({ filePath: 'src/error-reporting-off.tsx' });
      const win = manager.open('changes-file', params);

      const args = additionalArgumentsOf(win);
      expect(args).not.toContain('--kangentic-error-reporting');
      expect(args.some((arg) => arg.startsWith(POPOUT_ARG_PREFIX))).toBe(true);
    });

    /**
     * `--kangentic-locale=<code>` is how preload hands the session's display
     * language to the renderer before its first render (mirrors createWindow()
     * in index.ts, whose own argument is pinned in
     * gpu-escalation-report-wiring.test.ts). A pop-out that omits it boots in
     * English while the rest of the session is translated.
     */
    describe('the session language (localeArgument)', () => {
      const temporaryDirectories: string[] = [];

      function catalogDirectory(locales: readonly string[]): string {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-pop-out-i18n-'));
        temporaryDirectories.push(directory);
        for (const locale of locales) {
          fs.writeFileSync(path.join(directory, `${locale}.json`), JSON.stringify({ messages: {} }));
        }
        return directory;
      }

      afterEach(() => {
        // Main's translator is module state: put English back for the rest of the file.
        initMainI18n({ displayLanguage: 'en', catalogDirectory: catalogDirectory([]) });
        for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
      });

      it("passes the session's locale on the command line, where preload reads it back", () => {
        initMainI18n({
          displayLanguage: 'zh-CN',
          shippedLocales: ['en', 'zh-CN'],
          catalogDirectory: catalogDirectory(['en', 'zh-CN']),
        });
        const args = additionalArgumentsOf(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/locale.tsx' })));

        expect(args).toContain('--kangentic-locale=zh-CN');
        expect(readLocaleArgument(args)).toBe('zh-CN');
        // The locale must not displace the descriptor the pop-out renderer reads its kind and params from.
        expect(args.some((arg) => arg.startsWith(POPOUT_ARG_PREFIX))).toBe(true);
      });
    });
  });

  /**
   * `trackFeatureUsed('popout_window')` is the adoption signal added
   * alongside this manager. It must fire on a genuine new-window creation
   * only, never on the focus-existing or cap-blocked early returns above it.
   */
  describe('adoption signal (trackFeatureUsed)', () => {
    it('fires popout_window on a genuine new-window creation', () => {
      const params = makeChangesFileParams({ filePath: 'src/adoption.tsx' });
      manager.open('changes-file', params);
      expect(mockTrackFeatureUsed).toHaveBeenCalledWith('popout_window');
    });

    it('does NOT re-fire when focusing an already-open window of the same key', () => {
      const params = makeChangesFileParams({ filePath: 'src/adoption-refocus.tsx' });
      manager.open('changes-file', params);
      mockTrackFeatureUsed.mockClear();

      manager.open('changes-file', params); // same key -> focuses the existing window
      expect(mockTrackFeatureUsed).not.toHaveBeenCalled();
    });

    it('does NOT fire when the maxInstances cap blocks a new window', () => {
      for (let fileIndex = 0; fileIndex < 8; fileIndex += 1) {
        manager.open('changes-file', makeChangesFileParams({ filePath: `src/cap-${fileIndex}.tsx` }));
      }
      mockTrackFeatureUsed.mockClear();

      const blocked = manager.open('changes-file', makeChangesFileParams({ filePath: 'src/cap-9th.tsx' }));
      expect(blocked).toBeNull();
      expect(mockTrackFeatureUsed).not.toHaveBeenCalled();
    });
  });
});

/** Shared setup for the sections below - identical to the outer describe's
 *  own beforeEach, duplicated because these are sibling top-level describes
 *  rather than nested under 'PopOutWindowManager.open()'. */
function createConfiguredManager(): PopOutWindowManager {
  const manager = new PopOutWindowManager();
  const openContext: Parameters<typeof manager.configure>[0] = {
    devServerUrl: null,
    viteName: 'main_window',
    preloadPath: '/mock/preload.js',
    onOpenSetChanged: vi.fn(),
    getConfigManager: vi.fn(),
    canPrewarm: () => true,
  } as unknown as Parameters<typeof manager.configure>[0];
  manager.configure(openContext);
  return manager;
}

/**
 * A background-launched preview (#1302): while its main window is minimized, a
 * click an agent drives through the dev bridge must not put a pop-out over what
 * the user is doing. That behavior is dev-only, behind `__KANGENTIC_DEV__` at
 * each call site. The unit tier builds with the flag false, as production does,
 * so these pin that a production build ignores a background check it was
 * handed: windows show, reopen and focus as usual.
 */
describe('PopOutWindowManager - background preview', () => {
  function backgroundManager(inBackground: () => boolean): PopOutWindowManager {
    const manager = new PopOutWindowManager();
    manager.configure({
      devServerUrl: null,
      viteName: 'main_window',
      preloadPath: '/mock/preload.js',
      onOpenSetChanged: vi.fn(),
      getConfigManager: vi.fn(),
      canPrewarm: () => true,
      stayInBackground: inBackground,
    } as unknown as Parameters<typeof manager.configure>[0]);
    return manager;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
  });

  it('a production build shows a window normally with a background check that says minimized', () => {
    const manager = backgroundManager(() => true);
    const win = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/bg.tsx' })));
    win.emit('ready-to-show');

    const mockWin = win as unknown as Record<'show', ReturnType<typeof vi.fn>>;
    expect(mockWin.show).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showMinimizedInactive)).not.toHaveBeenCalled();
  });

  it('a production build focuses an open window on a reopen or a focus with that check', () => {
    const manager = backgroundManager(() => true);
    const params = makeChangesFileParams({ filePath: 'src/bg-again.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    win.emit('ready-to-show');
    const mockWin = win as unknown as Record<'focus', ReturnType<typeof vi.fn>>;
    mockWin.focus.mockClear();

    manager.open('changes-file', params);
    manager.focus('changes-file', params);

    expect(mockWin.focus).toHaveBeenCalledTimes(2);
  });

  it('shows a window normally once the user has restored the main window', () => {
    const manager = backgroundManager(() => false);
    const win = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/fg.tsx' })));
    win.emit('ready-to-show');

    const mockWin = win as unknown as Record<'show', ReturnType<typeof vi.fn>>;
    expect(mockWin.show).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showMinimizedInactive)).not.toHaveBeenCalled();
  });
});

/**
 * `open(kind, params, { focus: false })` - the agent-initiated open path (see
 * .claude/rules/agent-driven-focus.md: "A window open never moves focus.").
 * `showInactive()` must be used instead of `show()` + `focus()` on reveal, and
 * re-opening an ALREADY-open instance with `focus: false` must not call
 * `.focus()` either. Both only exercised, before this branch, through the
 * mocked `popOutWindowManager` at call sites (browser-pane-detach.test.ts,
 * browser-viewport-override.test.ts); this pins the real implementation.
 */
describe('PopOutWindowManager.open() - focus option', () => {
  let manager: PopOutWindowManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    manager = createConfiguredManager();
  });

  it('showInactive()s a NEW window on reveal, and never calls show()/focus(), when focus is false', () => {
    const params = makeChangesFileParams({ filePath: 'src/agent-open.tsx' });
    const win = asMockWindow(manager.open('changes-file', params, { focus: false }));
    win.emit('ready-to-show');

    const mockWin = win as unknown as { showInactive: ReturnType<typeof vi.fn>; show: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };
    expect(mockWin.showInactive).toHaveBeenCalledTimes(1);
    expect(mockWin.show).not.toHaveBeenCalled();
    expect(mockWin.focus).not.toHaveBeenCalled();
  });

  it('show()s and focus()s a NEW window on reveal by default (focus omitted)', () => {
    const params = makeChangesFileParams({ filePath: 'src/user-open.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    win.emit('ready-to-show');

    const mockWin = win as unknown as { showInactive: ReturnType<typeof vi.fn>; show: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };
    expect(mockWin.show).toHaveBeenCalledTimes(1);
    expect(mockWin.focus).toHaveBeenCalledTimes(1);
    expect(mockWin.showInactive).not.toHaveBeenCalled();
  });

  it('does not call focus() when re-opening an EXISTING window with focus: false', () => {
    const params = makeChangesFileParams({ filePath: 'src/existing.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    win.emit('ready-to-show');
    (win as unknown as { focus: ReturnType<typeof vi.fn> }).focus.mockClear();

    const reopened = manager.open('changes-file', params, { focus: false });
    expect(reopened).toBe(win as unknown as ReturnType<typeof manager.open>);
    expect((win as unknown as { focus: ReturnType<typeof vi.fn> }).focus).not.toHaveBeenCalled();
  });

  it('still calls focus() when re-opening an EXISTING window by default', () => {
    const params = makeChangesFileParams({ filePath: 'src/existing-default.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    win.emit('ready-to-show');
    (win as unknown as { focus: ReturnType<typeof vi.fn> }).focus.mockClear();

    manager.open('changes-file', params);
    expect((win as unknown as { focus: ReturnType<typeof vi.fn> }).focus).toHaveBeenCalledTimes(1);
  });
});

/**
 * `windowFor()` - the read-only lookup a caller uses to reach the live OS
 * window for a pop-out instance (used by the viewport-override resize path).
 */
describe('PopOutWindowManager.windowFor()', () => {
  let manager: PopOutWindowManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    manager = createConfiguredManager();
  });

  it('returns the tracked window for an open instance', () => {
    const params = makeChangesFileParams({ filePath: 'src/window-for.tsx' });
    const win = manager.open('changes-file', params);

    expect(manager.windowFor('changes-file', params)).toBe(win);
  });

  it('returns null for an instance that was never opened', () => {
    const params = makeChangesFileParams({ filePath: 'src/never-opened.tsx' });
    expect(manager.windowFor('changes-file', params)).toBeNull();
  });

  it('returns null once the window has been closed', () => {
    const params = makeChangesFileParams({ filePath: 'src/closed.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    win.emit('closed');

    expect(manager.windowFor('changes-file', params)).toBeNull();
  });
});

/**
 * `closeForTask()` - closes a task's windows when its work ends (Done, a To Do
 * reset, a delete). Must close every task-scoped kind for exactly that task in
 * exactly that project, through `close()`, so each close looks like a user's:
 * the open-set push carries the survivors and a pending bounds save is dropped.
 */
describe('PopOutWindowManager.closeForTask()', () => {
  let manager: PopOutWindowManager;
  let onOpenSetChanged: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    manager = new PopOutWindowManager();
    onOpenSetChanged = vi.fn();
    manager.configure({
      devServerUrl: null,
      viteName: 'main_window',
      preloadPath: '/mock/preload.js',
      onOpenSetChanged,
      getConfigManager: vi.fn(),
    } as unknown as Parameters<typeof manager.configure>[0]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const taskA = { projectId: 'project-1', taskId: 'task-1' };

  function openMixedWindows() {
    const taskAWindows = [
      manager.open('browser', taskA),
      manager.open('changes', taskA),
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/first.tsx' })),
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/second.tsx' })),
    ];
    const survivors = [
      manager.open('browser', { projectId: 'project-1', taskId: 'task-2' }),
      manager.open('stats', {}),
      // Same task id under another project: a different task, never closed.
      manager.open('browser', { projectId: 'project-2', taskId: 'task-1' }),
    ];
    return { taskAWindows, survivors };
  }

  function closeSpyOf(win: unknown): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(win as { close: () => void }, 'close');
  }

  it('closes every task-scoped window of the task through close(), and nothing else', () => {
    const { taskAWindows, survivors } = openMixedWindows();
    const taskASpies = taskAWindows.map(closeSpyOf);
    const survivorSpies = survivors.map(closeSpyOf);
    const survivorKeys = [
      'browser:project-1:task-2',
      'stats',
      'browser:project-2:task-1',
    ];

    expect(manager.closeForTask(taskA)).toBe(4);

    for (const spy of taskASpies) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of survivorSpies) expect(spy).not.toHaveBeenCalled();
    expect(manager.listOpenKeys().sort()).toEqual([...survivorKeys].sort());
    // The renderer's popOut:changed comes from this callback: its last call is
    // the set the main window sees after the close.
    const lastOpenSet = onOpenSetChanged.mock.calls.at(-1)?.[0] as string[];
    expect([...lastOpenSet].sort()).toEqual([...survivorKeys].sort());
  });

  it('skips a window that is already destroyed, and counts only the windows it closed', () => {
    const { taskAWindows, survivors } = openMixedWindows();
    const taskASpies = taskAWindows.map(closeSpyOf);
    const survivorSpies = survivors.map(closeSpyOf);
    // Destroyed but still tracked: Electron has torn the window down and the
    // manager's 'closed' handler has not run yet. The mock's own destroy() would
    // emit 'closed' and untrack the window, which never reaches the skip.
    const destroyedIndex = 1;
    vi.spyOn(taskAWindows[destroyedIndex] as unknown as { isDestroyed: () => boolean }, 'isDestroyed').mockReturnValue(true);

    expect(manager.closeForTask(taskA)).toBe(taskAWindows.length - 1);

    taskASpies.forEach((spy, index) => {
      expect(spy).toHaveBeenCalledTimes(index === destroyedIndex ? 0 : 1);
    });
    for (const spy of survivorSpies) expect(spy).not.toHaveBeenCalled();
  });

  it('drops a pending bounds save, as a user close does', () => {
    const browserWindow = asMockWindow(manager.open('browser', taskA));
    browserWindow.emit('resize');

    manager.closeForTask(taskA);
    vi.advanceTimersByTime(600); // past BOUNDS_SAVE_DEBOUNCE_MS (500ms)

    expect(mockSavePopOutBounds).not.toHaveBeenCalled();
  });

  it('returns 0 and closes nothing for a task with no windows', () => {
    const { taskAWindows, survivors } = openMixedWindows();
    const survivorSpies = survivors.map(closeSpyOf);

    expect(manager.closeForTask({ projectId: 'project-1', taskId: 'task-9' })).toBe(0);
    for (const spy of survivorSpies) expect(spy).not.toHaveBeenCalled();
    expect(manager.listOpenKeys()).toHaveLength(taskAWindows.length + survivors.length);
  });
});

/**
 * `suppressBoundsSave()` - keeps an AGENT-driven resize (viewport emulation
 * on a detached Browser pane) out of the user's saved pop-out bounds, which
 * are keyed by KIND, not by instance: an agent size would overwrite the size
 * every task's window opens at, invisibly. See the constant's own doc
 * comment and `.claude/rules/browser-automation-driver.md`.
 *
 * Only the CONSUMER side (viewport-override.ts calling this as a mocked
 * dependency) had coverage before this branch
 * (tests/unit/browser-viewport-override.test.ts:872). Nothing exercised the
 * real refcounting / settle-window arithmetic inside the manager itself.
 */
describe('PopOutWindowManager.suppressBoundsSave()', () => {
  let manager: PopOutWindowManager;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    manager = createConfiguredManager();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a resize while suppression is HELD never reaches savePopOutBounds, even after the debounce elapses', () => {
    const params = makeChangesFileParams({ filePath: 'src/suppressed.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    const release = manager.suppressBoundsSave('changes-file', params);

    win.emit('resize');
    vi.advanceTimersByTime(600); // past BOUNDS_SAVE_DEBOUNCE_MS (500ms)

    expect(mockSavePopOutBounds).not.toHaveBeenCalled();
    release();
  });

  it('a resize scheduled BEFORE release, whose debounce fires AFTER release, is still suppressed (the settle margin)', () => {
    // This is the case the settle margin exists for: the timer armed by the
    // LAST agent resize fires after suppressBoundsSave's disposer has
    // already run, and would otherwise persist exactly the size this exists
    // to keep out.
    const params = makeChangesFileParams({ filePath: 'src/settle-margin.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    const release = manager.suppressBoundsSave('changes-file', params);

    win.emit('resize');
    release(); // agent's drive body has returned; debounce timer is still pending
    vi.advanceTimersByTime(600); // past the 500ms debounce alone

    expect(mockSavePopOutBounds).not.toHaveBeenCalled();
  });

  it('a resize scheduled well AFTER release (past the settle margin) saves normally', () => {
    const params = makeChangesFileParams({ filePath: 'src/post-settle.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    const release = manager.suppressBoundsSave('changes-file', params);
    release();

    // Past BOUNDS_SAVE_DEBOUNCE_MS (500) + BOUNDS_SAVE_SETTLE_MS (250) before
    // the NEXT resize fires - a real user drag well after the agent finished.
    vi.advanceTimersByTime(800);
    win.emit('resize');
    vi.advanceTimersByTime(600);

    expect(mockSavePopOutBounds).toHaveBeenCalledTimes(1);
  });

  it('refcounts overlapping holds: releasing ONE of two still suppresses', () => {
    // Advances past releaseFirst's OWN settle window before resizing, so this
    // isolates the depth refcount from the settle-window check above it - a
    // release that wrongly zeroed the depth (instead of decrementing it)
    // would otherwise still read as suppressed by the settle window alone
    // and this test would pass for the wrong reason.
    const params = makeChangesFileParams({ filePath: 'src/refcount.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    const releaseFirst = manager.suppressBoundsSave('changes-file', params);
    const releaseSecond = manager.suppressBoundsSave('changes-file', params);

    releaseFirst();
    vi.advanceTimersByTime(800); // past releaseFirst's own settle window (750ms)
    win.emit('resize');
    vi.advanceTimersByTime(600); // past the debounce

    expect(mockSavePopOutBounds).not.toHaveBeenCalled();
    releaseSecond();
  });

  it('a plain resize with no suppression in effect saves normally (baseline)', () => {
    const params = makeChangesFileParams({ filePath: 'src/baseline.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));

    win.emit('resize');
    vi.advanceTimersByTime(600);

    expect(mockSavePopOutBounds).toHaveBeenCalledTimes(1);
  });

  it('the disposer is idempotent: calling it twice does not under-run the refcount below zero', () => {
    const params = makeChangesFileParams({ filePath: 'src/idempotent-release.tsx' });
    const win = asMockWindow(manager.open('changes-file', params));
    const release = manager.suppressBoundsSave('changes-file', params);

    release();
    release(); // must not push depth to -1 and thereby require a second acquire to re-suppress
    vi.advanceTimersByTime(800); // past the settle margin from the first release

    win.emit('resize');
    vi.advanceTimersByTime(600);

    expect(mockSavePopOutBounds).toHaveBeenCalledTimes(1);
  });

  it('returns a no-op disposer for an instance that is not currently open', () => {
    const params = makeChangesFileParams({ filePath: 'src/not-open.tsx' });
    expect(() => manager.suppressBoundsSave('changes-file', params)()).not.toThrow();
  });
});

/**
 * A button's open: `open()` given the window whose "Open in new window" button
 * was clicked. What a user loses if this goes wrong: the new window lands on
 * top of the one they are working in, stays invisible until its page has
 * loaded, or the open rewrites the size they last chose for that kind.
 */
describe('PopOutWindowManager.open() - a button\'s open (opener)', () => {
  const PRIMARY = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const SECONDARY = { bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, workArea: { x: 1920, y: 0, width: 2560, height: 1400 } };
  /** The main window, on the primary display. */
  const OPENER_ON_PRIMARY = { bounds: { x: 100, y: 100, width: 1400, height: 900 } };
  /** A detached pop-out the click came from, on the secondary display. */
  const OPENER_ON_SECONDARY = { bounds: { x: 2200, y: 200, width: 1100, height: 800 } };

  interface MockPlacedWindowLike extends MockBrowserWindowLike {
    focus: ReturnType<typeof vi.fn>;
    showInactive: ReturnType<typeof vi.fn>;
    setBounds: ReturnType<typeof vi.fn>;
  }
  const placed = (win: unknown): MockPlacedWindowLike => win as unknown as MockPlacedWindowLike;
  const builtAt = (win: MockBrowserWindowLike): { x: unknown; y: unknown; width: unknown; height: unknown } => {
    const { x, y, width, height } = win.options;
    return { x, y, width, height };
  };
  const isOn = (display: typeof PRIMARY, rect: { x: unknown; y: unknown; width: unknown; height: unknown }): boolean => {
    const { x, y, width, height } = rect as { x: number; y: number; width: number; height: number };
    const area = display.workArea;
    return x >= area.x && y >= area.y && x + width <= area.x + area.width && y + height <= area.y + area.height;
  };

  let manager: PopOutWindowManager;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    mockGetAllDisplays.mockReturnValue([PRIMARY, SECONDARY]);
    (BrowserWindow as unknown as { instances: unknown[] }).instances.length = 0;
    manager = createConfiguredManager();
  });

  afterEach(() => {
    manager.destroyAll();
    mockGetAllDisplays.mockReturnValue([{ bounds: MOCK_WORK_AREA, workArea: MOCK_WORK_AREA }]);
    vi.useRealTimers();
  });

  it('is built on the display the opener is not on, whichever display that is', () => {
    const fromMain = asMockWindow(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));
    expect(isOn(SECONDARY, builtAt(fromMain))).toBe(true);

    const fromPopOut = asMockWindow(manager.open('monitor', {}, { opener: OPENER_ON_SECONDARY }));
    expect(isOn(PRIMARY, builtAt(fromPopOut))).toBe(true);
  });

  it('is maximized and on screen at once, before its page has loaded, even when the kind was saved un-maximized', () => {
    mockResolvePopOutBounds.mockReturnValue({ x: 2000, y: 100, width: 1000, height: 700, maximized: false });

    const win = placed(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));

    expect(win.maximize).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(win.maximize.mock.invocationCallOrder[0]).toBeLessThan(win.show.mock.invocationCallOrder[0]);

    // The page arriving later shows nothing a second time.
    win.emit('ready-to-show');
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.maximize).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved bounds as what it returns to when they are on the other display, and moves them when they are on the opener\'s', () => {
    const savedOnSecondary = { x: 2000, y: 100, width: 1000, height: 700 };
    mockResolvePopOutBounds.mockReturnValue({ ...savedOnSecondary, maximized: false });
    const kept = asMockWindow(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));
    expect(builtAt(kept)).toEqual(savedOnSecondary);

    mockResolvePopOutBounds.mockReturnValue({ x: 200, y: 100, width: 1000, height: 700, maximized: false });
    const moved = asMockWindow(manager.open('monitor', {}, { opener: OPENER_ON_PRIMARY }));
    expect(isOn(SECONDARY, builtAt(moved))).toBe(true);
    expect(builtAt(moved)).toMatchObject({ width: 1000, height: 700 });
  });

  it('opens maximized on the only display when there is no other', () => {
    mockGetAllDisplays.mockReturnValue([PRIMARY]);

    const win = asMockWindow(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));

    expect(isOn(PRIMARY, builtAt(win))).toBe(true);
    expect(win.maximize).toHaveBeenCalledTimes(1);
  });

  it('never saves the open\'s own maximize, and saves the user\'s resize after it', () => {
    const win = asMockWindow(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));

    // The maximize resizes the window, and so does a display with another scale factor, a moment later.
    // The last one lands late enough that its debounce fires after the open has settled.
    win.emit('resize');
    vi.advanceTimersByTime(300);
    win.emit('move');
    vi.advanceTimersByTime(600);
    win.emit('resize');
    vi.advanceTimersByTime(700);
    expect(mockSavePopOutBounds).not.toHaveBeenCalled();

    // The user un-maximizes or drags the frame once the open has settled.
    win.emit('resize');
    vi.advanceTimersByTime(600);
    expect(mockSavePopOutBounds).toHaveBeenCalledTimes(1);
  });

  it('cascades a second window of a kind on the target display, with no move after it is built', () => {
    const first = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/first.tsx' }), { opener: OPENER_ON_PRIMARY }));
    const second = asMockWindow(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/second.tsx' }), { opener: OPENER_ON_PRIMARY }));

    const firstBounds = builtAt(first) as { x: number; y: number; width: number; height: number };
    const expected = cascadePopOutPosition(firstBounds, 1, SECONDARY.workArea);
    expect(builtAt(second)).toMatchObject(expected);
    expect(isOn(SECONDARY, builtAt(second))).toBe(true);
    expect(second.setPosition).not.toHaveBeenCalled();
  });

  it('focuses a window that is already open and does not move it, wherever the second click came from', () => {
    const win = placed(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));
    win.focus.mockClear();
    win.maximize.mockClear();

    const again = manager.open('stats', {}, { opener: OPENER_ON_SECONDARY });

    expect(again).toBe(win as unknown as ReturnType<typeof manager.open>);
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.setPosition).not.toHaveBeenCalled();
    expect(win.maximize).not.toHaveBeenCalled();
  });

  it('moves an adopted warm window to the other display and shows it at once', () => {
    manager.setPrewarmDemand(101, 'changes-file', true);
    vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
    const warm = placed((BrowserWindow as unknown as { instances: unknown[] }).instances.at(-1));

    const adopted = manager.open('changes-file', makeChangesFileParams(), { opener: OPENER_ON_PRIMARY });

    expect(adopted).toBe(warm as unknown as ReturnType<typeof manager.open>);
    expect(warm.setBounds).toHaveBeenCalled();
    expect(isOn(SECONDARY, warm.getBounds())).toBe(true);
    expect(warm.maximize).toHaveBeenCalledTimes(1);
    expect(warm.show).toHaveBeenCalledTimes(1);

    // Moving it there is the open's doing, so nothing is saved for it.
    vi.advanceTimersByTime(600);
    expect(mockSavePopOutBounds).not.toHaveBeenCalled();
  });

  /**
   * A warm window moved to a display with another scale factor can land a
   * different size than asked (electron/electron#16444). A user loses the
   * size: the window opens maximized-over-the-wrong-box or too small. These
   * drive the real adoption with a getBounds that reports where it landed.
   */
  describe('a warm window that lands at another size than asked', () => {
    function adoptWarmWindow(landing: 'exact' | 'smaller'): { asked: Array<{ x: number; y: number; width: number; height: number }> } {
      manager.setPrewarmDemand(101, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      const warm = placed((BrowserWindow as unknown as { instances: unknown[] }).instances.at(-1));
      const asked: Array<{ x: number; y: number; width: number; height: number }> = [];
      warm.setBounds.mockClear();
      warm.setBounds.mockImplementation((bounds: { x: number; y: number; width: number; height: number }) => {
        asked.push({ ...bounds });
      });
      warm.getBounds = () => {
        const last = asked[asked.length - 1];
        return landing === 'exact' ? last : { ...last, width: last.width - 120 };
      };
      manager.open('changes-file', makeChangesFileParams(), { opener: OPENER_ON_PRIMARY });
      return { asked };
    }

    it('asks again for the placed bounds, once, when the first ask landed at another size', () => {
      const { asked } = adoptWarmWindow('smaller');

      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
    });

    it('asks once when the first ask landed at the size asked', () => {
      const { asked } = adoptWarmWindow('exact');

      expect(asked).toHaveLength(1);
    });

    it('never re-asks on Wayland, where the compositor places the window and reports no position', () => {
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
      const getSwitchValue = app.commandLine.getSwitchValue as unknown as ReturnType<typeof vi.fn>;
      Object.defineProperty(process, 'platform', { value: 'linux' });
      getSwitchValue.mockReturnValue('wayland');
      try {
        const { asked } = adoptWarmWindow('smaller');

        expect(asked).toHaveLength(1);
      } finally {
        getSwitchValue.mockReturnValue('');
        Object.defineProperty(process, 'platform', platformDescriptor);
      }
    });
  });

  it('still opens, maximized and shown, from the saved or default bounds when no display can be read', () => {
    // Without this a user whose display list reads empty (a display being
    // unplugged mid-click) gets a click that does nothing, or a thrown open.
    mockGetAllDisplays.mockReturnValue([]);

    const cold = asMockWindow(manager.open('stats', {}, { opener: OPENER_ON_PRIMARY }));
    expect(cold).not.toBeNull();
    expect(builtAt(cold)).toMatchObject({
      width: POP_OUT_SURFACES.stats.defaultBounds.width,
      height: POP_OUT_SURFACES.stats.defaultBounds.height,
    });
    expect(cold.maximize).toHaveBeenCalledTimes(1);
    expect(cold.show).toHaveBeenCalledTimes(1);

    const saved = { x: 300, y: 200, width: 1000, height: 700 };
    mockResolvePopOutBounds.mockReturnValue({ ...saved, maximized: false });
    const fromSaved = asMockWindow(manager.open('monitor', {}, { opener: OPENER_ON_PRIMARY }));
    expect(builtAt(fromSaved)).toEqual(saved);
    expect(fromSaved.maximize).toHaveBeenCalledTimes(1);
    expect(fromSaved.show).toHaveBeenCalledTimes(1);
  });

  it('leaves an agent\'s open where the kind was saved, unraised, and hidden until its page loads', () => {
    const saved = { x: 300, y: 200, width: 1000, height: 700 };
    mockResolvePopOutBounds.mockReturnValue({ ...saved, maximized: false });

    const win = placed(manager.open('browser', { taskId: 'task-1', projectId: 'project-1' }, { focus: false }));

    expect(builtAt(win)).toEqual(saved);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.showInactive).not.toHaveBeenCalled();

    win.emit('ready-to-show');
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.maximize).not.toHaveBeenCalled();
  });
});

/** The mocked window, with what the warm-window cases read beyond `MockBrowserWindowLike`. */
interface MockWarmWindowLike extends MockBrowserWindowLike {
  webContents: {
    id: number;
    send: ReturnType<typeof vi.fn>;
    emit: (event: string, ...args: unknown[]) => boolean;
  };
  setTitle: ReturnType<typeof vi.fn>;
  setBackgroundColor: ReturnType<typeof vi.fn>;
  setBounds: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  close: () => void;
}

const constructedWindows = (BrowserWindow as unknown as { instances: MockWarmWindowLike[] }).instances;

/**
 * The warm window: ONE hidden 'changes-file' window built ahead of an open, so
 * a double-click on a file row adopts a booted renderer instead of starting one
 * (GitHub #1087). What a user loses if this goes wrong is in each case's name:
 * a window that opens blank or late, a hidden renderer that never goes away, or
 * an app that cannot quit because a window nobody can see is still open.
 */
describe('PopOutWindowManager warm window', () => {
  const SENDER = 101;
  const OTHER_SENDER = 202;
  let manager: PopOutWindowManager;
  let onOpenSetChanged: ReturnType<typeof vi.fn>;
  let mayPrewarm: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockResolvePopOutBounds.mockReturnValue(null);
    mockIsErrorReportingActive.mockReturnValue(false);
    constructedWindows.length = 0;
    mayPrewarm = true;
    manager = new PopOutWindowManager();
    onOpenSetChanged = vi.fn();
    manager.configure({
      devServerUrl: null,
      viteName: 'main_window',
      preloadPath: '/mock/preload.js',
      onOpenSetChanged,
      getConfigManager: vi.fn(),
      canPrewarm: () => mayPrewarm,
    } as unknown as Parameters<typeof manager.configure>[0]);
  });

  afterEach(() => {
    manager.destroyAll();
    vi.useRealTimers();
  });

  /** Ask for a warm window and wait out the build delay. Returns the window built. */
  function warmUp(): MockWarmWindowLike {
    manager.setPrewarmDemand(SENDER, 'changes-file', true);
    vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
    const warm = constructedWindows.at(-1);
    if (!warm) throw new Error('No warm window was built');
    return warm;
  }

  function bootArgumentsOf(win: MockBrowserWindowLike): string[] {
    const options = win.options as { webPreferences?: { additionalArguments?: string[] } };
    return options.webPreferences?.additionalArguments ?? [];
  }

  const mainFrameLoad = { isMainFrame: true, isSameDocument: false };

  describe('building', () => {
    it('builds one hidden window that names only its kind, and only after the delay', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS - 1);
      expect(constructedWindows).toHaveLength(0);

      vi.advanceTimersByTime(1);
      expect(constructedWindows).toHaveLength(1);
      const warm = constructedWindows[0];
      expect(warm.options.show).toBe(false);
      expect(bootArgumentsOf(warm)).toContain(`${POPOUT_WARM_ARG_PREFIX}changes-file`);
      expect(bootArgumentsOf(warm).some((argument) => argument.startsWith(POPOUT_ARG_PREFIX))).toBe(false);

      // A page that painted is still nobody's window.
      warm.emit('ready-to-show');
      warm.webContents.emit('did-finish-load');
      expect(warm.show).not.toHaveBeenCalled();
      expect(warm.showInactive).not.toHaveBeenCalled();

      // More demand, from anywhere, is still one window.
      manager.setPrewarmDemand(OTHER_SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(constructedWindows).toHaveLength(1);
    });

    it('builds nothing for a pane that opens and closes inside the delay', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS - 1);
      manager.setPrewarmDemand(SENDER, 'changes-file', false);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);

      expect(constructedWindows).toHaveLength(0);
    });

    it('builds nothing for a kind that is not marked prewarm, and never hands its warm window to another kind', () => {
      manager.setPrewarmDemand(SENDER, 'browser', true);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(constructedWindows).toHaveLength(0);

      const warm = warmUp();
      const browserWindow = manager.open('browser', { taskId: 'task-1', projectId: 'project-1' });
      expect(browserWindow).not.toBe(warm);
      expect(constructedWindows).toHaveLength(2);
      expect(warm.isDestroyed()).toBe(false);
    });

    it('builds nothing once the main window is going, asked when the build is due and not when it was scheduled', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      mayPrewarm = false;
      vi.advanceTimersByTime(PREWARM_LINGER_MS);

      expect(constructedWindows).toHaveLength(0);
    });

    it('hears a config change and no other push', () => {
      const warm = warmUp();

      expect(manager.windowsForChannel(IPC.CONFIG_CHANGED)).toEqual([warm]);
      expect(manager.windowsForChannel(IPC.GIT_DIFF_CHANGED)).toEqual([]);
    });
  });

  describe('not an open window until adopted', () => {
    it('has no key, sends no open-set push, and is closed by no task', () => {
      const warm = warmUp();

      expect(manager.listOpenKeys()).toEqual([]);
      expect(onOpenSetChanged).not.toHaveBeenCalled();
      expect(manager.closeForTask({ projectId: 'project-1', taskId: 'task-1' })).toBe(0);
      expect(warm.isDestroyed()).toBe(false);
    });

    it('does not count against maxInstances', () => {
      warmUp();

      for (let fileIndex = 0; fileIndex < 8; fileIndex += 1) {
        const opened = manager.open('changes-file', makeChangesFileParams({ filePath: `src/file-${fileIndex}.tsx` }));
        expect(opened, `open #${fileIndex + 1}`).not.toBeNull();
      }
      expect(manager.open('changes-file', makeChangesFileParams({ filePath: 'src/file-8.tsx' }))).toBeNull();
    });
  });

  describe('adoption', () => {
    it('gives an open the warm window, dressed for it and shown at once, without building another', () => {
      const warm = warmUp();
      warm.emit('ready-to-show');
      const params = makeChangesFileParams({ filePath: 'src/adopted.tsx', taskDisplayId: 7, taskTitle: 'Adopt me' });

      const opened = manager.open('changes-file', params);

      expect(opened).toBe(warm);
      expect(constructedWindows).toHaveLength(1);
      expect(warm.setTitle).toHaveBeenCalledWith(resolveSurfaceTitle(POP_OUT_SURFACES['changes-file'], params));
      // The theme may have changed since the window was built.
      expect(warm.setBackgroundColor).toHaveBeenCalledWith('#18181b');
      // No opener and nothing saved, so it is not maximized: a button's open
      // of a warm window is in the opener cases above.
      expect(warm.maximize).not.toHaveBeenCalled();
      expect(warm.show).toHaveBeenCalledTimes(1);
      expect(warm.focus).toHaveBeenCalledTimes(1);
      const key = 'changes-file:project-1:task-1:src/adopted.tsx';
      expect(manager.listOpenKeys()).toEqual([key]);
      expect(onOpenSetChanged).toHaveBeenLastCalledWith([key]);
      expect(mockTrackFeatureUsed).toHaveBeenCalledWith('popout_window');
      // From here it is an ordinary pop-out.
      expect(manager.windowFor('changes-file', params)).toBe(warm);
      expect(manager.windowsForChannel(IPC.GIT_DIFF_CHANGED)).toEqual([warm]);
    });

    it('shows an adopted window without focus for an agent open', () => {
      const warm = warmUp();
      warm.emit('ready-to-show');

      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/agent-adopted.tsx' }), { focus: false });

      expect(warm.showInactive).toHaveBeenCalledTimes(1);
      expect(warm.show).not.toHaveBeenCalled();
      expect(warm.focus).not.toHaveBeenCalled();
    });

    it('waits for the page when the open comes before it has loaded', () => {
      const warm = warmUp();

      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/early.tsx' }));
      expect(warm.show).not.toHaveBeenCalled();

      warm.webContents.emit('did-finish-load');
      expect(warm.show).toHaveBeenCalledTimes(1);
    });

    it('does not show a warm page that is reloading until it loads again', () => {
      const warm = warmUp();
      warm.webContents.emit('did-start-navigation', mainFrameLoad);
      warm.emit('ready-to-show');
      // Neither of these is the page going away.
      warm.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
      warm.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
      // This one is: a dev server's full reload reaches every page.
      warm.webContents.emit('did-start-navigation', mainFrameLoad);

      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/reloading.tsx' }));
      expect(warm.show).not.toHaveBeenCalled();

      warm.webContents.emit('did-finish-load');
      expect(warm.show).toHaveBeenCalledTimes(1);
    });

    it('leaves the window where it was built when the saved bounds have not changed', () => {
      mockResolvePopOutBounds.mockReturnValue({ x: 10, y: 20, width: 800, height: 600, maximized: false });
      const warm = warmUp();
      warm.emit('ready-to-show');

      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/same-bounds.tsx' }));

      expect(warm.setBounds).not.toHaveBeenCalled();
      expect(warm.maximize).not.toHaveBeenCalled();
    });

    it('moves the window to bounds saved after it was built, and does not save that move as the user\'s', () => {
      const warm = warmUp();
      warm.emit('ready-to-show');
      mockResolvePopOutBounds.mockReturnValue({ x: 40, y: 50, width: 1000, height: 640, maximized: true });

      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/moved-bounds.tsx' }));

      expect(warm.setBounds).toHaveBeenCalledWith({ x: 40, y: 50, width: 1000, height: 640 });
      expect(warm.maximize).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(600); // past BOUNDS_SAVE_DEBOUNCE_MS (500ms)
      expect(mockSavePopOutBounds).not.toHaveBeenCalled();
      // The user's own resize afterwards is theirs.
      warm.emit('resize');
      vi.advanceTimersByTime(600);
      expect(mockSavePopOutBounds).toHaveBeenCalledTimes(1);
    });

    it('cascades an adopted window off the one already open', () => {
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/first.tsx' }));
      const warm = warmUp();

      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/second.tsx' }));

      const expectedPosition = cascadePopOutPosition(
        { ...MOCK_DEFAULT_POSITION, width: 900, height: 700 },
        1,
        MOCK_WORK_AREA,
      );
      expect(warm.setPosition).toHaveBeenCalledWith(expectedPosition.x, expectedPosition.y);
    });
  });

  describe('the page\'s ask for its descriptor (awaitAdoption)', () => {
    it('stays pending for a warm window and is answered with the descriptor at adoption', async () => {
      const warm = warmUp();
      const params = makeChangesFileParams({ filePath: 'src/asked-first.tsx' });
      let answer: unknown = 'pending';
      const asked = manager.awaitAdoption(warm.webContents.id);
      void asked.then((descriptor) => {
        answer = descriptor;
      });
      await Promise.resolve();
      expect(answer).toBe('pending');

      manager.open('changes-file', params);

      await expect(asked).resolves.toEqual({ descriptor: { kind: 'changes-file', params } });
    });

    it('answers an adopted window that asks again at once, which is how a reload keeps its file', async () => {
      const warm = warmUp();
      const params = makeChangesFileParams({ filePath: 'src/asked-after.tsx' });
      manager.open('changes-file', params);

      await expect(manager.awaitAdoption(warm.webContents.id)).resolves.toEqual({ descriptor: { kind: 'changes-file', params } });
    });

    // The seed is the opener's copy of the file, for the window's first paint.
    // A page's effect can ask twice and listen only to its last ask (StrictMode
    // runs it twice), so every ask of the page loading at adoption gets it; and
    // a seed handed out after a reload would draw text from before the reload
    // over a fresh read.
    it('hands the open\'s seed to every ask pending at adoption, and to a later ask of the same page', async () => {
      const warm = warmUp();
      const params = makeChangesFileParams({ filePath: 'src/seeded.tsx' });
      const seed = { filePath: 'src/seeded.tsx', original: 'before', modified: 'after', language: 'typescript' };
      const firstAsk = manager.awaitAdoption(warm.webContents.id);
      const secondAsk = manager.awaitAdoption(warm.webContents.id);

      manager.open('changes-file', params, { seed });

      const descriptor = { kind: 'changes-file', params };
      expect(await firstAsk).toStrictEqual({ descriptor, seed });
      expect(await secondAsk).toStrictEqual({ descriptor, seed });
      expect(await manager.awaitAdoption(warm.webContents.id)).toStrictEqual({ descriptor, seed });
    });

    it('keeps the seed for every ask of a page that had not asked yet', async () => {
      const warm = warmUp();
      const params = makeChangesFileParams({ filePath: 'src/seeded-late.tsx' });
      const seed = { filePath: 'src/seeded-late.tsx', original: 'before', modified: 'after', language: 'typescript' };

      manager.open('changes-file', params, { seed });

      // Both asks of a StrictMode double effect land after the adoption. The
      // first one's answer is dropped by the page, so the second needs the seed too.
      const descriptor = { kind: 'changes-file', params };
      expect(await manager.awaitAdoption(warm.webContents.id)).toStrictEqual({ descriptor, seed });
      expect(await manager.awaitAdoption(warm.webContents.id)).toStrictEqual({ descriptor, seed });
    });

    it('keeps the seed when the adoption lands before the warm page\'s first load event', async () => {
      const warm = warmUp();
      const params = makeChangesFileParams({ filePath: 'src/seeded-first-load.tsx' });
      const seed = { filePath: 'src/seeded-first-load.tsx', original: 'before', modified: 'after', language: 'typescript' };
      manager.open('changes-file', params, { seed });

      // The page loading at adoption, not a reload.
      warm.webContents.emit('did-start-navigation', mainFrameLoad);

      expect(await manager.awaitAdoption(warm.webContents.id)).toStrictEqual({
        descriptor: { kind: 'changes-file', params },
        seed,
      });
    });

    it('gives no seed to a page that loads after the adopted window reloads', async () => {
      const warm = warmUp();
      const params = makeChangesFileParams({ filePath: 'src/seeded-reloaded.tsx' });
      const seed = { filePath: 'src/seeded-reloaded.tsx', original: 'before', modified: 'after', language: 'typescript' };
      warm.webContents.emit('did-start-navigation', mainFrameLoad);
      manager.open('changes-file', params, { seed });

      warm.webContents.emit('did-start-navigation', mainFrameLoad);

      expect(await manager.awaitAdoption(warm.webContents.id)).toStrictEqual({
        descriptor: { kind: 'changes-file', params },
        seed: undefined,
      });
    });

    it('drops the seed of an open that builds its window cold', async () => {
      const params = makeChangesFileParams({ filePath: 'src/seeded-cold.tsx' });
      const seed = { filePath: 'src/seeded-cold.tsx', original: 'before', modified: 'after', language: 'typescript' };

      manager.open('changes-file', params, { seed });

      const cold = constructedWindows[constructedWindows.length - 1];
      expect(await manager.awaitAdoption(cold.webContents.id)).toStrictEqual({
        descriptor: { kind: 'changes-file', params },
        seed: undefined,
      });
    });

    it('answers null to a window it does not know, and to a warm page that went away', async () => {
      await expect(manager.awaitAdoption(9999)).resolves.toBeNull();

      const reloaded = warmUp();
      const askedBeforeReload = manager.awaitAdoption(reloaded.webContents.id);
      reloaded.webContents.emit('did-start-navigation', mainFrameLoad);
      await expect(askedBeforeReload).resolves.toBeNull();

      const askedBeforeTeardown = manager.awaitAdoption(reloaded.webContents.id);
      manager.destroyAll();
      await expect(askedBeforeTeardown).resolves.toBeNull();
    });
  });

  describe('keeping one ready', () => {
    it('builds the next warm window after an adoption, once the delay has passed again', () => {
      warmUp();
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/rewarm.tsx' }));
      expect(constructedWindows).toHaveLength(1);

      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS - 1);
      expect(constructedWindows).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(constructedWindows).toHaveLength(2);
      expect(bootArgumentsOf(constructedWindows[1])).toContain(`${POPOUT_WARM_ARG_PREFIX}changes-file`);
    });

    it('builds none while the kind is at its cap, and one again when a window closes', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      const opened = [];
      for (let fileIndex = 0; fileIndex < 8; fileIndex += 1) {
        opened.push(manager.open('changes-file', makeChangesFileParams({ filePath: `src/capped-${fileIndex}.tsx` })));
      }
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(constructedWindows).toHaveLength(8);

      asMockWindow(opened[0]).emit('closed');
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      expect(constructedWindows).toHaveLength(9);
    });

    it('replaces a warm window that closed some other way', () => {
      const warm = warmUp();
      warm.close();

      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      expect(constructedWindows).toHaveLength(2);
    });
  });

  describe('letting it go', () => {
    it('keeps an unwanted warm window for the linger, then destroys it', () => {
      const warm = warmUp();
      manager.setPrewarmDemand(SENDER, 'changes-file', false);

      vi.advanceTimersByTime(PREWARM_LINGER_MS - 1);
      expect(warm.isDestroyed()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(warm.isDestroyed()).toBe(true);
      // And builds no other.
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(constructedWindows).toHaveLength(1);
    });

    it('keeps the same window when it is wanted again inside the linger', () => {
      const warm = warmUp();
      manager.setPrewarmDemand(SENDER, 'changes-file', false);
      vi.advanceTimersByTime(PREWARM_LINGER_MS / 2);
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);

      expect(warm.isDestroyed()).toBe(false);
      expect(constructedWindows).toHaveLength(1);
    });

    it('counts the panels of one window: closing one of two keeps it warm', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      const warm = warmUp();
      manager.setPrewarmDemand(SENDER, 'changes-file', false);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(warm.isDestroyed()).toBe(false);

      manager.setPrewarmDemand(SENDER, 'changes-file', false);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(warm.isDestroyed()).toBe(true);
    });

    it('never counts below zero: a stray withdrawal does not cancel the next ask', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', false);

      const warm = warmUp();

      expect(warm.isDestroyed()).toBe(false);
    });

    it('drops everything a window asked for when its page goes away', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      const warm = warmUp();

      manager.clearPrewarmDemand(SENDER);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);

      expect(warm.isDestroyed()).toBe(true);
    });
  });

  describe('a warm window that fails', () => {
    it('destroys one whose renderer died, and stops rebuilding at the failure limit until demand starts over', () => {
      let warm = warmUp();
      for (let failure = 1; failure <= PREWARM_FAILURE_LIMIT; failure += 1) {
        warm.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
        // Destroyed, never just forgotten: a window outlives its renderer.
        expect(warm.isDestroyed()).toBe(true);
        vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
        warm = constructedWindows.at(-1) as MockWarmWindowLike;
      }
      expect(constructedWindows).toHaveLength(PREWARM_FAILURE_LIMIT);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(constructedWindows).toHaveLength(PREWARM_FAILURE_LIMIT);

      manager.setPrewarmDemand(SENDER, 'changes-file', false);
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      expect(constructedWindows).toHaveLength(PREWARM_FAILURE_LIMIT + 1);
    });

    it('destroys one whose page did not load, reports it as a warm failure, and never shows it', () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const warm = warmUp();

      warm.webContents.emit('did-fail-load', {}, -7, 'ERR_TIMED_OUT', 'file:///mock/renderer/index.html', true);

      expect(warm.isDestroyed()).toBe(true);
      expect(warm.show).not.toHaveBeenCalled();
      const warmReports = mockReportHandledError.mock.calls
        .map((call) => call[1] as Record<string, string>)
        .filter((tags) => tags.stage === 'warm');
      expect(warmReports).toHaveLength(1);
      expect(warmReports[0]).toMatchObject({ kind: 'changes-file', error_code: '-7' });
    });

    it('leaves an adopted window alone when its renderer dies: that one is the user\'s to close', () => {
      const warm = warmUp();
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/crashed-open.tsx' }));

      warm.webContents.emit('render-process-gone', {}, { reason: 'crashed' });

      expect(warm.isDestroyed()).toBe(false);
    });
  });

  // A throw between taking the warm window and tracking it would leave a
  // hidden window nothing sweeps, which keeps the app from quitting.
  describe('a throw while setting up an open', () => {
    it('destroys the adopted window, answers its pending ask null, tracks nothing, and warms a new one, when the cascade throws', async () => {
      const firstParams = makeChangesFileParams({ filePath: 'src/first.tsx' });
      manager.open('changes-file', firstParams);
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      const warm = constructedWindows.at(-1) as MockWarmWindowLike;
      const pendingAsk = manager.awaitAdoption(warm.webContents.id);
      vi.mocked(screen.getDisplayMatching).mockImplementationOnce(() => {
        throw new Error('display lookup failed');
      });
      const failingParams = makeChangesFileParams({ filePath: 'src/failing.tsx' });

      expect(() => manager.open('changes-file', failingParams)).toThrow('display lookup failed');

      expect(warm.isDestroyed()).toBe(true);
      await expect(pendingAsk).resolves.toBeNull();
      expect(manager.has('changes-file', failingParams)).toBe(false);
      expect(manager.listOpenKeys()).toEqual(['changes-file:project-1:task-1:src/first.tsx']);
      expect(mockTrackFeatureUsed).toHaveBeenCalledTimes(1);

      // Demand still stands, so the next open has a warm window again.
      const builtBefore = constructedWindows.length;
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS - 1);
      expect(constructedWindows).toHaveLength(builtBefore);
      vi.advanceTimersByTime(1);
      expect(constructedWindows).toHaveLength(builtBefore + 1);
      expect(constructedWindows.at(-1)?.isDestroyed()).toBe(false);
    });

    it('destroys the adopted window and warms a new one when dressing it for the open throws', async () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      const warm = constructedWindows.at(-1) as MockWarmWindowLike;
      warm.setTitle.mockImplementationOnce(() => {
        throw new Error('title failed');
      });
      const pendingAsk = manager.awaitAdoption(warm.webContents.id);
      const params = makeChangesFileParams({ filePath: 'src/dress-fails.tsx' });

      expect(() => manager.open('changes-file', params)).toThrow('title failed');

      expect(warm.isDestroyed()).toBe(true);
      expect(warm.show).not.toHaveBeenCalled();
      await expect(pendingAsk).resolves.toBeNull();
      expect(manager.has('changes-file', params)).toBe(false);
      expect(manager.listOpenKeys()).toEqual([]);
      expect(onOpenSetChanged).not.toHaveBeenCalled();

      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      expect(constructedWindows).toHaveLength(2);
      expect(constructedWindows[1].isDestroyed()).toBe(false);
    });

    it('destroys a window built cold for the open, and tracks nothing, when the cascade throws', () => {
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/first-cold.tsx' }));
      vi.mocked(screen.getDisplayMatching).mockImplementationOnce(() => {
        throw new Error('display lookup failed');
      });
      const failingParams = makeChangesFileParams({ filePath: 'src/failing-cold.tsx' });

      expect(() => manager.open('changes-file', failingParams)).toThrow('display lookup failed');

      expect(constructedWindows).toHaveLength(2);
      expect(constructedWindows[1].isDestroyed()).toBe(true);
      expect(constructedWindows[0].isDestroyed()).toBe(false);
      expect(manager.has('changes-file', failingParams)).toBe(false);
      expect(manager.listOpenKeys()).toEqual(['changes-file:project-1:task-1:src/first-cold.tsx']);
    });
  });

  describe('destroyAll()', () => {
    it('destroys the open windows and the warm one, and builds nothing afterwards', () => {
      const adopted = warmUp();
      manager.open('changes-file', makeChangesFileParams({ filePath: 'src/swept.tsx' }));
      vi.advanceTimersByTime(PREWARM_BUILD_DELAY_MS);
      const warm = constructedWindows[1];
      expect(warm.isDestroyed()).toBe(false);

      manager.destroyAll();

      // The hidden one above all: left alive, it is the window that stops the app from quitting.
      expect(warm.isDestroyed()).toBe(true);
      expect(adopted.isDestroyed()).toBe(true);
      expect(manager.listOpenKeys()).toEqual([]);
      vi.advanceTimersByTime(PREWARM_LINGER_MS);
      expect(constructedWindows).toHaveLength(2);
    });

    it('cancels a build that was only scheduled', () => {
      manager.setPrewarmDemand(SENDER, 'changes-file', true);

      manager.destroyAll();
      vi.advanceTimersByTime(PREWARM_LINGER_MS);

      expect(constructedWindows).toHaveLength(0);
    });
  });
});
