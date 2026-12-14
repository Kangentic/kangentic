/**
 * A drive's input waits for the pane to take the drive's opening edge.
 *
 * Main pushes "an agent is driving", and the pane records what the user holds so it can hand focus
 * back afterwards. A click moves focus into the guest, and Chromium can deliver that move to a busy
 * host renderer ahead of a push main sent earlier. The pane then recorded the `<webview>`, armed
 * nothing, and the terminal never got the keyboard back, which is the hand-back
 * `tests/e2e/browser-agent-key-focus.spec.ts` asserts last.
 *
 * The round trip is the real code: the preload's subscriber, the browser IPC handlers, the
 * agent-input signal and `withGuest`. Only Electron's two pipes are stand-ins, with a push that
 * reaches the renderer late.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

type Listener = (event: unknown, ...listenerArguments: unknown[]) => void;

const electron = vi.hoisted(() => ({
  rendererListeners: new Map<string, Set<Listener>>(),
  mainListeners: new Map<string, Listener>(),
  sentToMain: [] as string[],
  exposed: new Map<string, unknown>(),
  guests: new Map<number, unknown>(),
}));

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0'), getPath: vi.fn(() => '/mock/userData') },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn((channel: string, listener: Listener) => {
      electron.mainListeners.set(channel, listener);
    }),
  },
  ipcRenderer: {
    send: vi.fn((channel: string, ...sendArguments: unknown[]) => {
      electron.sentToMain.push(channel);
      electron.mainListeners.get(channel)?.({}, ...sendArguments);
    }),
    on: vi.fn((channel: string, listener: Listener) => {
      const listeners = electron.rendererListeners.get(channel) ?? new Set<Listener>();
      electron.rendererListeners.set(channel, listeners.add(listener));
    }),
    invoke: vi.fn(),
    removeListener: vi.fn((channel: string, listener: Listener) => {
      electron.rendererListeners.get(channel)?.delete(listener);
    }),
  },
  contextBridge: {
    exposeInMainWorld: vi.fn((name: string, api: unknown) => {
      electron.exposed.set(name, api);
    }),
  },
  webUtils: { getPathForFile: vi.fn() },
  webContents: { fromId: vi.fn((id: number) => electron.guests.get(id)) },
  BrowserWindow: { fromWebContents: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  session: { fromPartition: vi.fn() },
  Notification: { isSupported: vi.fn(() => false) },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
}));
// Registers window listeners at module scope.
vi.mock('../../src/preload/diagnostics/renderer-crash-capture', () => ({
  installRendererCrashCapture: vi.fn(),
  reportPushCallbackFailure: vi.fn(),
}));
vi.mock('../../src/main/browser/cdp/cdp', () => ({
  attachDebugger: vi.fn(() => true),
  isDebuggerAttached: vi.fn(() => false),
  detachDebugger: vi.fn(),
  ensureFocusEmulation: vi.fn(),
  waitForDialogInterception: vi.fn(async () => {}),
  ensureVirtualAuthenticator: vi.fn(async () => true),
}));
vi.mock('../../src/main/browser/passkey-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/browser/passkey-guard')>()),
  markAgentControl: vi.fn(),
}));
vi.mock('../../src/main/browser/browser-url-store', () => ({
  browserUrlStore: { get: vi.fn(() => null), set: vi.fn(), clear: vi.fn() },
}));
vi.mock('../../src/main/pop-out/pop-out-window-manager', () => ({
  popOutWindowManager: { windowFor: vi.fn(), focus: vi.fn() },
}));

import { registerBrowserHandlers } from '../../src/main/ipc/handlers/browser';
import { withGuest } from '../../src/main/browser/browser-pane-driver';
import { browserPaneRegistry } from '../../src/main/browser/browser-pane-registry';
import { resetGuestDriveQueuesForTests } from '../../src/main/browser/guest-drive-queue';
import {
  setAgentInputSender,
  resetAgentInputSignalForTests,
  AGENT_INPUT_ARM_WAIT_MS,
  AGENT_INPUT_BURST_QUIET_MS,
} from '../../src/main/browser/agent-input-signal';
import { IPC } from '../../src/shared/ipc-channels';
import type { ElectronAPI } from '../../src/shared/types';

const GUEST_ID = 7;
/** How long the host renderer takes to get to a push. */
const RENDERER_BUSY_MS = 500;

/** What the user's keyboard is on, as the pane would read it from `document.activeElement`. */
let focused: 'terminal' | 'webview';
let drivesRun: number;
let pushes: boolean[];
let electronAPI: ElectronAPI;

/** A click: the drive's body moves focus into the guest the moment it runs. */
function driveClick(): Promise<unknown> {
  return withGuest(
    {
      selector: { projectId: 'p' },
      capability: 'interact',
      config: {
        enabled: true,
        allowInteraction: true,
        allowNavigation: true,
        allowEval: false,
        restrictNavigationToLocalhost: false,
      },
    },
    async () => {
      drivesRun += 1;
      focused = 'webview';
      return 'clicked';
    },
  );
}

/** The pane's focus guard, reduced to the one thing it does on the opening edge. */
function subscribePane(): string[] {
  const recorded: string[] = [];
  electronAPI.browser.onAgentInput((_webContentsId, active) => {
    if (active) recorded.push(focused);
  });
  return recorded;
}

function seedGuest(hosted: boolean): void {
  electron.guests.set(GUEST_ID, {
    id: GUEST_ID,
    isDestroyed: () => false,
    hostWebContents: hosted ? {} : null,
  });
}

beforeAll(async () => {
  await import('../../src/preload/preload');
  electronAPI = electron.exposed.get('electronAPI') as ElectronAPI;
  registerBrowserHandlers({
    currentProjectId: 'p',
    currentProjectPath: '/mock/project',
    configManager: { loadProjectOverrides: vi.fn(() => null) },
    projectRepo: { getById: vi.fn(() => undefined) },
    sessionManager: {
      getSessionProjectId: vi.fn(() => undefined),
      hasLiveSessionForTask: vi.fn(() => false),
      on: vi.fn(),
    },
  } as unknown as Parameters<typeof registerBrowserHandlers>[0]);
});

beforeEach(() => {
  vi.useFakeTimers();
  focused = 'terminal';
  drivesRun = 0;
  pushes = [];
  electron.sentToMain.length = 0;
  electron.rendererListeners.get(IPC.BROWSER_AGENT_INPUT)?.clear();
  resetGuestDriveQueuesForTests();
  resetAgentInputSignalForTests();
  browserPaneRegistry.detachAll();
  browserPaneRegistry.register({
    handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: GUEST_ID, url: null,
  });
  seedGuest(true);
  // `src/main/index.ts` sends to the guest's host window. This one is busy.
  setAgentInputSender((guest, active) => {
    pushes.push(active);
    setTimeout(() => {
      for (const listener of electron.rendererListeners.get(IPC.BROWSER_AGENT_INPUT) ?? []) {
        listener({}, guest.id, active, null);
      }
    }, RENDERER_BUSY_MS);
  });
});

afterEach(async () => {
  // Let a drive a failed case left waiting finish, so it cannot run inside the next one.
  await vi.advanceTimersByTimeAsync(AGENT_INPUT_ARM_WAIT_MS + AGENT_INPUT_BURST_QUIET_MS + RENDERER_BUSY_MS);
  vi.useRealTimers();
});

describe("a drive's input waits for the pane to take its opening edge", () => {
  it('lets the pane record the terminal before the click moves focus, and no longer than that', async () => {
    const recorded = subscribePane();

    const drive = driveClick();
    await vi.advanceTimersByTimeAsync(RENDERER_BUSY_MS);

    // What the pane read is what it hands the keyboard back to.
    expect(recorded).toEqual(['terminal']);
    // Its reply released the drive, well inside the bound.
    expect(drivesRun).toBe(1);
    await drive;
  });

  it('sends the input anyway once a renderer has been silent for the bound', async () => {
    const drive = driveClick();

    await vi.advanceTimersByTimeAsync(AGENT_INPUT_ARM_WAIT_MS - 1);
    expect(drivesRun).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(drivesRun).toBe(1);
    await drive;
  });

  it('does not wait again for a call inside the same burst, and replies to no end edge', async () => {
    subscribePane();
    const first = driveClick();
    await vi.advanceTimersByTimeAsync(RENDERER_BUSY_MS);
    expect(drivesRun).toBe(1);
    await first;

    const second = driveClick();
    await vi.advanceTimersByTimeAsync(0);
    expect(drivesRun).toBe(2);
    await second;

    await vi.advanceTimersByTimeAsync(AGENT_INPUT_BURST_QUIET_MS + RENDERER_BUSY_MS + 1);
    expect(pushes).toEqual([true, false]);
    expect(electron.sentToMain.filter((channel) => channel === IPC.BROWSER_AGENT_INPUT_ARMED)).toHaveLength(1);
  });

  it('does not wait for a guest with no host window, which has no pane to reply', async () => {
    seedGuest(false);

    const drive = driveClick();
    await vi.advanceTimersByTimeAsync(0);
    expect(drivesRun).toBe(1);
    await drive;
  });
});
