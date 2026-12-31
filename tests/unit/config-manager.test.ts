/**
 * Unit tests for ConfigManager migrations.
 *
 * Uses KANGENTIC_DATA_DIR to isolate config files in a temp directory.
 * Each test gets a fresh ConfigManager via vi.resetModules() + dynamic import
 * (the PATHS singleton caches configDir at module load time).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { SerializedWorkspace } from '../../src/shared/types';
import { SHIPPED_DESIGN_GUIDES } from '../../src/main/config/shipped-design-guides';
import { saveAgentGuideChange, saveEditedDesignGuide, type DesignGuideContext } from '../../src/main/artifacts/design-guide-store';
import { popOutWindowManager } from '../../src/main/pop-out/pop-out-window-manager';
import { POP_OUT_SURFACES } from '../../src/shared/pop-out/pop-out';
import { IPC } from '../../src/shared/ipc-channels';
import { DEFAULT_DESIGN_GUIDE, DEFAULT_DESIGN_GUIDE_RULES } from '../../src/shared/artifacts/design-guide';
import { designGuideInEffect, withGuideRule } from '../../src/shared/artifacts/design-guide-changes';
import { nativeTerminalDefaults, PREVIOUS_TERMINAL_DEFAULTS } from '../../src/shared/terminal/terminal-native-defaults';

// reportHandledError pulls in @sentry/electron; the spy says what a failed write would send.
const mocks = vi.hoisted(() => ({ reportHandledError: vi.fn() }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: mocks.reportHandledError }));

let tmpDir: string;
let configPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-config-'));
  fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
  configPath = path.join(tmpDir, 'config.json');
  process.env.KANGENTIC_DATA_DIR = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.KANGENTIC_DATA_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Create a fresh ConfigManager (resets module cache so PATHS picks up new env). */
async function createConfigManager() {
  const { ConfigManager } = await import('../../src/main/config/config-manager');
  return new ConfigManager();
}

describe('legacy board prompt config (read-only until the next prompt edit)', () => {
  it('keeps a library saved before #1403 in its project only, cleaned, and out of the global config', async () => {
    const firstProject = path.join(tmpDir, 'first');
    const secondProject = path.join(tmpDir, 'second');
    const prompt = { id: 'daily', name: 'Daily', body: 'First line\n\n日本語', icon: 'layers' };
    const first = await createConfigManager();
    expect(first.saveProjectOverrides(firstProject, { boardPrompts: { custom: [prompt, { id: 'bad', name: '  ', body: 'x', icon: 'layers' }] } })).toBe(true);
    expect(first.save({})).toBe(true);

    const restarted = await createConfigManager();
    expect(restarted.loadProjectOverrides(firstProject)?.boardPrompts).toEqual({ custom: [prompt] });
    expect(restarted.loadProjectOverrides(secondProject)?.boardPrompts).toBeUndefined();
    expect(restarted.load()).not.toHaveProperty('boardPrompts');
    expect(restarted.getProjectOverridableDefaults()).not.toHaveProperty('boardPrompts');
  });

  it('never saves a project library into the global config file', async () => {
    const manager = await createConfigManager();
    manager.save({ boardPrompts: { custom: [] } } as never);
    expect(fs.readFileSync(configPath, 'utf-8')).not.toContain('boardPrompts');
  });
});

describe('a design guide saved as one full copy (#1510)', () => {
  it('becomes the owner\'s changes once, on disk too, and an agent then gets the default with them', async () => {
    const learned = 'Never draw a phone frame around a screen.';
    const copy = [...SHIPPED_DESIGN_GUIDES[0].map((rule) => rule.text), learned].join('\n\n');
    fs.writeFileSync(configPath, JSON.stringify({ artifacts: { designGuide: copy } }));

    const { artifacts } = (await createConfigManager()).load();

    expect(artifacts?.designGuideChanges).toEqual([expect.objectContaining({ text: learned, at: null })]);
    expect(designGuideInEffect(artifacts)).toBe(`${DEFAULT_DESIGN_GUIDE}\n\n${learned}`);
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf-8')).artifacts;
    expect(onDisk.designGuideChanges).toEqual(artifacts?.designGuideChanges);
    expect(onDisk).not.toHaveProperty('designGuide');
  });

  it('keeps a rule an agent added while the Settings dialog was open, and an emptied list empties', async () => {
    const manager = await createConfigManager();
    const context = { configManager: manager, mainWindow: { isDestroyed: () => true } } as unknown as DesignGuideContext;
    const rules = DEFAULT_DESIGN_GUIDE_RULES;
    saveAgentGuideChange(context, 'First', (current) => withGuideRule(rules, current, null, 'The first learned rule.', '2026-12-21T10:00:00.000Z'));
    const opened = manager.load().artifacts?.designGuideChanges ?? [];
    saveAgentGuideChange(context, 'Second', (current) => withGuideRule(rules, current, null, 'Another rule, learned later.', '2026-12-21T11:00:00.000Z'));

    // The owner undoes the only rule their dialog showed, and saves.
    saveEditedDesignGuide(context, { opened, changes: [] });
    const texts = () => (manager.load().artifacts?.designGuideChanges ?? []).map((change) => change.text);
    expect(texts()).toEqual(['Another rule, learned later.']);

    saveEditedDesignGuide(context, { opened: manager.load().artifacts?.designGuideChanges ?? [], changes: [] });
    expect(texts()).toEqual([]);
    expect(() => saveEditedDesignGuide(context, { opened: [], changes: [{ id: 4 }] })).toThrow('not an edit');
  });

  it('loads a file whose artifacts is a string without throwing', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ artifacts: 'by hand' }));
    const manager = await createConfigManager();
    expect(() => manager.load()).not.toThrow();
  });

  it('tells the main window what an agent changed, with the summary alone', async () => {
    const send = vi.fn();
    const manager = await createConfigManager();
    const context = { configManager: manager, mainWindow: { isDestroyed: () => false, webContents: { send } } } as unknown as DesignGuideContext;
    saveAgentGuideChange(context, 'Recommended goes first', (current) => withGuideRule(DEFAULT_DESIGN_GUIDE_RULES, current, null, 'A learned rule.', '2026-12-21T10:00:00.000Z'));
    expect(send).toHaveBeenCalledWith(IPC.ARTIFACTS_DESIGN_GUIDE_CHANGED, { summary: 'Recommended goes first' });
  });

  it('tells the task\'s own window too, and names the task so another one stays quiet', async () => {
    const [main, popOut] = [vi.fn(), vi.fn()];
    const open = (send: typeof main) => ({ isDestroyed: () => false, webContents: { send } });
    // Only a kind that declares the channel hears it, as the real manager decides.
    vi.spyOn(popOutWindowManager, 'windowsForChannel').mockImplementation((channel) => (
      POP_OUT_SURFACES['task-detail'].channels.some((declared) => declared === channel) ? [open(popOut)] as never : []
    ));
    const context = { configManager: await createConfigManager(), mainWindow: open(main) } as unknown as DesignGuideContext;
    saveAgentGuideChange(context, 'Recommended goes first', (current) => current, 'task-1');
    for (const send of [main, popOut]) {
      expect(send).toHaveBeenCalledWith(IPC.ARTIFACTS_DESIGN_GUIDE_CHANGED, { summary: 'Recommended goes first', taskId: 'task-1' });
    }
  });
});

describe('Config Manager -- toast duration default migration', () => {
  const savedDuration = () => JSON.parse(fs.readFileSync(configPath, 'utf-8')).notifications.toasts.durationSeconds;

  it('moves a saved 4 from before the change to 5, on disk too', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ notifications: { toasts: { durationSeconds: 4 } } }));

    const config = (await createConfigManager()).load();

    expect(config.notifications.toasts.durationSeconds).toBe(5);
    expect(savedDuration()).toBe(5);
  });

  it('leaves any other saved value alone', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ notifications: { toasts: { durationSeconds: 7 } } }));

    expect((await createConfigManager()).load().notifications.toasts.durationSeconds).toBe(7);
  });

  it('keeps a 4 set after the change, which a saved muted key marks', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ notifications: { muted: false, toasts: { durationSeconds: 4 } } }));

    expect((await createConfigManager()).load().notifications.toasts.durationSeconds).toBe(4);
  });

  it('runs once: a 4 chosen after the move survives the next launch', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ notifications: { toasts: { durationSeconds: 4 } } }));
    const first = await createConfigManager();
    const migrated = first.load();
    first.save({ notifications: { ...migrated.notifications, toasts: { ...migrated.notifications.toasts, durationSeconds: 4 } } });

    vi.resetModules();
    expect((await createConfigManager()).load().notifications.toasts.durationSeconds).toBe(4);
  });

  it('gives a fresh install the new default', async () => {
    expect((await createConfigManager()).load().notifications.toasts.durationSeconds).toBe(5);
  });
});

describe('Config Manager -- notification keys added after a config file was written', () => {
  const ALL_EVENT_KEYS = ['onAgentIdle', 'onAgentCrash', 'onPlanComplete', 'onWorkflowComplete', 'onWorkflowStalled', 'onSpawnStalled'];

  it('loads a file holding only desktop and toasts with Mute off, the badge on, no sounds and no custom files', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      notifications: {
        desktop: { onAgentIdle: false },
        toasts: { durationSeconds: 7 },
      },
    }));

    const { notifications } = (await createConfigManager()).load();

    expect(notifications.muted).toBe(false);
    expect(notifications.appBadge).toBe(true);
    expect(Object.keys(notifications.sounds).sort()).toEqual([...ALL_EVENT_KEYS].sort());
    expect(Object.values(notifications.sounds).every((sound) => sound === 'off')).toBe(true);
    expect(notifications.customSounds).toEqual({});
    // What the file did hold survives the merge.
    expect(notifications.desktop.onAgentIdle).toBe(false);
    expect(notifications.toasts.durationSeconds).toBe(7);
  });

  it('keeps the default for each event a partial sounds map leaves out', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      notifications: { muted: true, sounds: { onAgentCrash: 'rise' }, toasts: { durationSeconds: 7 } },
    }));

    const { notifications } = (await createConfigManager()).load();

    expect(notifications.muted).toBe(true);
    expect(notifications.sounds.onAgentCrash).toBe('rise');
    for (const eventKey of ALL_EVENT_KEYS.filter((key) => key !== 'onAgentCrash')) {
      expect(notifications.sounds[eventKey as keyof typeof notifications.sounds]).toBe('off');
    }
  });
});

describe('Config Manager -- Permission Mode Migration', () => {
  it("migrates 'dangerously-skip' to 'bypassPermissions'", async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { permissionMode: 'dangerously-skip' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('bypassPermissions');

    // Verify persisted to disk
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.permissionMode).toBe('bypassPermissions');
  });

  it("migrates 'project-settings' to 'acceptEdits'", async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { permissionMode: 'project-settings' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('acceptEdits');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.permissionMode).toBe('acceptEdits');
  });

  it("preserves 'default' without re-migration", async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { permissionMode: 'default', maxConcurrentSessions: 4 },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('default');
    expect(config.agent.maxConcurrentSessions).toBe(4);
  });

  it("migrates 'bypass-permissions' to 'bypassPermissions'", async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { permissionMode: 'bypass-permissions' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('bypassPermissions');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.permissionMode).toBe('bypassPermissions');
  });

  it("migrates 'manual' to 'acceptEdits'", async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { permissionMode: 'manual' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('acceptEdits');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.permissionMode).toBe('acceptEdits');
  });

  it("preserves valid modes: plan, acceptEdits, dontAsk, bypassPermissions", async () => {
    for (const mode of ['plan', 'acceptEdits', 'dontAsk', 'bypassPermissions'] as const) {
      // Reset modules for each sub-case so PATHS re-reads env
      vi.resetModules();
      fs.writeFileSync(configPath, JSON.stringify({
        agent: { permissionMode: mode },
      }));

      const { ConfigManager } = await import('../../src/main/config/config-manager');
      const cm = new ConfigManager();
      const config = cm.load();

      expect(config.agent.permissionMode).toBe(mode);
    }
  });

  it("fresh config (no file) defaults to 'acceptEdits'", async () => {
    // No config file written -- should fall back to DEFAULT_CONFIG
    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('acceptEdits');
  });
});

describe('Config Manager -- mobileBridge relay resolution across the default merge', () => {
  // Regression: DEFAULT_CONFIG.mobileBridge used to seed relayMode: 'hosted'.
  // mobileBridge is not a CONFIG_DICTIONARY_PATHS entry, so load() merges it
  // key-by-key with the parsed file rather than replacing it wholesale - which
  // meant that seeded 'hosted' filled in over a config written before
  // relayMode existed, defeating resolveRelayUrl's "relayMode missing but
  // relayUrl set => custom" inference and silently moving every upgrading
  // self-hoster onto the Kangentic-hosted relay.
  //
  // These assert through ConfigManager.load() on purpose. tests/unit/relay-url.test.ts
  // covers the same inference, but it hand-builds the mobileBridge object and so
  // never sees the default merge - it stayed green while the shipped path was broken.

  it('keeps dialing a pre-relayMode custom relay after the default merge', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      mobileBridge: { enabled: true, relayUrl: 'wss://self-hosted.example.com' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();
    const { resolveRelayUrl } = await import('../../src/shared/mobile-bridge/relay');

    expect(config.mobileBridge?.relayMode).toBeUndefined();
    expect(resolveRelayUrl(config.mobileBridge)).toBe('wss://self-hosted.example.com/');
  });

  it('resolves to the hosted relay for a fresh config with no relay settings', async () => {
    const cm = await createConfigManager();
    const config = cm.load();
    const { KANGENTIC_HOSTED_RELAY_URL, resolveRelayUrl } = await import('../../src/shared/mobile-bridge/relay');

    expect(resolveRelayUrl(config.mobileBridge)).toBe(KANGENTIC_HOSTED_RELAY_URL);
  });

  it('honors an explicit hosted choice even when a stale relayUrl is still on disk', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      mobileBridge: { enabled: true, relayMode: 'hosted', relayUrl: 'wss://self-hosted.example.com' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();
    const { KANGENTIC_HOSTED_RELAY_URL, resolveRelayUrl } = await import('../../src/shared/mobile-bridge/relay');

    expect(resolveRelayUrl(config.mobileBridge)).toBe(KANGENTIC_HOSTED_RELAY_URL);
  });
});

describe('Config Manager - idle timeout switch migration', () => {
  // agent.idleTimeoutMinutes used to be the switch too: 0 was off. Nearly every
  // install has the old value on disk, because save() writes the whole config,
  // so changing the default alone would reach fresh installs only.

  it('reads a saved timeout above 0 as on, keeps its minutes, and persists the switch', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { idleTimeoutMinutes: 45 } }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.agent.idleTimeoutEnabled).toBe(true);
    expect(config.agent.idleTimeoutMinutes).toBe(45);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.idleTimeoutEnabled).toBe(true);
    expect(raw.agent.idleTimeoutMinutes).toBe(45);
  });

  it('reads a saved 0 as off and resets the minutes to the default, so turning it on starts from 30', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { idleTimeoutMinutes: 0 }, hasMigratedIdleTimeoutDefault: true }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.agent.idleTimeoutEnabled).toBe(false);
    expect(config.agent.idleTimeoutMinutes).toBe(30);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.idleTimeoutEnabled).toBe(false);
    expect(raw.agent.idleTimeoutMinutes).toBe(30);
  });

  // The two migrations run in order: the legacy read turns a saved 0 into off with
  // 30 minutes, then the default migration turns every install's saved off on once.
  // Reversed, the legacy read would write its `false` last and the timer would stay off.
  it('turns a legacy 0 on with 30 minutes once, when the default migration has not run', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { idleTimeoutMinutes: 0 } }));

    const config = (await createConfigManager()).load();

    expect(config.agent.idleTimeoutEnabled).toBe(true);
    expect(config.agent.idleTimeoutMinutes).toBe(30);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.idleTimeoutEnabled).toBe(true);
    expect(raw.agent.idleTimeoutMinutes).toBe(30);
    expect(raw.hasMigratedIdleTimeoutDefault).toBe(true);
  });

  it('leaves a file already in the new shape alone, its saved switch winning', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { idleTimeoutEnabled: false, idleTimeoutMinutes: 45 }, hasMigratedIdleTimeoutDefault: true }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.agent.idleTimeoutEnabled).toBe(false);
    expect(config.agent.idleTimeoutMinutes).toBe(45);
  });

  it('gives a fresh install the defaults: the idle timer on at 30 minutes', async () => {
    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.agent.idleTimeoutEnabled).toBe(true);
    expect(config.agent.idleTimeoutMinutes).toBe(30);
  });

  // The default moved from off to on. save() writes the whole config, so every
  // install that ran under the old default carries a saved false, and changing
  // the default alone would reach fresh installs only.
  it('turns the idle timer on once for an install saved under the old default, keeping its minutes', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { idleTimeoutEnabled: false, idleTimeoutMinutes: 45 } }));

    const config = (await createConfigManager()).load();

    expect(config.agent.idleTimeoutEnabled).toBe(true);
    expect(config.agent.idleTimeoutMinutes).toBe(45);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.idleTimeoutEnabled).toBe(true);
    expect(raw.hasMigratedIdleTimeoutDefault).toBe(true);
  });

  it('lets a user turn the idle timer off afterwards, and it stays off across a restart', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { idleTimeoutEnabled: false } }));
    const configManager = await createConfigManager();
    configManager.load();

    configManager.save({ agent: { idleTimeoutEnabled: false } as never });

    expect((await createConfigManager()).load().agent.idleTimeoutEnabled).toBe(false);
  });

  // kangentic.json Auto-apply changes moved from off to on, for the same reason as the
  // idle timer above: an install saved under the old default carries a literal false.
  it('gives a fresh install Auto-apply changes on', async () => {
    expect((await createConfigManager()).load().skipBoardConfigConfirm).toBe(true);
  });

  // The migration forces the switch on whenever its marker is unset, so a fresh install
  // passes whatever DEFAULT_CONFIG says. Only a migrated file with no saved value reads
  // the default itself.
  it('reads the on default for a migrated install that never saved the switch', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ hasMigratedSkipBoardConfigConfirmDefault: true }));

    expect((await createConfigManager()).load().skipBoardConfigConfirm).toBe(true);
  });

  it('turns Auto-apply changes on once for an install saved under the old default', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ skipBoardConfigConfirm: false }));

    const config = (await createConfigManager()).load();

    expect(config.skipBoardConfigConfirm).toBe(true);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.skipBoardConfigConfirm).toBe(true);
    expect(raw.hasMigratedSkipBoardConfigConfirmDefault).toBe(true);
  });

  it('lets a user turn Auto-apply changes off afterwards, and it stays off across a restart', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ skipBoardConfigConfirm: false }));
    const configManager = await createConfigManager();
    configManager.load();

    configManager.save({ skipBoardConfigConfirm: false });

    expect((await createConfigManager()).load().skipBoardConfigConfirm).toBe(false);
  });

  it('leaves an unreadable file on disk, as the other one-time migrations do', async () => {
    fs.writeFileSync(configPath, '{ not json');

    (await createConfigManager()).load();

    expect(fs.readFileSync(configPath, 'utf-8')).toBe('{ not json');
  });

  it('writes the Auto-apply marker for an install already saved on, so a later off sticks', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ skipBoardConfigConfirm: true }));

    const configManager = await createConfigManager();
    expect(configManager.load().skipBoardConfigConfirm).toBe(true);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.skipBoardConfigConfirm).toBe(true);
    expect(raw.hasMigratedSkipBoardConfigConfirmDefault).toBe(true);
  });

  it('loads a config saved by a version with the low-memory pause setting', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { pauseIdleAgentsOnLowMemory: false, idleTimeoutEnabled: true, idleTimeoutMinutes: 45 },
    }));

    const config = (await createConfigManager()).load();

    expect(config.agent.idleTimeoutEnabled).toBe(true);
    expect(config.agent.idleTimeoutMinutes).toBe(45);
  });
});

describe('Config Manager -- claude.* to agent.* namespace migration', () => {
  it('migrates legacy claude.* to agent.* on load', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      claude: {
        permissionMode: 'default',
        cliPath: '/usr/bin/claude',
        maxConcurrentSessions: 4,
        queueOverflow: 'reject',
        idleTimeoutMinutes: 5,
      },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.permissionMode).toBe('default');
    expect(config.agent.cliPaths).toEqual({ claude: '/usr/bin/claude' });
    expect(config.agent.maxConcurrentSessions).toBe(4);
    // A legacy file's queueOverflow names a removed setting and is not carried.
    expect(config.agent).not.toHaveProperty('queueOverflow');
    expect(config.agent.idleTimeoutMinutes).toBe(5);
    // A saved timeout above 0 was on, so the switch that replaced it is on.
    expect(config.agent.idleTimeoutEnabled).toBe(true);

    // Verify claude key is gone from persisted file
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.claude).toBeUndefined();
    expect(raw.agent).toBeDefined();
    expect(raw.agent.cliPaths).toEqual({ claude: '/usr/bin/claude' });
  });

  it('migrates claude.cliPath null to empty cliPaths', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      claude: { cliPath: null, permissionMode: 'default' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.cliPaths).toEqual({});
  });

  it('applies both namespace and permission mode migrations', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      claude: { permissionMode: 'dangerously-skip', cliPath: '/usr/bin/claude' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    // Namespace migration runs first, then permission mode migration
    expect(config.agent.permissionMode).toBe('bypassPermissions');
    expect(config.agent.cliPaths).toEqual({ claude: '/usr/bin/claude' });
  });

  it('does not re-migrate when agent key already exists', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { permissionMode: 'default', cliPaths: { gemini: '/usr/bin/gemini' }, maxConcurrentSessions: 4, idleTimeoutMinutes: 0 },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent.cliPaths).toEqual({ gemini: '/usr/bin/gemini' });
    expect(config.agent.maxConcurrentSessions).toBe(4);
  });

  it('renames the product pair\'s retired theme ids across all three theme keys and persists it', async () => {
    // kangentic-light / kangentic-dark existed on main for three days before the pair
    // was named clay / rust; a retired id would otherwise paint as the classless dark.
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'kangentic-dark', themeFollowsSystem: true, themeLight: 'kangentic-light', themeDark: 'kangentic-dark',
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.theme).toBe('rust');
    expect(config.themeLight).toBe('clay');
    expect(config.themeDark).toBe('rust');
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect([raw.theme, raw.themeLight, raw.themeDark]).toEqual(['rust', 'clay', 'rust']);
  });

  it('does not rewrite the config file on a second construction once its theme ids are already migrated', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'kangentic-dark', themeLight: 'kangentic-light', themeDark: 'kangentic-dark',
    }));

    const firstManager = await createConfigManager();
    firstManager.load();
    const rawAfterFirstConstruction = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect([rawAfterFirstConstruction.theme, rawAfterFirstConstruction.themeLight, rawAfterFirstConstruction.themeDark])
      .toEqual(['rust', 'clay', 'rust']);

    // Backdate so a spurious rewrite is unmissable: safeWriteJson's write-to-temp-then-rename
    // always stamps a fresh mtime on the destination, so a rewrite at "now" cannot collide
    // with a stamp a minute in the past the way two same-millisecond stat calls could.
    const backdated = new Date(Date.now() - 60_000);
    fs.utimesSync(configPath, backdated, backdated);
    const before = fs.statSync(configPath).mtimeMs;

    // A fresh instance, not the same one that just migrated: this is what a second app
    // launch against the already-migrated file looks like.
    vi.resetModules();
    const { ConfigManager } = await import('../../src/main/config/config-manager');
    const secondManager = new ConfigManager();
    secondManager.load();

    const after = fs.statSync(configPath).mtimeMs;
    expect(after).toBe(before);

    const rawAfterSecondConstruction = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect([rawAfterSecondConstruction.theme, rawAfterSecondConstruction.themeLight, rawAfterSecondConstruction.themeDark])
      .toEqual(['rust', 'clay', 'rust']);
  });

  it('does not rewrite a global config whose theme ids are already current', async () => {
    // hasMigratedWindowLightDismissDefault, hasPurgedSeededDiscoveredModels and
    // hasMigratedNativeTerminalDefaults all default to false, and none of those migrations is
    // gated on `parsed` - each would otherwise fire unconditionally on this file's first load.
    // Set the markers true so only the theme-id migration is under test.
    fs.writeFileSync(configPath, JSON.stringify({
      theme: 'rust', themeLight: 'clay', themeDark: 'rust', themeFollowsSystem: true,
      hasMigratedWindowLightDismissDefault: true, hasPurgedSeededDiscoveredModels: true,
      hasMigratedNativeTerminalDefaults: true, hasMigratedIdleTimeoutDefault: true,
      hasMigratedSkipBoardConfigConfirmDefault: true,
    }));
    // Backdate so a spurious write is unmissable rather than possibly landing in the same
    // millisecond as the fixture write above.
    const backdated = new Date(Date.now() - 60_000);
    fs.utimesSync(configPath, backdated, backdated);
    const before = fs.statSync(configPath).mtimeMs;

    const cm = await createConfigManager();
    cm.load();

    const after = fs.statSync(configPath).mtimeMs;
    expect(after).toBe(before);
  });
});

describe('Config Manager -- terminal.* project-override migration', () => {
  // terminal.{shell,fontFamily,fontSize,scrollbackLines,cursorStyle} moved from
  // project-overridable to global-only (see AppConfig['terminal'] doc comments
  // in shared/types.ts). loadProjectOverrides() must strip any of these a
  // project already has on disk rather than silently keep applying them with
  // no UI left to see or clear them.
  function projectOverridesPath(projectDir: string): string {
    return path.join(projectDir, '.kangentic', 'config.json');
  }

  function writeProjectOverrides(projectDir: string, overrides: Record<string, unknown>): void {
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    fs.writeFileSync(projectOverridesPath(projectDir), JSON.stringify(overrides));
  }

  it('strips the migrated keys but keeps other terminal.* and non-terminal settings', async () => {
    const projectDir = path.join(tmpDir, 'proj-a');
    writeProjectOverrides(projectDir, {
      theme: 'forest',
      terminal: { shell: 'pwsh.exe', fontSize: 16, colors: { background: '#111' } },
      git: { worktreesEnabled: true },
    });

    const cm = await createConfigManager();
    const overrides = cm.loadProjectOverrides(projectDir);

    expect(overrides?.theme).toBe('forest');
    expect(overrides?.git).toEqual({ worktreesEnabled: true });
    expect(overrides?.terminal).toEqual({ colors: { background: '#111' } });

    const raw = JSON.parse(fs.readFileSync(projectOverridesPath(projectDir), 'utf-8'));
    expect(raw.terminal).toEqual({ colors: { background: '#111' } });
  });

  it('deletes the terminal key entirely when nothing survives the strip', async () => {
    const projectDir = path.join(tmpDir, 'proj-b');
    writeProjectOverrides(projectDir, {
      theme: 'ember',
      terminal: { shell: 'bash', fontFamily: 'Consolas', scrollbackLines: 2000, cursorStyle: 'bar' },
    });

    const cm = await createConfigManager();
    const overrides = cm.loadProjectOverrides(projectDir);

    expect(overrides).not.toHaveProperty('terminal');

    const raw = JSON.parse(fs.readFileSync(projectOverridesPath(projectDir), 'utf-8'));
    expect(raw).not.toHaveProperty('terminal');
  });

  it('renames a retired product-pair theme id in a project override and persists it', async () => {
    const projectDir = path.join(tmpDir, 'proj-theme');
    writeProjectOverrides(projectDir, { theme: 'kangentic-light', themeDark: 'kangentic-dark' });

    const cm = await createConfigManager();
    const overrides = cm.loadProjectOverrides(projectDir);

    expect(overrides?.theme).toBe('clay');
    expect(overrides?.themeDark).toBe('rust');
    const raw = JSON.parse(fs.readFileSync(projectOverridesPath(projectDir), 'utf-8'));
    expect([raw.theme, raw.themeDark]).toEqual(['clay', 'rust']);
  });

  it('rewrites a project override once and does not rewrite it again on a second loadProjectOverrides call', async () => {
    const projectDir = path.join(tmpDir, 'proj-theme-idempotent');
    writeProjectOverrides(projectDir, { theme: 'kangentic-light', themeDark: 'kangentic-dark' });

    const cm = await createConfigManager();
    const firstOverrides = cm.loadProjectOverrides(projectDir);
    expect(firstOverrides?.theme).toBe('clay');
    expect(firstOverrides?.themeDark).toBe('rust');

    // Backdate so a spurious second write is unmissable: the two stat calls here bracket only
    // a synchronous readFileSync + JSON.parse, not the async work the sibling "does not rewrite
    // the file when there is nothing to migrate" test gets for free, so same-millisecond mtimes
    // would otherwise pass whether or not the second call actually rewrote the file.
    const backdated = new Date(Date.now() - 60_000);
    fs.utimesSync(projectOverridesPath(projectDir), backdated, backdated);
    const before = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;
    const secondOverrides = cm.loadProjectOverrides(projectDir);
    const after = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;

    expect(after).toBe(before);
    expect(secondOverrides?.theme).toBe('clay');
    expect(secondOverrides?.themeDark).toBe('rust');
  });

  it('does not rewrite a project override whose theme ids are already current', async () => {
    const projectDir = path.join(tmpDir, 'proj-theme-clean');
    writeProjectOverrides(projectDir, { theme: 'rust', themeLight: 'clay', themeDark: 'rust' });
    const backdated = new Date(Date.now() - 60_000);
    fs.utimesSync(projectOverridesPath(projectDir), backdated, backdated);
    const before = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;

    const cm = await createConfigManager();
    cm.loadProjectOverrides(projectDir);

    const after = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;
    expect(after).toBe(before);
  });

  it('does not rewrite the file when there is nothing to migrate', async () => {
    const projectDir = path.join(tmpDir, 'proj-c');
    writeProjectOverrides(projectDir, { theme: 'sky', terminal: { colors: { background: '#222' } } });
    const before = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;

    const cm = await createConfigManager();
    cm.loadProjectOverrides(projectDir);

    const after = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;
    expect(after).toBe(before);
  });

  it('does not re-migrate on a second load (idempotent)', async () => {
    const projectDir = path.join(tmpDir, 'proj-d');
    writeProjectOverrides(projectDir, { terminal: { shell: 'zsh' } });

    const cm = await createConfigManager();
    cm.loadProjectOverrides(projectDir);
    const overrides = cm.loadProjectOverrides(projectDir);

    expect(overrides).not.toHaveProperty('terminal');
  });

  it('strips a legacy terminal.backspaceSendsCtrlH override in isolation, keeping its sibling terminal.* key', async () => {
    // backspaceSendsCtrlH was once project-scoped, then global-only, and the
    // setting was later removed. An old project override can still carry it.
    // Isolate it from its siblings so this test only goes red if
    // backspaceSendsCtrlH specifically falls out of the migration's
    // droppedKeys list, not if some other key does.
    const projectDir = path.join(tmpDir, 'proj-e');
    writeProjectOverrides(projectDir, {
      terminal: { backspaceSendsCtrlH: false, colors: { background: '#333' } },
    });

    const cm = await createConfigManager();
    const overrides = cm.loadProjectOverrides(projectDir);

    expect(overrides?.terminal).toEqual({ colors: { background: '#333' } });

    const raw = JSON.parse(fs.readFileSync(projectOverridesPath(projectDir), 'utf-8'));
    expect(raw.terminal).toEqual({ colors: { background: '#333' } });
  });
});

describe('Config Manager -- agent.cliPaths project reads', () => {
  // agent.cliPaths became project scoped (#286). A project with no paths of its
  // own reads the global ones through the merge, and a read writes nothing into
  // its config file.
  function projectOverridesPath(projectDir: string): string {
    return path.join(projectDir, '.kangentic', 'config.json');
  }

  function writeProjectOverrides(projectDir: string, overrides: Record<string, unknown>): void {
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    fs.writeFileSync(projectOverridesPath(projectDir), JSON.stringify(overrides));
  }

  function writeGlobalCliPaths(cliPaths: Record<string, string | null>): void {
    fs.writeFileSync(configPath, JSON.stringify({ agent: { cliPaths } }));
  }

  it('never writes this instance\'s paths into a project on a read', async () => {
    // A preview's stub CLI reached all 16 real projects this way: a read of a
    // project with no `cliPaths` saved the global ones into it.
    writeGlobalCliPaths({ claude: 'C:\\Users\\dev\\.local\\bin\\claude.exe' });
    const projectDir = path.join(tmpDir, 'proj-no-paths');
    writeProjectOverrides(projectDir, { theme: 'forest', agent: { permissionMode: 'plan' } });
    const before = fs.readFileSync(projectOverridesPath(projectDir), 'utf-8');

    const cm = await createConfigManager();
    cm.loadProjectOverrides(projectDir);
    cm.getEffectiveConfig(projectDir);

    expect(fs.readFileSync(projectOverridesPath(projectDir), 'utf-8')).toBe(before);
  });

  it('resolves the global paths for a project that has none, with nothing written', async () => {
    writeGlobalCliPaths({ claude: 'C:\\Users\\dev\\.local\\bin\\claude.exe' });
    const projectDir = path.join(tmpDir, 'proj-inherits');
    writeProjectOverrides(projectDir, { agent: { permissionMode: 'plan' } });

    const cm = await createConfigManager();

    expect(cm.getEffectiveConfig(projectDir).agent.cliPaths.claude).toBe('C:\\Users\\dev\\.local\\bin\\claude.exe');
  });

  it('keeps a project\'s own paths, which outrank the global ones', async () => {
    writeGlobalCliPaths({ claude: 'C:\\Users\\dev\\.local\\bin\\claude.exe' });
    const projectDir = path.join(tmpDir, 'proj-own');
    writeProjectOverrides(projectDir, { agent: { cliPaths: { claude: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\claude' } } });

    const cm = await createConfigManager();

    expect(cm.getEffectiveConfig(projectDir).agent.cliPaths.claude).toBe('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\claude');
  });

  it('lets a cleared project path auto-detect instead of falling back to the global value', async () => {
    writeGlobalCliPaths({ claude: 'C:\\Users\\dev\\.local\\bin\\claude.exe' });
    const projectDir = path.join(tmpDir, 'proj-cleared');
    writeProjectOverrides(projectDir, { agent: { cliPaths: { claude: null } } });

    const cm = await createConfigManager();
    expect(cm.getEffectiveConfig(projectDir).agent.cliPaths.claude).toBeNull();
  });
});

describe('Config Manager -- commandTerminalPanel replace semantics', () => {
  it('defaults to null, round-trips a panel rect, and a null write resets it', async () => {
    const cm = await createConfigManager();
    expect(cm.load().commandTerminalPanel).toBeNull();

    const geometry = { x: 0.1, y: 0.05, w: 0.8, h: 0.9, maximized: true };
    cm.save({ commandTerminalPanel: geometry });
    expect(cm.load().commandTerminalPanel).toEqual(geometry);

    // The renderer writes the whole rect; a null write must not merge into the old one.
    cm.save({ commandTerminalPanel: null });
    expect(cm.load().commandTerminalPanel).toBeNull();
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.commandTerminalPanel).toBeNull();
  });
});

describe('Config Manager: commandTerminalPanelByShape replace semantics', () => {
  it('defaults to no places, and a write REPLACES the map so a shape the renderer dropped goes', async () => {
    const cm = await createConfigManager();
    expect(cm.load().commandTerminalPanelByShape).toEqual({});

    const one = { x: 0.1, y: 0.05, w: 0.5, h: 0.6, maximized: false };
    const two = { x: 0.05, y: 0.05, w: 0.9, h: 0.6, maximized: true };
    cm.save({ commandTerminalPanelByShape: { one, two } });
    expect(cm.load().commandTerminalPanelByShape).toEqual({ one, two });

    // A merge would keep `two` here.
    cm.save({ commandTerminalPanelByShape: { one } });
    expect(cm.load().commandTerminalPanelByShape).toEqual({ one });
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.commandTerminalPanelByShape).toEqual({ one });
  });
});

describe('Config Manager -- commandTerminalWorkspace replace semantics', () => {
  it('set({ commandTerminalWorkspace: null }) REPLACES the previous blob, not deep-merges it', async () => {
    // A realistic minimal serialized-workspace blob (shape mirrors SerializedWorkspace).
    const initialWorkspace = {
      version: 1,
      windows: [
        {
          taskId: 'slot-1',
          title: 'Command Terminal',
          geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
          restoreGeometry: null,
          state: 'floating',
        },
      ],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'slot-1',
    };

    const cm = await createConfigManager();
    // Write the initial non-null blob.
    cm.save({ commandTerminalWorkspace: initialWorkspace as Parameters<typeof cm.save>[0]['commandTerminalWorkspace'] });
    const afterFirstWrite = cm.load();
    expect(afterFirstWrite.commandTerminalWorkspace).not.toBeNull();
    expect(afterFirstWrite.commandTerminalWorkspace?.windows).toHaveLength(1);

    // Now null it out. With deep-merge semantics (no replace), a null-overlay would be
    // merged INTO the object, leaving the prior blob intact. With replace semantics the
    // field is set to null wholesale.
    cm.save({ commandTerminalWorkspace: null });
    const afterNullWrite = cm.load();
    expect(afterNullWrite.commandTerminalWorkspace).toBeNull();

    // Verify the on-disk file also reflects null, not the previous blob.
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.commandTerminalWorkspace).toBeNull();
  });

  it('writing a new commandTerminalWorkspace blob REPLACES stale sub-fields rather than merging them in', async () => {
    // Write a blob that has an EXTRA sub-key not present in the second write.
    // With deep-merge semantics (no replace), the stale key leaks into the merged
    // result. With replace semantics the whole blob is swapped out and only the new
    // keys survive.
    const firstBlob = {
      version: 1,
      windows: [],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'slot-old',
      // Extra key not in SerializedWorkspace - simulates a field that will be absent
      // from the next write.
      _staleKey: 'should-be-gone',
    };
    const secondBlob = {
      version: 1,
      windows: [],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'slot-new',
      // _staleKey intentionally absent - in merge semantics it would survive from
      // the first blob; in replace semantics it is gone.
    };

    const cm = await createConfigManager();
    // Use a cast to bypass TypeScript's strict-shape check for the test-extra key.
    cm.save({ commandTerminalWorkspace: firstBlob as Parameters<typeof cm.save>[0]['commandTerminalWorkspace'] });
    cm.save({ commandTerminalWorkspace: secondBlob as Parameters<typeof cm.save>[0]['commandTerminalWorkspace'] });

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    // Replace semantics: the stale key from the first blob must not survive.
    expect(raw.commandTerminalWorkspace._staleKey).toBeUndefined();
    // The new focusedTaskId must reflect the second write.
    expect(raw.commandTerminalWorkspace.focusedTaskId).toBe('slot-new');
  });
});

describe('Config Manager -- agent.launchOptions replace semantics', () => {
  // Coverage hole: 'agent.launchOptions' is a CONFIG_DICTIONARY_PATHS entry
  // (config-manager.ts), which makes save() REPLACE the whole two-level
  // agent-name -> option-id -> enabled map wholesale instead of deep-merging
  // it, so deleting a previously-stored agent's entry actually works. No prior
  // test in this file (or deep-merge.test.ts, which only exercises the
  // generic deepMerge mechanism with a hand-supplied dictionaryPaths list
  // decoupled from this constant) drives a save() call through this specific
  // entry, so removing 'agent.launchOptions' from CONFIG_DICTIONARY_PATHS
  // currently goes undetected.
  it('save({ agent: { launchOptions } }) REPLACES the previous two-level map, not deep-merges it', async () => {
    const cm = await createConfigManager();

    // First write: two agents both carry a launchOptions entry, plus a
    // sibling agent.* field (cliPaths) that must survive the second write.
    cm.save({
      agent: {
        cliPaths: { claude: '/usr/bin/claude' },
        launchOptions: {
          claude: { foo: true },
          codex: { disableApps: false },
        },
      } as Parameters<typeof cm.save>[0]['agent'],
    });
    const afterFirstWrite = cm.load();
    expect(afterFirstWrite.agent.launchOptions).toEqual({
      claude: { foo: true },
      codex: { disableApps: false },
    });

    // Second write: only codex.disableApps is mentioned. With deep-merge
    // semantics the prior 'claude' entry would survive; with replace
    // semantics the whole map is swapped out and 'claude' is gone.
    cm.save({
      agent: {
        launchOptions: {
          codex: { disableApps: true },
        },
      } as Parameters<typeof cm.save>[0]['agent'],
    });
    const afterSecondWrite = cm.load();

    // Red: commenting out 'agent.launchOptions' in CONFIG_DICTIONARY_PATHS
    // (config-manager.ts) makes this deep-merge instead, so the 'claude'
    // entry from the first write survives and this fails.
    expect(afterSecondWrite.agent.launchOptions).toEqual({ codex: { disableApps: true } });
    expect('claude' in afterSecondWrite.agent.launchOptions).toBe(false);

    // Sibling agent.* fields (untouched by the second, launchOptions-only
    // save) must survive: cliPaths from the first write, permissionMode from
    // DEFAULT_CONFIG.
    expect(afterSecondWrite.agent.cliPaths).toEqual({ claude: '/usr/bin/claude' });
    expect(afterSecondWrite.agent.permissionMode).toBe('acceptEdits');

    // Verify the on-disk file also reflects replace semantics, not the
    // previous map.
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent.launchOptions).toEqual({ codex: { disableApps: true } });
    expect('claude' in raw.agent.launchOptions).toBe(false);
  });
});

describe('Config Manager -- terminal.scrollbackLines global migration', () => {
  // The scrollbackLines setting was removed; the live xterm scrollback cap
  // is now a fixed internal constant (TERMINAL_SCROLLBACK_LINES in
  // useTerminal.ts). load() must one-time-strip a stale global
  // terminal.scrollbackLines left over from before the removal.

  it('strips scrollbackLines from the loaded config and rewrites the file, keeping sibling terminal.* keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { scrollbackLines: 5000, cursorStyle: 'underline' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.terminal).not.toHaveProperty('scrollbackLines');
    expect(config.terminal.cursorStyle).toBe('underline');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.terminal).not.toHaveProperty('scrollbackLines');
    expect(raw.terminal.cursorStyle).toBe('underline');
  });

  it('does not re-migrate on a second load of the already-clean file', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { scrollbackLines: 3000, cursorStyle: 'block' },
    }));

    const cm = await createConfigManager();
    cm.load();
    const config = cm.load();

    expect(config.terminal).not.toHaveProperty('scrollbackLines');
    expect(config.terminal.cursorStyle).toBe('block');
  });
});

describe('Config Manager - terminal.backspaceSendsCtrlH removal', () => {
  // The setting only re-mapped plain Backspace to the byte Ctrl+Backspace
  // already sends, so it was removed. load() strips the key a file written
  // before the removal still carries.

  it('strips backspaceSendsCtrlH from the loaded config and rewrites the file, keeping sibling terminal.* keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { backspaceSendsCtrlH: true, cursorStyle: 'bar' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.terminal).not.toHaveProperty('backspaceSendsCtrlH');
    expect(config.terminal.cursorStyle).toBe('bar');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.terminal).not.toHaveProperty('backspaceSendsCtrlH');
    expect(raw.terminal.cursorStyle).toBe('bar');
  });

  it('does not rewrite the file on a second load of the already-clean file', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { backspaceSendsCtrlH: false, cursorStyle: 'underline' },
    }));

    const cm = await createConfigManager();
    cm.load();
    // Backdate so a spurious second write is unmissable against a same-millisecond mtime.
    const backdated = new Date(Date.now() - 60_000);
    fs.utimesSync(configPath, backdated, backdated);
    const before = fs.statSync(configPath).mtimeMs;
    const config = cm.load();
    const after = fs.statSync(configPath).mtimeMs;

    expect(after).toBe(before);
    expect(config.terminal).not.toHaveProperty('backspaceSendsCtrlH');
    expect(config.terminal.cursorStyle).toBe('underline');
  });
});

describe('Config Manager - leftover claude.* block beside agent.*', () => {
  // #1409: a file held agent.maxConcurrentSessions 20 and a dead claude.maxConcurrentSessions 8.
  // The claude-to-agent migration runs only when agent.* is missing, so nothing removed the old
  // block, and an agent reading the file reported the cap as 8.

  it('drops the top-level claude block from memory and the file, keeping agent.* and per-agent claude keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      claude: { permissionMode: 'default', maxConcurrentSessions: 8, idleTimeoutMinutes: 30 },
      agent: { maxConcurrentSessions: 20, cliPaths: { claude: '/usr/bin/claude' } },
      discoveredContextWindowsByAgent: { claude: { 'model-a': 200000 } },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config).not.toHaveProperty('claude');
    expect(config.agent.maxConcurrentSessions).toBe(20);

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw).not.toHaveProperty('claude');
    expect(raw.agent.maxConcurrentSessions).toBe(20);
    expect(raw.agent.cliPaths).toEqual({ claude: '/usr/bin/claude' });
    expect(raw.discoveredContextWindowsByAgent).toEqual({ claude: { 'model-a': 200000 } });
  });

  it('still migrates a claude-only file into agent.*', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      claude: { permissionMode: 'default', maxConcurrentSessions: 6 },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config).not.toHaveProperty('claude');
    expect(config.agent.maxConcurrentSessions).toBe(6);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw).not.toHaveProperty('claude');
    expect(raw.agent.maxConcurrentSessions).toBe(6);
  });
});

describe('Config Manager - agent.queueOverflow removal', () => {
  // The Reject choice was never read, so a request at the cap always queued.
  // The setting was removed, and load() strips the key a file written before
  // the removal still carries.

  it('strips queueOverflow from the loaded config and rewrites the file, keeping sibling agent.* keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { maxConcurrentSessions: 20, queueOverflow: 'reject' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.agent).not.toHaveProperty('queueOverflow');
    expect(config.agent.maxConcurrentSessions).toBe(20);

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.agent).not.toHaveProperty('queueOverflow');
    expect(raw.agent.maxConcurrentSessions).toBe(20);
  });

  it('drops queueOverflow and cliPath when migrating a legacy claude.* project override, and rewrites the file without them', async () => {
    const projectDir = path.join(tmpDir, 'proj-legacy-claude');
    const overridesPath = path.join(projectDir, '.kangentic', 'config.json');
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    fs.writeFileSync(overridesPath, JSON.stringify({
      claude: { permissionMode: 'plan', queueOverflow: 'reject', cliPath: '/usr/bin/claude' },
    }));

    const cm = await createConfigManager();
    const overrides = cm.loadProjectOverrides(projectDir);

    // The migration ran (claude became agent, with its sibling key carried)...
    expect(overrides).not.toHaveProperty('claude');
    expect(overrides?.agent?.permissionMode).toBe('plan');
    // ...and the removed setting did not come along with it.
    expect(overrides?.agent).not.toHaveProperty('queueOverflow');
    expect(overrides?.agent).not.toHaveProperty('cliPath');

    const raw = JSON.parse(fs.readFileSync(overridesPath, 'utf-8'));
    expect(raw.claude).toBeUndefined();
    expect(raw.agent.permissionMode).toBe('plan');
    expect(raw.agent).not.toHaveProperty('queueOverflow');
    expect(raw.agent).not.toHaveProperty('cliPath');
  });
});

describe('Config Manager - retired git refresh keys', () => {
  // The refresh intervals became the `prAutoRefresh` / `autoFetch` switches (both
  // default ON). The pure rewrite is tested in legacy-git-keys.test.ts; these pin
  // that load() and loadProjectOverrides() call it, hand it the right "explicit"
  // object, and persist the result. The cases use values that differ from the
  // defaults, so a migration that never ran cannot pass by accident.
  function projectOverridesPath(projectDir: string): string {
    return path.join(projectDir, '.kangentic', 'config.json');
  }

  function writeProjectOverrides(projectDir: string, overrides: Record<string, unknown>): void {
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    fs.writeFileSync(projectOverridesPath(projectDir), JSON.stringify(overrides));
  }

  it('reads a saved "off" PR interval as the switch off, and drops the retired keys from the file', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      git: { prRefreshIntervalMinutes: null, prEvaluateBranchPolicies: true },
    }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.git.prAutoRefresh).toBe(false);
    expect(config.git).not.toHaveProperty('prRefreshIntervalMinutes');
    expect(config.git).not.toHaveProperty('prEvaluateBranchPolicies');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.git.prAutoRefresh).toBe(false);
    expect(raw.git).not.toHaveProperty('prRefreshIntervalMinutes');
    expect(raw.git).not.toHaveProperty('prEvaluateBranchPolicies');
  });

  it('reads a live interval as on and a zero interval as off, and drops both retired keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      git: { autoFetchIntervalMinutes: 10, prRefreshIntervalMinutes: 0 },
    }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.git.autoFetch).toBe(true);
    // Zero minutes was never a live interval, so it reads as off.
    expect(config.git.prAutoRefresh).toBe(false);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.git).not.toHaveProperty('autoFetchIntervalMinutes');
    expect(raw.git).not.toHaveProperty('prRefreshIntervalMinutes');
  });

  it('keeps a switch the file already set over the retired interval beside it', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      git: { autoFetchIntervalMinutes: 5, autoFetch: false },
    }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.git.autoFetch).toBe(false);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.git.autoFetch).toBe(false);
    // The retired key goes even though it lost: the file is rewritten clean.
    expect(raw.git).not.toHaveProperty('autoFetchIntervalMinutes');
  });

  it('rewrites a project override once: the interval becomes a switch and the retired key is gone', async () => {
    const projectDir = path.join(tmpDir, 'proj-git-keys');
    writeProjectOverrides(projectDir, {
      git: { autoFetchIntervalMinutes: null, prRefreshIntervalMinutes: 10, worktreesEnabled: true },
    });

    const configManager = await createConfigManager();
    const overrides = configManager.loadProjectOverrides(projectDir);

    expect(overrides?.git).toEqual({ autoFetch: false, prAutoRefresh: true, worktreesEnabled: true });
    const raw = JSON.parse(fs.readFileSync(projectOverridesPath(projectDir), 'utf-8'));
    expect(raw.git).toEqual({ autoFetch: false, prAutoRefresh: true, worktreesEnabled: true });
    // What the schedulers read: the project's "off" beats the global default (on).
    expect(configManager.getEffectiveConfig(projectDir).git.autoFetch).toBe(false);
  });

  it('does not rewrite a project override that already uses the switches', async () => {
    const projectDir = path.join(tmpDir, 'proj-git-keys-clean');
    writeProjectOverrides(projectDir, { git: { autoFetch: false } });
    const backdated = new Date(Date.now() - 60_000);
    fs.utimesSync(projectOverridesPath(projectDir), backdated, backdated);
    const before = fs.statSync(projectOverridesPath(projectDir)).mtimeMs;

    const configManager = await createConfigManager();
    configManager.loadProjectOverrides(projectDir);

    expect(fs.statSync(projectOverridesPath(projectDir)).mtimeMs).toBe(before);
  });
});

describe('Config Manager - retired memory block', () => {
  // The `memory` block became `knowledgeGraph`, and two keys took their Settings
  // rows' names. The pure move is tested in legacy-memory-keys.test.ts; these pin
  // that load() reads the FILE (not the merged copy, which already carries the
  // new block's defaults) and persists the result. The defaults differ from every
  // value below (`enabled` false, `localModel` 'bge-base', `indexingEnabled` true).

  it('moves a retired memory block onto knowledgeGraph under the renamed keys, and drops the block from the file', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      memory: { semanticEnabled: true, embeddingModel: 'bge-small', indexingEnabled: false },
    }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    expect(config.knowledgeGraph.enabled).toBe(true);
    expect(config.knowledgeGraph.localModel).toBe('bge-small');
    expect(config.knowledgeGraph.indexingEnabled).toBe(false);
    expect(config).not.toHaveProperty('memory');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw).not.toHaveProperty('memory');
    expect(raw.knowledgeGraph.enabled).toBe(true);
    expect(raw.knowledgeGraph.localModel).toBe('bge-small');
    expect(raw.knowledgeGraph.indexingEnabled).toBe(false);
  });

  it('keeps a knowledgeGraph value the file already set over the retired one', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      memory: { semanticEnabled: false, embeddingModel: 'bge-small' },
      knowledgeGraph: { enabled: true },
    }));

    const configManager = await createConfigManager();
    const config = configManager.load();

    // `enabled` was set explicitly, so the retired `semanticEnabled: false`
    // loses. The model had no current key in the file, so the retired one lands.
    expect(config.knowledgeGraph.enabled).toBe(true);
    expect(config.knowledgeGraph.localModel).toBe('bge-small');
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw).not.toHaveProperty('memory');
    expect(raw.knowledgeGraph.enabled).toBe(true);
  });

  it('does not bring the block back on a later load of the rewritten file', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      memory: { semanticEnabled: true, embeddingModel: 'bge-small' },
    }));
    const firstManager = await createConfigManager();
    firstManager.load();

    const secondManager = await createConfigManager();
    const config = secondManager.load();

    expect(config).not.toHaveProperty('memory');
    expect(config.knowledgeGraph.enabled).toBe(true);
    expect(config.knowledgeGraph.localModel).toBe('bge-small');
  });
});

describe('Config Manager -- native terminal defaults', () => {
  // A fresh install gets its platform's own terminal font, size and cursor; an install
  // that ran under the old shared default has those written to disk (save() writes the
  // whole blob), so a one-time migration moves it, and only while it never chose its own.
  async function nativeForThisPlatform() {
    const { nativeTerminalDefaults } = await import('../../src/shared/terminal/terminal-native-defaults');
    return nativeTerminalDefaults(process.platform);
  }

  it('gives a fresh install the native defaults and records the marker on disk', async () => {
    const native = await nativeForThisPlatform();
    const config = (await createConfigManager()).load();

    expect(config.terminal).toMatchObject({ fontFamily: native.fontFamily, fontSize: native.fontSize, cursorStyle: native.cursorStyle });
    expect(config.hasMigratedNativeTerminalDefaults).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8')).hasMigratedNativeTerminalDefaults).toBe(true);
  });

  it('moves an install still on the old default font, size and cursor', async () => {
    const native = await nativeForThisPlatform();
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 14, cursorStyle: 'block' },
    }));

    const config = (await createConfigManager()).load();

    expect(config.terminal).toMatchObject({ fontFamily: native.fontFamily, fontSize: native.fontSize, cursorStyle: native.cursorStyle });
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.terminal.fontFamily).toBe(native.fontFamily);
    expect(raw.hasMigratedNativeTerminalDefaults).toBe(true);
  });

  it('moves Windows to Windows Terminal\'s font and bar cursor, keeping 14px', async () => {
    // Pinned to one platform so the case is not vacuous on a runner whose native
    // default equals the old one (macOS keeps it for now).
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      fs.writeFileSync(configPath, JSON.stringify({
        terminal: { fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 14, cursorStyle: 'block' },
      }));
      const config = (await createConfigManager()).load();
      expect(config.terminal).toMatchObject({ fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace', fontSize: 14, cursorStyle: 'bar' });
    } finally {
      if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    }
  });

  it('keeps a font the user chose', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ terminal: { fontFamily: 'Fira Code', fontSize: 14, cursorStyle: 'block' } }));

    const config = (await createConfigManager()).load();

    expect(config.terminal).toMatchObject({ fontFamily: 'Fira Code', fontSize: 14, cursorStyle: 'block' });
    expect(config.hasMigratedNativeTerminalDefaults).toBe(true);
  });

  it('keeps a size the user chose', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ terminal: { fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 18 } }));

    const config = (await createConfigManager()).load();

    expect(config.terminal).toMatchObject({ fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 18 });
  });

  it('moves the font but keeps a cursor the user changed', async () => {
    const native = await nativeForThisPlatform();
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 14, cursorStyle: 'underline' },
    }));

    const config = (await createConfigManager()).load();

    expect(config.terminal).toMatchObject({ fontFamily: native.fontFamily, fontSize: native.fontSize, cursorStyle: 'underline' });
  });

  it('leaves the old default alone once the marker is set', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      terminal: { fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 14, cursorStyle: 'block' },
      hasMigratedNativeTerminalDefaults: true, hasMigratedIdleTimeoutDefault: true,
    }));

    const config = (await createConfigManager()).load();

    expect(config.terminal).toMatchObject({ fontFamily: 'Menlo, Consolas, "Courier New", monospace', fontSize: 14, cursorStyle: 'block' });
    expect(config.hasMigratedNativeTerminalDefaults).toBe(true);
  });
});

describe('Config Manager - native terminal defaults when the config file is unreadable', () => {
  // `platformDefaults()` is what a load that could not read the file falls back to. The file is
  // left alone (a user can still repair it by hand) and the session runs on the platform's native
  // terminal, not the shared default every platform used to get.

  /** Runs `run` as `platform`. The platform config dirs are pointed at the throwaway dir too:
   *  PATHS resolves its model cache from the platform's own config dir at import, and a pinned
   *  platform would otherwise make the load create `~/.config/kangentic/models` (or its
   *  Windows twin) under the real home directory. */
  async function asPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    vi.stubEnv('APPDATA', tmpDir);
    vi.stubEnv('XDG_CONFIG_HOME', tmpDir);
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      return await run();
    } finally {
      if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
      vi.unstubAllEnvs();
    }
  }

  const UNREADABLE_CONFIGS: Array<{ label: string; contents: string }> = [
    { label: 'unparseable JSON', contents: '{ "terminal": { "fontSize": 18 }, }' },
    // Valid JSON that is not a config object takes the other unreadable branch of load().
    { label: 'JSON that is not an object', contents: '[]' },
  ];

  // Only Windows and Linux: macOS keeps the shared default, so its native defaults equal the
  // old ones and nothing below could tell a native font from a missing one.
  const PLATFORM_AND_CONFIG = (['win32', 'linux'] as const).flatMap((platform) =>
    UNREADABLE_CONFIGS.map(({ label, contents }) => ({ platform, label, contents })));

  it.each(PLATFORM_AND_CONFIG)(
    'loads $platform native terminal defaults for $label and leaves the file untouched',
    async ({ platform, contents }) => {
      const native = nativeTerminalDefaults(platform);
      // The case is only meaningful where the native defaults differ from the shared ones.
      expect(native.fontFamily).not.toBe(PREVIOUS_TERMINAL_DEFAULTS.fontFamily);
      fs.writeFileSync(configPath, contents);

      const config = await asPlatform(platform, async () => (await createConfigManager()).load());

      expect(config.terminal).toMatchObject({
        fontFamily: native.fontFamily,
        fontSize: native.fontSize,
        cursorStyle: native.cursorStyle,
      });
      // A write here would replace a file the user could still repair with bare defaults.
      expect(fs.readFileSync(configPath, 'utf-8')).toBe(contents);
    },
  );

});

describe('Config Manager - platformDefaults() returns a fresh terminal object', () => {
  // The shallow `{ ...DEFAULT_CONFIG }` the load paths used shared DEFAULT_CONFIG's nested
  // `terminal` with every ConfigManager, so a later write to `config.terminal` changed the
  // constant for the whole process.
  //
  // It only shows on a load that neither replaces `terminal` nor saves: the native-defaults
  // migration swaps the object out, and any save() deep-merges a new one. So the file here
  // carries every one-time marker, no `terminal` key, and nothing legacy to migrate.
  it('keeps a change to the loaded terminal config out of DEFAULT_CONFIG', async () => {
    const settledConfig = JSON.stringify({
      hasMigratedNativeTerminalDefaults: true, hasMigratedIdleTimeoutDefault: true,
      hasMigratedWindowLightDismissDefault: true,
      hasPurgedSeededDiscoveredModels: true,
      hasMigratedSkipBoardConfigConfirmDefault: true,
    });
    fs.writeFileSync(configPath, settledConfig);

    const config = (await createConfigManager()).load();
    // The same module instance the manager read: vi.resetModules() in beforeEach makes a
    // top-level import a different copy.
    const { DEFAULT_CONFIG } = await import('../../src/shared/types');
    const defaultFontFamily = DEFAULT_CONFIG.terminal.fontFamily;
    const defaultFontSize = DEFAULT_CONFIG.terminal.fontSize;
    // Precondition: nothing saved, so `config.terminal` is still the object the load built.
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(settledConfig);

    expect(config.terminal).not.toBe(DEFAULT_CONFIG.terminal);
    config.terminal.fontFamily = 'Changed Font';
    config.terminal.fontSize = 99;

    expect(DEFAULT_CONFIG.terminal.fontFamily).toBe(defaultFontFamily);
    expect(DEFAULT_CONFIG.terminal.fontSize).toBe(defaultFontSize);
  });
});

describe('Config Manager -- windowLightDismiss `single` to `focused` default migration', () => {
  // The default flipped from 'single' to 'focused' when click-outside close became a
  // denylist. save() writes the whole merged blob and load() lets a persisted value
  // beat the default, so the new default reaches fresh installs only - every existing
  // install has a literal "windowLightDismiss": "single" on disk and would keep it.
  // That is not cosmetic: 'single' resolves to no target once a second window is open,
  // so click-outside close silently does nothing there.

  it("rewrites a persisted 'single' to 'focused' and records the marker on disk", async () => {
    fs.writeFileSync(configPath, JSON.stringify({ windowLightDismiss: 'single' }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.windowLightDismiss).toBe('focused');
    expect(config.hasMigratedWindowLightDismissDefault).toBe(true);

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.windowLightDismiss).toBe('focused');
    expect(raw.hasMigratedWindowLightDismissDefault).toBe(true);
  });

  it("leaves a deliberate 'single' alone once the marker is set", async () => {
    // The whole point of the marker: a stored 'single' from before the flip and one the
    // user picked afterwards serialize identically, so only the marker separates them.
    fs.writeFileSync(configPath, JSON.stringify({
      windowLightDismiss: 'single',
      hasMigratedWindowLightDismissDefault: true,
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.windowLightDismiss).toBe('single');
    // Reading the marker back is what makes this test falsifiable. Without it the
    // assertion above passes trivially on a build that has no migration at all.
    expect(config.hasMigratedWindowLightDismissDefault).toBe(true);

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.windowLightDismiss).toBe('single');
  });

  it("does not re-migrate a 'single' re-picked after the first load", async () => {
    // End to end through the same manager: migrate, then write 'single' back the way
    // the settings dropdown does, then load again. Red if the marker were keyed off the
    // parsed file rather than persisted, or if save() dropped it.
    fs.writeFileSync(configPath, JSON.stringify({ windowLightDismiss: 'single' }));

    const cm = await createConfigManager();
    expect(cm.load().windowLightDismiss).toBe('focused');
    cm.save({ windowLightDismiss: 'single' });

    vi.resetModules();
    const cmAfterRestart = await createConfigManager();

    expect(cmAfterRestart.load().windowLightDismiss).toBe('single');
  });

  // it.each rather than a loop inside one it(), so a failure names the policy that
  // failed instead of only a line number. 'focused' is in the list because a value
  // that merely matches the new default still has to survive as an explicit choice.
  it.each(['off', 'all', 'focused'] as const)("does not touch a persisted '%s'", async (policy) => {
    fs.writeFileSync(configPath, JSON.stringify({ windowLightDismiss: policy }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.windowLightDismiss).toBe(policy);
    expect(config.hasMigratedWindowLightDismissDefault).toBe(true);
  });

  it("sets the marker on a fresh install without changing windowLightDismiss", async () => {
    // Not a no-op: the marker flips and is WRITTEN, creating config.json during load()
    // where no migration used to write one. That eager write is the deliberate design
    // (it stops the block re-evaluating on every launch), so pin it - re-gating the
    // migration on `parsed` would leave the in-memory assertions green and this red.
    expect(fs.existsSync(configPath)).toBe(false);

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.windowLightDismiss).toBe('focused');
    expect(config.hasMigratedWindowLightDismissDefault).toBe(true);

    expect(fs.existsSync(configPath)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.hasMigratedWindowLightDismissDefault).toBe(true);
  });

  it('leaves an unparseable config file on disk instead of overwriting it with defaults', async () => {
    // The migration is the only one in load() not gated on `parsed`, so it is the only
    // one that reaches the catch branch - where save() would rewrite the whole blob and
    // destroy a file the user could still hand-repair. The session runs on defaults
    // either way; what must not happen is the file being replaced.
    const corruptContents = '{ "windowLightDismiss": "single", }';
    fs.writeFileSync(configPath, corruptContents);

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.hasMigratedWindowLightDismissDefault).toBe(true);
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(corruptContents);
  });

  it('still migrates on the next launch after an unparseable file is repaired', async () => {
    // The deferred write must not cost the migration: skipping save() leaves the marker
    // false on disk, so the rewrite is simply owed to the following launch.
    fs.writeFileSync(configPath, '{ "windowLightDismiss": "single", }');
    (await createConfigManager()).load();

    vi.resetModules();
    fs.writeFileSync(configPath, JSON.stringify({ windowLightDismiss: 'single' }));
    const cmAfterRepair = await createConfigManager();

    expect(cmAfterRepair.load().windowLightDismiss).toBe('focused');
  });
});

describe('Config Manager -- discoveredModelsByAgent one-time purge', () => {
  // `loadAgentList` used to seed this cache from each adapter's `capabilities.models`
  // with a union that only ever grew, so any model an adapter ever reported became
  // permanent - including Cursor's hardcoded fallback list. Deleting that constant does
  // not reach a config already on disk, so the map is cleared once. A seeded entry is
  // byte-identical to a learned one, so there is nothing to filter on and all of it goes.

  it('clears a persisted map and records the marker on disk', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      discoveredModelsByAgent: {
        cursor: ['Claude 3.5 Sonnet', 'GPT-4 Turbo', 'GPT-4o'],
        claude: ['claude-opus-4-8'],
      },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.discoveredModelsByAgent).toEqual({});
    expect(config.hasPurgedSeededDiscoveredModels).toBe(true);

    // Must reach DISK, not just the in-memory copy: the renderer's writers spread the
    // current value, so a stale map left on disk comes back on the next launch.
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.discoveredModelsByAgent).toEqual({});
    expect(raw.hasPurgedSeededDiscoveredModels).toBe(true);
  });

  it('leaves models learned after the purge alone', async () => {
    // The marker is the whole point: models the user actually runs are re-learned and
    // must then persist. Without it, every launch would wipe the cache.
    fs.writeFileSync(configPath, JSON.stringify({
      discoveredModelsByAgent: { cursor: ['claude-sonnet-5-high'] },
      hasPurgedSeededDiscoveredModels: true,
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.discoveredModelsByAgent).toEqual({ cursor: ['claude-sonnet-5-high'] });
    // Reading the marker back keeps this falsifiable: without it the assertion above
    // passes trivially on a build that has no purge at all.
    expect(config.hasPurgedSeededDiscoveredModels).toBe(true);
  });

  it('does not re-purge a model learned after the first load', async () => {
    // End to end through one manager: purge, then write a learned model back the way
    // `rememberDiscoveredModel` does, then load again.
    fs.writeFileSync(configPath, JSON.stringify({
      discoveredModelsByAgent: { cursor: ['GPT-4 Turbo'] },
    }));

    const cm = await createConfigManager();
    expect(cm.load().discoveredModelsByAgent).toEqual({});

    cm.save({ discoveredModelsByAgent: { cursor: ['composer-2.5'] } });

    vi.resetModules();
    const cmNextLaunch = await createConfigManager();
    expect(cmNextLaunch.load().discoveredModelsByAgent).toEqual({ cursor: ['composer-2.5'] });
  });

  it('leaves an unparseable config file on disk instead of overwriting it with defaults', async () => {
    // Same deferral as the windowLightDismiss migration, for the same reason: this one
    // is not `parsed`-gated either, so it is the other block that can reach the catch
    // branch, where save() would replace a hand-repairable file with bare defaults.
    const corruptContents = '{ "discoveredModelsByAgent": {}, }';
    fs.writeFileSync(configPath, corruptContents);

    const cm = await createConfigManager();
    expect(cm.load().hasPurgedSeededDiscoveredModels).toBe(true);
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(corruptContents);
  });
});

describe('Config Manager -- load() parse-validity guard', () => {
  // JSON.parse can succeed on content that is valid JSON but not a usable config
  // object: `null`, an array, or a bare primitive (number/string/boolean). None of
  // those throw during JSON.parse, so without a validity check they fall through as
  // if the file had been read successfully.
  //
  // This guard is co-located with (but not owned by) the windowLightDismiss migration
  // above: that migration is what turns the gap destructive, by being the first block
  // in load() not gated on `parsed` - deepMergeConfig(DEFAULT_CONFIG, []) silently
  // returns a bare-defaults copy with no error, so the windowLightDismiss migration's
  // unconditional save() persists that over the file's actual (non-object) contents.
  // A bare number/string/boolean is worse and pre-dates this migration entirely:
  // `parsed && 'claude' in parsed` (the claude.* -> agent.* migration, unchanged by
  // this diff) throws a TypeError on a primitive, since `in` requires an object
  // operand, crashing load() outright on main today.
  //
  // Keep this describe block even if the windowLightDismiss migration above is later
  // retired (see its "Retirable" doc comment in shared/types.ts) - the parse-validity
  // guard remains needed for the pre-existing claude.* migration's `in` check.
  it.each(['[]', '123', '"just a string"', 'true'])(
    'leaves valid-but-non-object config JSON %s on disk instead of overwriting it with defaults',
    async (nonObjectJson) => {
      fs.writeFileSync(configPath, nonObjectJson);

      const cm = await createConfigManager();
      cm.load();

      expect(fs.readFileSync(configPath, 'utf-8')).toBe(nonObjectJson);
    },
  );

  it.each(['123', '"just a string"', 'true'])(
    'does not throw when config JSON is a bare primitive: %s',
    async (primitiveJson) => {
      // Pre-existing hazard, not introduced by this diff: on main, `parsed && 'claude'
      // in parsed` throws a TypeError for a primitive `parsed`, so load() crashes
      // outright rather than falling back to defaults. `[]` is excluded here because
      // `'claude' in []` does not throw (arrays are objects) - it silently returns
      // false, which is the "no crash, but destructive on disk" case pinned above.
      fs.writeFileSync(configPath, primitiveJson);

      const cm = await createConfigManager();

      expect(() => cm.load()).not.toThrow();
    },
  );
});

describe('Config Manager -- unwritable data directory (DESKTOP-14/DESKTOP-13)', () => {
  // A FILE sitting where a directory needs to be created makes mkdirSync fail
  // with ENOTDIR/ENOENT reliably on every OS - the same "data directory
  // unwritable" failure class as the Sentry install (a relocated userData on a
  // removable volume), without depending on chmod/permission semantics that
  // differ between POSIX and Windows.

  it('save() does not throw, returns false, and keeps serving the in-memory value; a later successful write persists both changes', async () => {
    const blockerPath = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blockerPath, '');
    process.env.KANGENTIC_DATA_DIR = path.join(blockerPath, 'config-dir');
    vi.resetModules();
    const cm = await createConfigManager();

    let persisted = true;
    expect(() => { persisted = cm.save({ theme: 'dark' }); }).not.toThrow();
    expect(persisted).toBe(false);
    // The failed write must not roll back the value that was already
    // accepted into memory - this is what lets the session keep working.
    expect(cm.load().theme).toBe('dark');

    // Remove the blocking file so the same directory can now be created, and
    // confirm the next successful write carries BOTH the earlier-failed
    // value and the new one - nothing set during the outage is lost.
    fs.rmSync(blockerPath, { force: true });
    expect(cm.save({ sidebarVisible: false })).toBe(true);

    const onDisk = JSON.parse(
      fs.readFileSync(path.join(blockerPath, 'config-dir', 'config.json'), 'utf-8'),
    );
    expect(onDisk.theme).toBe('dark');
    expect(onDisk.sidebarVisible).toBe(false);
  });

  it('saveProjectOverrides() does not throw and returns false when the project directory cannot be created', async () => {
    const cm = await createConfigManager();
    const blockerPath = path.join(tmpDir, 'project-blocker');
    fs.writeFileSync(blockerPath, '');

    // saveProjectOverrides writes to <projectPath>/.kangentic/config.json, so
    // passing a FILE as the project path makes that subdirectory uncreatable.
    let persisted = true;
    expect(() => { persisted = cm.saveProjectOverrides(blockerPath, { theme: 'dark' }); }).not.toThrow();
    expect(persisted).toBe(false);
  });

  it('load() on an unwritable data directory does not throw and falls back to defaults', async () => {
    const blockerPath = path.join(tmpDir, 'blocker2');
    fs.writeFileSync(blockerPath, '');
    process.env.KANGENTIC_DATA_DIR = path.join(blockerPath, 'config-dir');
    vi.resetModules();
    const { ConfigManager } = await import('../../src/main/config/config-manager');
    const { DEFAULT_CONFIG } = await import('../../src/shared/types');
    const cm = new ConfigManager();

    expect(() => cm.load()).not.toThrow();
    expect(cm.load().theme).toBe(DEFAULT_CONFIG.theme);
  });
});

describe('Config Manager -- terminal.colors replace semantics', () => {
  it('removing a slot key from a later save() actually clears it, not deep-merges it back', async () => {
    const cm = await createConfigManager();

    cm.save({ terminal: { colors: { background: '#fff', foreground: '#000' } } });
    const afterFirstWrite = cm.load();
    expect(afterFirstWrite.terminal.colors).toEqual({ background: '#fff', foreground: '#000' });

    // Save again WITHOUT foreground. With dictionaryPaths replace semantics the
    // whole terminal.colors map is swapped out, so foreground is gone. With
    // deep-merge semantics (replaceFlatMaps: false, no dictionaryPaths entry)
    // the previous foreground would survive the merge instead.
    cm.save({ terminal: { colors: { background: '#fff' } } });
    const afterSecondWrite = cm.load();
    expect(afterSecondWrite.terminal.colors.foreground).toBeUndefined();
    expect(afterSecondWrite.terminal.colors.background).toBe('#fff');

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.terminal.colors).not.toHaveProperty('foreground');
  });

  it('saving an empty colors map clears every previously-set slot', async () => {
    const cm = await createConfigManager();

    cm.save({ terminal: { colors: { background: '#fff', foreground: '#000', cursor: '#abc' } } });
    cm.save({ terminal: { colors: {} } });

    const config = cm.load();
    expect(config.terminal.colors).toEqual({});

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.terminal.colors).toEqual({});
  });
});

describe('Config Manager -- collapsedColumnsByProject replace semantics', () => {
  // 'collapsedColumnsByProject' is a CONFIG_DICTIONARY_PATHS entry: the renderer
  // sends the whole map, so a project omitted from a save is gone. Under plain
  // deep-merge an expanded column would come back collapsed on the next load.
  it('a save that omits a project replaces the stored map instead of merging into it', async () => {
    const cm = await createConfigManager();

    cm.save({ collapsedColumnsByProject: { 'project-a': ['lane-1', 'lane-2'], 'project-b': ['lane-9'] } });
    expect(cm.load().collapsedColumnsByProject).toEqual({ 'project-a': ['lane-1', 'lane-2'], 'project-b': ['lane-9'] });

    cm.save({ collapsedColumnsByProject: { 'project-b': ['lane-9'] } });

    expect(cm.load().collapsedColumnsByProject).toEqual({ 'project-b': ['lane-9'] });
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.collapsedColumnsByProject).not.toHaveProperty('project-a');
  });

  it('a save with a shorter list for a project drops the expanded column', async () => {
    const cm = await createConfigManager();

    cm.save({ collapsedColumnsByProject: { 'project-a': ['lane-1', 'lane-2'] } });
    cm.save({ collapsedColumnsByProject: { 'project-a': ['lane-2'] } });

    expect(cm.load().collapsedColumnsByProject).toEqual({ 'project-a': ['lane-2'] });
  });
});

describe('Config Manager -- onboardingBaseline replace semantics', () => {
  // The dev-only "Restart checklist" trigger (src/devtools/renderer/DevToolsSections.tsx ->
  // config-store's resetOnboarding) re-runs onboarding by DROPPING one project's baseline, so
  // the checklist re-baselines against current settings and steps 1 and 2 read un-ticked again.
  // That deletion only takes effect because 'onboardingBaseline' is a CONFIG_DICTIONARY_PATHS
  // entry; under plain deep-merge the dropped key survives and the flow can only ever be
  // walked once. The UI tier CANNOT cover this: tests/ui/mock-electron-api.js documents that
  // its deepMerge "always recurses key-by-key and never replaces flat maps", so a map deletion
  // is invisible there and this is the guard it points to instead.
  const baselineFor = (agent: string) => ({
    defaultAgent: agent,
    defaultModel: null,
    defaultEffort: null,
    permissionMode: 'acceptEdits' as const,
    swimlaneSignature: 'seed',
  });

  it('dropping one project key clears that baseline and leaves the other projects intact', async () => {
    const cm = await createConfigManager();

    cm.save({ onboardingBaseline: { 'project-a': baselineFor('claude'), 'project-b': baselineFor('codex') } });
    expect(Object.keys(cm.load().onboardingBaseline ?? {})).toEqual(['project-a', 'project-b']);

    // What resetOnboarding sends: every OTHER project's entry, with this one removed.
    cm.save({ onboardingBaseline: { 'project-b': baselineFor('codex') } });

    const afterReset = cm.load();
    expect(afterReset.onboardingBaseline?.['project-a']).toBeUndefined();
    expect(afterReset.onboardingBaseline?.['project-b']).toEqual(baselineFor('codex'));

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.onboardingBaseline).not.toHaveProperty('project-a');
  });

  it('clearing the only project leaves an empty map, not the stale baseline', async () => {
    const cm = await createConfigManager();

    cm.save({ onboardingBaseline: { 'project-a': baselineFor('claude') } });
    cm.save({ onboardingBaseline: {} });

    expect(cm.load().onboardingBaseline).toEqual({});
  });
});

describe('Config Manager -- monitorWorkspace replace semantics', () => {
  // 'monitorWorkspace' is a CONFIG_DICTIONARY_PATHS entry (config-manager.ts) for the
  // same reason as its sibling 'commandTerminalWorkspace' above: the renderer always
  // writes the FULL SerializedWorkspace blob (config-store.ts's saveMonitorWorkspace /
  // flushMonitorWorkspace), so save() must REPLACE the stored blob wholesale rather
  // than deep-merge it - otherwise a detail window closed in one save could reappear
  // after a later, unrelated save merges the stale entry back in.

  it('set({ monitorWorkspace: null }) REPLACES the previous blob, not deep-merges it', async () => {
    // Mirrors the commandTerminalWorkspace null-write test above for structural
    // consistency, and null-write IS a real code path (all windows closed). But
    // unlike the tileTree-collapse test below, this assertion does NOT by itself pin
    // 'monitorWorkspace' in CONFIG_DICTIONARY_PATHS: deepMerge's null branch
    // (`value !== null` failing) assigns `null` directly regardless of
    // dictionaryPaths membership, so this passes even with the entry removed. The
    // regression guard for the array-shrink hole is the next test.
    const initialWorkspace: SerializedWorkspace = {
      version: 1,
      windows: [
        {
          taskId: 'proj-a:task-1',
          kind: 'task-detail',
          title: 'Fix the thing',
          geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
          restoreGeometry: null,
          state: 'floating',
        },
      ],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'proj-a:task-1',
    };

    const cm = await createConfigManager();
    cm.save({ monitorWorkspace: initialWorkspace });
    const afterFirstWrite = cm.load();
    expect(afterFirstWrite.monitorWorkspace).not.toBeNull();
    expect(afterFirstWrite.monitorWorkspace?.windows).toHaveLength(1);

    cm.save({ monitorWorkspace: null });
    const afterNullWrite = cm.load();
    expect(afterNullWrite.monitorWorkspace).toBeNull();

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.monitorWorkspace).toBeNull();
  });

  it('closing a tiled monitor window collapses windows AND tileTree on save, not merges the stale split back in', async () => {
    // This is the assertion that actually pins 'monitorWorkspace' in
    // CONFIG_DICTIONARY_PATHS. A plain windows-array shrink alone does NOT: deepMerge
    // always assigns an array value wholesale (its recursion guard requires
    // `!Array.isArray(value)`), so `windows: []` replaces correctly whether or not
    // 'monitorWorkspace' is a dictionary path - confirmed empirically against the
    // real deepMerge, both with and without the entry present. tileTree IS the
    // discriminator: it is a plain object (SerializedTileNode), so it's reached by
    // the recursive merge path. Collapsing a two-pane 'split' down to a single
    // 'leaf' would, under merge semantics, leak the old split's
    // direction/children/sizes onto the new leaf - the persisted layout would still
    // describe the closed window's tiling, which is exactly the "closed details keep
    // reappearing" failure the CONFIG_DICTIONARY_PATHS comment describes.
    const twoWindowSplit: SerializedWorkspace = {
      version: 1,
      windows: [
        {
          taskId: 'proj-a:task-1',
          kind: 'task-detail',
          title: 'Fix the thing',
          geometry: { x: 0, y: 0, w: 0.5, h: 1 },
          restoreGeometry: null,
          state: 'tiled',
        },
        {
          taskId: 'proj-a:task-2',
          kind: 'task-detail',
          title: 'Also fix this',
          geometry: { x: 0.5, y: 0, w: 0.5, h: 1 },
          restoreGeometry: null,
          state: 'tiled',
        },
      ],
      tileTree: {
        kind: 'split',
        direction: 'horizontal',
        children: [
          { kind: 'leaf', taskId: 'proj-a:task-1' },
          { kind: 'leaf', taskId: 'proj-a:task-2' },
        ],
        sizes: [0.5, 0.5],
      },
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'proj-a:task-2',
    };
    const oneWindowLeaf: SerializedWorkspace = {
      version: 1,
      windows: [
        {
          taskId: 'proj-a:task-1',
          kind: 'task-detail',
          title: 'Fix the thing',
          geometry: { x: 0, y: 0, w: 1, h: 1 },
          restoreGeometry: null,
          state: 'tiled',
        },
      ],
      tileTree: { kind: 'leaf', taskId: 'proj-a:task-1' },
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'proj-a:task-1',
    };

    const cm = await createConfigManager();
    cm.save({ monitorWorkspace: twoWindowSplit });
    const afterFirstWrite = cm.load();
    expect(afterFirstWrite.monitorWorkspace?.windows).toHaveLength(2);

    cm.save({ monitorWorkspace: oneWindowLeaf });
    const afterSecondWrite = cm.load();

    // Red: removing 'monitorWorkspace' from CONFIG_DICTIONARY_PATHS makes this
    // deep-merge instead. windows still shrinks to 1 (arrays always replace), but
    // tileTree would merge the leaf's own two keys into the OLD split object,
    // leaving 'direction' / 'children' / 'sizes' behind from the closed window's split.
    expect(afterSecondWrite.monitorWorkspace?.windows).toHaveLength(1);
    expect(afterSecondWrite.monitorWorkspace?.tileTree).toEqual({ kind: 'leaf', taskId: 'proj-a:task-1' });

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.monitorWorkspace.windows).toHaveLength(1);
    expect(raw.monitorWorkspace.tileTree).toEqual({ kind: 'leaf', taskId: 'proj-a:task-1' });
  });

  it('writing a new monitorWorkspace blob REPLACES stale sub-fields rather than merging them in', async () => {
    // Mirrors the commandTerminalWorkspace stale-sub-field test above: an extra key
    // present in an earlier blob but absent from a later one must not survive.
    const firstBlob = {
      version: 1,
      windows: [],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'proj-a:task-old',
      // Extra key not in SerializedWorkspace - simulates a field that will be absent
      // from the next write.
      _staleKey: 'should-be-gone',
    };
    const secondBlob = {
      version: 1,
      windows: [],
      tileTree: null,
      tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
      focusedTaskId: 'proj-a:task-new',
      // _staleKey intentionally absent - in merge semantics it would survive from
      // the first blob; in replace semantics it is gone.
    };

    const cm = await createConfigManager();
    // Use a cast to bypass TypeScript's strict-shape check for the test-extra key.
    cm.save({ monitorWorkspace: firstBlob as Parameters<typeof cm.save>[0]['monitorWorkspace'] });
    cm.save({ monitorWorkspace: secondBlob as Parameters<typeof cm.save>[0]['monitorWorkspace'] });

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    // Replace semantics: the stale key from the first blob must not survive.
    expect(raw.monitorWorkspace._staleKey).toBeUndefined();
    // The new focusedTaskId must reflect the second write.
    expect(raw.monitorWorkspace.focusedTaskId).toBe('proj-a:task-new');
  });
});

describe('Config Manager -- divergent-cache clobber across instances (characterization)', () => {
  // Characterizes a footgun that shipped live: src/main/index.ts keeps a
  // module-scope `windowConfigManager` whose cache is populated at startup (by
  // resolveWindowBounds), separate from the ipc-context ConfigManager that
  // config:set writes through. ConfigManager.save() always deep-merges into its
  // OWN cached config and rewrites the WHOLE file, so a save() through the
  // stale-cached instance silently reverts every field written through the
  // other instance since that cache was populated.
  //
  // This bit the debounced window-bounds writer specifically: it used to always
  // save() through windowConfigManager, so any renderer-driven config write
  // made after launch (an update to lastWhatsNewShownVersion, in the observed
  // incident) was reverted back to its pre-launch value on the next window
  // move or resize. The fix (src/main/index.ts) makes that call site prefer
  // `getOptionalIpcContext()?.configManager ?? windowConfigManager` - the SAME
  // pattern the pop-out bounds writer already used - so it merges into the
  // fresher, IPC-authoritative cache instead.
  //
  // The fresh-install seed a few lines above that same call site
  // (`windowConfigManager.save({ lastWhatsNewShownVersion: app.getVersion() })`
  // in app.whenReady()) is NOT a case of this hazard: it runs before
  // createWindow(), before any IPC context exists and before anything else has
  // written config, so there is no fresher cache yet to clobber.
  //
  // This test does NOT exercise src/main/index.ts (a startup file the unit
  // tier cannot import) and does NOT guard the call-site fix itself - reverting
  // that fix leaves this test green, since it only characterizes
  // ConfigManager's own save()/load() contract. Its value is narrower: it names
  // the hazard for whoever next adds a THIRD long-lived ConfigManager instance,
  // or "simplifies" an existing one back to a single shared save() call.
  it("a stale-cached instance's save() reverts a field written by a fresher instance in the meantime", async () => {
    const staleCached = await createConfigManager();
    // Populate this instance's cache now, before the other instance writes
    // anything - mirrors windowConfigManager reading config at startup.
    staleCached.load();

    const { ConfigManager } = await import('../../src/main/config/config-manager');
    const fresher = new ConfigManager();
    fresher.save({ lastWhatsNewShownVersion: '0.32.0' });

    // The fresher instance's write landed on disk.
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    expect(raw.lastWhatsNewShownVersion).toBe('0.32.0');

    // An unrelated save through the stale-cached instance (standing in for the
    // debounced window-bounds writer) merges its partial update into ITS OWN
    // outdated cache and rewrites the whole file, so the write succeeds but
    // reverts lastWhatsNewShownVersion back to the default it saw at load time.
    staleCached.save({ windowBounds: { x: 0, y: 0, width: 800, height: 600 } });

    raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    // Red if ConfigManager ever stopped caching per-instance (e.g. a shared
    // module-level cache): this would then read '0.32.0' instead.
    expect(raw.lastWhatsNewShownVersion).toBe('');
    // The stale-cached instance's own write still succeeds - this is a silent
    // clobber, not a failed write, which is what makes it dangerous.
    expect(raw.windowBounds).toEqual({ x: 0, y: 0, width: 800, height: 600 });
  });
});

describe('Config Manager -- graphicsAccelerationEnabled / graphicsAccelerationOffBy default merge', () => {
  // Both fields are REQUIRED on AppConfig, defaulting to true / null. The claim
  // (shared/types.ts's DEFAULT_CONFIG comment) is that upgrading an existing
  // install changes nothing and needs no migration, because deepMergeConfig
  // never writes a default over a key that is simply absent from the file.
  // That is true by construction, but nothing pinned it: resolveGraphicsMode()
  // in src/main/index.ts compares `=== false`, so a missing key resolving to
  // `undefined` instead of `true` would still happen to compare correctly -
  // exactly the kind of accident that breaks silently the day someone writes
  // `if (!config.graphicsAccelerationEnabled)` instead.

  it('defaults to enabled with no off-by reason when the config file has neither key', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ theme: 'dark' }));

    const cm = await createConfigManager();
    const config = cm.load();

    // toBe, not a truthy/falsy check: undefined must fail this.
    expect(config.graphicsAccelerationEnabled).toBe(true);
    expect(config.graphicsAccelerationOffBy).toBe(null);
  });

  it('preserves a persisted app-driven off choice through the default merge', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      graphicsAccelerationEnabled: false,
      graphicsAccelerationOffBy: 'app',
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    expect(config.graphicsAccelerationEnabled).toBe(false);
    expect(config.graphicsAccelerationOffBy).toBe('app');
  });
});

describe('Config Manager -- monitor deep-merge (NOT a CONFIG_DICTIONARY_PATHS entry)', () => {
  // 'monitor' is deliberately absent from CONFIG_DICTIONARY_PATHS: it is a typed
  // MonitorView struct (layout/groupBy/sort/liveOnly/projectFilter/stateFilter/
  // textFilter), not a renderer-authoritative dictionary, so a partial write must
  // MERGE and preserve the other six keys. These tests guard both directions of
  // that contract: an on-disk config missing 'monitor' entirely must still populate
  // every key from DEFAULT_CONFIG.monitor (a renderer reading `.layout` off
  // `undefined` would crash), and a partial on-disk 'monitor' block must merge in
  // the rest of the defaults rather than replace the whole struct.

  it('loads with monitor populated from DEFAULT_CONFIG.monitor when the on-disk config has no monitor key at all', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ theme: 'dark' }));

    const cm = await createConfigManager();
    const config = cm.load();
    const { DEFAULT_CONFIG } = await import('../../src/shared/types');

    expect(config.monitor).toEqual(DEFAULT_CONFIG.monitor);
    expect(config.monitor.layout).toBe('cards');
  });

  it('a partial on-disk monitor override merges rather than replaces, preserving the other MonitorView keys', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      monitor: { layout: 'rows' },
    }));

    const cm = await createConfigManager();
    const config = cm.load();

    // The explicit override survives.
    expect(config.monitor.layout).toBe('rows');
    // Every other MonitorView key is preserved from DEFAULT_CONFIG.monitor, not
    // dropped. Red if 'monitor' were ever added to CONFIG_DICTIONARY_PATHS (or
    // deepMergeConfig's own narrower dictionaryPaths list): a partial write would
    // then replace the whole struct, and these would come back undefined/empty in
    // a way that doesn't match the defaults below.
    expect(config.monitor.groupBy).toBe('project');
    expect(config.monitor.sort).toBe('longest-running');
    expect(config.monitor.liveOnly).toBe(false);
    expect(config.monitor.projectFilter).toEqual([]);
    expect(config.monitor.stateFilter).toEqual([]);
    expect(config.monitor.textFilter).toBe('');
  });
});

describe('Config Manager - project overrides served from memory', () => {
  // Spawns and moves read a project's config 14 times per task start and 9 times
  // per Done move, on main's thread. getEffectiveConfig reads its config.json only
  // the first time, then serves a copy while a background re-read picks up
  // another writer's change.
  function projectConfigPath(projectDir: string): string {
    return path.join(projectDir, '.kangentic', 'config.json');
  }

  function writeProjectConfig(projectDir: string, contents: string): void {
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    fs.writeFileSync(projectConfigPath(projectDir), contents);
  }

  /** Watch the background re-reads, so a test awaits the one it started. */
  function watchProjectRereads(): { settled: () => Promise<void>; readCount: () => number } {
    const stat = vi.spyOn(fs.promises, 'stat');
    const readFile = vi.spyOn(fs.promises, 'readFile');
    return {
      settled: async () => {
        // The stat decides whether there is a read. The reader's own handler is attached
        // first, so one more turn after each lets it run.
        for (const step of [stat, readFile]) {
          await Promise.allSettled(step.mock.results.map((result) => result.value as Promise<unknown>));
          await nextTurn();
        }
      },
      readCount: () => readFile.mock.calls.length,
    };
  }

  function nextTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * Hold the background re-read of `heldPath` pending, so a test picks when and how
   * it ends. Any other file still reads for real. The file must have changed, or the
   * check ends at its stat.
   */
  function holdProjectReread(heldPath: string): {
    readCount: () => number;
    started: (count?: number) => Promise<void>;
    finishWith: (text: string) => Promise<void>;
    failWith: (error: Error) => Promise<void>;
  } {
    let resolvePending!: (text: string) => void;
    let rejectPending!: (error: Error) => void;
    const pendingRead = new Promise<string>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const realReadFile = fs.promises.readFile;
    const readFile = vi.spyOn(fs.promises, 'readFile').mockImplementation(
      (...readArguments) => (readArguments[0] === heldPath ? pendingRead : realReadFile(...readArguments)),
    );
    const afterReaderRan = async (): Promise<void> => {
      await pendingRead.then(() => undefined, () => undefined);
      // The reader's own handlers are attached first, so one more turn lets them run.
      await nextTurn();
    };
    const readCount = (): number => readFile.mock.calls.filter((call) => call[0] === heldPath).length;
    return {
      readCount,
      // Only `Date` is faked here, so the deadline reads the clock that is not.
      started: async (count = 1) => {
        const deadline = performance.now() + 5_000;
        while (readCount() < count && performance.now() < deadline) await nextTurn();
        expect(readCount()).toBe(count);
      },
      finishWith: async (text) => {
        resolvePending(text);
        await afterReaderRan();
      },
      failWith: async (error) => {
        rejectPending(error);
        await afterReaderRan();
      },
    };
  }

  /**
   * Collect unhandled rejections until `stop()`. A re-read whose handler throws leaves
   * one behind, and nothing else in a test would notice it.
   */
  function collectUnhandledRejections(): { reasons: unknown[]; stop: () => void } {
    const reasons: unknown[] = [];
    const listener = (reason: unknown): void => { reasons.push(reason); };
    process.on('unhandledRejection', listener);
    return { reasons, stop: () => { process.off('unhandledRejection', listener); } };
  }

  /** Make `process.platform` read as `platform` until the test ends. */
  let restorePlatform: (() => void) | null = null;
  function stubPlatform(platform: NodeJS.Platform): void {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    restorePlatform = () => { Object.defineProperty(process, 'platform', originalDescriptor); };
  }

  /** How many synchronous reads the spy saw of a path that names a folder `folderName`, in any case. */
  function syncReadsInFolder(readFileSync: { mock: { calls: unknown[][] } }, folderName: string): number {
    return readFileSync.mock.calls.filter((call) => String(call[0]).toLowerCase().includes(folderName.toLowerCase())).length;
  }

  afterEach(() => {
    restorePlatform?.();
    restorePlatform = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads the file synchronously only the first time', async () => {
    const projectDir = path.join(tmpDir, 'proj-cached');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    const configManager = await createConfigManager();
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    const projectReads = (): number => readFileSync.mock.calls.filter((call) => call[0] === projectConfigPath(projectDir)).length;

    for (let call = 0; call < 5; call++) {
      expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    }

    expect(projectReads()).toBe(1);
  });

  it('serves a saved override at once', async () => {
    const projectDir = path.join(tmpDir, 'proj-saved');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');

    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });

    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
  });

  it('serves a save that did not reach disk, and says it did not', async () => {
    const projectDir = path.join(tmpDir, 'proj-unwritable');
    fs.mkdirSync(projectDir, { recursive: true });
    // A file where the .kangentic directory belongs: no write can land.
    fs.writeFileSync(path.join(projectDir, '.kangentic'), '');
    const configManager = await createConfigManager();

    expect(configManager.saveProjectOverrides(projectDir, { theme: 'ember' })).toBe(false);

    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
    expect(await configManager.projectOverridesWritten(projectDir)).toBe(false);
  });

  /** A rename Windows refuses: errno and syscall on fields, as Node throws it. */
  function refusedRename(): NodeJS.ErrnoException {
    return Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM', syscall: 'rename' });
  }

  function themeOnDisk(projectDir: string): string {
    return JSON.parse(fs.readFileSync(projectConfigPath(projectDir), 'utf-8')).theme;
  }

  /**
   * A project on Windows with a background re-read of its config.json open, where every
   * rename onto that file is refused until the read closes, as Windows does.
   */
  async function projectWithOpenReread(folderName: string) {
    const projectDir = path.join(tmpDir, folderName);
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    stubPlatform('win32');
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    configManager.getEffectiveConfig(projectDir);
    const held = holdProjectReread(projectConfigPath(projectDir));
    const realRename = fs.renameSync;
    let readIsOpen = true;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((fromPath, toPath) => {
      if (readIsOpen && toPath === projectConfigPath(projectDir)) throw refusedRename();
      realRename(fromPath, toPath);
    });
    mocks.reportHandledError.mockClear();

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'clay' }, null, 2));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await held.started();
    return {
      projectDir,
      configManager,
      rename,
      closeRead: async () => {
        readIsOpen = false;
        await held.finishWith(JSON.stringify({ theme: 'clay' }, null, 2));
      },
    };
  }

  it('lands a save made while Windows refuses the rename over its own open re-read (DESKTOP-7N)', async () => {
    const { projectDir, configManager, rename, closeRead } = await projectWithOpenReread('proj-open-read');

    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });

    // Served at once, and a read-modify-write starts from it, not from the older file.
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
    expect(configManager.loadProjectOverrides(projectDir)?.theme).toBe('ember');
    // No try that would block main while the read cannot close.
    expect(rename).not.toHaveBeenCalled();

    const written = configManager.projectOverridesWritten(projectDir);
    await closeRead();

    expect(await written).toBe(true);
    expect(themeOnDisk(projectDir)).toBe('ember');
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
    expect(mocks.reportHandledError).not.toHaveBeenCalled();
  });

  it('writes once, with the newest value, for two saves made behind one open re-read', async () => {
    const { projectDir, configManager, rename, closeRead } = await projectWithOpenReread('proj-two-saves');

    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    configManager.saveProjectOverrides(projectDir, { theme: 'sky' });
    await closeRead();

    expect(themeOnDisk(projectDir)).toBe('sky');
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild a project removed while its save waited for the read', async () => {
    const { projectDir, configManager, closeRead } = await projectWithOpenReread('proj-removed-open-read');
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    const written = configManager.projectOverridesWritten(projectDir);
    // What a project delete removes.
    fs.rmSync(path.join(projectDir, '.kangentic'), { recursive: true, force: true });

    await closeRead();

    expect(await written).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '.kangentic'))).toBe(false);
  });

  it('writes a waiting save at quit, before the read closes, and the late read changes nothing', async () => {
    const { projectDir, configManager, closeRead } = await projectWithOpenReread('proj-quit-open-read');
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });

    configManager.flushUnwrittenProjectOverrides();

    expect(themeOnDisk(projectDir)).toBe('ember');
    await closeRead();
    expect(themeOnDisk(projectDir)).toBe('ember');
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
  });

  it('keeps serving a save whose write keeps failing, reports it once, and writes it at quit', async () => {
    const projectDir = path.join(tmpDir, 'proj-keeps-failing');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    stubPlatform('win32');
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    configManager.getEffectiveConfig(projectDir);
    mocks.reportHandledError.mockClear();
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw refusedRename(); });

    expect(configManager.saveProjectOverrides(projectDir, { theme: 'sky' })).toBe(false);
    expect(configManager.saveProjectOverrides(projectDir, { theme: 'ember' })).toBe(false);
    const rereads = watchProjectRereads();
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();

    // Disk still holds 'forest', and a re-read would have served it.
    expect(themeOnDisk(projectDir)).toBe('forest');
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
    expect(configManager.loadProjectOverrides(projectDir)?.theme).toBe('ember');
    expect(await configManager.projectOverridesWritten(projectDir)).toBe(false);
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);

    rename.mockRestore();
    configManager.flushUnwrittenProjectOverrides();
    expect(themeOnDisk(projectDir)).toBe('ember');
  });

  it('lands the next save after a failed one, says so, and resumes the background check', async () => {
    const projectDir = path.join(tmpDir, 'proj-failed-then-saved');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    configManager.getEffectiveConfig(projectDir);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw refusedRename(); });
    expect(configManager.saveProjectOverrides(projectDir, { theme: 'sky' })).toBe(false);
    expect(await configManager.projectOverridesWritten(projectDir)).toBe(false);
    rename.mockRestore();

    expect(configManager.saveProjectOverrides(projectDir, { theme: 'ember' })).toBe(true);

    expect(themeOnDisk(projectDir)).toBe('ember');
    expect(await configManager.projectOverridesWritten(projectDir)).toBe(true);
    // Another writer's change is read again, which an unwritten entry would never allow.
    const rereads = watchProjectRereads();
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'rust', note: 'edited by hand' }));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('rust');
  });

  it('keeps serving, reports, and answers false when a queued write still fails once the read closes', async () => {
    const { projectDir, configManager, rename, closeRead } = await projectWithOpenReread('proj-queued-fails');
    // Unlike the helper's default, the rename stays refused after the read closes.
    rename.mockImplementation(() => { throw refusedRename(); });
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    const written = configManager.projectOverridesWritten(projectDir);

    await closeRead();

    expect(await written).toBe(false);
    expect(themeOnDisk(projectDir)).toBe('clay');
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
    expect(await configManager.projectOverridesWritten(projectDir)).toBe(false);
    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError.mock.calls[0][1]).toMatchObject({ source: 'config_project_override' });
  });

  it('writes onto the file at quit while the read is open, and a failure there is reported, not thrown', async () => {
    const { projectDir: openProject, configManager } = await projectWithOpenReread('proj-flush-open-read');
    const failedProject = path.join(tmpDir, 'proj-flush-failed-earlier');
    const healthyProject = path.join(tmpDir, 'proj-flush-healthy');
    fs.mkdirSync(failedProject, { recursive: true });
    // A file where the .kangentic directory belongs: the save cannot land yet.
    fs.writeFileSync(path.join(failedProject, '.kangentic'), '');
    configManager.saveProjectOverrides(openProject, { theme: 'ember' });
    expect(configManager.saveProjectOverrides(failedProject, { theme: 'sky' })).toBe(false);
    // A save that lands clears the report latch, so the quit's own failure is the one counted.
    expect(configManager.saveProjectOverrides(healthyProject, { theme: 'forest' })).toBe(true);
    mocks.reportHandledError.mockClear();
    fs.rmSync(path.join(failedProject, '.kangentic'));
    fs.mkdirSync(path.join(failedProject, '.kangentic'));
    const realWriteFileSync = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((...writeArguments) => {
      if (writeArguments[0] === projectConfigPath(openProject)) {
        throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', syscall: 'write' });
      }
      return realWriteFileSync(...writeArguments);
    });

    expect(() => configManager.flushUnwrittenProjectOverrides()).not.toThrow();

    expect(mocks.reportHandledError).toHaveBeenCalledTimes(1);
    expect(mocks.reportHandledError.mock.calls[0][1]).toMatchObject({ source: 'config_project_override' });
    // The project after the failed one is still written.
    expect(themeOnDisk(failedProject)).toBe('sky');
    expect(themeOnDisk(openProject)).toBe('clay');
    expect(configManager.getEffectiveConfig(openProject).theme).toBe('ember');
  });

  it('takes the stamp before the read, so a write after it is read by the next check', async () => {
    const projectDir = path.join(tmpDir, 'proj-stamp-first');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    const realReadFileSync = fs.readFileSync;
    let landed = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...readArguments: Parameters<typeof fs.readFileSync>) => {
      const text = realReadFileSync(...readArguments);
      if (readArguments[0] === projectConfigPath(projectDir) && !landed) {
        landed = true;
        // A different size, so the stamp differs whatever the clock's resolution.
        writeProjectConfig(projectDir, JSON.stringify({ theme: 'ember', note: 'written meanwhile' }));
      }
      return text;
    }) as typeof fs.readFileSync);
    expect(configManager.loadProjectOverrides(projectDir)?.theme).toBe('forest');
    const rereads = watchProjectRereads();

    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();

    expect(rereads.readCount()).toBe(1);
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
  });

  it('does not rebuild a removed project at quit for a save that never landed', async () => {
    const projectDir = path.join(tmpDir, 'proj-removed');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    const configManager = await createConfigManager();
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw refusedRename(); });
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    rename.mockRestore();
    fs.rmSync(projectDir, { recursive: true, force: true });

    configManager.flushUnwrittenProjectOverrides();

    expect(fs.existsSync(projectDir)).toBe(false);
  });

  it('writes a migration at quit whose own write failed', async () => {
    const projectDir = path.join(tmpDir, 'proj-migration-unwritten');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'kangentic-light' }));
    const configManager = await createConfigManager();
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw refusedRename(); });
    expect(configManager.loadProjectOverrides(projectDir)?.theme).toBe('clay');
    rename.mockRestore();
    expect(themeOnDisk(projectDir)).toBe('kangentic-light');

    configManager.flushUnwrittenProjectOverrides();

    expect(themeOnDisk(projectDir)).toBe('clay');
  });

  it('does not read an unchanged file again, the one it just saved included', async () => {
    const projectDir = path.join(tmpDir, 'proj-unchanged');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    configManager.getEffectiveConfig(projectDir);
    const rereads = watchProjectRereads();

    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();
    expect(rereads.readCount()).toBe(0);

    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();
    expect(rereads.readCount()).toBe(0);

    // The check itself still runs: a change is read.
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'sky' }));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();
    expect(rereads.readCount()).toBe(1);
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('sky');
  });

  it('keeps two projects apart', async () => {
    const firstProject = path.join(tmpDir, 'proj-first');
    const secondProject = path.join(tmpDir, 'proj-second');
    writeProjectConfig(firstProject, JSON.stringify({ theme: 'forest' }));
    writeProjectConfig(secondProject, JSON.stringify({ theme: 'ember' }));
    const configManager = await createConfigManager();

    expect(configManager.getEffectiveConfig(firstProject).theme).toBe('forest');
    expect(configManager.getEffectiveConfig(secondProject).theme).toBe('ember');
    expect(configManager.getEffectiveConfig(firstProject).theme).toBe('forest');
  });

  it('hands every caller its own copy, so a mutation does not reach the next read', async () => {
    const projectDir = path.join(tmpDir, 'proj-copy');
    writeProjectConfig(projectDir, JSON.stringify({ git: { copyFiles: ['.env'] } }));
    const configManager = await createConfigManager();
    configManager.getEffectiveConfig(projectDir);

    configManager.getEffectiveConfig(projectDir).git.copyFiles.push('.npmrc');

    expect(configManager.getEffectiveConfig(projectDir).git.copyFiles).toEqual(['.env']);
  });

  it('picks up a hand edit once a background re-read lands', async () => {
    const projectDir = path.join(tmpDir, 'proj-hand-edit');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    const rereads = watchProjectRereads();

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'ember' }));
    // Inside the refresh interval the cache answers and nothing is re-read.
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    vi.setSystemTime(Date.now() + 1001);
    // Past it, this call still answers from the cache and starts the re-read.
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    await rereads.settled();

    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
  });

  it('keeps the last good overrides while the file does not parse, and drops them once it is deleted', async () => {
    const projectDir = path.join(tmpDir, 'proj-mid-edit');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    const globalTheme = configManager.load().theme;
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    const rereads = watchProjectRereads();

    writeProjectConfig(projectDir, '{ "theme": "emb');
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');

    fs.unlinkSync(projectConfigPath(projectDir));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await rereads.settled();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe(globalTheme);
  });

  it('loadProjectOverrides still reads the file, and what it reads is what getEffectiveConfig serves', async () => {
    const projectDir = path.join(tmpDir, 'proj-fresh-read');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'ember' }));

    expect(configManager.loadProjectOverrides(projectDir)?.theme).toBe('ember');
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
  });

  it('keeps a save that lands while a re-read is out, and drops the stale text the re-read comes back with', async () => {
    const projectDir = path.join(tmpDir, 'proj-save-wins');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    const held = holdProjectReread(projectConfigPath(projectDir));

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }, null, 2));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await held.started();
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    // The text the read was holding is another writer's edit from before the save. It
    // differs from the cached text, so only the entry check can drop it: the "text is
    // unchanged" shortcut would not.
    await held.finishWith(JSON.stringify({ theme: 'sky' }));

    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
  });

  it('does not migrate the stale text of a re-read a save replaced, so the saved file is not rewritten', async () => {
    const projectDir = path.join(tmpDir, 'proj-save-wins-migration');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    const held = holdProjectReread(projectConfigPath(projectDir));

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }, null, 2));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await held.started();
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    // A retired theme id makes the parse migrate, and a migration writes the file. Parsing
    // the stale text after the save would write 'clay' over the saved 'ember'.
    await held.finishWith(JSON.stringify({ theme: 'kangentic-light' }));

    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('ember');
    expect(JSON.parse(fs.readFileSync(projectConfigPath(projectDir), 'utf-8')).theme).toBe('ember');
  });

  it('starts one re-read at a time, however many calls arrive past the interval, and another once it settles', async () => {
    const projectDir = path.join(tmpDir, 'proj-single-flight');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    const held = holdProjectReread(projectConfigPath(projectDir));

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }, null, 2));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await held.started();
    // A second interval goes by with the first read still out. Without the in-flight
    // flag, the interval alone would let each of these start a read of its own.
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    configManager.getEffectiveConfig(projectDir);
    await nextTurn();
    expect(held.readCount()).toBe(1);

    // The text is the cached text, so the read changes nothing. It must still free the flag.
    await held.finishWith(JSON.stringify({ theme: 'forest' }));
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }, null, 4));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await held.started(2);
  });

  it('keeps the last good overrides when the disk refuses the re-read (EACCES)', async () => {
    const projectDir = path.join(tmpDir, 'proj-refused');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    expect(configManager.load().theme).not.toBe('forest');
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    const held = holdProjectReread(projectConfigPath(projectDir));

    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }, null, 2));
    vi.setSystemTime(Date.now() + 1001);
    configManager.getEffectiveConfig(projectDir);
    await held.started();
    await held.failWith(Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' }));

    // Only a missing file means no overrides (the deletion case above). A refused read
    // says nothing about what the file holds.
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
  });

  it.each(['5', '"text"', '[1,2]', 'null', 'true'])(
    'reads a config.json holding the bare JSON value %s as no overrides on the first read',
    async (bareJson) => {
      const projectDir = path.join(tmpDir, 'proj-bare-first-read');
      writeProjectConfig(projectDir, bareJson);
      const configManager = await createConfigManager();

      expect(() => configManager.getEffectiveConfig(projectDir)).not.toThrow();
      // Equal to the global config as a whole: an array merged in as overrides would add
      // its indexes as keys, which a check of one setting would miss.
      expect(configManager.getEffectiveConfig(projectDir)).toEqual(configManager.load());
      expect(fs.readFileSync(projectConfigPath(projectDir), 'utf-8')).toBe(bareJson);
    },
  );

  it.each(['5', '"text"', '[1,2]', 'null', 'true'])(
    'reads the bare JSON value %s in a background re-read as no overrides, without an unhandled rejection',
    async (bareJson) => {
      const projectDir = path.join(tmpDir, 'proj-bare-reread');
      writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
      vi.useFakeTimers({ toFake: ['Date'] });
      const configManager = await createConfigManager();
      expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
      const rereads = watchProjectRereads();
      const unhandled = collectUnhandledRejections();

      writeProjectConfig(projectDir, bareJson);
      vi.setSystemTime(Date.now() + 1001);
      configManager.getEffectiveConfig(projectDir);
      await rereads.settled();
      unhandled.stop();

      expect(unhandled.reasons).toEqual([]);
      // The re-read replaced the cached 'forest' with no overrides, so the global config shows.
      expect(configManager.getEffectiveConfig(projectDir)).toEqual(configManager.load());
    },
  );

  it('shares one cache entry between spellings of a folder that path.resolve normalizes', async () => {
    const projectDir = path.join(tmpDir, 'proj-spelled');
    writeProjectConfig(projectDir, JSON.stringify({ theme: 'forest' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    expect(configManager.getEffectiveConfig(projectDir).theme).toBe('forest');
    configManager.saveProjectOverrides(projectDir, { theme: 'ember' });
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    // A trailing separator and a dot segment. A key built from the raw string would
    // make each a first read: same file, same value, one synchronous read apiece.
    expect(configManager.getEffectiveConfig(`${projectDir}${path.sep}`).theme).toBe('ember');
    expect(configManager.getEffectiveConfig(`${projectDir}${path.sep}.${path.sep}`).theme).toBe('ember');

    expect(syncReadsInFolder(readFileSync, 'proj-spelled')).toBe(0);
  });

  it('shares one cache entry between spellings of a folder that differ only in case on win32', async () => {
    // On a case-insensitive filesystem these name one folder. On a case-sensitive one
    // they name two, and the second is never read: the shared entry answers first.
    const upperSpelling = path.join(tmpDir, 'Proj-Case');
    const lowerSpelling = path.join(tmpDir, 'proj-case');
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    configManager.load();
    stubPlatform('win32');
    configManager.getEffectiveConfig(upperSpelling);
    configManager.saveProjectOverrides(upperSpelling, { theme: 'ember' });
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    // Served from the entry the save wrote, with no read of the file, and not after a re-read.
    expect(configManager.getEffectiveConfig(lowerSpelling).theme).toBe('ember');
    expect(syncReadsInFolder(readFileSync, 'proj-case')).toBe(0);
  });

  it('keeps spellings of a folder that differ in case apart off win32', async () => {
    // The other half of the key: POSIX folders `Foo` and `foo` are two projects, so
    // lowercasing on every platform would merge them.
    const upperSpelling = path.join(tmpDir, 'Proj-Case');
    const lowerSpelling = path.join(tmpDir, 'proj-case');
    vi.useFakeTimers({ toFake: ['Date'] });
    const configManager = await createConfigManager();
    configManager.load();
    stubPlatform('linux');
    configManager.getEffectiveConfig(upperSpelling);
    configManager.saveProjectOverrides(upperSpelling, { theme: 'ember' });
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    configManager.getEffectiveConfig(lowerSpelling);

    // A first read of its own entry. (What it finds depends on the filesystem's case rules.)
    expect(syncReadsInFolder(readFileSync, 'proj-case')).toBe(1);
  });
});

describe('Config Manager - the agent cap is global-only', () => {
  // The session queue is this computer's, shared by every project. A project file that still
  // holds the cap (a legacy claude.* migration carries one over) must not set it or turn the
  // queue off while that project is open. The keys are dropped in memory, never on disk.

  it('reads the global cap and switch for a project file that holds its own, and leaves the file as written', async () => {
    fs.writeFileSync(configPath, JSON.stringify({
      agent: { maxConcurrentSessionsEnabled: true, maxConcurrentSessions: 20 },
    }));
    const projectDir = path.join(tmpDir, 'proj-cap-override');
    const overridesPath = path.join(projectDir, '.kangentic', 'config.json');
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    const projectFileText = JSON.stringify({
      agent: { maxConcurrentSessionsEnabled: false, maxConcurrentSessions: 2, permissionMode: 'plan' },
    });
    fs.writeFileSync(overridesPath, projectFileText);

    const configManager = await createConfigManager();
    const effectiveAgent = configManager.getEffectiveConfig(projectDir).agent;

    expect(effectiveAgent.maxConcurrentSessionsEnabled).toBe(true);
    expect(effectiveAgent.maxConcurrentSessions).toBe(20);
    // The project's other agent settings still apply, so only the two cap keys are dropped.
    expect(effectiveAgent.permissionMode).toBe('plan');

    const rawProject = JSON.parse(fs.readFileSync(overridesPath, 'utf-8'));
    expect(rawProject.agent.maxConcurrentSessionsEnabled).toBe(false);
    expect(rawProject.agent.maxConcurrentSessions).toBe(2);
  });

  it('ignores a project file that holds only the switch off, so the queue stays on', async () => {
    const projectDir = path.join(tmpDir, 'proj-switch-only');
    const overridesPath = path.join(projectDir, '.kangentic', 'config.json');
    fs.mkdirSync(path.join(projectDir, '.kangentic'), { recursive: true });
    fs.writeFileSync(overridesPath, JSON.stringify({ agent: { maxConcurrentSessionsEnabled: false } }));

    const configManager = await createConfigManager();
    const effectiveAgent = configManager.getEffectiveConfig(projectDir).agent;

    expect(effectiveAgent.maxConcurrentSessionsEnabled).toBe(true);
    expect(JSON.parse(fs.readFileSync(overridesPath, 'utf-8')).agent.maxConcurrentSessionsEnabled).toBe(false);
  });
});

describe('Config Manager -- artifacts.onDone (#1370)', () => {
  it('defaults to keep on a fresh install, in the global and the effective config', async () => {
    const configManager = await createConfigManager();

    expect(configManager.load().artifacts).toEqual({ onDone: 'keep' });
    expect(configManager.getEffectiveConfig(path.join(tmpDir, 'proj-a')).artifacts?.onDone).toBe('keep');
  });

  it('serves a global write of delete through the effective read the Done move uses, with and without a project', async () => {
    const configManager = await createConfigManager();
    const projectPath = path.join(tmpDir, 'proj-a');
    fs.mkdirSync(path.join(projectPath, '.kangentic'), { recursive: true });
    fs.writeFileSync(path.join(projectPath, '.kangentic', 'config.json'), JSON.stringify({ theme: 'ember' }));

    configManager.save({ artifacts: { onDone: 'delete' } });

    expect(configManager.getEffectiveConfig().artifacts?.onDone).toBe('delete');
    // A project whose overrides say nothing of artifacts still sees the global value.
    expect(configManager.getEffectiveConfig(projectPath).artifacts?.onDone).toBe('delete');
    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8')).artifacts).toEqual({ onDone: 'delete' });
  });

  it('keeps a saved delete across a restart', async () => {
    (await createConfigManager()).save({ artifacts: { onDone: 'delete' } });

    vi.resetModules();
    expect((await createConfigManager()).getEffectiveConfig().artifacts?.onDone).toBe('delete');
  });
});
