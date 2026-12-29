/**
 * Unit tests for the BROWSER_CLEAR_STORAGE IPC handler in
 * src/main/ipc/handlers/browser.ts.
 *
 * The handler must:
 *   - call session.fromPartition with the exact BROWSER_PARTITION constant
 *   - call clearStorageData with the exact storages array
 *   - then call clearCache, then clearAuthCache, in that order
 *   - propagate rejection when any sub-call throws
 *
 * Strategy mirrors agent-list-handler.test.ts: capture ipcMain.handle
 * registrations via a mocked electron module, then invoke the captured
 * handler directly without a running Electron process.
 *
 * vi.hoisted() is required for the fake session spies because vi.mock()
 * factories are hoisted to the top of the module by Vitest's transform,
 * which means they execute before any top-level variable declarations.
 * Wrapping the spies in vi.hoisted() ensures they are initialized before
 * the factory runs.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted spy objects
// ---------------------------------------------------------------------------

const {
  capturedHandlers,
  fakeClearStorageData,
  fakeClearCache,
  fakeClearAuthCache,
  fakeFromPartition,
  fakeReaddirSync,
  deadGuestIds,
  fakeRegistryRegister,
  fakeRegistryUnregister,
  fakeRegistryUnregisterByWebContentsId,
  fakeRegistrySetVisibility,
  fakeRegistrySetPaneClosedHandler,
  fakeRegistrySetPaneRegisteredHandler,
  fakeRegistryGetByTaskId,
  fakeRegistryResolveLiveGuest,
  fakeRegistryList,
  fakeFindLiveSessionByTaskId,
  capturedHandoffDependencies,
} = vi.hoisted(() => {
  const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

  const fakeClearStorageData = vi.fn(async () => undefined);
  const fakeClearCache = vi.fn(async () => undefined);
  const fakeClearAuthCache = vi.fn(async () => undefined);

  const fakeSession = {
    clearStorageData: fakeClearStorageData,
    clearCache: fakeClearCache,
    clearAuthCache: fakeClearAuthCache,
  };

  const fakeFromPartition = vi.fn((_partition: string) => fakeSession);

  const fakeReaddirSync = vi.fn(() => [] as { isDirectory: () => boolean; name: string }[]);

  // BROWSER_PANE_REGISTER refuses a guest that is already gone. Every guest
  // is live unless a test names it here.
  const deadGuestIds = new Set<number>();

  // The handler logs the handle the registry minted, so the fake must hand
  // one back or the trace line throws before the assertion runs.
  const fakeRegistryRegister = vi.fn(() => ({ sessionId: 'pane_test0001' }));
  const fakeRegistryUnregister = vi.fn();
  const fakeRegistryUnregisterByWebContentsId = vi.fn();
  const fakeRegistrySetVisibility = vi.fn();
  const fakeRegistrySetPaneClosedHandler = vi.fn();
  const fakeRegistrySetPaneRegisteredHandler = vi.fn();
  // BROWSER_URL_GET now calls offscreenSurfaceUrl (browser-pane-opener.ts),
  // which reads these two registry methods through liveOffscreenSurface.
  // Default to "no offscreen surface for this task" so every pre-existing
  // caller of registerBrowserHandlers keeps its prior (pre-this-branch)
  // behavior unless a test overrides the return value.
  const fakeRegistryGetByTaskId = vi.fn(() => [] as unknown[]);
  const fakeRegistryResolveLiveGuest = vi.fn(() => ({ ok: false as const, kind: 'pane-destroyed', detail: 'not used' }));
  const fakeRegistryList = vi.fn(() => [] as unknown[]);
  const fakeFindLiveSessionByTaskId = vi.fn<(taskId: string) => boolean>(() => false);
  /** The dependencies the handler wires into the lane hand-off, so its
   *  `hasLiveSession` policy can be exercised directly. */
  const capturedHandoffDependencies: { hasLiveSession?: (taskId: string) => boolean } = {};

  return {
    capturedHandlers,
    fakeClearStorageData,
    fakeClearCache,
    fakeClearAuthCache,
    fakeFromPartition,
    fakeReaddirSync,
    deadGuestIds,
    fakeRegistryRegister,
    fakeRegistryUnregister,
    fakeRegistryUnregisterByWebContentsId,
    fakeRegistrySetVisibility,
    fakeRegistrySetPaneClosedHandler,
    fakeRegistrySetPaneRegisteredHandler,
    fakeRegistryGetByTaskId,
    fakeRegistryResolveLiveGuest,
    fakeRegistryList,
    fakeFindLiveSessionByTaskId,
    capturedHandoffDependencies,
  };
});

vi.mock('../../src/main/browser/browser-lane-handoff', () => ({
  installLaneHandoff: (dependencies: { hasLiveSession: (taskId: string) => boolean }) => {
    capturedHandoffDependencies.hasLiveSession = dependencies.hasLiveSession;
  },
}));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({
  app: {
    getVersion: vi.fn(() => '0.0.0'),
    getPath: vi.fn(() => '/tmp'),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
    on: vi.fn(),
  },
  session: {
    fromPartition: fakeFromPartition,
  },
  webContents: {
    fromId: vi.fn((id: number) => (deadGuestIds.has(id) ? undefined : { isDestroyed: () => false })),
  },
  Notification: { isSupported: vi.fn(() => false) },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('../../src/main/browser/browser-url-store', () => ({
  browserUrlStore: {
    get: vi.fn(() => null),
    set: vi.fn(),
    clear: vi.fn(),
  },
}));

vi.mock('node:fs', () => ({
  default: {
    promises: {
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
    },
    readdirSync: fakeReaddirSync,
  },
  promises: {
    mkdir: vi.fn(async () => undefined),
    writeFile: vi.fn(async () => undefined),
  },
}));

vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    // The crashed-surfaces push re-reads the map on every membership change.
    onMembershipChange: vi.fn(),
    register: fakeRegistryRegister,
    unregister: fakeRegistryUnregister,
    unregisterByWebContentsId: fakeRegistryUnregisterByWebContentsId,
    // BROWSER_PANE_USER_CLOSE looks up the guest's owner to clear the reason the
    // agent gave (decision 46) and its control (decision 58) before it retires the guest.
    getByWebContentsId: vi.fn(() => undefined),
    setVisibility: fakeRegistrySetVisibility,
    // registerBrowserHandlers installs the lane hand-off, which subscribes to
    // both registry callbacks. Omitting them makes every test in this file
    // throw at registration time, before it reaches its own subject.
    setPaneClosedHandler: fakeRegistrySetPaneClosedHandler,
    setPaneRegisteredHandler: fakeRegistrySetPaneRegisteredHandler,
    // BROWSER_URL_GET's offscreen-priority read (browser-pane-opener.ts's
    // liveOffscreenSurface / paneStatus) calls all three of these.
    getByTaskId: fakeRegistryGetByTaskId,
    resolveLiveGuest: fakeRegistryResolveLiveGuest,
    list: fakeRegistryList,
  },
}));

// ---------------------------------------------------------------------------
// Import under test (must come after all vi.mock() calls)
// ---------------------------------------------------------------------------

import { webContents, type WebContents } from 'electron';
import { registerBrowserHandlers } from '../../src/main/ipc/handlers/browser';
import {
  BROWSER_PARTITION,
  browserPartitionForProjectIdentity,
  browserPartitionForTask,
  partitionDirName,
} from '../../src/shared/browser/browser-partition';
import { browserUrlStore } from '../../src/main/browser/browser-url-store';
import { bindGuestOwner, forgetAgentControl, isGuestUnderAgentControl, markAgentControl } from '../../src/main/browser/passkey-guard';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContext() {
  // The clear-storage handler does not exercise the paste path; no
  // terminalSubmit mock is needed here. If a future browser-handler test
  // does need paste, mock `terminalSubmit: { submitContent: vi.fn(...) }`
  // instead - PasteEngine is no longer reachable directly through the
  // IpcContext.
  return {
    currentProjectPath: null,
    currentProjectId: null,
    configManager: {
      loadProjectOverrides: vi.fn(() => null),
    },
    // registerPane backfills the pane's project from the session registry, the
    // only authoritative source (the renderer's value is ambient and goes stale
    // in a pop-out). Tests override the return per case.
    sessionManager: {
      getSessionProjectId: fakeGetSessionProjectId,
      hasLiveSessionForTask: fakeFindLiveSessionByTaskId,
      // registerBrowserHandlers listens for a Command Terminal's removal.
      on: vi.fn(),
    },
  };
}

const fakeGetSessionProjectId = vi.fn<(sessionId: string) => string | undefined>(() => undefined);

async function invokeClearStorage(): Promise<unknown> {
  const handler = capturedHandlers.get('browser:clearStorage');
  if (!handler) throw new Error('browser:clearStorage handler not registered');
  // Pass undefined as the first arg to match ipcMain.handle's (_event) signature
  // without needing a real IpcMainInvokeEvent object.
  return handler(undefined);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BROWSER_CLEAR_STORAGE IPC handler', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeFromPartition.mockClear();
    fakeClearStorageData.mockClear();
    fakeClearCache.mockClear();
    fakeClearAuthCache.mockClear();
    // Restore default resolving behavior before each test.
    fakeClearStorageData.mockResolvedValue(undefined);
    fakeClearCache.mockResolvedValue(undefined);
    fakeClearAuthCache.mockResolvedValue(undefined);

    const context = makeContext();
    registerBrowserHandlers(context as Parameters<typeof registerBrowserHandlers>[0]);
  });

  it('calls session.fromPartition with the BROWSER_PARTITION constant', async () => {
    await invokeClearStorage();

    expect(fakeFromPartition).toHaveBeenCalledOnce();
    expect(fakeFromPartition).toHaveBeenCalledWith(BROWSER_PARTITION);
    expect(fakeFromPartition).toHaveBeenCalledWith('persist:kangentic-browser');
  });

  it('calls clearStorageData with the exact storages array', async () => {
    await invokeClearStorage();

    expect(fakeClearStorageData).toHaveBeenCalledOnce();
    expect(fakeClearStorageData).toHaveBeenCalledWith({
      storages: ['cookies', 'localstorage', 'indexdb', 'shadercache', 'cachestorage', 'serviceworkers'],
    });
  });

  it('calls clearCache after clearStorageData, then clearAuthCache after clearCache', async () => {
    const callOrder: string[] = [];

    fakeClearStorageData.mockImplementation(async () => { callOrder.push('clearStorageData'); });
    fakeClearCache.mockImplementation(async () => { callOrder.push('clearCache'); });
    fakeClearAuthCache.mockImplementation(async () => { callOrder.push('clearAuthCache'); });

    await invokeClearStorage();

    expect(callOrder).toEqual(['clearStorageData', 'clearCache', 'clearAuthCache']);
  });

  it('propagates rejection when clearStorageData throws', async () => {
    fakeClearStorageData.mockRejectedValue(new Error('disk full'));

    await expect(invokeClearStorage()).rejects.toThrow('disk full');
  });

  it('propagates rejection when clearCache throws after clearStorageData resolves', async () => {
    fakeClearStorageData.mockResolvedValue(undefined);
    fakeClearCache.mockRejectedValue(new Error('cache error'));

    await expect(invokeClearStorage()).rejects.toThrow('cache error');
  });

  it('propagates rejection when clearAuthCache throws after clearStorageData and clearCache resolve', async () => {
    fakeClearStorageData.mockResolvedValue(undefined);
    fakeClearCache.mockResolvedValue(undefined);
    fakeClearAuthCache.mockRejectedValue(new Error('auth cache error'));

    await expect(invokeClearStorage()).rejects.toThrow('auth cache error');
  });

  it('does not call clearCache when clearStorageData rejects (partial-failure stops the chain)', async () => {
    fakeClearStorageData.mockRejectedValue(new Error('storage error'));

    await expect(invokeClearStorage()).rejects.toThrow();

    expect(fakeClearCache).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Multi-partition enumeration when a project is open: the handler wipes the
// legacy jar, the project's identity jar, and every task jar it owns on disk,
// found by prefix-scanning the Partitions directory (readdirSync is mocked).
// ---------------------------------------------------------------------------

const PROJECT_ID = 'abcdef01-2345-6789-abcd-ef0123456789';
const TASK_A = 'aaaaaaaa-0000-0000-0000-000000000000';
const TASK_B = 'bbbbbbbb-0000-0000-0000-000000000000';
const OTHER_PROJECT_TASK_DIR = partitionDirName(
  browserPartitionForTask('99999999-9999-9999-9999-999999999999', TASK_A),
);
const taskDirA = partitionDirName(browserPartitionForTask(PROJECT_ID, TASK_A));
const taskDirB = partitionDirName(browserPartitionForTask(PROJECT_ID, TASK_B));
const identityDir = partitionDirName(browserPartitionForProjectIdentity(PROJECT_ID));

async function invokeClearStorageForProject(): Promise<unknown> {
  const handler = capturedHandlers.get('browser:clearStorage');
  if (!handler) throw new Error('browser:clearStorage handler not registered');
  return handler(undefined);
}

describe('BROWSER_CLEAR_STORAGE IPC handler - with project open (multi-partition)', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeFromPartition.mockClear();
    fakeClearStorageData.mockClear();
    fakeClearCache.mockClear();
    fakeClearAuthCache.mockClear();
    fakeReaddirSync.mockClear();
    fakeClearStorageData.mockResolvedValue(undefined);
    fakeClearCache.mockResolvedValue(undefined);
    fakeClearAuthCache.mockResolvedValue(undefined);

    // The Partitions directory holds two of this project's task jars, a
    // different project's jar (must NOT match), and the legacy shared jar.
    fakeReaddirSync.mockReturnValue([
      { isDirectory: () => true, name: taskDirA },
      { isDirectory: () => true, name: taskDirB },
      { isDirectory: () => true, name: OTHER_PROJECT_TASK_DIR },
      { isDirectory: () => true, name: 'kangentic-browser' },
    ]);

    const context = {
      currentProjectPath: '/mock/project',
      currentProjectId: PROJECT_ID,
      configManager: { loadProjectOverrides: vi.fn(() => null) },
      sessionManager: { on: vi.fn() },
    };
    registerBrowserHandlers(context as Parameters<typeof registerBrowserHandlers>[0]);
  });

  it('clears legacy + identity + the project own task jars, never another project own', async () => {
    await invokeClearStorageForProject();

    // legacy + identity + task A + task B = 4. The other project's jar and the
    // legacy shared jar dir do not add a duplicate.
    expect(fakeFromPartition).toHaveBeenCalledTimes(4);
    for (const partition of [
      BROWSER_PARTITION,
      browserPartitionForProjectIdentity(PROJECT_ID),
      browserPartitionForTask(PROJECT_ID, TASK_A),
      browserPartitionForTask(PROJECT_ID, TASK_B),
    ]) {
      expect(fakeFromPartition).toHaveBeenCalledWith(partition);
    }
    expect(fakeFromPartition).not.toHaveBeenCalledWith(`persist:${OTHER_PROJECT_TASK_DIR}`);
  });

  it('calls the three-step clear sequence once per partition', async () => {
    await invokeClearStorageForProject();
    expect(fakeClearStorageData).toHaveBeenCalledTimes(4);
    expect(fakeClearCache).toHaveBeenCalledTimes(4);
    expect(fakeClearAuthCache).toHaveBeenCalledTimes(4);
  });

  it('skips a Partitions entry that is not a directory', async () => {
    fakeReaddirSync.mockReturnValue([
      { isDirectory: () => true, name: taskDirA },
      { isDirectory: () => false, name: `${taskDirB}.tmp` }, // a file, not a dir
    ]);

    await invokeClearStorageForProject();

    // legacy + identity + task A = 3 (the file entry is excluded).
    expect(fakeFromPartition).toHaveBeenCalledTimes(3);
    expect(fakeFromPartition).toHaveBeenCalledWith(browserPartitionForTask(PROJECT_ID, TASK_A));
  });

  it('clears legacy + identity when the Partitions directory cannot be read', async () => {
    fakeReaddirSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    await invokeClearStorageForProject();

    // Graceful: 2 partitions (legacy + identity), no throw propagated.
    expect(fakeFromPartition).toHaveBeenCalledTimes(2);
    expect(fakeFromPartition).toHaveBeenCalledWith(BROWSER_PARTITION);
    expect(fakeFromPartition).toHaveBeenCalledWith(browserPartitionForProjectIdentity(PROJECT_ID));
  });
});

// ---------------------------------------------------------------------------
// Hole #5: BROWSER_PANE_REGISTER / BROWSER_PANE_UNREGISTER input validation
// ---------------------------------------------------------------------------

const VALID_SESSION_ID = '12345678-1234-1234-1234-123456789012';

async function invokeRegisterPane(input: unknown): Promise<unknown> {
  const handler = capturedHandlers.get('browser:paneRegister');
  if (!handler) throw new Error('browser:paneRegister handler not registered');
  return handler(undefined, input);
}

async function invokeUnregisterPane(webContentsId: unknown): Promise<unknown> {
  const handler = capturedHandlers.get('browser:paneUnregister');
  if (!handler) throw new Error('browser:paneUnregister handler not registered');
  return handler(undefined, webContentsId);
}

describe('BROWSER_PANE_REGISTER IPC handler', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeRegistryRegister.mockClear();
    fakeRegistryUnregister.mockClear();
    fakeGetSessionProjectId.mockReset();
    fakeGetSessionProjectId.mockReturnValue(undefined);

    registerBrowserHandlers(makeContext() as unknown as Parameters<typeof registerBrowserHandlers>[0]);
  });

  it('throws on null input', async () => {
    await expect(invokeRegisterPane(null)).rejects.toThrow('malformed sessionId');
  });

  it('throws when sessionId is missing from the input object', async () => {
    await expect(
      invokeRegisterPane({ webContentsId: 1, taskId: 't', projectId: 'p' }),
    ).rejects.toThrow('malformed sessionId');
  });

  it('throws when sessionId is not a UUID', async () => {
    await expect(
      invokeRegisterPane({ sessionId: 'not-a-uuid', webContentsId: 1, taskId: 't' }),
    ).rejects.toThrow('malformed sessionId');
  });

  it('throws when webContentsId is a float', async () => {
    await expect(
      invokeRegisterPane({ sessionId: VALID_SESSION_ID, webContentsId: 1.5, taskId: 't' }),
    ).rejects.toThrow('invalid webContentsId');
  });

  it('throws when webContentsId is zero', async () => {
    await expect(
      invokeRegisterPane({ sessionId: VALID_SESSION_ID, webContentsId: 0, taskId: 't' }),
    ).rejects.toThrow('invalid webContentsId');
  });

  it('throws when webContentsId is negative', async () => {
    await expect(
      invokeRegisterPane({ sessionId: VALID_SESSION_ID, webContentsId: -1, taskId: 't' }),
    ).rejects.toThrow('invalid webContentsId');
  });

  it('calls browserPaneRegistry.register with the renderer session as the OWNER, never as a handle', async () => {
    await invokeRegisterPane({
      sessionId: VALID_SESSION_ID,
      taskId: 'task-1',
      projectId: 'proj-1',
      webContentsId: 42,
      url: 'http://localhost:3000',
    });

    expect(fakeRegistryRegister).toHaveBeenCalledOnce();
    expect(fakeRegistryRegister).toHaveBeenCalledWith({
      ownerSessionId: VALID_SESSION_ID,
      taskId: 'task-1',
      projectId: 'proj-1',
      webContentsId: 42,
      url: 'http://localhost:3000',
    });
    // The handle is the registry's to mint (or keep, for a guest it already
    // knows); the handler must not pass one.
    expect(fakeRegistryRegister.mock.calls[0][0]).not.toHaveProperty('handle');
  });

  it('maps missing projectId to null and missing url to null', async () => {
    await invokeRegisterPane({
      sessionId: VALID_SESSION_ID,
      taskId: 'task-2',
      webContentsId: 7,
    });

    expect(fakeRegistryRegister).toHaveBeenCalledWith({
      ownerSessionId: VALID_SESSION_ID,
      taskId: 'task-2',
      projectId: null,
      webContentsId: 7,
      url: null,
    });
  });

  // The registered projectId is what resolveTarget scopes MCP access by, so it
  // must come from the session registry (stamped at spawn) rather than the
  // renderer's ambient currentProject, which a pop-out window holds stale
  // across a project switch.
  it('prefers the session registry project over a stale renderer value', async () => {
    fakeGetSessionProjectId.mockReturnValue('proj-real');
    await invokeRegisterPane({
      sessionId: VALID_SESSION_ID,
      taskId: 'task-1',
      projectId: 'proj-stale',
      webContentsId: 42,
      url: null,
    });
    expect(fakeRegistryRegister).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-real' }),
    );
  });

  // A drive marks its control under the registry's project. A guest left under the pane's stale one
  // reads as the person's, so an agent's read would take the debugger off a page it controls.
  it('binds the guest to the project it registered, over the stale one the pane named', async () => {
    const guest = { isDestroyed: () => false } as unknown as WebContents;
    bindGuestOwner(guest, { projectId: 'proj-stale', ownerKey: 'task-1' });
    vi.mocked(webContents.fromId).mockReturnValueOnce(guest);
    fakeGetSessionProjectId.mockReturnValue('proj-real');
    await invokeRegisterPane({
      sessionId: VALID_SESSION_ID,
      taskId: 'task-1',
      projectId: 'proj-stale',
      webContentsId: 42,
      url: null,
    });

    markAgentControl('proj-real', 'task-1');
    expect(isGuestUnderAgentControl(guest)).toBe(true);
    forgetAgentControl('proj-real', 'task-1');
    expect(isGuestUnderAgentControl(guest)).toBe(false);
  });

  it('falls back to the renderer value for a session the registry does not know', async () => {
    fakeGetSessionProjectId.mockReturnValue(undefined);
    await invokeRegisterPane({
      sessionId: VALID_SESSION_ID,
      taskId: 'task-1',
      projectId: 'proj-from-renderer',
      webContentsId: 42,
      url: null,
    });
    expect(fakeRegistryRegister).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-from-renderer' }),
    );
  });

  // A page that calls window.close() destroys its guest, and the renderer
  // re-sent that dead id on every project switch. Each bind minted a handle no
  // tool could drive (decision 49: three of them against one dead id).
  it('registers nothing, and does not throw, for a guest that is already gone', async () => {
    deadGuestIds.add(14);
    try {
      await expect(
        invokeRegisterPane({ sessionId: VALID_SESSION_ID, taskId: 'task-1', projectId: 'proj-1', webContentsId: 14, url: null }),
      ).resolves.toBeUndefined();
      expect(fakeRegistryRegister).not.toHaveBeenCalled();
    } finally {
      deadGuestIds.delete(14);
    }
  });
});

describe('BROWSER_PANE_UNREGISTER IPC handler', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeRegistryUnregister.mockClear();
    fakeRegistryUnregisterByWebContentsId.mockClear();

    registerBrowserHandlers(makeContext() as unknown as Parameters<typeof registerBrowserHandlers>[0]);
  });

  // The renderer unregisters the exact GUEST it registered. Keyed on the
  // guest rather than the session so an out-of-order unmount across the
  // in-app pane and its pop-out can only ever remove its own registration.
  for (const [name, value] of [
    ['a float', 1.5],
    ['zero', 0],
    ['a negative number', -1],
    ['a string', 'not-a-number'],
    ['undefined', undefined],
  ] as const) {
    it(`returns without touching the registry when webContentsId is ${name}`, async () => {
      await invokeUnregisterPane(value);
      expect(fakeRegistryUnregisterByWebContentsId).not.toHaveBeenCalled();
      expect(fakeRegistryUnregister).not.toHaveBeenCalled();
    });
  }

  it('unregisters by guest id with the renderer-unmount reason on valid input', async () => {
    await invokeUnregisterPane(42);
    expect(fakeRegistryUnregisterByWebContentsId).toHaveBeenCalledOnce();
    expect(fakeRegistryUnregisterByWebContentsId).toHaveBeenCalledWith(42, 'renderer-unmount');
    // Never the session-keyed form: there is no session to key on any more.
    expect(fakeRegistryUnregister).not.toHaveBeenCalled();
  });
});

/**
 * The user's Close control retires the handle with its OWN reason, ahead of the
 * unmount, so the hand-off (which allowlists reasons) stands no lane up and the
 * agent is told the user closed the browser. Same input validation as unregister.
 */
describe('BROWSER_PANE_USER_CLOSE IPC handler', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeRegistryUnregisterByWebContentsId.mockClear();
    registerBrowserHandlers(makeContext() as unknown as Parameters<typeof registerBrowserHandlers>[0]);
  });

  async function invokeUserClose(webContentsId: unknown): Promise<unknown> {
    const handler = capturedHandlers.get('browser:paneUserClose');
    if (!handler) throw new Error('browser:paneUserClose handler not registered');
    return handler(undefined, webContentsId);
  }

  for (const [name, value] of [
    ['a float', 1.5],
    ['zero', 0],
    ['a string', 'not-a-number'],
    ['undefined', undefined],
  ] as const) {
    it(`returns without touching the registry when webContentsId is ${name}`, async () => {
      await invokeUserClose(value);
      expect(fakeRegistryUnregisterByWebContentsId).not.toHaveBeenCalled();
    });
  }

  it('retires the guest with the user-closed reason', async () => {
    await invokeUserClose(42);
    expect(fakeRegistryUnregisterByWebContentsId).toHaveBeenCalledOnce();
    expect(fakeRegistryUnregisterByWebContentsId).toHaveBeenCalledWith(42, 'user-closed');
  });
});

/**
 * Where a pane is on screen is echoed verbatim to every agent that lists panes,
 * so the handler admits only the shared enum's values.
 */
describe('BROWSER_PANE_VISIBILITY IPC handler', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeRegistrySetVisibility.mockClear();
    fakeRegistryRegister.mockClear();
    registerBrowserHandlers(makeContext() as unknown as Parameters<typeof registerBrowserHandlers>[0]);
  });

  async function invokeVisibility(webContentsId: unknown, visibility: unknown): Promise<unknown> {
    const handler = capturedHandlers.get('browser:paneVisibility');
    if (!handler) throw new Error('browser:paneVisibility handler not registered');
    return handler(undefined, webContentsId, visibility);
  }

  it('records each shared-enum value against the guest', async () => {
    for (const visibility of ['showing', 'hidden', 'parked', 'offscreen']) {
      await invokeVisibility(42, visibility);
      expect(fakeRegistrySetVisibility).toHaveBeenLastCalledWith(42, visibility);
    }
  });

  it('drops an unknown value and a malformed guest id', async () => {
    await invokeVisibility(42, 'minimized');
    await invokeVisibility(42, 7);
    await invokeVisibility(0, 'hidden');
    await invokeVisibility('42', 'hidden');
    expect(fakeRegistrySetVisibility).not.toHaveBeenCalled();
  });

  it('accepts a visibility carried by the registration itself, and drops an unknown one there too', async () => {
    await invokeRegisterPane({ sessionId: VALID_SESSION_ID, taskId: 'task-1', projectId: 'proj-1', webContentsId: 42, url: null, visibility: 'hidden' });
    expect(fakeRegistryRegister).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: 'hidden' }));
    await invokeRegisterPane({ sessionId: VALID_SESSION_ID, taskId: 'task-1', projectId: 'proj-1', webContentsId: 42, url: null, visibility: 'bogus' });
    expect(fakeRegistryRegister).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: undefined }));
  });
});

/**
 * The hand-off's "is there an agent worth preserving a browser for" policy is
 * the registry's kill-aware liveness query, not a bare "found a running row".
 * Observed live: the UI's stop flips the renderer's session to exited and drops
 * the PARKED window at once, whose pane then unregisters while main's registry
 * still says running (the PTY has not exited yet) - and a lane was stood up for
 * an agent that was being stopped. The kill-in-flight half of that answer is
 * pinned in session-registry.test.ts; this pins that the handler asks it.
 */
describe('lane hand-off liveness policy', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    fakeFindLiveSessionByTaskId.mockReset();
    registerBrowserHandlers(makeContext() as unknown as Parameters<typeof registerBrowserHandlers>[0]);
  });

  it('asks the kill-aware registry query for the task', () => {
    fakeFindLiveSessionByTaskId.mockReturnValue(true);
    expect(capturedHandoffDependencies.hasLiveSession?.('task-1')).toBe(true);
    expect(fakeFindLiveSessionByTaskId).toHaveBeenCalledWith('task-1');
  });

  it('does not count a task the registry reports as not live', () => {
    fakeFindLiveSessionByTaskId.mockReturnValue(false);
    expect(capturedHandoffDependencies.hasLiveSession?.('task-1')).toBe(false);
  });

  it('answers false rather than throwing when the lookup fails', () => {
    fakeFindLiveSessionByTaskId.mockImplementation(() => {
      throw new Error('registry unavailable');
    });
    expect(capturedHandoffDependencies.hasLiveSession?.('task-1')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Hole #6: BROWSER_URL_GET / BROWSER_URL_SET_TASK / BROWSER_URL_CLEAR_TASK
// project-scoped routing.
//
// These three handlers now resolve their project via
// resolveProjectContext(context, projectId) instead of reading the ambient
// context.currentProjectPath directly (see the comment above them in
// src/main/ipc/handlers/browser.ts). resolveProjectContext itself is fully
// unit-tested in isolation as a pure function
// (tests/unit/resolve-project-context.test.ts); what is NOT covered
// anywhere is that these three handlers actually THREAD the caller's
// explicit projectId argument into it and use the RESULT (not the raw
// ambient context fields) for the browserUrlStore / configManager calls.
// That wiring is exactly what a popped-out pane's cross-project URL-mixup
// bug (see the handler's own comment) depends on.
// ---------------------------------------------------------------------------

const URL_CURRENT_PROJECT_ID = 'proj-url-current';
const URL_CURRENT_PROJECT_PATH = '/mock/browser-url-current';
const URL_OTHER_PROJECT_ID = 'proj-url-other';
const URL_OTHER_PROJECT_PATH = '/mock/browser-url-other';

function makeUrlContext(opts: {
  currentProjectId?: string | null;
  currentProjectPath?: string | null;
  getByIdResult?: { path: string } | undefined;
} = {}) {
  const getById = vi.fn(() => opts.getByIdResult);
  // Note: 'currentProjectId' in opts, not `?? URL_CURRENT_PROJECT_ID` - an
  // explicit `null` in opts (the "no project open" cases) must NOT be
  // coalesced back to the default project, since `??` treats `null` as
  // nullish the same as `undefined`.
  return {
    currentProjectId: 'currentProjectId' in opts ? opts.currentProjectId : URL_CURRENT_PROJECT_ID,
    currentProjectPath: 'currentProjectPath' in opts ? opts.currentProjectPath : URL_CURRENT_PROJECT_PATH,
    configManager: {
      loadProjectOverrides: vi.fn(() => null),
    },
    projectRepo: { getById },
    sessionManager: {
      getSessionProjectId: vi.fn(() => undefined),
      on: vi.fn(),
    },
  };
}

async function invokeUrlGet(taskId: string, projectId?: string | null): Promise<unknown> {
  const handler = capturedHandlers.get('browser:urlGet');
  if (!handler) throw new Error('browser:urlGet handler not registered');
  return handler(undefined, taskId, projectId);
}

async function invokeUrlSetTask(taskId: string, url: string, projectId?: string | null): Promise<unknown> {
  const handler = capturedHandlers.get('browser:urlSetTask');
  if (!handler) throw new Error('browser:urlSetTask handler not registered');
  return handler(undefined, taskId, url, projectId);
}

async function invokeUrlClearTask(taskId: string, projectId?: string | null): Promise<unknown> {
  const handler = capturedHandlers.get('browser:urlClearTask');
  if (!handler) throw new Error('browser:urlClearTask handler not registered');
  return handler(undefined, taskId, projectId);
}

describe('BROWSER_URL_GET / SET_TASK / CLEAR_TASK IPC handlers - project-scoped routing', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    vi.mocked(browserUrlStore.get).mockClear();
    vi.mocked(browserUrlStore.set).mockClear();
    vi.mocked(browserUrlStore.clear).mockClear();
    vi.mocked(browserUrlStore.get).mockReturnValue(null);
    // Default to "no offscreen surface for this task" so only the two tests
    // below that deliberately register one see it.
    fakeRegistryGetByTaskId.mockReset().mockReturnValue([]);
    fakeRegistryResolveLiveGuest.mockReset();
    fakeRegistryList.mockReset().mockReturnValue([]);
  });

  it('BROWSER_URL_GET: omitted projectId falls back to the ambient current project', async () => {
    const context = makeUrlContext();
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await invokeUrlGet('task-1');

    expect(context.configManager.loadProjectOverrides).toHaveBeenCalledWith(URL_CURRENT_PROJECT_PATH);
    expect(browserUrlStore.get).toHaveBeenCalledWith(URL_CURRENT_PROJECT_PATH, 'task-1');
    // No explicit projectId was passed, so resolveProjectContext must not
    // consult the project repo at all.
    expect(context.projectRepo.getById).not.toHaveBeenCalled();
  });

  it('BROWSER_URL_GET: an explicit projectId for a DIFFERENT project routes to that project, not the ambient one', async () => {
    // This is the cross-project bug fix: a popped-out pane whose task belongs
    // to project OTHER navigates while project CURRENT is in the foreground.
    // Before routing through resolveProjectContext, the handler read
    // context.currentProjectPath unconditionally and would have read/written
    // OTHER's task URL against CURRENT's browser-urls.json instead.
    const context = makeUrlContext({ getByIdResult: { path: URL_OTHER_PROJECT_PATH } });
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await invokeUrlGet('task-1', URL_OTHER_PROJECT_ID);

    expect(context.projectRepo.getById).toHaveBeenCalledWith(URL_OTHER_PROJECT_ID);
    expect(context.configManager.loadProjectOverrides).toHaveBeenCalledWith(URL_OTHER_PROJECT_PATH);
    expect(context.configManager.loadProjectOverrides).not.toHaveBeenCalledWith(URL_CURRENT_PROJECT_PATH);
    expect(browserUrlStore.get).toHaveBeenCalledWith(URL_OTHER_PROJECT_PATH, 'task-1');
    expect(browserUrlStore.get).not.toHaveBeenCalledWith(URL_CURRENT_PROJECT_PATH, 'task-1');
  });

  // -------------------------------------------------------------------------
  // New in this branch: BROWSER_URL_GET prefers a task's live OFFSCREEN
  // surface (a lane) over the saved sidecar URL. See the handler's own
  // comment in src/main/ipc/handlers/browser.ts - a pane asking for its URL
  // while the task's surface is offscreen is a pane about to REPLACE that
  // surface, and the sidecar cannot know where the agent left it (it is
  // written by the PANE on its own did-navigate, which an offscreen surface
  // never fires). browser-pane-opener.test.ts pins the same priority order
  // at the RECLAIM call site (openPaneForCallerTask); nothing before this
  // covered that THIS handler's own separate call site (the one a
  // reopening pane's initial `src` is actually read from) reads the result.
  // -------------------------------------------------------------------------

  it('BROWSER_URL_GET: a live offscreen surface\'s URL outranks the saved sidecar value', async () => {
    vi.mocked(browserUrlStore.get).mockReturnValue('http://localhost:3000/stale-sidecar-url');
    fakeRegistryGetByTaskId.mockReturnValue([
      {
        sessionId: 'lane_live0001',
        ownerSessionId: null,
        taskId: 'task-1',
        projectId: URL_CURRENT_PROJECT_ID,
        webContentsId: 7,
        url: 'http://localhost:3000/live-offscreen-url',
        registeredAt: 0,
        kind: 'lane',
        widgetSize: null,
        visibility: 'offscreen',
      },
    ]);
    fakeRegistryResolveLiveGuest.mockReturnValue({ ok: true } as unknown as ReturnType<typeof fakeRegistryResolveLiveGuest>);
    fakeRegistryList.mockReturnValue([]);

    const context = makeUrlContext();
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    const result = await invokeUrlGet('task-1');

    expect(result).toMatchObject({ taskOverride: 'http://localhost:3000/live-offscreen-url' });
    // And the priority is scoped to the RESOLVED project, not any project.
    expect(fakeRegistryGetByTaskId).toHaveBeenCalledWith('task-1', URL_CURRENT_PROJECT_ID);
  });

  it('BROWSER_URL_GET: falls back to the saved sidecar value when the offscreen entry has no live guest', async () => {
    vi.mocked(browserUrlStore.get).mockReturnValue('http://localhost:3000/saved-sidecar-url');
    fakeRegistryGetByTaskId.mockReturnValue([
      {
        sessionId: 'lane_dead0001',
        ownerSessionId: null,
        taskId: 'task-1',
        projectId: URL_CURRENT_PROJECT_ID,
        webContentsId: 7,
        url: 'http://localhost:3000/dead-offscreen-url',
        registeredAt: 0,
        kind: 'lane',
        widgetSize: null,
        visibility: 'offscreen',
      },
    ]);
    // The registered entry's guest is gone (self-heals via resolveLiveGuest).
    fakeRegistryResolveLiveGuest.mockReturnValue({ ok: false, kind: 'pane-destroyed', detail: 'gone' });

    const context = makeUrlContext();
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    const result = await invokeUrlGet('task-1');

    expect(result).toMatchObject({ taskOverride: 'http://localhost:3000/saved-sidecar-url' });
  });

  it('BROWSER_URL_GET: no project open and no explicit projectId returns nulls without touching the store', async () => {
    const context = makeUrlContext({ currentProjectId: null, currentProjectPath: null });
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    const result = await invokeUrlGet('task-1');

    expect(result).toEqual({ projectDefault: null, taskOverride: null });
    expect(browserUrlStore.get).not.toHaveBeenCalled();
    expect(context.configManager.loadProjectOverrides).not.toHaveBeenCalled();
  });

  it('BROWSER_URL_SET_TASK: an explicit projectId for a DIFFERENT project writes to that project, not the ambient one', async () => {
    const context = makeUrlContext({ getByIdResult: { path: URL_OTHER_PROJECT_PATH } });
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await invokeUrlSetTask('task-1', 'http://localhost:3000', URL_OTHER_PROJECT_ID);

    expect(browserUrlStore.set).toHaveBeenCalledWith(URL_OTHER_PROJECT_PATH, 'task-1', 'http://localhost:3000');
    expect(browserUrlStore.set).not.toHaveBeenCalledWith(URL_CURRENT_PROJECT_PATH, 'task-1', 'http://localhost:3000');
  });

  it('BROWSER_URL_SET_TASK: throws "No project open" when no project resolves', async () => {
    const context = makeUrlContext({ currentProjectId: null, currentProjectPath: null });
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await expect(invokeUrlSetTask('task-1', 'http://localhost:3000')).rejects.toThrow('No project open');
    expect(browserUrlStore.set).not.toHaveBeenCalled();
  });

  it('BROWSER_URL_SET_TASK: throws "URL is required" when url is empty, even with a project resolved', async () => {
    const context = makeUrlContext();
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await expect(invokeUrlSetTask('task-1', '')).rejects.toThrow('URL is required');
    expect(browserUrlStore.set).not.toHaveBeenCalled();
  });

  it('BROWSER_URL_CLEAR_TASK: an explicit projectId for a DIFFERENT project clears that project, not the ambient one', async () => {
    const context = makeUrlContext({ getByIdResult: { path: URL_OTHER_PROJECT_PATH } });
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await invokeUrlClearTask('task-1', URL_OTHER_PROJECT_ID);

    expect(browserUrlStore.clear).toHaveBeenCalledWith(URL_OTHER_PROJECT_PATH, 'task-1');
    expect(browserUrlStore.clear).not.toHaveBeenCalledWith(URL_CURRENT_PROJECT_PATH, 'task-1');
  });

  it('BROWSER_URL_CLEAR_TASK: no-ops without throwing when no project resolves', async () => {
    const context = makeUrlContext({ currentProjectId: null, currentProjectPath: null });
    registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);

    await expect(invokeUrlClearTask('task-1')).resolves.toBeUndefined();
    expect(browserUrlStore.clear).not.toHaveBeenCalled();
  });
});
