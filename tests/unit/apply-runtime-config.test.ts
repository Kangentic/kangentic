/**
 * Regression guard: applyRuntimeConfig must push every config-derived
 * runtime setting into the SessionManager so on-disk config and in-memory
 * state never drift.
 *
 * History: per-project config saves (CONFIG_SET_PROJECT) used to skip
 * setShell/setMaxConcurrent/setIdleTimeout entirely - changing the shell in
 * project settings silently required a project reopen to take effect. This
 * test pins the contract: every setter must fire on every effective-config
 * apply.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { applyRuntimeConfig } from '../../src/main/config/apply-runtime-config';
import { setAutoUpdateSettingListener } from '../../src/main/updater-setting';
import type { SessionManager } from '../../src/main/pty/session-manager';
import type { ConfigManager } from '../../src/main/config/config-manager';
import type { AppConfig } from '../../src/shared/types';

function makeSessionManager() {
  return {
    setMaxConcurrent: vi.fn(),
    setShell: vi.fn(),
    setIdleTimeout: vi.fn(),
    hydrateDiscoveredContextWindows: vi.fn(),
  } as unknown as SessionManager & {
    setMaxConcurrent: ReturnType<typeof vi.fn>;
    setShell: ReturnType<typeof vi.fn>;
    setIdleTimeout: ReturnType<typeof vi.fn>;
    hydrateDiscoveredContextWindows: ReturnType<typeof vi.fn>;
  };
}

/** `global` is the global file alone; it defaults to `effective` for a test with no project overrides. */
function makeConfigManager(effective: Partial<AppConfig>, global: Partial<AppConfig> = effective) {
  return {
    getEffectiveConfig: vi.fn(() => effective as AppConfig),
    load: vi.fn(() => global as AppConfig),
  } as unknown as ConfigManager & {
    getEffectiveConfig: ReturnType<typeof vi.fn>;
    load: ReturnType<typeof vi.fn>;
  };
}

describe('applyRuntimeConfig', () => {
  it('pushes every cached runtime setting into SessionManager', () => {
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager({
      agent: { maxConcurrentSessions: 5, idleTimeoutEnabled: true, idleTimeoutMinutes: 42 },
      terminal: { shell: '/usr/bin/fish' },
    } as Partial<AppConfig>);

    applyRuntimeConfig(sessionManager, configManager, '/some/project');

    expect(configManager.getEffectiveConfig).toHaveBeenCalledWith('/some/project');
    expect(sessionManager.setMaxConcurrent).toHaveBeenCalledWith(5);
    expect(sessionManager.setShell).toHaveBeenCalledWith('/usr/bin/fish');
    expect(sessionManager.setIdleTimeout).toHaveBeenCalledWith(42);
  });

  it('hands the queue no limit while the Agent queue switch is off, whatever the number says', () => {
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager({
      agent: { maxConcurrentSessionsEnabled: false, maxConcurrentSessions: 5, idleTimeoutEnabled: true, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
    } as Partial<AppConfig>);

    applyRuntimeConfig(sessionManager, configManager, null);

    expect(sessionManager.setMaxConcurrent).toHaveBeenCalledWith(null);
  });

  it('turns the idle sweep off while the idle switch is off, whatever the minutes say', () => {
    // The minutes stay set (30 by default) so turning the switch on starts
    // from a usable value; the sweep reads 0 as off.
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager({
      agent: { maxConcurrentSessions: 5, idleTimeoutEnabled: false, idleTimeoutMinutes: 30 },
      terminal: { shell: null },
    } as Partial<AppConfig>);

    applyRuntimeConfig(sessionManager, configManager, null);

    expect(sessionManager.setIdleTimeout).toHaveBeenCalledWith(0);
  });

  it('reads the idle timer from the global file, so a project file\'s old saved 0 cannot turn it off', () => {
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager(
      // The merge carries a project override from before the switch existed.
      { agent: { maxConcurrentSessions: 5, idleTimeoutEnabled: true, idleTimeoutMinutes: 0 }, terminal: { shell: null } } as Partial<AppConfig>,
      { agent: { maxConcurrentSessions: 5, idleTimeoutEnabled: true, idleTimeoutMinutes: 45 }, terminal: { shell: null } } as Partial<AppConfig>,
    );

    applyRuntimeConfig(sessionManager, configManager, '/some/project');

    expect(sessionManager.setIdleTimeout).toHaveBeenCalledWith(45);
  });

  it('falls back to global effective config when projectPath is null', () => {
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager({
      agent: { maxConcurrentSessions: 3, idleTimeoutMinutes: 15 },
      terminal: { shell: null },
    } as Partial<AppConfig>);

    applyRuntimeConfig(sessionManager, configManager, null);

    // Null projectPath becomes undefined for getEffectiveConfig, which then
    // returns the global config without any project overrides applied.
    expect(configManager.getEffectiveConfig).toHaveBeenCalledWith(undefined);
    expect(sessionManager.setShell).toHaveBeenCalledWith(null);
  });

  it('flattens discoveredContextWindowsByAgent across agents and hydrates SessionManager', () => {
    // Pins the config -> SessionManager flatten contract: the persisted
    // per-agent map (agent -> baseModelId -> window) becomes a flat entry
    // list, with no agent-name branching (agent-adapters-boundary.md).
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager({
      agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 42 },
      terminal: { shell: '/usr/bin/fish' },
      discoveredContextWindowsByAgent: {
        claude: { 'claude-opus-4-8': 1_000_000, 'claude-sonnet-4-5': 200_000 },
        codex: { 'gpt-5.3-codex': 258_400 },
      },
    } as Partial<AppConfig>);

    applyRuntimeConfig(sessionManager, configManager, '/some/project');

    expect(sessionManager.hydrateDiscoveredContextWindows).toHaveBeenCalledWith([
      { modelId: 'claude-opus-4-8', contextWindowSize: 1_000_000 },
      { modelId: 'claude-sonnet-4-5', contextWindowSize: 200_000 },
      { modelId: 'gpt-5.3-codex', contextWindowSize: 258_400 },
    ]);
  });

  it('hydrates an empty list when discoveredContextWindowsByAgent is absent', () => {
    const sessionManager = makeSessionManager();
    const configManager = makeConfigManager({
      agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 42 },
      terminal: { shell: '/usr/bin/fish' },
    } as Partial<AppConfig>);

    applyRuntimeConfig(sessionManager, configManager, '/some/project');

    expect(sessionManager.hydrateDiscoveredContextWindows).toHaveBeenCalledWith([]);
  });
});

/**
 * A config save is the only thing that tells a running updater the Automatic
 * updates switch moved. Lose it and a user who turns the switch off still has
 * the update installed when they quit.
 */
describe('applyRuntimeConfig and Automatic updates', () => {
  afterEach(() => {
    setAutoUpdateSettingListener(null);
  });

  const BASE = { agent: { maxConcurrentSessions: 5, idleTimeoutMinutes: 30 }, terminal: { shell: null } };

  it.each<[string, Partial<AppConfig>, boolean]>([
    ['off', { autoUpdate: false }, false],
    ['on', { autoUpdate: true }, true],
    ['an old config with no key, which means on', {}, true],
  ])('pushes the saved switch to the updater: %s', (_label, saved, expected) => {
    const listener = vi.fn();
    setAutoUpdateSettingListener(listener);

    applyRuntimeConfig(makeSessionManager(), makeConfigManager({ ...BASE, ...saved } as Partial<AppConfig>), null);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expected);
  });

  it('reads the switch from the global file, so a project file cannot turn it off', () => {
    const listener = vi.fn();
    setAutoUpdateSettingListener(listener);
    const configManager = makeConfigManager(
      { ...BASE, autoUpdate: false } as Partial<AppConfig>,
      { ...BASE, autoUpdate: true } as Partial<AppConfig>,
    );

    applyRuntimeConfig(makeSessionManager(), configManager, '/some/project');

    expect(listener).toHaveBeenCalledWith(true);
  });
});
