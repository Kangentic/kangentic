/**
 * Regression guard: the four config IPC handlers that mutate config on disk
 * must all call applyRuntimeConfig() so the running app's in-memory state
 * (shell, concurrency, idle timeout) stays in sync with the saved file.
 *
 * History: CONFIG_SET_PROJECT used to save overrides but skip the apply
 * step entirely. Changing the terminal shell in project settings silently
 * required a project reopen to take effect. This test file pins the wiring
 * so the regression cannot recur.
 *
 * Covered handlers (all in src/main/ipc/handlers/system.ts):
 *   CONFIG_SET                   - always applies for currentProjectPath
 *   CONFIG_SET_PROJECT           - always applies (currentProjectPath must be set)
 *   CONFIG_SET_PROJECT_BY_PATH   - applies only when projectPath === currentProjectPath
 *   CONFIG_SYNC_DEFAULT_TO_PROJECTS - applies when currentProjectPath is set
 *
 * Strategy: mirrors agent-list-handler.test.ts - mock electron's ipcMain to
 * capture registered handlers, then invoke them directly. Spy on
 * applyRuntimeConfig to confirm it is called with the right arguments.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks - must be declared before any imports that trigger them
// ---------------------------------------------------------------------------

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();
const capturedOnHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '0.0.0'), getPath: vi.fn(() => '/tmp') },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
    on: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedOnHandlers.set(channel, handler);
    }),
  },
  Notification: { isSupported: vi.fn(() => false) },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: vi.fn(() => []),
    get: vi.fn(() => null),
    getOrThrow: vi.fn(),
    has: vi.fn(() => false),
  },
}));

vi.mock('../../src/main/git/worktree-manager', () => ({ WorktreeManager: class {} }));
vi.mock('../../src/main/git/git-checks', () => ({ isGitRepo: vi.fn(() => false) }));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn() }));
vi.mock('../../src/main/db/repositories/handoff-repository', () => ({
  HandoffRepository: class { listByTaskId = vi.fn(() => []); },
}));
vi.mock('../../src/shared/config/object-utils', () => ({
  deepMergeConfig: vi.fn((a: unknown, b: unknown) => ({ ...(a as object), ...(b as object) })),
}));
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ pid: 1234, unref: vi.fn() })),
  exec: vi.fn(),
  execFile: vi.fn(),
}));

// Spy on applyRuntimeConfig - this is the key assertion for every test.
const applyRuntimeConfigSpy = vi.fn();
vi.mock('../../src/main/config/apply-runtime-config', () => ({
  applyRuntimeConfig: (...args: unknown[]) => applyRuntimeConfigSpy(...args),
}));

// syncProjectMcpConfig is a sibling dependency - stub it out
vi.mock('../../src/main/ipc/handlers/projects', () => ({
  syncProjectMcpConfig: vi.fn(),
}));

// Stub out the lazily-imported PR-refresh scheduler so the dynamic import
// inside CONFIG_SET_PROJECT_BY_PATH resolves to a controllable spy, not the
// real scheduler (which pulls in gh-backed runtime code).
// vitest hoists vi.mock() calls, so this mock intercepts the
// `void import('../../pr/pr-refresh-scheduler')` inside system.ts even though
// that import is dynamic. The spy is reset in each relevant beforeEach.
const startForProjectSpy = vi.fn();
vi.mock('../../src/main/pr/pr-refresh-scheduler', () => ({
  prRefreshScheduler: {
    startForProject: (...args: unknown[]) => startForProjectSpy(...args),
    stop: vi.fn(),
  },
}));

// The remote-fetch scheduler is a STATIC import in system.ts. Left unmocked,
// its startForProject would defer a real sweep onto the `class {}` stub this
// file installs for WorktreeManager (withGitLock is not a function there), and
// that TypeError fires inside a setImmediate callback, uncaught, failing the
// whole shard. Same spy shape as the PR scheduler above.
const fetchStartForProjectSpy = vi.fn();
vi.mock('../../src/main/git/git-fetch-scheduler', () => ({
  gitFetchScheduler: {
    startForProject: (...args: unknown[]) => fetchStartForProjectSpy(...args),
    stop: vi.fn(),
  },
}));

// Same treatment for the sibling lazy import inside CONFIG_SET_PROJECT_BY_PATH:
// system.ts re-runs the conversation-memory sweep via
// `void import('../../retrieval/retrieval-service')`. Left unmocked, the real
// retrievalService.startForProject().attach() subscribes to
// context.sessionManager.on(...), which this file's lightweight sessionManager
// mock does not implement - the resulting throw surfaces as an unhandled
// rejection on a later microtask (after the test has passed) and fails the
// whole shard. Stubbing it isolates this config-wiring test from the retrieval
// subsystem entirely.
const retrievalStartForProjectSpy = vi.fn();
const reconcileEmbedWorkerSpy = vi.fn();
vi.mock('../../src/main/retrieval/retrieval-service', () => ({
  retrievalService: {
    startForProject: (...args: unknown[]) => retrievalStartForProjectSpy(...args),
    attach: vi.fn(),
    reconcileEmbedWorker: (...args: unknown[]) => reconcileEmbedWorkerSpy(...args),
  },
}));

// The custom notification sound file work (dialog, copy, read) is custom-sound.ts's own
// unit tests. Here only the IPC wiring in front of it is under test.
const pickCustomSoundSpy = vi.fn();
const readCustomSoundSpy = vi.fn();
vi.mock('../../src/main/notifications/custom-sound', () => ({
  pickCustomSound: (...args: unknown[]) => pickCustomSoundSpy(...args),
  readCustomSound: (...args: unknown[]) => readCustomSoundSpy(...args),
}));

// ---------------------------------------------------------------------------
// Import under test (after all mocks are registered)
// ---------------------------------------------------------------------------

import { registerSystemHandlers } from '../../src/main/ipc/handlers/system';
import { setAccountsConfigListener } from '../../src/main/accounts/accounts-config-changed';
import { KANGENTIC_HOSTED_RELAY_URL } from '../../src/shared/mobile-bridge/relay';
import { IPC } from '../../src/shared/ipc-channels';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSessionManager() {
  return {
    setMaxConcurrent: vi.fn(),
    setShell: vi.fn(),
    setIdleTimeout: vi.fn(),
  };
}

function makeConfigManager(overrides?: {
  currentProjectPath?: string;
}) {
  return {
    load: vi.fn(() => ({
      agent: { cliPaths: {}, maxConcurrentSessions: 5, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
      mcpServer: { enabled: false },
      autoNameRateLimitPerHour: 60,
    })),
    getEffectiveConfig: vi.fn(() => ({
      agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
    })),
    // Default to a successful write, matching real ConfigManager.save()'s
    // return value on the happy path. Tests below override this per case to
    // exercise the failure path (save()/saveProjectOverrides() now degrade
    // rather than throw - see write-failure-notice.ts).
    save: vi.fn(() => true),
    saveProjectOverrides: vi.fn(() => true),
    projectOverridesWritten: vi.fn(async () => true),
    loadProjectOverrides: vi.fn(() => null),
    currentProjectPath: overrides?.currentProjectPath ?? null,
  };
}

function makeContext(overrides?: {
  currentProjectPath?: string | null;
  currentProjectId?: string | null;
  projectPaths?: string[];
}) {
  const sessionManager = makeSessionManager();
  const configManager = makeConfigManager();
  return {
    configManager,
    sessionManager,
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
    projectRepo: {
      list: vi.fn(() => (overrides?.projectPaths ?? []).map((p) => ({ id: `id-${p}`, path: p }))),
    },
    shellResolver: { getAvailableShells: vi.fn(() => []), getDefaultShell: vi.fn(() => 'bash') },
    gitDetector: { detect: vi.fn(() => ({ found: false })) },
    mainWindow: {
      minimize: vi.fn(), maximize: vi.fn(), unmaximize: vi.fn(),
      isMaximized: vi.fn(() => false), close: vi.fn(), isFocused: vi.fn(() => true),
      flashFrame: vi.fn(), isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false), restore: vi.fn(), show: vi.fn(),
      focus: vi.fn(), once: vi.fn(), webContents: { send: vi.fn() },
    },
    currentProjectPath: overrides?.currentProjectPath ?? null,
    currentProjectId: overrides?.currentProjectId ?? null,
    mcpServerHandle: null,
    mobileBridgeService: { reconcile: vi.fn() },
    appBadge: { refresh: vi.fn() },
  };
}

function invokeHandler(channel: string, ...args: unknown[]): unknown {
  const handler = capturedHandlers.get(channel);
  if (!handler) throw new Error(`Handler not registered for channel: ${channel}`);
  return handler(undefined, ...args);
}

function invokeOnHandler(channel: string, event: Record<string, unknown>, ...args: unknown[]): void {
  const handler = capturedOnHandlers.get(channel);
  if (!handler) throw new Error(`On-handler not registered for channel: ${channel}`);
  handler(event, ...args);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CONFIG_SET IPC handler - applyRuntimeConfig wiring', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('calls applyRuntimeConfig after saving the config', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { terminal: { shell: '/usr/bin/zsh' } });

    expect(applyRuntimeConfigSpy).toHaveBeenCalledTimes(1);
    expect(applyRuntimeConfigSpy).toHaveBeenCalledWith(
      context.sessionManager,
      context.configManager,
      '/repo/main',
    );
  });

  it('passes currentProjectPath as-is (may be null when no project is open)', () => {
    const context = makeContext({ currentProjectPath: null });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { agent: { maxConcurrentSessions: 3 } });

    expect(applyRuntimeConfigSpy).toHaveBeenCalledTimes(1);
    expect(applyRuntimeConfigSpy).toHaveBeenCalledWith(
      context.sessionManager,
      context.configManager,
      null,
    );
  });
});

describe('CONFIG_SET IPC handler - broadcasts config:changed even when the write fails', () => {
  // ConfigManager.save() no longer throws (write-failure-notice.ts); a failed
  // write still changed the in-memory config, so every window's optimistic
  // read should still match. A DESKTOP-13-shaped regression would skip this
  // broadcast on a falsy return, leaving open pop-outs on a stale config with
  // no way to notice.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('still calls broadcast(CONFIG_CHANGED) when configManager.save() returns false', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    (context.configManager.save as ReturnType<typeof vi.fn>).mockReturnValue(false);
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { theme: 'dark' });

    expect(context.mainWindow.webContents.send).toHaveBeenCalledWith(IPC.CONFIG_CHANGED);
  });
});

describe('CONFIG_SET IPC handler - accounts settings wiring', () => {
  // A saved Order mode changes the order main lists. Without this push the Accounts tab kept a
  // Manual-era list on screen after Order went back to Automatic.
  const accountsListener = vi.fn();

  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    accountsListener.mockClear();
    setAccountsConfigListener(accountsListener);
  });

  afterEach(() => {
    setAccountsConfigListener(null);
  });

  it('tells the accounts handlers when agent.accounts was saved', () => {
    registerSystemHandlers(makeContext() as Parameters<typeof registerSystemHandlers>[0]);
    invokeHandler('config:set', { agent: { accounts: { orderMode: 'automatic' } } });
    expect(accountsListener).toHaveBeenCalledTimes(1);
  });

  it('stays quiet for an agent setting that is not the accounts settings', () => {
    registerSystemHandlers(makeContext() as Parameters<typeof registerSystemHandlers>[0]);
    invokeHandler('config:set', { agent: { maxConcurrentSessions: 3 } });
    expect(accountsListener).not.toHaveBeenCalled();
  });
});

describe('config write handlers - report whether the write reached disk', () => {
  // Sentry DESKTOP-1C. The boolean ConfigManager.save() already returned was
  // discarded here, so the settings panel could not tell a stored setting from a
  // dropped one. It cannot be decided in the handler - config:set also carries
  // window layouts and model caches - so it is returned
  // and the ONE caller that represents a user gesture acts on it.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('config:set returns { persisted: true } on a write that reached disk', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    expect(invokeHandler('config:set', { theme: 'dark' })).toEqual({ persisted: true });
  });

  it('config:set returns { persisted: false } when the write failed', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    (context.configManager.save as ReturnType<typeof vi.fn>).mockReturnValue(false);
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    expect(invokeHandler('config:set', { theme: 'dark' })).toEqual({ persisted: false });
  });

  it('config:setProject reports the project-override write too', async () => {
    // The project-scoped half is the one most likely to be missed: the settings
    // panel routes every per-project tab through it, so leaving it returning
    // undefined would make those tabs silently unreportable.
    const context = makeContext({ currentProjectPath: '/repo/main' });
    (context.configManager.projectOverridesWritten as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    expect(await invokeHandler('config:setProject', { theme: 'dark' })).toEqual({ persisted: false });
  });

  it('config:setProjectByPath reports for the currently-open project', async () => {
    const context = makeContext({ currentProjectPath: '/repo/main', projectPaths: ['/repo/main'] });
    (context.configManager.projectOverridesWritten as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    expect(await invokeHandler('config:setProjectByPath', '/repo/main', { theme: 'dark' }))
      .toEqual({ persisted: false });
  });

  it('config:setProjectByPath reports for a background project too', async () => {
    // The early-return branch for a non-current project skips applyRuntimeConfig
    // and the broadcast; it must not also skip the result, or a write from the
    // project-settings dialog for a background project reports nothing.
    const context = makeContext({
      currentProjectPath: '/repo/main',
      projectPaths: ['/repo/main', '/repo/other'],
    });
    (context.configManager.projectOverridesWritten as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    expect(await invokeHandler('config:setProjectByPath', '/repo/other', { theme: 'dark' }))
      .toEqual({ persisted: false });
  });
});

describe('project config write handlers - apply and broadcast before the disk answer', () => {
  // `projectOverridesWritten` can take as long as a disk read. The running app must take the new
  // settings and every window hear about them at once, with only the `persisted` answer waiting.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it.each([
    ['config:setProject', (): unknown[] => [{ theme: 'dark' }]],
    ['config:setProjectByPath', (): unknown[] => ['/repo/main', { theme: 'dark' }]],
  ])('%s applies and broadcasts while the write answer is pending, then returns it', async (channel, makeArguments) => {
    const context = makeContext({ currentProjectPath: '/repo/main', projectPaths: ['/repo/main'] });
    let answerWrite: (persisted: boolean) => void = () => undefined;
    (context.configManager.projectOverridesWritten as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise<boolean>((resolve) => { answerWrite = resolve; }),
    );
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    const settled = vi.fn();
    const answer = Promise.resolve(invokeHandler(channel, ...makeArguments())).then(settled);
    // The handler runs to its await synchronously, so these have happened with the answer pending.
    expect(applyRuntimeConfigSpy).toHaveBeenCalledTimes(1);
    expect(context.mainWindow.webContents.send).toHaveBeenCalledWith(IPC.CONFIG_CHANGED);
    expect(context.configManager.projectOverridesWritten).toHaveBeenCalledWith('/repo/main');
    // Not a timed wait: it only lets the already-queued microtasks run, to show none ends the handler.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();

    answerWrite(true);
    await answer;
    expect(settled).toHaveBeenCalledWith({ persisted: true });
  });
});

describe('CONFIG_SET IPC handler - retrieval-service reconcileEmbedWorker wiring', () => {
  // Regression guard: toggling Knowledge Graph settings (enabled off, etc.) must
  // release/re-hold the resident embed worker promptly rather than waiting for
  // its next idle-recycle window. Mirrors the CONFIG_SET_PROJECT_BY_PATH
  // prRefreshScheduler wiring tests below - the call is behind a lazy dynamic
  // import (`void import('../../retrieval/retrieval-service').then(...)`) that
  // resolves on a microtask, so assertions poll via vi.waitFor.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
    reconcileEmbedWorkerSpy.mockClear();
  });

  it('calls reconcileEmbedWorker when the saved config includes a memory key', async () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { knowledgeGraph: { enabled: false } });

    await vi.waitFor(() => expect(reconcileEmbedWorkerSpy).toHaveBeenCalledTimes(1));
    expect(reconcileEmbedWorkerSpy).toHaveBeenCalledWith(context);
  });

  it('does NOT call reconcileEmbedWorker when the saved config has no memory key', async () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { terminal: { shell: '/usr/bin/zsh' } });

    // Drain the microtask queue. The dynamic import is behind the `if (config.knowledgeGraph)`
    // branch, so it is never queued when the key is absent.
    // (Intentional fixed budget - we cannot poll for non-occurrence.)
    await Promise.resolve();

    expect(reconcileEmbedWorkerSpy).not.toHaveBeenCalled();
  });
});

describe('CONFIG_SET IPC handler - mobileBridgeService reconcile wiring', () => {
  // Regression guard: toggling mobileBridge.enabled or editing relayUrl in
  // Settings must take effect immediately (no app/project reopen), by
  // calling mobileBridgeService.reconcile() with the freshly-saved
  // EFFECTIVE config's mobileBridge fields resolved through resolveRelayUrl()
  // (src/shared/mobile-bridge/relay.ts) - not the raw stored relayUrl verbatim, and not the
  // raw partial `config` argument, which may omit relayUrl entirely on an
  // enabled-only toggle.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('calls mobileBridgeService.reconcile() with the effective config\'s relayUrl resolved and normalized when relayMode is "custom"', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    context.configManager.getEffectiveConfig.mockReturnValue({
      agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
      mobileBridge: { enabled: true, relayMode: 'custom', relayUrl: 'wss://relay.example.com' },
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { mobileBridge: { enabled: true } });

    expect(context.mobileBridgeService.reconcile).toHaveBeenCalledTimes(1);
    // The mobile bridge ships in production; the handler must forward the
    // persisted enabled bit as-is. relayUrl flows from the EFFECTIVE config
    // through resolveRelayUrl(), which normalizes the URL (new URL().href
    // adds the trailing slash on an authority-only URL) - not the stored
    // string verbatim.
    expect(context.mobileBridgeService.reconcile).toHaveBeenCalledWith({
      enabled: true,
      relayUrl: new URL('wss://relay.example.com').href,
    });
  });

  it('resolves relayUrl to the hosted relay when relayMode is "local", since this suite compiles __KANGENTIC_DEV__ = false (production)', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    context.configManager.getEffectiveConfig.mockReturnValue({
      agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
      mobileBridge: { enabled: true, relayMode: 'local', relayUrl: '' },
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { mobileBridge: { enabled: true } });

    // resolveRelayUrl() gates 'local' on __KANGENTIC_DEV__: a persisted
    // relayMode: 'local' (saved from a dev build, or hand-edited) must not
    // resolve to plaintext loopback in a production build. See
    // src/shared/mobile-bridge/relay.ts's resolveRelayUrl and tests/unit/relay-url.test.ts.
    expect(context.mobileBridgeService.reconcile).toHaveBeenCalledWith({
      enabled: true,
      relayUrl: KANGENTIC_HOSTED_RELAY_URL,
    });
  });

  it('defaults enabled to false and relayUrl to the hosted relay when the effective config omits mobileBridge fields', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    context.configManager.getEffectiveConfig.mockReturnValue({
      agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
      mobileBridge: {},
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { mobileBridge: { enabled: false } });

    // resolveRelayUrl() never returns '' - an unset mobileBridge (no
    // relayMode, no relayUrl) infers 'hosted' mode and falls back to the
    // hosted relay, per src/shared/mobile-bridge/relay.ts's inferRelayMode().
    expect(context.mobileBridgeService.reconcile).toHaveBeenCalledWith({
      enabled: false,
      relayUrl: KANGENTIC_HOSTED_RELAY_URL,
    });
  });

  it('does NOT call mobileBridgeService.reconcile() when the saved config has no mobileBridge key', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { terminal: { shell: '/usr/bin/zsh' } });

    expect(context.mobileBridgeService.reconcile).not.toHaveBeenCalled();
  });
});

describe('CONFIG_SET IPC handler - app icon badge refresh wiring', () => {
  // Mute and the App icon badge switch must apply at once, not at the next
  // activity, so a write that touches notifications recounts the badge.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('refreshes the badge when the write carries notifications', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { notifications: { muted: true } });

    expect(context.appBadge.refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves the badge alone when the write has no notifications', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:set', { terminal: { shell: '/usr/bin/zsh' } });

    expect(context.appBadge.refresh).not.toHaveBeenCalled();
  });
});

describe('notification sound IPC handlers - custom-sound wiring', () => {
  // The picker's Custom file choice and the player's read of it each ride one channel.
  // A pick that read instead, or a read that opened the dialog, breaks Custom with no
  // type error, since ipcMain.handle accepts any return.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    pickCustomSoundSpy.mockReset();
    readCustomSoundSpy.mockReset();
  });

  it('opens the pick dialog over the main window for the event, and answers with its result', async () => {
    const context = makeContext();
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
    pickCustomSoundSpy.mockResolvedValue({ status: 'picked', fileName: 'ding.wav' });

    const answer = await invokeHandler(IPC.NOTIFICATION_PICK_SOUND, 'onAgentCrash');

    expect(pickCustomSoundSpy).toHaveBeenCalledWith(context.mainWindow, 'onAgentCrash');
    expect(readCustomSoundSpy).not.toHaveBeenCalled();
    expect(answer).toEqual({ status: 'picked', fileName: 'ding.wav' });
  });

  it('reads the event\'s saved sound without opening a dialog, and answers with its bytes', async () => {
    const context = makeContext();
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
    const bytes = new ArrayBuffer(4);
    readCustomSoundSpy.mockResolvedValue(bytes);

    const answer = await invokeHandler(IPC.NOTIFICATION_READ_SOUND, 'onPlanComplete');

    expect(readCustomSoundSpy).toHaveBeenCalledWith('onPlanComplete');
    expect(pickCustomSoundSpy).not.toHaveBeenCalled();
    expect(answer).toBe(bytes);
  });
});

describe('CONFIG_SET_PROJECT IPC handler - applyRuntimeConfig wiring', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('calls applyRuntimeConfig with the current project path', () => {
    const context = makeContext({ currentProjectPath: '/repo/proj' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:setProject', { terminal: { shell: '/usr/bin/fish' } });

    expect(applyRuntimeConfigSpy).toHaveBeenCalledTimes(1);
    expect(applyRuntimeConfigSpy).toHaveBeenCalledWith(
      context.sessionManager,
      context.configManager,
      '/repo/proj',
    );
  });

  it('throws when no project is open (currentProjectPath is null)', async () => {
    const context = makeContext({ currentProjectPath: null });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    await expect(invokeHandler('config:setProject', {})).rejects.toThrow('No project open');
    expect(applyRuntimeConfigSpy).not.toHaveBeenCalled();
  });
});

describe('CONFIG_SET_PROJECT_BY_PATH IPC handler - applyRuntimeConfig wiring', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('calls applyRuntimeConfig when the target path is the currently-open project', () => {
    const projectPath = '/repo/active';
    const context = makeContext({
      currentProjectPath: projectPath,
      projectPaths: [projectPath],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:setProjectByPath', projectPath, { terminal: { shell: 'pwsh' } });

    expect(applyRuntimeConfigSpy).toHaveBeenCalledTimes(1);
    expect(applyRuntimeConfigSpy).toHaveBeenCalledWith(
      context.sessionManager,
      context.configManager,
      projectPath,
    );
  });

  it('does NOT call applyRuntimeConfig for a background (non-current) project', () => {
    const backgroundPath = '/repo/other';
    const currentPath = '/repo/active';
    const context = makeContext({
      currentProjectPath: currentPath,
      projectPaths: [backgroundPath, currentPath],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:setProjectByPath', backgroundPath, { terminal: { shell: 'pwsh' } });

    expect(applyRuntimeConfigSpy).not.toHaveBeenCalled();
  });

  it('throws for unknown project paths (not in projectRepo)', async () => {
    const context = makeContext({ currentProjectPath: '/repo/active', projectPaths: [] });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    await expect(
      invokeHandler('config:setProjectByPath', '/unknown/path', {}),
    ).rejects.toThrow('Unknown project path');
    expect(applyRuntimeConfigSpy).not.toHaveBeenCalled();
  });
});

describe('CONFIG_SET_PROJECT_BY_PATH IPC handler - prRefreshScheduler wiring', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
    startForProjectSpy.mockClear();
    fetchStartForProjectSpy.mockClear();
  });

  it('calls startForProject with (context, project) when path is the currently-open project', async () => {
    const projectPath = '/repo/active';
    const context = makeContext({
      currentProjectPath: projectPath,
      projectPaths: [projectPath],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:setProjectByPath', projectPath, { git: { prAutoRefresh: false } });

    // The call is behind a lazy dynamic import that resolves on a microtask.
    // vi.waitFor polls until the assertion passes (or times out at 1 second).
    await vi.waitFor(() => expect(startForProjectSpy).toHaveBeenCalledTimes(1));

    // The project arg must be the entry from projectRepo.list() matching the path.
    const [_contextArg, projectArg] = startForProjectSpy.mock.calls[0] as [unknown, { path: string }];
    expect(projectArg.path).toBe(projectPath);
  });

  it('re-arms the remote-fetch scheduler too, so a flipped git.autoFetch takes effect at once', () => {
    const projectPath = '/repo/active';
    const context = makeContext({
      currentProjectPath: projectPath,
      projectPaths: [projectPath],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:setProjectByPath', projectPath, { git: { autoFetch: false } });

    // Static import, so the re-arm is synchronous with the handler.
    expect(fetchStartForProjectSpy).toHaveBeenCalledTimes(1);
    const [_contextArg, projectArg] = fetchStartForProjectSpy.mock.calls[0] as [unknown, { path: string }];
    expect(projectArg.path).toBe(projectPath);
  });

  it('does NOT call startForProject for a background (non-current) project', async () => {
    const backgroundPath = '/repo/other';
    const currentPath = '/repo/active';
    const context = makeContext({
      currentProjectPath: currentPath,
      projectPaths: [backgroundPath, currentPath],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:setProjectByPath', backgroundPath, { git: { prAutoRefresh: false } });

    // Drain the microtask queue. The dynamic import is behind the if-branch that
    // only fires when projectPath === currentProjectPath, so it is never queued.
    // A single microtask flush is sufficient to confirm no-call for the negative case.
    // (Intentional fixed budget - we cannot poll for non-occurrence.)
    await Promise.resolve();

    expect(startForProjectSpy).not.toHaveBeenCalled();
    expect(fetchStartForProjectSpy).not.toHaveBeenCalled();
    // saveProjectOverrides is still called for background projects.
    expect(context.configManager.saveProjectOverrides).toHaveBeenCalledWith(
      backgroundPath,
      { git: { prAutoRefresh: false } },
    );
  });

  it('does NOT call startForProject when the project path is unknown (throws before scheduler)', async () => {
    const context = makeContext({ currentProjectPath: '/repo/active', projectPaths: [] });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    await expect(
      invokeHandler('config:setProjectByPath', '/unknown/path', {}),
    ).rejects.toThrow('Unknown project path');
    expect(startForProjectSpy).not.toHaveBeenCalled();
  });
});

describe('CONFIG_SYNC_DEFAULT_TO_PROJECTS IPC handler - applyRuntimeConfig wiring', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('calls applyRuntimeConfig for the currently-open project after syncing', () => {
    const currentPath = '/repo/current';
    const context = makeContext({
      currentProjectPath: currentPath,
      projectPaths: ['/repo/other1', '/repo/other2', currentPath],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:syncDefaultToProjects', { terminal: { shell: '/bin/zsh' } });

    expect(applyRuntimeConfigSpy).toHaveBeenCalledTimes(1);
    expect(applyRuntimeConfigSpy).toHaveBeenCalledWith(
      context.sessionManager,
      context.configManager,
      currentPath,
    );
  });

  it('does NOT call applyRuntimeConfig when no project is open', () => {
    const context = makeContext({
      currentProjectPath: null,
      projectPaths: ['/repo/p1', '/repo/p2'],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    invokeHandler('config:syncDefaultToProjects', { terminal: { shell: '/bin/zsh' } });

    expect(applyRuntimeConfigSpy).not.toHaveBeenCalled();
  });

  it('returns the count of updated projects', async () => {
    const context = makeContext({
      currentProjectPath: '/repo/current',
      projectPaths: ['/repo/a', '/repo/b', '/repo/current'],
    });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    const result = await invokeHandler('config:syncDefaultToProjects', { agent: { maxConcurrentSessions: 2 } });

    expect(result).toBe(3);
  });

  it('does not count a project whose write failed, and still syncs the rest', async () => {
    const context = makeContext({
      currentProjectPath: '/repo/current',
      projectPaths: ['/repo/a', '/repo/unwritable', '/repo/current'],
    });
    (context.configManager.projectOverridesWritten as ReturnType<typeof vi.fn>).mockImplementation(
      async (projectPath: string) => projectPath !== '/repo/unwritable',
    );
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    const result = await invokeHandler('config:syncDefaultToProjects', { agent: { maxConcurrentSessions: 2 } });

    // One unwritable project's directory must not abort the sync for its
    // siblings, and must not count as "updated" - saveProjectOverrides()
    // still ran for every project, but only 2 of the 3 succeeded.
    expect(context.configManager.saveProjectOverrides).toHaveBeenCalledTimes(3);
    expect(result).toBe(2);
  });
});

describe('CONFIG_GET IPC handler - the board config overlay (default base branch and Stop script)', () => {
  // The Stop script has no other store, so the settings row's only read of it is
  // this overlay. It must follow the project the renderer NAMED, and a script alone
  // (no team default branch) must still reach `git.stopScript`.
  const MAIN_PATH = '/repo/main';
  const OTHER_PATH = '/repo/other';
  const EFFECTIVE = { agent: { maxConcurrentSessions: 5 }, git: { defaultBaseBranch: 'main', worktreesEnabled: true } };

  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
  });

  function makeOverlayContext(options: {
    scripts?: Record<string, string | null>;
    boardBranches?: Record<string, string | undefined>;
    currentProjectPath?: string | null;
  } = {}) {
    const scripts = options.scripts ?? {};
    const boardBranches = options.boardBranches ?? {};
    const context = makeContext({
      currentProjectPath: options.currentProjectPath === undefined ? MAIN_PATH : options.currentProjectPath,
      currentProjectId: 'project-main',
    });
    context.configManager.getEffectiveConfig.mockReturnValue(EFFECTIVE as never);
    const boardConfigManager = {
      getDefaultBaseBranch: vi.fn(() => boardBranches[MAIN_PATH]),
      getDefaultBaseBranchForPath: vi.fn((projectPath: string) => boardBranches[projectPath]),
      getStopScriptForPath: vi.fn((projectPath: string) => scripts[projectPath] ?? null),
    };
    const projectRepo = {
      list: context.projectRepo.list,
      getById: vi.fn((projectId: string) => (projectId === 'project-other' ? { id: projectId, path: OTHER_PATH } : undefined)),
    };
    const overlaid = { ...context, boardConfigManager, projectRepo };
    registerSystemHandlers(overlaid as unknown as Parameters<typeof registerSystemHandlers>[0]);
    return { context: overlaid, boardConfigManager };
  }

  it('returns the script with no team default branch, and keeps the effective config\'s branch', () => {
    makeOverlayContext({ scripts: { [MAIN_PATH]: 'npm run stop' } });

    expect(invokeHandler(IPC.CONFIG_GET)).toEqual({
      ...EFFECTIVE,
      git: { ...EFFECTIVE.git, defaultBaseBranch: 'main', stopScript: 'npm run stop' },
    });
  });

  it('puts the team default branch over the effective one, beside the script', () => {
    makeOverlayContext({ scripts: { [MAIN_PATH]: 'npm run stop' }, boardBranches: { [MAIN_PATH]: 'develop' } });

    expect(invokeHandler(IPC.CONFIG_GET)).toMatchObject({ git: { defaultBaseBranch: 'develop', stopScript: 'npm run stop' } });
  });

  it('hands back the effective config itself when the board sets neither', () => {
    const { boardConfigManager } = makeOverlayContext();

    const result = invokeHandler(IPC.CONFIG_GET) as typeof EFFECTIVE & { git: { stopScript?: string | null } };

    expect(result).toBe(EFFECTIVE);
    expect(result.git).not.toHaveProperty('stopScript');
    expect(boardConfigManager.getStopScriptForPath).toHaveBeenCalledWith(MAIN_PATH);
  });

  it('reads the script of the project it was asked for, not the open one\'s', () => {
    const { context, boardConfigManager } = makeOverlayContext({
      scripts: { [MAIN_PATH]: 'npm run stop', [OTHER_PATH]: 'make stop' },
      boardBranches: { [OTHER_PATH]: 'trunk' },
    });

    const result = invokeHandler(IPC.CONFIG_GET, 'project-other') as typeof EFFECTIVE & { git: { stopScript?: string | null } };

    expect(context.configManager.getEffectiveConfig).toHaveBeenCalledWith(OTHER_PATH);
    expect(boardConfigManager.getStopScriptForPath).toHaveBeenCalledWith(OTHER_PATH);
    expect(boardConfigManager.getStopScriptForPath).not.toHaveBeenCalledWith(MAIN_PATH);
    expect(result.git).toMatchObject({ stopScript: 'make stop', defaultBaseBranch: 'trunk' });
  });

  it('gives another project no script of the open project\'s when it has none', () => {
    makeOverlayContext({ scripts: { [MAIN_PATH]: 'npm run stop' } });

    expect(invokeHandler(IPC.CONFIG_GET, 'project-other')).toBe(EFFECTIVE);
  });

  it('reads the open project when it is named by its own id', () => {
    const { boardConfigManager } = makeOverlayContext({ scripts: { [MAIN_PATH]: 'npm run stop' } });

    expect(invokeHandler(IPC.CONFIG_GET, 'project-main')).toMatchObject({ git: { stopScript: 'npm run stop' } });
    expect(boardConfigManager.getStopScriptForPath).toHaveBeenCalledWith(MAIN_PATH);
  });

  it('reads no script when no project is open', () => {
    const { boardConfigManager } = makeOverlayContext({ currentProjectPath: null });

    expect(invokeHandler(IPC.CONFIG_GET)).toBe(EFFECTIVE);
    expect(boardConfigManager.getStopScriptForPath).not.toHaveBeenCalled();
  });

  it('refuses an id that names no registered project', () => {
    makeOverlayContext();

    expect(() => invokeHandler(IPC.CONFIG_GET, 'project-gone')).toThrow('Unknown project');
  });
});

describe('CONFIG_SET_SYNC IPC handler - synchronous quit-flush wiring', () => {
  // Regression guard for the intentionally-minimal design of the sync flush handler:
  // it must persist the layout to disk AND set event.returnValue (so sendSync unblocks
  // the renderer), but must NOT call applyRuntimeConfig (irrelevant during shutdown and
  // would run synchronously at an unsafe time). If someone copies the CONFIG_SET body
  // and adds applyRuntimeConfig here, this test catches it.
  beforeEach(() => {
    capturedHandlers.clear();
    capturedOnHandlers.clear();
    applyRuntimeConfigSpy.mockClear();
  });

  it('saves the config to disk synchronously and sets event.returnValue to true', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    const fakeEvent: Record<string, unknown> = {};
    const payload = { workspaceByProject: { 'proj-a': { version: 1, windows: [], tileTree: null, tileTreeRect: { x: 0, y: 0, w: 1, h: 1 }, focusedTaskId: null } } };
    invokeOnHandler('config:setSync', fakeEvent, payload);

    expect(context.configManager.save).toHaveBeenCalledTimes(1);
    expect(context.configManager.save).toHaveBeenCalledWith(payload);
    expect(fakeEvent.returnValue).toBe(true);
  });

  it('does NOT call applyRuntimeConfig (intentionally minimal - shutdown path)', () => {
    const context = makeContext({ currentProjectPath: '/repo/main' });
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    const fakeEvent: Record<string, unknown> = {};
    invokeOnHandler('config:setSync', fakeEvent, { workspaceByProject: {} });

    expect(applyRuntimeConfigSpy).not.toHaveBeenCalled();
  });

  it('is registered as a synchronous on-handler (not an async handle), so it is present in capturedOnHandlers', () => {
    const context = makeContext();
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    // Confirm it is NOT in the async handler map (which sendSync cannot reach).
    expect(capturedHandlers.has('config:setSync')).toBe(false);
    // Confirm it IS in the sync on-handler map.
    expect(capturedOnHandlers.has('config:setSync')).toBe(true);
  });

  it('sets event.returnValue to false when the write fails, instead of leaving it unassigned', () => {
    // Before this fix, a throwing save() left returnValue unassigned entirely
    // (DESKTOP-14's shape one layer up: an ipcMain.on throw is an uncaught
    // exception, not a rejection), and the renderer's blocking sendSync got
    // undefined back with no way to tell success from failure.
    const context = makeContext({ currentProjectPath: '/repo/main' });
    (context.configManager.save as ReturnType<typeof vi.fn>).mockReturnValue(false);
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);

    const fakeEvent: Record<string, unknown> = {};
    invokeOnHandler('config:setSync', fakeEvent, { workspaceByProject: {} });

    expect(fakeEvent.returnValue).toBe(false);
  });
});
