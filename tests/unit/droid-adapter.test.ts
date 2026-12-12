/**
 * Unit tests for DroidAdapter -- command building (new + resume),
 * permission-mode flags, the hook settings file, the browser policy,
 * session id capture, runtime strategy wiring, and CLI lifecycle helpers
 * (first-output detection, exit sequence, hook removal).
 *
 * Empirical contract is locked in by scripts/probe-droid.js, which
 * runs the real `droid` binary and asserts the same shape this
 * adapter emits.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DroidAdapter } from '../../src/main/agent/adapters/droid';
import { DroidDetector } from '../../src/main/agent/adapters/droid/detector';
import {
  cwdToSessionSlug,
  captureSessionIdFromFilesystem,
  locateSessionFile,
} from '../../src/main/agent/adapters/droid/session-id-capture';
import {
  agentDisplayName,
  agentShortName,
  agentInstallUrl,
} from '../../src/renderer/utils/agent-display-name';
import { parseDroidSessionIdFromHook, parseDroidSessionStart } from '../../src/main/agent/adapters/droid/hook-manager';
import { droidExecModelArgs } from '../../src/main/agent/adapters/droid/droid-adapter';
import { droidBrowserServerNames } from '../../src/main/agent/adapters/droid/browser-servers';
import { browserPolicyReply } from '../../src/main/agent/browser-policy-bridge';
import { BROWSER_POLICY_PROMPT } from '../../src/main/agent/shared/browser-policy-hook';
import type { CliTarget } from '../../src/main/agent/shared/cli-target';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { HookNodeState } from '../../src/main/agent/shared/hook-node';
import type { PermissionMode } from '../../src/shared/types';

// Whether the user's computer has node, which decides the MCP entry. Pinned, or the tests would read this machine's.
const hookNode = vi.hoisted(() => ({ state: 'yes' as HookNodeState, awaits: 0 }));
vi.mock('../../src/main/agent/shared/hook-node', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/hook-node')>(),
  hookNodeStateNow: () => hookNode.state,
  awaitHookNode: async () => {
    hookNode.awaits += 1;
    return hookNode.state;
  },
}));

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'droid-hooks');

/** The hook payloads Droid 1.30.0's TUI sent in one run, in order, as JSON text. */
function hookPayloads(scenario: string): string[] {
  return fs.readFileSync(path.join(FIXTURES, `droid-1.30.0-${scenario}.jsonl`), 'utf-8').split('\n').filter(Boolean);
}

function makeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/bin/droid',
    taskId: 'task-001',
    cwd: '/home/dev/project',
    permissionMode: 'default',
    projectRoot: '/home/dev/project',
    ...overrides,
  };
}

describe('Droid Adapter', () => {
  let adapter: DroidAdapter;
  let tempDir: string;

  beforeEach(() => {
    hookNode.state = 'yes';
    hookNode.awaits = 0;
    adapter = new DroidAdapter();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-droid-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('adapter identity', () => {
    it('has correct name, displayName, and sessionType', () => {
      expect(adapter.name).toBe('droid');
      expect(adapter.displayName).toBe('Droid');
      expect(adapter.sessionType).toBe('droid_agent');
    });

    it('does not accept caller-specified session ids (Droid generates them)', () => {
      expect(adapter.supportsCallerSessionId).toBe(false);
    });

    it('exposes a permissions list with a default mode', () => {
      expect(adapter.permissions.length).toBeGreaterThan(0);
      expect(adapter.permissions.some((entry) => entry.mode === adapter.defaultPermission)).toBe(true);
    });
  });

  describe('buildCommand - new session', () => {
    it('emits `droid --cwd <cwd> "<prompt>"` with no Kangentic-side overrides', () => {
      const command = adapter.buildCommand(makeOptions({
        cwd: tempDir,
        projectRoot: tempDir,
        prompt: 'fix the bug',
      }));
      expect(command).toContain('/usr/bin/droid');
      expect(command).toContain('--cwd');
      expect(command).toContain('fix the bug');
      expect(command).not.toContain('--resume');
      // The default mode passes no autonomy flag, there is no model pin
      // (interactive droid has no --model), and with no events path no
      // --settings file either (the hooks file needs one, see below).
      expect(command).not.toContain('--auto');
      expect(command).not.toContain('--use-spec');
      expect(command).not.toContain('-m ');
      expect(command).not.toContain('--model');
      expect(command).not.toContain('--settings');
    });

    it('does not write any per-task settings file under <projectRoot>/.kangentic/', () => {
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        projectRoot: tempDir,
        taskId: 'task-xyz',
        prompt: 'go',
      }));
      const settingsFile = path.join(tempDir, '.kangentic', 'sessions', 'task-xyz', 'droid-settings.json');
      expect(fs.existsSync(settingsFile)).toBe(false);
    });
  });

  describe('buildCommand - the hook settings file (#452)', () => {
    // The one per-session settings file Kangentic passes holds its activity hooks and nothing
    // else: no model pin, no autonomy level. It lives beside the session's events file.
    function spawnWithEvents(overrides: Partial<SpawnCommandOptions> = {}): { command: string; settingsPath: string } {
      const sessionDirectory = path.join(tempDir, '.kangentic', 'sessions', 'session-1');
      const eventsOutputPath = path.join(sessionDirectory, 'events.jsonl');
      const command = adapter.buildCommand(makeOptions({ cwd: tempDir, projectRoot: tempDir, eventsOutputPath, prompt: 'go', ...overrides }));
      return { command, settingsPath: path.join(sessionDirectory, 'droid-settings.json') };
    }

    type HookSettings = { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> };
    function readSettings(settingsPath: string): HookSettings {
      return JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as HookSettings;
    }
    /** The event type an event-bridge command reports (its third argument). */
    function bridgeEventType(command: string): string | null {
      return /event-bridge\.js" "[^"]*" (\S+)/.exec(command)?.[1] ?? null;
    }

    it('passes --settings with a file that holds only hooks', () => {
      const { command, settingsPath } = spawnWithEvents();
      expect(command).toContain('--settings');
      expect(command).toContain('droid-settings.json');
      const settings = readSettings(settingsPath);
      expect(Object.keys(settings)).toEqual(['hooks']);
      expect(Object.keys(settings.hooks).sort()).toEqual([
        'Notification', 'PostToolUse', 'PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStop',
        'UserPromptSubmit',
      ]);
      expect(command).not.toContain('--model');
    });

    it('maps the lifecycle hooks to their own events', () => {
      const { settingsPath } = spawnWithEvents();
      const settings = readSettings(settingsPath);
      expect(bridgeEventType(settings.hooks.SessionStart[0].hooks[0].command)).toBe('session_start');
      expect(bridgeEventType(settings.hooks.SessionEnd[0].hooks[0].command)).toBe('session_end');
      expect(bridgeEventType(settings.hooks.PreCompact[0].hooks[0].command)).toBe('compact');
      expect(bridgeEventType(settings.hooks.SubagentStop[0].hooks[0].command)).toBe('subagent_stop');
    });

    it('ends a turn on Stop alone', () => {
      // An idle that is not a permission wait runs the column's turn-end automations. The only other
      // idle is the Notification's permission wait. What each one reports is replayed from captured
      // payloads in droid-hook-payload-replay.test.ts.
      const { settingsPath } = spawnWithEvents();
      const settings = readSettings(settingsPath);
      const idleEvents = Object.entries(settings.hooks)
        .filter(([, entries]) => entries.some((entry) => entry.hooks.some((hook) => bridgeEventType(hook.command) === 'idle')))
        .map(([hookEvent]) => hookEvent);
      expect(idleEvents.sort()).toEqual(['Notification', 'Stop']);
      expect(bridgeEventType(settings.hooks.Stop[0].hooks[0].command)).toBe('idle');
    });

    it('writes its hooks through the event bridge, to the session\'s own events file', () => {
      const { settingsPath } = spawnWithEvents();
      const preToolUse = readSettings(settingsPath).hooks.PreToolUse[0];
      expect(preToolUse.matcher).toBe('*');
      expect(preToolUse.hooks[0].command).toMatch(/^node "[^"]*event-bridge\.js" "[^"]*events\.jsonl" tool_start /);
    });

    it('carries the prompt text only for a session that asks for it', () => {
      const promptCommand = (capturePromptText: boolean): string =>
        readSettings(spawnWithEvents({ capturePromptText }).settingsPath).hooks.UserPromptSubmit[0].hooks[0].command;
      const withText = promptCommand(true);
      const withoutText = promptCommand(false);
      expect(bridgeEventType(withText)).toBe('prompt');
      expect(withText.length).toBeGreaterThan(withoutText.length);
      expect(withoutText).toMatch(/ prompt$/);
    });

    it('registers the browser policy on PreToolUse, matching only third-party browser tools', () => {
      const { settingsPath } = spawnWithEvents();
      const policy = readSettings(settingsPath).hooks.PreToolUse[1];
      expect(policy.hooks[0].command).toMatch(/^node "[^"]*browser-policy-bridge\.js" [A-Za-z0-9+/=]+$/);
      const matcher = new RegExp(`^(?:${policy.matcher})$`);
      // Droid 1.30.0 names an MCP tool `<server>___<tool>`, with no prefix.
      expect(matcher.test('playwright___browser_navigate')).toBe(true);
      expect(matcher.test('Puppeteer___click')).toBe(true);
      expect(matcher.test('kangentic___kangentic_browser_open_pane')).toBe(false);
      expect(matcher.test('Execute')).toBe(false);
      const encodedSpec = policy.hooks[0].command.split(' ').pop()!;
      const replyTo = (toolName: string): string | null =>
        browserPolicyReply(encodedSpec, JSON.stringify({ tool_name: toolName }), () => '{}');
      expect(JSON.parse(replyTo('playwright___browser_navigate')!).hookSpecificOutput)
        .toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
      for (const allowed of ['kangentic___kangentic_browser_open_pane', 'github___search_playwright_issues', 'Execute']) {
        expect(replyTo(allowed), allowed).toBeNull();
      }
    });

    it('keeps a Design agent\'s file tools to its drawing folder, and holds no other agent\'s', () => {
      const entriesOf = (overrides: Parameters<typeof spawnWithEvents>[0]) => readSettings(spawnWithEvents(overrides).settingsPath).hooks.PreToolUse;
      expect(entriesOf({})).toHaveLength(2);
      const entry = entriesOf({ editFolders: [path.join(tempDir, 'drawings')] })[2];
      expect(entry.matcher).toBe('Create|Edit|ApplyPatch');
      expect(entry.hooks[0].command).toMatch(/^node "[^"]*design-edit-bridge\.js" [A-Za-z0-9+/=]+$/);
    });

    it('spawns without --settings, and does not throw, when the settings file cannot be written', () => {
      // The hooks only add detail: a failed write must never block the spawn. The events
      // file's parent is a regular file, so creating the session directory throws.
      const blocker = path.join(tempDir, 'not-a-directory');
      fs.writeFileSync(blocker, 'a regular file where the session directory should be');
      const eventsOutputPath = path.join(blocker, 'events.jsonl');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        let command = '';
        expect(() => {
          command = adapter.buildCommand(makeOptions({ cwd: tempDir, projectRoot: tempDir, eventsOutputPath, prompt: 'go' }));
        }).not.toThrow();
        expect(command).toContain('/usr/bin/droid');
        expect(command).toContain('go');
        expect(command).not.toContain('--settings');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not write the hook settings file'), expect.anything());
        expect(fs.statSync(blocker).isFile()).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('reads activity and turn ends from the hooks, with the terminal as the fallback', () => {
      expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
      expect(adapter.runtime.reportsTurnEnd).toBe(true);
      expect(adapter.runtime.statusFile?.parseStatus('{}')).toBeNull();
      expect(adapter.runtime.statusFile?.parseEvent('{"ts":1,"type":"tool_start","tool":"Execute"}'))
        .toEqual({ ts: 1, type: 'tool_start', tool: 'Execute' });
      expect(adapter.runtime.statusFile?.parseEvent('')).toBeNull();
      expect(adapter.runtime.statusFile?.parseEvent('not json')).toBeNull();
    });
  });

  describe('buildCommand - resume session', () => {
    it('appends --resume <uuid> for a resume spawn', () => {
      const command = adapter.buildCommand(makeOptions({
        cwd: tempDir,
        projectRoot: tempDir,
        resume: true,
        sessionId: 'c3470f37-a5c0-49f7-9115-1964d0dcf7f4',
        prompt: 'continue',
      }));
      expect(command).toContain('--resume');
      expect(command).toContain('c3470f37-a5c0-49f7-9115-1964d0dcf7f4');
      expect(command).toContain('continue');
    });

    it('does NOT use the exec-only -s flag', () => {
      const command = adapter.buildCommand(makeOptions({
        cwd: tempDir,
        projectRoot: tempDir,
        resume: true,
        sessionId: 'abc',
        prompt: 'continue',
      }));
      expect(command).not.toMatch(/(^|\s)-s\s/);
      expect(command).not.toContain('--session-id');
    });
  });

  describe('buildCommand - permission mode flags (droid --help 0.218.0)', () => {
    // Interactive droid takes --use-spec and --auto low|medium|high, and has no
    // --skip-permissions-unsafe (exec only).
    const cases: Array<[PermissionMode, string | null]> = [
      ['default', null],
      ['plan', '--use-spec'],
      ['dontAsk', '--use-spec'],
      ['acceptEdits', '--auto low'],
      ['auto', '--auto medium'],
      ['bypassPermissions', '--auto high'],
    ];
    for (const [mode, flag] of cases) {
      it(`'${mode}' launches with ${flag ?? 'no autonomy flag'}`, () => {
        const command = adapter.buildCommand(makeOptions({ cwd: tempDir, projectRoot: tempDir, permissionMode: mode, prompt: 'go' }));
        if (flag) expect(command).toContain(` ${flag} `);
        const flagCount = (command.match(/--use-spec|--auto /g) ?? []).length;
        expect(flagCount).toBe(flag ? 1 : 0);
        expect(command).not.toContain('--skip-permissions-unsafe');
        // The flags come before the prompt, which is the last argument.
        expect(command.endsWith('go') || command.endsWith('"go"') || command.endsWith("'go'")).toBe(true);
      });
    }

    it('offers each mode the builder maps, and Default first by default', () => {
      expect(adapter.permissions.map((entry) => entry.mode)).toEqual(['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions']);
      expect(adapter.defaultPermission).toBe('default');
    });
  });

  describe('buildCommand - the Agent Browser system prompt', () => {
    it('appends the browser policy only while the Agent Browser is on', () => {
      const on = adapter.buildCommand(makeOptions({ cwd: tempDir, projectRoot: tempDir, prompt: 'go', shell: 'bash', browserAutomationEnabled: true }));
      const off = adapter.buildCommand(makeOptions({ cwd: tempDir, projectRoot: tempDir, prompt: 'go', shell: 'bash', browserAutomationEnabled: false }));
      expect(on).toContain('--append-system-prompt');
      expect(on).toContain(BROWSER_POLICY_PROMPT.slice(0, 40));
      expect(off).not.toContain('--append-system-prompt');
    });

    it('joins a Design agent\'s prompt with it into one flag', () => {
      const command = adapter.buildCommand(makeOptions({
        cwd: tempDir, projectRoot: tempDir, prompt: 'go', shell: 'bash', browserAutomationEnabled: true, systemPrompt: 'You only draw.\nNever write code.',
      }));
      expect(command.match(/--append-system-prompt/g)).toHaveLength(1);
      expect(command).toContain(`You only draw. Never write code. ${BROWSER_POLICY_PROMPT.slice(0, 40)}`);
    });
  });

  describe('buildCommand - shell-aware quoting', () => {
    it('replaces double quotes in prompt for PowerShell', () => {
      const command = adapter.buildCommand(makeOptions({
        cwd: tempDir,
        projectRoot: tempDir,
        prompt: 'fix the "bug" here',
        shell: 'powershell',
      }));
      expect(command).not.toContain('"bug"');
      expect(command).toContain("'bug'");
    });

    it('preserves double quotes in prompt for bash', () => {
      const command = adapter.buildCommand(makeOptions({
        cwd: tempDir,
        projectRoot: tempDir,
        prompt: 'fix the "bug" here',
        shell: 'bash',
      }));
      expect(command).toContain('"bug"');
    });
  });

  describe('runtime strategy', () => {
    it('detects activity from the hooks, and ends a turn an Esc left open on the idle input box', () => {
      expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
      expect(adapter.runtime.idlePromptEndsOpenTurn).toBe(true);
    });

    it('captures the session id from the SessionStart hook, with the folder scan as fallback', () => {
      expect(adapter.runtime.sessionId!.fromHook).toBeTypeOf('function');
      expect(adapter.runtime.sessionId!.fromFilesystem).toBeTypeOf('function');
      const sessionStart = fs.readFileSync(path.join(FIXTURES, 'droid-0.218.0-session-start.json'), 'utf-8');
      expect(adapter.runtime.sessionId!.fromHook!(sessionStart)).toBe('00000000-0000-4000-8000-9422fe9dcf40');
    });

    it('reads the hooks\' events.jsonl through statusFile, with no status line to parse', () => {
      expect(adapter.runtime.statusFile?.isFullRewrite).toBe(false);
      expect(adapter.runtime.statusFile?.parseStatus('{"model":"x"}')).toBeNull();
    });
  });

  describe('detectFirstOutput', () => {
    it('returns true on cursor-hide ANSI sequence', () => {
      expect(adapter.detectFirstOutput('\x1b[?25l')).toBe(true);
      expect(adapter.detectFirstOutput('prefix\x1b[?25lsuffix')).toBe(true);
    });

    it('returns false on plain text', () => {
      expect(adapter.detectFirstOutput('hello world')).toBe(false);
      expect(adapter.detectFirstOutput('')).toBe(false);
    });
  });

  describe('exit sequence', () => {
    it('emits Ctrl+C followed by /quit', () => {
      const sequence = adapter.getExitSequence();
      expect(sequence).toEqual(['\x03', '/quit\r']);
    });
  });

  describe('removeHooks / ensureTrust', () => {
    it('both run without throwing on a directory with no Kangentic config', async () => {
      expect(() => adapter.removeHooks(tempDir)).not.toThrow();
      expect(() => adapter.removeHooks(tempDir, 'session-x')).not.toThrow();
      await expect(adapter.ensureTrust(tempDir)).resolves.toBeUndefined();
    });
  });

  describe('Kangentic MCP wiring', () => {
    const URL = 'http://127.0.0.1:5555/mcp/project-123/sess-xyz';
    const TOKEN = 'secret-token';

    const configPath = () => path.join(tempDir, '.factory', 'mcp.json');
    const readConfig = () => JSON.parse(fs.readFileSync(configPath(), 'utf-8'));

    const build = (overrides: Partial<SpawnCommandOptions> = {}) =>
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        mcpServerEnabled: true,
        mcpServerUrl: URL,
        mcpServerToken: TOKEN,
        ...overrides,
      }));

    const RELAY_ENTRY = { type: 'stdio', command: 'node', args: [expect.stringMatching(/mcp-relay-bridge\.js$/)] };
    const HTTP_ENTRY = { type: 'http', url: URL, headers: { 'X-Kangentic-Token': '${KANGENTIC_MCP_TOKEN}' } };

    it('writes a relay into .factory/mcp.json, and gives the session its URL and token in its environment', () => {
      // The file lives inside the user's repo and is shared by the folder's sessions, so neither may land there.
      build();
      expect(readConfig().mcpServers.kangentic).toEqual(RELAY_ENTRY);
      const text = fs.readFileSync(configPath(), 'utf-8');
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(URL);
      expect(adapter.buildEnv(makeOptions({
        cwd: tempDir,
        mcpServerEnabled: true,
        mcpServerUrl: URL,
        mcpServerToken: TOKEN,
      }))).toEqual({ KANGENTIC_MCP_URL: URL, KANGENTIC_MCP_TOKEN: TOKEN });
    });

    it('leaves the file alone for a second session in the folder, which reaches its own URL', () => {
      build({ ptySessionId: 'session-a' });
      const longAgo = new Date('2026-01-01T00:00:00Z');
      fs.utimesSync(configPath(), longAgo, longAgo);

      const second = { ptySessionId: 'session-b', mcpServerUrl: 'http://127.0.0.1:5555/mcp/project-123/sess-two' };
      build(second);

      expect(fs.statSync(configPath()).mtimeMs).toBe(longAgo.getTime());
      expect(adapter.buildEnv(makeOptions({ cwd: tempDir, mcpServerToken: TOKEN, ...second })))
        .toMatchObject({ KANGENTIC_MCP_URL: second.mcpServerUrl });
    });

    it('gives a computer with no node the URL entry, and says why its agent cannot run a workflow', () => {
      hookNode.state = 'no';
      build();
      expect(readConfig().mcpServers.kangentic).toEqual(HTTP_ENTRY);
      expect(adapter.kangenticMcpBlockedReason(tempDir)).toContain('Node.js');
      // A distro or a host runs the relay with `sh`.
      expect(adapter.kangenticMcpBlockedReason(tempDir, { kind: 'ssh' } as CliTarget)).toBeNull();
    });

    it('does not replace a running session\'s relay while the node lookup has no answer', () => {
      hookNode.state = 'unknown';
      build();
      expect(readConfig().mcpServers.kangentic).toEqual(HTTP_ENTRY);

      hookNode.state = 'yes';
      build();
      hookNode.state = 'unknown';
      build({ mcpServerUrl: 'http://127.0.0.1:5555/mcp/project-123/sess-two' });
      expect(readConfig().mcpServers.kangentic).toEqual(RELAY_ENTRY);
      expect(adapter.kangenticMcpBlockedReason(tempDir)).toBeNull();
    });

    it('rewrites a leftover URL entry to this session\'s URL while the node lookup has no answer', () => {
      hookNode.state = 'unknown';
      build();
      expect(readConfig().mcpServers.kangentic).toEqual(HTTP_ENTRY);

      const secondUrl = 'http://127.0.0.1:5555/mcp/project-123/sess-two';
      build({ mcpServerUrl: secondUrl });
      expect(readConfig().mcpServers.kangentic).toEqual({ ...HTTP_ENTRY, url: secondUrl });
    });

    it('waits for the node lookup before a spawn builds its command, on this computer only', async () => {
      await adapter.ensureTrust(tempDir);
      expect(hookNode.awaits).toBe(1);
      await adapter.ensureTrust(tempDir, { kind: 'ssh' } as CliTarget);
      expect(hookNode.awaits).toBe(1);
    });

    it('keeps the token out of the command line too', () => {
      expect(build()).not.toContain(TOKEN);
    });

    it('preserves user-defined servers and restores them on cleanup', () => {
      fs.mkdirSync(path.join(tempDir, '.factory'), { recursive: true });
      fs.writeFileSync(
        configPath(),
        JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'http://example.test/mcp' } } }),
      );
      build();
      expect(readConfig().mcpServers.linear).toBeDefined();

      adapter.removeHooks(tempDir);
      expect(readConfig().mcpServers).toEqual({
        linear: { type: 'http', url: 'http://example.test/mcp' },
      });
    });

    it('removes the file entirely when only our entry was in it', () => {
      build();
      adapter.removeHooks(tempDir);
      expect(fs.existsSync(configPath())).toBe(false);
    });

    it('keeps the config alive until the last session in the same cwd releases', () => {
      // .factory/mcp.json is project-shared. A project with no worktree
      // configured runs every task in the project root, so an exiting session
      // must not strip the entry out from under a running sibling.
      build({ taskId: 'task-a', ptySessionId: 'session-a' });
      build({ taskId: 'task-b', ptySessionId: 'session-b' });

      adapter.removeHooks(tempDir, 'session-a');
      expect(fs.existsSync(configPath())).toBe(true);

      adapter.removeHooks(tempDir, 'session-b');
      expect(fs.existsSync(configPath())).toBe(false);
    });

    it('an older session of the same task releasing late keeps the newer session\'s entry', () => {
      // A killed young session's PTY exits up to the grace after the task's
      // next session started; its late release must not strip the entry.
      build({ taskId: 'task-a', ptySessionId: 'old-session' });
      build({ taskId: 'task-a', ptySessionId: 'new-session' });

      adapter.removeHooks(tempDir, 'old-session');
      expect(fs.existsSync(configPath())).toBe(true);

      adapter.removeHooks(tempDir, 'new-session');
      expect(fs.existsSync(configPath())).toBe(false);
    });

    it('is idempotent when the same session releases twice', () => {
      // session-manager calls removeHooks explicitly in suspend() and again
      // from the PTY onExit handler.
      build({ taskId: 'task-a', ptySessionId: 'session-a' });
      adapter.removeHooks(tempDir, 'session-a');
      expect(() => adapter.removeHooks(tempDir, 'session-a')).not.toThrow();
      expect(fs.existsSync(configPath())).toBe(false);
    });

    it('writes nothing when disabled or incompletely configured', () => {
      for (const overrides of [
        { mcpServerEnabled: false },
        { mcpServerUrl: undefined },
        { mcpServerToken: undefined },
      ]) {
        build(overrides);
        expect(fs.existsSync(configPath())).toBe(false);
      }
    });

    it('buildEnv returns null when disabled or incompletely configured', () => {
      for (const overrides of [
        { mcpServerEnabled: false },
        { mcpServerUrl: undefined },
        { mcpServerToken: undefined },
      ]) {
        expect(adapter.buildEnv(makeOptions({
          cwd: tempDir,
          mcpServerEnabled: true,
          mcpServerUrl: URL,
          mcpServerToken: TOKEN,
          ...overrides,
        }))).toBeNull();
      }
    });
  });

  describe('git-exclude seeding', () => {
    const excludePath = () => path.join(tempDir, '.git', 'info', 'exclude');

    const build = (overrides: Partial<SpawnCommandOptions> = {}) =>
      adapter.buildCommand(makeOptions({
        cwd: tempDir,
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:5555/mcp/project-123/sess-xyz',
        mcpServerToken: 'secret-token',
        ...overrides,
      }));

    beforeEach(() => {
      fs.mkdirSync(path.join(tempDir, '.git'), { recursive: true });
    });

    it('seeds .factory/mcp.json and .kangentic/ when Kangentic creates the file', () => {
      build();
      const content = fs.readFileSync(excludePath(), 'utf-8');
      expect(content).toContain('.factory/mcp.json');
      expect(content).toContain('.kangentic/');
    });

    it('never excludes a pre-existing user mcp.json (created-by-us carve-out)', () => {
      // Also pins the seed-BEFORE-write ordering: after the build the merged
      // file always exists, so a post-write existence check could never
      // distinguish the user's file from ours.
      fs.mkdirSync(path.join(tempDir, '.factory'), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, '.factory', 'mcp.json'),
        JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'http://example.test/mcp' } } }),
      );
      build();
      const content = fs.readFileSync(excludePath(), 'utf-8');
      expect(content).not.toContain('.factory/mcp.json');
      expect(content).toContain('.kangentic/');
    });

    it('seeds nothing when MCP wiring is disabled', () => {
      build({ mcpServerEnabled: false });
      expect(fs.existsSync(excludePath())).toBe(false);
    });
  });

  describe('interpolateTemplate', () => {
    it('replaces {{key}} placeholders', () => {
      const result = adapter.interpolateTemplate(
        'Fix {{issue}} in {{file}}',
        { issue: 'bug-123', file: 'main.ts' },
      );
      expect(result).toBe('Fix bug-123 in main.ts');
    });
  });
});

describe('Droid session-id capture', () => {
  describe('cwdToSessionSlug', () => {
    it('replaces Windows drive colon and backslashes with dashes', () => {
      const slug = cwdToSessionSlug('C:\\Users\\dev\\project');
      expect(slug).toBe('-C-Users-dev-project');
    });

    it('produces a leading-dash slug for POSIX absolute paths', () => {
      const slug = cwdToSessionSlug('/home/dev/project');
      expect(slug).toBe('-home-dev-project');
    });

    it('matches the empirical Droid 0.109 layout for nested temp paths', () => {
      // Empirically confirmed via probe-droid.js:
      //   `~/.factory/sessions/-C-Users-dev-AppData-Local-Temp-...-project-c/`
      const slug = cwdToSessionSlug('C:\\Users\\dev\\AppData\\Local\\Temp\\foo\\project-c');
      expect(slug).toBe('-C-Users-dev-AppData-Local-Temp-foo-project-c');
    });
  });

  describe('captureSessionIdFromFilesystem', () => {
    let fakeHome: string;

    beforeEach(() => {
      fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-droid-fakehome-'));
      // Redirect os.homedir() so the capture helper looks under
      // <fakeHome>/.factory/sessions/ instead of the user's real
      // home dir. vi.spyOn keeps the typed surface intact and
      // restores cleanly via vi.restoreAllMocks().
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(fakeHome, { recursive: true, force: true });
    });

    it('captures the UUID from a fresh <uuid>.jsonl in the cwd-keyed dir', async () => {
      const cwd = path.join(os.tmpdir(), 'project-alpha');
      const slugDir = path.join(fakeHome, '.factory', 'sessions', cwdToSessionSlug(cwd));
      fs.mkdirSync(slugDir, { recursive: true });
      const uuid = 'aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee';
      fs.writeFileSync(path.join(slugDir, `${uuid}.jsonl`), '{"type":"session_start"}\n');

      const captured = await captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 1000),
        cwd,
        maxAttempts: 2,
      });
      expect(captured).toBe(uuid);
    });

    it('ignores sidecar files like <uuid>.settings.json', async () => {
      const cwd = path.join(os.tmpdir(), 'project-beta');
      const slugDir = path.join(fakeHome, '.factory', 'sessions', cwdToSessionSlug(cwd));
      fs.mkdirSync(slugDir, { recursive: true });
      const uuid = 'bbbb2222-bbbb-cccc-dddd-eeeeeeeeeeee';
      fs.writeFileSync(path.join(slugDir, `${uuid}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(slugDir, `${uuid}.settings.json`), '{}');
      // A non-UUID file should also be ignored.
      fs.writeFileSync(path.join(slugDir, 'README.md'), 'noise');

      const captured = await captureSessionIdFromFilesystem({
        spawnedAt: new Date(Date.now() - 1000),
        cwd,
        maxAttempts: 2,
      });
      expect(captured).toBe(uuid);
    });

    it('returns null when no candidate file exists in time', async () => {
      const cwd = path.join(os.tmpdir(), 'project-empty');
      const captured = await captureSessionIdFromFilesystem({
        spawnedAt: new Date(),
        cwd,
        maxAttempts: 2,
      });
      expect(captured).toBeNull();
    });

    it('rejects files older than (spawnedAt - 30s)', async () => {
      const cwd = path.join(os.tmpdir(), 'project-stale');
      const slugDir = path.join(fakeHome, '.factory', 'sessions', cwdToSessionSlug(cwd));
      fs.mkdirSync(slugDir, { recursive: true });
      const uuid = 'cccc3333-bbbb-cccc-dddd-eeeeeeeeeeee';
      const filePath = path.join(slugDir, `${uuid}.jsonl`);
      fs.writeFileSync(filePath, '{}');
      const past = new Date(Date.now() - 5 * 60_000);
      fs.utimesSync(filePath, past, past);

      const captured = await captureSessionIdFromFilesystem({
        spawnedAt: new Date(),
        cwd,
        maxAttempts: 1,
      });
      expect(captured).toBeNull();
    });
  });

  describe('locateSessionFile', () => {
    let fakeHome: string;

    beforeEach(() => {
      fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-droid-locate-home-'));
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(fakeHome, { recursive: true, force: true });
    });

    it('returns the absolute path when <uuid>.jsonl exists in the cwd-keyed dir', async () => {
      const cwd = path.join(os.tmpdir(), 'project-locate');
      const slugDir = path.join(fakeHome, '.factory', 'sessions', cwdToSessionSlug(cwd));
      fs.mkdirSync(slugDir, { recursive: true });
      const uuid = 'dddd4444-bbbb-cccc-dddd-eeeeeeeeeeee';
      const expected = path.join(slugDir, `${uuid}.jsonl`);
      fs.writeFileSync(expected, '{}');

      const located = await locateSessionFile({ agentSessionId: uuid, cwd, maxAttempts: 1 });
      expect(located).toBe(expected);
    });

    it('returns null when the file never appears within the polling budget', async () => {
      const cwd = path.join(os.tmpdir(), 'project-missing');
      const located = await locateSessionFile({
        agentSessionId: 'eeee5555-bbbb-cccc-dddd-eeeeeeeeeeee',
        cwd,
        maxAttempts: 1,
      });
      expect(located).toBeNull();
    });
  });
});

// ── DroidDetector.parseVersion ───────────────────────────────────────────────
//
// DroidDetector passes a parseVersion callback to AgentDetector that strips
// the optional "droid " product prefix from raw --version output. The lambda
// is inline in the constructor but its behaviour is the contract we lock in
// here. We test it via the exported DroidDetector class's internal config,
// accessed by casting to the known private field shape, rather than reaching
// for module-level vi.mock (which warns when called inside it() blocks).
//
// The cast approach is a deliberate tradeoff: it couples the test to the
// private field name, but that field is stable across all AgentDetector
// subclasses (it's always `config.parseVersion`). The alternative of mocking
// `execVersion` at the module level would pull in 3 extra describe blocks
// with hoisted mocks that affect other tests in the file.

type DetectorPrivate = {
  config: {
    parseVersion(raw: string): string | null;
  };
};

describe('DroidDetector - parseVersion', () => {
  let parseVersion: (raw: string) => string | null;

  beforeEach(() => {
    const detector = new DroidDetector();
    parseVersion = (detector as unknown as DetectorPrivate).config.parseVersion;
  });

  it('strips the "droid " prefix from "droid 1.2.3"', () => {
    expect(parseVersion('droid 1.2.3')).toBe('1.2.3');
  });

  it('strips prefix case-insensitively ("Droid 0.109.1")', () => {
    expect(parseVersion('Droid 0.109.1')).toBe('0.109.1');
  });

  it('passes a bare semver "1.2.3" through unchanged', () => {
    expect(parseVersion('1.2.3')).toBe('1.2.3');
  });

  it('returns null for an empty string', () => {
    expect(parseVersion('')).toBeNull();
  });

  it('returns null for a whitespace-only string', () => {
    expect(parseVersion('   ')).toBeNull();
  });
});

// ── Agent Registry - droid ───────────────────────────────────────────────────

describe('Agent Registry - droid', () => {
  it('has droid adapter registered', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    expect(agentRegistry.has('droid')).toBe(true);
  });

  it('getOrThrow returns a DroidAdapter instance with correct name and sessionType', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    const adapter = agentRegistry.getOrThrow('droid');
    expect(adapter.name).toBe('droid');
    expect(adapter.sessionType).toBe('droid_agent');
  });

  it('getBySessionType("droid_agent") resolves to the droid adapter', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    const adapter = agentRegistry.getBySessionType('droid_agent');
    expect(adapter).toBeDefined();
    expect(adapter!.name).toBe('droid');
  });

  it('list() contains "droid"', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    expect(agentRegistry.list()).toContain('droid');
  });
});

// ── liveTelemetryUnsupported capability ─────────────────────────────────────
//
// Droid 0.109.x has no per-session telemetry channel Kangentic can subscribe
// to. The adapter declares a static `liveTelemetryUnsupported` affordance so
// ContextBar can render a static pill instead of an indefinite spinner.
// These assertions lock in: (a) the field is defined, (b) the label is a
// non-empty string, (c) the tooltip title contains the "Droid" product-name
// marker so an accidental field-clear is caught.

describe('DroidAdapter - liveTelemetryUnsupported', () => {
  it('is defined on the adapter instance', () => {
    const adapter = new DroidAdapter();
    expect(adapter.liveTelemetryUnsupported).toBeDefined();
  });

  it('unavailableLabel is a non-empty string', () => {
    const adapter = new DroidAdapter();
    const label = adapter.liveTelemetryUnsupported?.unavailableLabel;
    expect(typeof label).toBe('string');
    expect(label!.length).toBeGreaterThan(0);
  });

  it('unavailableTitle contains "Droid" so an empty-field refactor is caught', () => {
    const adapter = new DroidAdapter();
    const title = adapter.liveTelemetryUnsupported?.unavailableTitle;
    expect(typeof title).toBe('string');
    expect(title).toContain('Droid');
  });
});

// ── agent-display-name - droid entry ────────────────────────────────────────

describe('agent-display-name - droid entry', () => {
  it('agentDisplayName returns "Droid" for "droid"', () => {
    expect(agentDisplayName('droid')).toBe('Droid');
  });

  it('agentShortName returns "Droid" for "droid"', () => {
    expect(agentShortName('droid')).toBe('Droid');
  });

  it('agentInstallUrl returns the Factory docs URL for "droid"', () => {
    expect(agentInstallUrl('droid')).toBe('https://docs.factory.ai/cli/getting-started/overview');
  });
});

// ── headless model and effort flags ────────────────────────────────────────

describe('droidExecModelArgs', () => {
  it('passes --model and -r only when set, since an empty value is an error', () => {
    expect(droidExecModelArgs('claude-opus-5', 'high')).toEqual(['--model', 'claude-opus-5', '-r', 'high']);
    expect(droidExecModelArgs('claude-opus-5', null)).toEqual(['--model', 'claude-opus-5']);
    expect(droidExecModelArgs(null, 'high')).toEqual(['-r', 'high']);
    expect(droidExecModelArgs(undefined, '')).toEqual([]);
  });
});

// ── SessionStart session id ────────────────────────────────────────────────

describe('parseDroidSessionIdFromHook', () => {
  const sessionStart = fs.readFileSync(path.join(FIXTURES, 'droid-0.218.0-session-start.json'), 'utf-8');

  it('reads session_id from the 0.218.0 SessionStart payload', () => {
    expect(parseDroidSessionIdFromHook(sessionStart)).toBe('00000000-0000-4000-8000-9422fe9dcf40');
  });

  it('still reads it from a payload the event bridge cut short', () => {
    // The bridge stores at most 2048 characters of the payload; a long transcript_path can cut it mid-string.
    expect(parseDroidSessionIdFromHook(sessionStart.slice(0, 200))).toBe('00000000-0000-4000-8000-9422fe9dcf40');
  });

  it('returns null for a subagent\'s start, whole or cut short', () => {
    const subagentStart = hookPayloads('background-subagent').find((payload) => payload.includes('calling_session_id'))!;
    expect(parseDroidSessionIdFromHook(subagentStart)).toBeNull();
    expect(parseDroidSessionIdFromHook(subagentStart.slice(0, -10))).toBeNull();
  });

  it('returns null for a payload with no usable id', () => {
    expect(parseDroidSessionIdFromHook('{"hook_event_name":"SessionStart"}')).toBeNull();
    expect(parseDroidSessionIdFromHook('{"session_id":"abc123"}')).toBeNull();
    expect(parseDroidSessionIdFromHook('{"session_id":42}')).toBeNull();
    expect(parseDroidSessionIdFromHook('not json')).toBeNull();
    expect(parseDroidSessionIdFromHook('')).toBeNull();
  });
});

describe('parseDroidSessionStart', () => {
  it('follows /clear to its new conversation, so a later resume reopens that one', () => {
    const cleared = hookPayloads('clear').find((payload) => payload.includes('"SessionStart"'))!;
    expect(parseDroidSessionStart(cleared)).toEqual({
      agentSessionId: JSON.parse(cleared).session_id, movesConversation: true, inBackgroundSession: false,
    });
  });

  it('follows an in-TUI resume and a compaction too, and moves nothing when the payload names no source', () => {
    // Built from the captured `clear` start. `compact` is documented by Factory, not captured.
    const cleared = hookPayloads('clear').find((payload) => payload.includes('"SessionStart"'))!;
    const withSource = (source: string | undefined): string => {
      const payload = JSON.parse(cleared) as Record<string, unknown>;
      if (source === undefined) delete payload.source;
      else payload.source = source;
      return JSON.stringify(payload);
    };
    for (const source of ['resume', 'compact']) {
      expect(parseDroidSessionStart(withSource(source))?.movesConversation).toBe(true);
    }
    const sourceless = parseDroidSessionStart(withSource(undefined));
    expect(sourceless?.agentSessionId).toBe(JSON.parse(cleared).session_id);
    expect(sourceless?.movesConversation).toBe(false);
  });

  it('moves nothing for a launch, and reads nothing from a subagent\'s start', () => {
    const [launch] = hookPayloads('text-turn');
    expect(parseDroidSessionStart(launch)?.movesConversation).toBe(false);
    for (const scenario of ['background-subagent', 'subagent-resumed']) {
      const starts = hookPayloads(scenario).filter((payload) => payload.includes('calling_session_id') && payload.includes('"SessionStart"'));
      expect(starts.length).toBeGreaterThan(0);
      for (const start of starts) expect(parseDroidSessionStart(start)).toBeNull();
    }
  });

  it('is what the adapter follows', () => {
    const runtime = new DroidAdapter().runtime;
    expect(runtime.statusFile?.parseSessionStart).toBe(parseDroidSessionStart);
    expect(runtime.sessionId?.followsSessionStartMoves).toBe(true);
  });
});

// ── browser servers ────────────────────────────────────────────────────────

describe('droidBrowserServerNames', () => {
  let home: string;
  let project: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-droid-home-'));
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-droid-project-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  /** A place whose home is the temp folder, so the user file is read from there. */
  function placeAt(homeDirectory: string): CliTarget {
    return {
      kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.local/bin/droid',
      facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: homeDirectory, uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'mirrored' },
    };
  }

  function writeMcp(folder: string, servers: Record<string, unknown>): void {
    fs.mkdirSync(path.join(folder, '.factory'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.factory', 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  }

  it('finds browser servers in the user and project mcp.json, by package or name', () => {
    writeMcp(home, { pw: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@latest'] }, linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } });
    writeMcp(project, { 'chrome-devtools': { command: 'npx', args: ['chrome-devtools-mcp'] }, kangentic: { type: 'http', url: 'http://127.0.0.1:1/mcp' } });
    expect(droidBrowserServerNames({ cwd: project, place: placeAt(home) }).sort()).toEqual(['chrome-devtools', 'pw']);
  });

  it('is empty when neither file exists or parses', () => {
    fs.mkdirSync(path.join(project, '.factory'));
    fs.writeFileSync(path.join(project, '.factory', 'mcp.json'), '{ not json');
    expect(droidBrowserServerNames({ cwd: project, place: placeAt(home) })).toEqual([]);
  });
});
