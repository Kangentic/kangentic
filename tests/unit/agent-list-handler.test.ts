/**
 * Unit tests for the AGENT_LIST and AGENT_PROBE_EXECUTION_SERVER IPC
 * handlers in src/main/ipc/handlers/system.ts.
 *
 * AGENT_LIST: the handler iterates the agent registry, calls detect() on
 * each adapter, and conditionally calls probeAuth() (only when detect()
 * returned found:true AND the adapter has a probeAuth method). The result is
 * merged into the AgentDetectionInfo output shape as `authenticated`, and
 * (support-remote-opencode) as `remoteExecution: adapter.remoteExecution?.info`.
 *
 * AGENT_PROBE_EXECUTION_SERVER: the "Test connection" handler. Reads the
 * server record from config, never from the renderer, and never throws.
 *
 * Strategy: mock electron (ipcMain.handle captures the registered callback),
 * mock the agent-registry dynamic import, and mock config-manager. Tests call
 * the captured handler directly - no Electron binary needed.
 *
 * Covers (AGENT_LIST):
 *   - found:false agent -> probeAuth is NOT called, authenticated is undefined
 *   - found:true + probeAuth not defined -> authenticated is undefined
 *   - found:true + probeAuth returns true -> authenticated is true
 *   - found:true + probeAuth returns false -> authenticated is false
 *   - found:true + probeAuth returns null -> authenticated is null
 *   - found:true + probeAuth throws -> .catch(() => null) coerces to null
 *   - multiple agents returned in registry order
 *   - remoteExecution passthrough: present -> surfaced as adapter.remoteExecution.info
 *     verbatim (and never leaks the probeServer function); absent -> undefined
 *
 * Covers (AGENT_PROBE_EXECUTION_SERVER):
 *   - adapter has no remoteExecution capability -> unreachable, capability reason
 *   - adapter has the capability but no server is configured -> unreachable, "No server configured"
 *   - server configured -> delegates to adapter.remoteExecution.probeServer and returns its result verbatim
 *   - probeServer throws an Error -> caught, unreachable with the error message
 *   - probeServer throws a non-Error -> caught, unreachable with "Unknown error"
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AgentDetectionInfo, AgentExecutionServer, AgentLaunchOptionInfo, AgentRemoteExecutionInfo, RemoteServerStatus } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

// Capture the handler registered for each IPC channel so we can invoke it
// directly without a running Electron process.
const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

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
  Notification: {
    isSupported: vi.fn(() => false),
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
  shell: {
    openPath: vi.fn(),
    openExternal: vi.fn(),
  },
}));

// Mock the agent-registry dynamic import used inside registerSystemHandlers.
// Each test configures mockRegistryAdapters to control adapter behaviour.
type MockAdapter = {
  name: string;
  displayName: string;
  permissions: { mode: string; label: string }[];
  defaultPermission: string;
  detect: () => Promise<{ found: boolean; path: string | null; version: string | null }>;
  probeAuth?: (cliPath: string) => Promise<boolean | null>;
  discoverCapabilities?: (cliPath: string, forceRefresh?: boolean) => Promise<unknown>;
  modelDisplayName?: (modelId: string) => string | null;
  invalidateDetectionCache: () => void;
  remoteExecution?: {
    info: AgentRemoteExecutionInfo;
    probeServer: (server: AgentExecutionServer) => Promise<RemoteServerStatus>;
  };
  launchOptions?: readonly AgentLaunchOptionInfo[];
  runtime: { reportsTurnEnd: boolean };
};

let mockRegistryAdapters: MockAdapter[] = [];

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: () => mockRegistryAdapters.map((adapter) => adapter.name),
    getOrThrow: (name: string) => {
      const adapter = mockRegistryAdapters.find((a) => a.name === name);
      if (!adapter) throw new Error(`No adapter for ${name}`);
      return adapter;
    },
    get: (name: string) => mockRegistryAdapters.find((a) => a.name === name) ?? null,
    has: (name: string) => mockRegistryAdapters.some((a) => a.name === name),
  },
}));

// Silence all handler-dependency imports that are not exercised in these tests.
vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {},
}));
vi.mock('../../src/main/git/git-checks', () => ({
  isGitRepo: vi.fn(() => false),
}));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(),
}));
vi.mock('../../src/main/db/repositories/handoff-repository', () => ({
  HandoffRepository: class {
    listByTaskId = vi.fn(() => []);
  },
}));
vi.mock('../../src/main/ipc/handlers/projects', () => ({
  syncProjectMcpConfig: vi.fn(),
}));
vi.mock('../../src/shared/config/object-utils', () => ({
  deepMergeConfig: vi.fn((a: unknown, b: unknown) => ({ ...(a as object), ...(b as object) })),
}));

// Mock node:child_process (used by shell:exec handler)
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ pid: 1234, unref: vi.fn() })),
}));

// ---------------------------------------------------------------------------
// Import under test (after all mocks are registered)
// ---------------------------------------------------------------------------

import { registerSystemHandlers } from '../../src/main/ipc/handlers/system';
import { listAgents, resetAgentListForTests } from '../../src/main/agent/agent-list';
import { resetWslDistroCacheForTests, resolveWslDistroFacts, type WslExec } from '../../src/main/agent/shared/wsl-distro';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePermissions() {
  return [{ mode: 'default', label: 'Default' }];
}

function makeAdapter(overrides: Partial<MockAdapter> & { name: string }): MockAdapter {
  return {
    displayName: overrides.name.charAt(0).toUpperCase() + overrides.name.slice(1),
    permissions: makePermissions(),
    defaultPermission: 'default',
    detect: vi.fn(async () => ({ found: true, path: `/usr/bin/${overrides.name}`, version: '1.0.0' })),
    invalidateDetectionCache: vi.fn(),
    runtime: { reportsTurnEnd: false },
    ...overrides,
  };
}

function makeContext() {
  return {
    configManager: {
      load: vi.fn(() => ({
        agent: {
          cliPaths: {},
          cliPath: null,
          maxConcurrentSessions: 5,
          idleTimeoutMinutes: 30,
          permissionMode: 'default',
          executionServers: {},
        },
        terminal: { shell: null },
        mcpServer: { enabled: false },
      })),
      getEffectiveConfig: vi.fn(() => ({
        agent: {
          cliPaths: {},
          maxConcurrentSessions: 5,
          idleTimeoutMinutes: 30,
        },
        terminal: { shell: null },
      })),
      save: vi.fn(),
      saveProjectOverrides: vi.fn(),
      loadProjectOverrides: vi.fn(() => null),
    },
    boardConfigManager: {
      getDefaultBaseBranch: vi.fn(() => null),
    },
    sessionManager: {
      setMaxConcurrent: vi.fn(),
      setShell: vi.fn(),
      setIdleTimeout: vi.fn(),
      hydrateDiscoveredContextWindows: vi.fn(),
    },
    projectRepo: {
      list: vi.fn(() => []),
    },
    shellResolver: {
      getAvailableShells: vi.fn(() => []),
      getDefaultShell: vi.fn(() => 'bash'),
    },
    gitDetector: {
      detect: vi.fn(() => ({ found: false })),
    },
    mainWindow: {
      minimize: vi.fn(),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
      isMaximized: vi.fn(() => false),
      close: vi.fn(),
      isFocused: vi.fn(() => true),
      flashFrame: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      once: vi.fn(),
      webContents: { send: vi.fn() },
    },
    currentProjectPath: null,
    currentProjectId: null,
  };
}

async function invokeAgentList(forceRefresh?: boolean): Promise<AgentDetectionInfo[]> {
  const handler = capturedHandlers.get('agent:list');
  if (!handler) throw new Error('agent:list handler not registered');
  // The real handler signature is (event, forceRefresh); pass a placeholder event.
  return handler(undefined, forceRefresh) as Promise<AgentDetectionInfo[]>;
}

function invokeConfigSet(config: unknown): void {
  const handler = capturedHandlers.get('config:set');
  if (!handler) throw new Error('config:set handler not registered');
  handler(undefined, config);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AGENT_LIST IPC handler - probeAuth integration', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    mockRegistryAdapters = [];
    // The handler delegates to a module-level cache; clear it so each case
    // starts cold and does not see a prior case's cached inventory.
    resetAgentListForTests();
    const context = makeContext();
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
  });

  it('skips probeAuth and leaves authenticated undefined when found is false', async () => {
    const probeAuth = vi.fn(async () => false);
    mockRegistryAdapters = [
      makeAdapter({
        name: 'kimi',
        detect: vi.fn(async () => ({ found: false, path: null, version: null })),
        probeAuth,
      }),
    ];

    const results = await invokeAgentList();

    expect(probeAuth).not.toHaveBeenCalled();
    expect(results[0].authenticated).toBeUndefined();
  });

  it('leaves authenticated undefined when adapter has no probeAuth method', async () => {
    mockRegistryAdapters = [
      makeAdapter({
        name: 'claude',
        detect: vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '2.0.0' })),
        // probeAuth intentionally not set
      }),
    ];

    const results = await invokeAgentList();

    expect(results[0].authenticated).toBeUndefined();
  });

  it('sets authenticated to true when probeAuth resolves to true', async () => {
    mockRegistryAdapters = [
      makeAdapter({
        name: 'kimi',
        probeAuth: vi.fn(async () => true as boolean | null),
      }),
    ];

    const results = await invokeAgentList();

    expect(results[0].authenticated).toBe(true);
  });

  it('probes the CLI path detect() found, so a project\'s own CLI path is the one asked', async () => {
    const probeAuth = vi.fn(async (_cliPath: string) => true as boolean | null);
    mockRegistryAdapters = [
      makeAdapter({
        name: 'grok',
        detect: vi.fn(async () => ({ found: true, path: '/opt/project-grok/bin/grok', version: '1.0.0' })),
        probeAuth,
      }),
    ];

    await invokeAgentList();

    expect(probeAuth).toHaveBeenCalledWith('/opt/project-grok/bin/grok');
  });

  it('sets authenticated to false when probeAuth resolves to false', async () => {
    mockRegistryAdapters = [
      makeAdapter({
        name: 'kimi',
        probeAuth: vi.fn(async () => false as boolean | null),
      }),
    ];

    const results = await invokeAgentList();

    expect(results[0].authenticated).toBe(false);
  });

  it('sets authenticated to null when probeAuth resolves to null', async () => {
    mockRegistryAdapters = [
      makeAdapter({
        name: 'kimi',
        probeAuth: vi.fn(async () => null),
      }),
    ];

    const results = await invokeAgentList();

    expect(results[0].authenticated).toBeNull();
  });

  it('coerces a thrown probeAuth error to null via .catch(() => null)', async () => {
    mockRegistryAdapters = [
      makeAdapter({
        name: 'kimi',
        probeAuth: vi.fn(async () => {
          throw new Error('credentials directory unreadable');
        }),
      }),
    ];

    // The handler must NOT throw - it must catch and return null.
    const results = await invokeAgentList();

    expect(results[0].authenticated).toBeNull();
  });

  it('returns all agents in registry list order with correct shape', async () => {
    mockRegistryAdapters = [
      makeAdapter({ name: 'claude' }),
      makeAdapter({
        name: 'kimi',
        probeAuth: vi.fn(async () => false as boolean | null),
      }),
    ];

    const results = await invokeAgentList();

    expect(results).toHaveLength(2);
    expect(results[0].name).toBe('claude');
    expect(results[0].authenticated).toBeUndefined();
    expect(results[1].name).toBe('kimi');
    expect(results[1].authenticated).toBe(false);
  });

  it('includes name, displayName, found, path, version, permissions, defaultPermission in output', async () => {
    mockRegistryAdapters = [
      makeAdapter({ name: 'claude' }),
    ];

    const results = await invokeAgentList();
    const result = results[0];

    expect(result.name).toBe('claude');
    expect(result.displayName).toBe('Claude');
    expect(result.found).toBe(true);
    expect(result.path).toBe('/usr/bin/claude');
    expect(result.version).toBe('1.0.0');
    expect(Array.isArray(result.permissions)).toBe(true);
    expect(result.defaultPermission).toBe('default');
  });

  it('surfaces adapter.remoteExecution.info verbatim, without leaking the probeServer function', async () => {
    const info: AgentRemoteExecutionInfo = {
      urlPlaceholder: 'http://10.0.0.5:4096',
      authKind: 'basic',
      workingDirectoryScope: 'per-invocation',
      remoteModeCaveat: 'The server is the authority for providers, models, and MCP tools in remote mode.',
    };
    mockRegistryAdapters = [
      makeAdapter({
        name: 'opencode',
        remoteExecution: { info, probeServer: vi.fn() },
      }),
    ];

    const results = await invokeAgentList();

    expect(results[0].remoteExecution).toEqual(info);
    // Regression guard: a future edit that surfaces the whole
    // `adapter.remoteExecution` object (instead of just `.info`) would leak
    // a non-serializable function across the IPC boundary.
    expect(results[0].remoteExecution).not.toHaveProperty('probeServer');
  });

  it('leaves remoteExecution undefined for an adapter with no remote-execution capability', async () => {
    mockRegistryAdapters = [
      makeAdapter({ name: 'claude' }),
    ];

    const results = await invokeAgentList();

    expect(results[0].remoteExecution).toBeUndefined();
  });

  it('surfaces adapter.launchOptions verbatim for an adapter that declares them (Codex)', async () => {
    const launchOptions: AgentLaunchOptionInfo[] = [{
      id: 'disableApps',
      label: 'Disable ChatGPT Apps',
      description: 'Skip the optional cloud ChatGPT Apps MCP connector.',
      default: false,
    }];
    mockRegistryAdapters = [
      makeAdapter({ name: 'codex', launchOptions }),
    ];

    const results = await invokeAgentList();

    expect(results[0].launchOptions).toEqual(launchOptions);
  });

  it('leaves launchOptions undefined for an adapter with no launch-option capability', async () => {
    mockRegistryAdapters = [
      makeAdapter({ name: 'claude' }),
    ];

    const results = await invokeAgentList();

    expect(results[0].launchOptions).toBeUndefined();
  });
});

describe('AGENT_LIST IPC handler - caching', () => {
  beforeEach(() => {
    capturedHandlers.clear();
    mockRegistryAdapters = [];
    resetAgentListForTests();
    const context = makeContext();
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
  });

  it('serves a cached inventory on the second call without re-probing', async () => {
    const detect = vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    const first = await invokeAgentList();
    const second = await invokeAgentList();

    expect(detect).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('forceRefresh rebuilds and invalidates every adapter detection cache', async () => {
    const detect = vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
    const invalidateDetectionCache = vi.fn();
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect, invalidateDetectionCache })];

    await invokeAgentList();
    await invokeAgentList(true);

    expect(detect).toHaveBeenCalledTimes(2);
    expect(invalidateDetectionCache).toHaveBeenCalled();
  });

  it('threads forceRefresh into discoverCapabilities so adapter model caches are bypassed', async () => {
    const discoverCapabilities = vi.fn(async () => ({ models: ['claude-opus-4-8'] }));
    mockRegistryAdapters = [makeAdapter({ name: 'claude', discoverCapabilities })];

    // A plain open builds with the flag unset (background-warm path).
    await invokeAgentList();
    expect(discoverCapabilities).toHaveBeenLastCalledWith('/usr/bin/claude', false);

    // A forced rescan (dropdown open) reaches capability discovery so the
    // Claude adapter can bypass its 12h /model picker TTL.
    await invokeAgentList(true);
    expect(discoverCapabilities).toHaveBeenLastCalledWith('/usr/bin/claude', true);
  });

  it('rebuilds after CONFIG_SET invalidates the cache on an agent-config change', async () => {
    const detect = vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    await invokeAgentList();
    invokeConfigSet({ agent: { cliPaths: { claude: '/opt/claude' } } });
    await invokeAgentList();

    expect(detect).toHaveBeenCalledTimes(2);
  });

  it('does not rebuild after CONFIG_SET that does not touch agent config', async () => {
    const detect = vi.fn(async () => ({ found: true, path: '/usr/bin/claude', version: '1.0.0' }));
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    await invokeAgentList();
    invokeConfigSet({ terminal: { shell: 'bash' } });
    await invokeAgentList();

    expect(detect).toHaveBeenCalledTimes(1);
  });
});

// CLI paths are per project (#286): the list is detected against the effective
// paths of the project the caller names, else the open project's, and each
// distinct set of paths keeps its own cached build.
describe('AGENT_LIST IPC handler - per-project CLI paths', () => {
  const PROJECT_A = '/mock/projects/a';
  const PROJECT_B = '/mock/projects/b';
  const CLI_PATHS_BY_PROJECT: Record<string, Record<string, string>> = {
    [PROJECT_A]: { claude: '/opt/a/claude' },
    [PROJECT_B]: { claude: '/opt/b/claude' },
  };

  beforeEach(() => {
    capturedHandlers.clear();
    mockRegistryAdapters = [];
    resetAgentListForTests();
    const context = makeContext();
    context.currentProjectPath = PROJECT_A as unknown as null;
    context.configManager.getEffectiveConfig = vi.fn((projectPath?: string) => ({
      agent: { cliPaths: CLI_PATHS_BY_PROJECT[projectPath ?? ''] ?? {}, maxConcurrentSessions: 5, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
    }));
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
  });

  function invokeAgentListFor(projectPath?: string): Promise<AgentDetectionInfo[]> {
    const handler = capturedHandlers.get('agent:list');
    if (!handler) throw new Error('agent:list handler not registered');
    return handler(undefined, false, projectPath) as Promise<AgentDetectionInfo[]>;
  }

  it('detects against the open project when no project is named, and the named one otherwise', async () => {
    const detect = vi.fn(async (overridePath?: string | null) => ({ found: true, path: overridePath ?? null, version: '1.0.0' }));
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    const openProject = await invokeAgentListFor();
    const otherProject = await invokeAgentListFor(PROJECT_B);

    expect(openProject[0].path).toBe('/opt/a/claude');
    expect(otherProject[0].path).toBe('/opt/b/claude');
  });

  it('keeps one cached build per set of paths', async () => {
    const detect = vi.fn(async (overridePath?: string | null) => ({ found: true, path: overridePath ?? null, version: '1.0.0' }));
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    await invokeAgentListFor(PROJECT_A);
    await invokeAgentListFor(PROJECT_B);
    await invokeAgentListFor(PROJECT_A);
    await invokeAgentListFor(PROJECT_B);

    expect(detect.mock.calls.map((call) => call[0])).toEqual(['/opt/a/claude', '/opt/b/claude']);
  });
});

// The cache keeps one build per set of CLI paths, but only the 8 used most
// recently (MAX_AGENT_LIST_CACHES, least recently used out first). A
// project-override write invalidates nothing, and the Agent tab asks for
// another project's list as its CLI path is typed, so every keystroke can name
// a new set. Driven through listAgents with the paths themselves, counting how
// often detect() ran for each set (a cached set never detects again).
describe('listAgents - the cache keeps the 8 sets of CLI paths used most recently', () => {
  const cliPathOfSet = (setIndex: number): string => `/opt/set-${setIndex}/claude`;
  const askForSet = (setIndex: number): Promise<AgentDetectionInfo[]> => listAgents({ claude: cliPathOfSet(setIndex) });

  function makeDetect() {
    return vi.fn(async (overridePath?: string | null) => ({ found: true, path: overridePath ?? null, version: '1.0.0' }));
  }
  const detectionsOfSet = (detect: ReturnType<typeof makeDetect>, setIndex: number): number =>
    detect.mock.calls.filter((call) => call[0] === cliPathOfSet(setIndex)).length;

  beforeEach(() => {
    mockRegistryAdapters = [];
    resetAgentListForTests();
  });

  // Red-green: with no cap the first set is still cached, so asking for it again
  // detects nothing and set 0 stays at one detection.
  it('evicts the first of nine distinct sets, so asking for it again rebuilds and detects again', async () => {
    const detect = makeDetect();
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    for (let setIndex = 0; setIndex <= 8; setIndex += 1) await askForSet(setIndex);
    expect(detect).toHaveBeenCalledTimes(9);

    await askForSet(0);

    expect(detectionsOfSet(detect, 0)).toBe(2);
    expect(detect).toHaveBeenCalledTimes(10);
  });

  // Red-green: a cap below 8 evicts set 1 as well, and asking for it detects again.
  it('keeps the eight most recent of nine sets cached', async () => {
    const detect = makeDetect();
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    for (let setIndex = 0; setIndex <= 8; setIndex += 1) await askForSet(setIndex);
    for (let setIndex = 1; setIndex <= 8; setIndex += 1) await askForSet(setIndex);

    expect(detect).toHaveBeenCalledTimes(9);
  });

  // Red-green: evicting in insertion order (no refresh on use) drops set 0 here,
  // and asking for it detects again; no cap at all keeps set 1, and the last
  // assertion fails.
  it('keeps a set that was used again in between, and evicts the least recently used one instead', async () => {
    const detect = makeDetect();
    mockRegistryAdapters = [makeAdapter({ name: 'claude', detect })];

    for (let setIndex = 0; setIndex <= 7; setIndex += 1) await askForSet(setIndex);
    await askForSet(0);
    expect(detect).toHaveBeenCalledTimes(8);

    // The ninth set pushes out the least recently used one, which is set 1.
    await askForSet(8);
    expect(detect).toHaveBeenCalledTimes(9);

    await askForSet(0);
    expect(detectionsOfSet(detect, 0)).toBe(1);

    await askForSet(1);
    expect(detectionsOfSet(detect, 1)).toBe(2);
  });
});

// Re-detect is how a user picks up a CLI they just installed in a WSL distro or
// a PATH their shell rc now sets, so it has to drop the distro's cached facts
// along with the detections. Seen through the facts cache itself: a read that
// ran wsl.exe twice is cached until the facts are invalidated.
describe('listAgents - Re-detect drops the WSL distro facts', () => {
  const ENVIRONMENT_OUTPUT = [
    '__KANGENTIC_ENV_BEGIN__',
    'HOME=/home/dev',
    'PATH=/home/dev/.local/bin:/usr/bin',
    '__KANGENTIC_ENV_END__',
  ].join('\n');
  const PATHS_OUTPUT = '\\\\wsl.localhost\\Ubuntu\\home\\dev\r\n\\\\wsl.localhost\\Ubuntu\\\r\nnat\r\n';

  /** A wsl.exe that answers the facts read; one read is two runs. */
  function fakeWsl() {
    return vi.fn<WslExec>(async (args) =>
      String(args[args.indexOf('-c') + 1]).includes('wslpath')
        ? { stdout: PATHS_OUTPUT, stderr: '' }
        : { stdout: ENVIRONMENT_OUTPUT, stderr: '' });
  }

  beforeEach(() => {
    resetAgentListForTests();
    resetWslDistroCacheForTests();
    mockRegistryAdapters = [makeAdapter({ name: 'claude' })];
  });

  afterEach(() => {
    resetWslDistroCacheForTests();
  });

  // Red-green: without the invalidateWslDistroFacts() call in listAgents' forced
  // path the facts stay cached and the run count stays at 2.
  it('makes the next read of a distro ask wsl.exe again after a forced refresh', async () => {
    const run = fakeWsl();
    await resolveWslDistroFacts('Ubuntu', run);
    await resolveWslDistroFacts('Ubuntu', run);
    expect(run).toHaveBeenCalledTimes(2);

    await listAgents({}, true);
    await resolveWslDistroFacts('Ubuntu', run);

    expect(run).toHaveBeenCalledTimes(4);
  });

  // Red-green: invalidating on every build would re-read the distro for each
  // ordinary open of Settings, and the run count would reach 4.
  it('leaves the distro facts alone on a plain open', async () => {
    const run = fakeWsl();
    await resolveWslDistroFacts('Ubuntu', run);

    await listAgents({});
    await resolveWslDistroFacts('Ubuntu', run);

    expect(run).toHaveBeenCalledTimes(2);
  });
});

// The pickers union the ids the app learned from live telemetry
// (config.discoveredModelsByAgent) into every list, but only discovery's own
// ids had display names, so a learned-only id rendered raw. The handler asks
// the adapter to name those, per call, on top of the cached inventory.
describe('AGENT_LIST IPC handler - learned model names', () => {
  let learnedModelsByAgent: Record<string, string[]> = {};

  beforeEach(() => {
    capturedHandlers.clear();
    mockRegistryAdapters = [];
    learnedModelsByAgent = {};
    resetAgentListForTests();
    const context = makeContext();
    const baseConfig = context.configManager.load();
    context.configManager.load = vi.fn(() => ({ ...baseConfig, discoveredModelsByAgent: learnedModelsByAgent }));
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
  });

  const humanize = (modelId: string): string | null =>
    modelId.startsWith('claude-') ? `Named ${modelId.slice('claude-'.length)}` : null;

  it("names a learned id that discovery did not list, and keeps discovery's own names", async () => {
    learnedModelsByAgent = { claude: ['claude-opus-4-1-20250805', 'claude-opus-5-5'] };
    mockRegistryAdapters = [
      makeAdapter({
        name: 'claude',
        discoverCapabilities: vi.fn(async () => ({
          models: ['claude-opus-5-5'],
          modelDisplayNames: { 'claude-opus-5-5': 'Opus 5.5' },
        })),
        modelDisplayName: vi.fn(humanize),
      }),
    ];

    const [claude] = await invokeAgentList();
    expect(claude.capabilities?.modelDisplayNames).toEqual({
      'claude-opus-5-5': 'Opus 5.5',
      'claude-opus-4-1-20250805': 'Named opus-4-1-20250805',
    });
    // Learned ids are named, not listed: the renderer unions them itself.
    expect(claude.capabilities?.models).toEqual(['claude-opus-5-5']);
  });

  it('leaves a learned id unnamed when the adapter has no modelDisplayName, or returns null', async () => {
    learnedModelsByAgent = { codex: ['gpt-5.5'], claude: ['gateway-model'] };
    mockRegistryAdapters = [
      makeAdapter({ name: 'codex', discoverCapabilities: vi.fn(async () => ({ models: ['gpt-5'] })) }),
      makeAdapter({
        name: 'claude',
        discoverCapabilities: vi.fn(async () => ({ models: ['claude-opus-5-5'] })),
        modelDisplayName: vi.fn(humanize),
      }),
    ];

    const [codex, claude] = await invokeAgentList();
    expect(codex.capabilities?.modelDisplayNames).toBeUndefined();
    expect(claude.capabilities?.modelDisplayNames).toBeUndefined();
  });

  it('leaves an agent whose CLI was not found without capabilities', async () => {
    learnedModelsByAgent = { claude: ['claude-opus-5-5'] };
    mockRegistryAdapters = [
      makeAdapter({
        name: 'claude',
        detect: vi.fn(async () => ({ found: false, path: null, version: null })),
        modelDisplayName: vi.fn(humanize),
      }),
    ];

    const [claude] = await invokeAgentList();
    expect(claude.capabilities).toBeUndefined();
  });

  it('names an id learned after the inventory was cached, without mutating the cached build', async () => {
    const discoverCapabilities = vi.fn(async () => ({ models: ['claude-opus-5-5'] }));
    mockRegistryAdapters = [
      makeAdapter({ name: 'claude', discoverCapabilities, modelDisplayName: vi.fn(humanize) }),
    ];

    learnedModelsByAgent = { claude: ['claude-sonnet-5-5'] };
    const [first] = await invokeAgentList();
    expect(first.capabilities?.modelDisplayNames).toEqual({ 'claude-sonnet-5-5': 'Named sonnet-5-5' });

    learnedModelsByAgent = { claude: ['claude-haiku-4-5'] };
    const [second] = await invokeAgentList();
    expect(discoverCapabilities).toHaveBeenCalledTimes(1);
    // The first call's label is gone: it lived on a copy, not on the cache.
    expect(second.capabilities?.modelDisplayNames).toEqual({ 'claude-haiku-4-5': 'Named haiku-4-5' });
  });
});

describe('AGENT_PROBE_EXECUTION_SERVER IPC handler', () => {
  let context: ReturnType<typeof makeContext>;

  async function invokeProbeExecutionServer(agentName: string): Promise<RemoteServerStatus> {
    const handler = capturedHandlers.get('agent:probeExecutionServer');
    if (!handler) throw new Error('agent:probeExecutionServer handler not registered');
    return handler(undefined, agentName) as Promise<RemoteServerStatus>;
  }

  beforeEach(() => {
    capturedHandlers.clear();
    mockRegistryAdapters = [];
    resetAgentListForTests();
    context = makeContext();
    registerSystemHandlers(context as Parameters<typeof registerSystemHandlers>[0]);
  });

  it('reports unreachable with a capability-specific reason when the adapter has no remoteExecution', async () => {
    mockRegistryAdapters = [makeAdapter({ name: 'claude' })];

    const result = await invokeProbeExecutionServer('claude');

    expect(result).toEqual({ reachable: false, reason: 'claude does not support remote execution' });
  });

  it('reports unreachable with "No server configured" when the capability exists but no server is set', async () => {
    const probeServer = vi.fn();
    mockRegistryAdapters = [
      makeAdapter({
        name: 'opencode',
        remoteExecution: {
          info: { urlPlaceholder: 'http://10.0.0.5:4096', authKind: 'basic', workingDirectoryScope: 'per-invocation' },
          probeServer,
        },
      }),
    ];
    // executionServers has no 'opencode' entry (default from makeContext).

    const result = await invokeProbeExecutionServer('opencode');

    expect(result).toEqual({ reachable: false, reason: 'No server configured' });
    expect(probeServer).not.toHaveBeenCalled();
  });

  it('delegates to adapter.remoteExecution.probeServer with the configured server and returns its result verbatim', async () => {
    const server: AgentExecutionServer = { url: 'http://10.0.0.5:4096', auth: { kind: 'basic', username: 'dev', password: 'secret' } };
    const probeServer = vi.fn(async () => ({ reachable: true, version: '1.14.25' }) as RemoteServerStatus);
    mockRegistryAdapters = [
      makeAdapter({
        name: 'opencode',
        remoteExecution: {
          info: { urlPlaceholder: 'http://10.0.0.5:4096', authKind: 'basic', workingDirectoryScope: 'per-invocation' },
          probeServer,
        },
      }),
    ];
    context.configManager.load.mockReturnValue({
      agent: { cliPaths: {}, cliPath: null, maxConcurrentSessions: 5, idleTimeoutMinutes: 30, permissionMode: 'default', executionServers: { opencode: server } },
      terminal: { shell: null },
      mcpServer: { enabled: false },
    });

    const result = await invokeProbeExecutionServer('opencode');

    expect(probeServer).toHaveBeenCalledWith(server);
    expect(result).toEqual({ reachable: true, version: '1.14.25' });
  });

  it('catches an Error thrown by probeServer and reports it as unreachable', async () => {
    const server: AgentExecutionServer = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' } };
    const probeServer = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    mockRegistryAdapters = [
      makeAdapter({
        name: 'opencode',
        remoteExecution: {
          info: { urlPlaceholder: 'http://10.0.0.5:4096', authKind: 'basic', workingDirectoryScope: 'per-invocation' },
          probeServer,
        },
      }),
    ];
    context.configManager.load.mockReturnValue({
      agent: { cliPaths: {}, cliPath: null, maxConcurrentSessions: 5, idleTimeoutMinutes: 30, permissionMode: 'default', executionServers: { opencode: server } },
      terminal: { shell: null },
      mcpServer: { enabled: false },
    });

    const result = await invokeProbeExecutionServer('opencode');

    expect(result).toEqual({ reachable: false, reason: 'ECONNREFUSED' });
  });

  it('catches a non-Error thrown by probeServer and reports "Unknown error"', async () => {
    const server: AgentExecutionServer = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' } };
    const probeServer = vi.fn(async () => {
      throw 'a raw string rejection';
    });
    mockRegistryAdapters = [
      makeAdapter({
        name: 'opencode',
        remoteExecution: {
          info: { urlPlaceholder: 'http://10.0.0.5:4096', authKind: 'basic', workingDirectoryScope: 'per-invocation' },
          probeServer,
        },
      }),
    ];
    context.configManager.load.mockReturnValue({
      agent: { cliPaths: {}, cliPath: null, maxConcurrentSessions: 5, idleTimeoutMinutes: 30, permissionMode: 'default', executionServers: { opencode: server } },
      terminal: { shell: null },
      mcpServer: { enabled: false },
    });

    const result = await invokeProbeExecutionServer('opencode');

    expect(result).toEqual({ reachable: false, reason: 'Unknown error' });
  });
});
