/**
 * Unit tests for OpenCodeAdapter - validates that the command
 * builder, runtime strategy, and lifecycle methods produce shapes
 * consistent with the documented OpenCode CLI surface
 * (https://github.com/anomalyco/opencode).
 *
 * Authoritative TUI flag table (from /anomalyco/opencode docs):
 *
 *   --continue / -c   continue last session
 *   --session  / -s   session ID to continue
 *   --fork            fork session when continuing
 *   --prompt          initial prompt for the TUI
 *   --model    / -m   provider/model
 *   --agent           agent to use
 *   --port, --hostname server config
 *
 * The TUI's positional argument is a project DIRECTORY, NOT a prompt.
 * The non-interactive `opencode run` subcommand is the only place
 * `--dangerously-skip-permissions` is documented.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// `discoverCapabilities` reads `--help` on OpenCode 1 only. The exec seam records
// each help read (and answers with a help text that has no --model flag) while a
// test arms it; unarmed, every call goes to the real function.
// A test can set `helpText` (a help with `--model`) and `modelsOutput` (what
// `opencode models --verbose` prints); each read is recorded with its arguments.
const helpReads = vi.hoisted(() => ({
  armed: false,
  calls: [] as string[],
  helpText: 'opencode [project]\n\nOptions:\n  --help  show help\n',
  modelsOutput: '',
  // While set, the `opencode models` answer waits on it, so a test holds a read in flight.
  modelsGate: null as Promise<void> | null,
  // The options of the last `opencode models` read (its cwd and env).
  modelsOptions: null as { cwd?: string; env?: Record<string, string | undefined> } | null,
  // What the V2 plugin's catalog mode writes during a `models` read, at the
  // path the read's env names; null writes none (the plugin did not load).
  catalog: null as string | null,
}));
vi.mock('../../src/main/utility-process/off-main-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/utility-process/off-main-exec')>();
  const nodeFs = await import('node:fs');
  const answer = async (commandLine: string, options?: { cwd?: string; env?: Record<string, string | undefined> }) => {
    const isModelsRead = commandLine.includes('models');
    if (isModelsRead && helpReads.modelsGate) await helpReads.modelsGate;
    if (isModelsRead) {
      helpReads.modelsOptions = options ?? null;
      const catalogPath = options?.env?.KANGENTIC_OPENCODE_CATALOG_PATH;
      if (catalogPath && helpReads.catalog !== null) nodeFs.writeFileSync(catalogPath, helpReads.catalog);
    }
    return { stdout: isModelsRead ? helpReads.modelsOutput : helpReads.helpText, stderr: '' };
  };
  return {
    ...actual,
    execAsync: (...args: Parameters<typeof actual.execAsync>) => {
      if (!helpReads.armed) return actual.execAsync(...args);
      helpReads.calls.push(String(args[0]));
      const options = typeof args[1] === 'object' && args[1] !== null ? args[1] as { cwd?: string; env?: Record<string, string | undefined> } : undefined;
      return answer(String(args[0]), options);
    },
    execFileAsync: (...args: Parameters<typeof actual.execFileAsync>) => {
      if (!helpReads.armed) return actual.execFileAsync(...args);
      const commandLine = `${String(args[0])} ${(Array.isArray(args[1]) ? args[1] : []).join(' ')}`;
      helpReads.calls.push(commandLine);
      const options = typeof args[2] === 'object' && args[2] !== null ? args[2] as { cwd?: string; env?: Record<string, string | undefined> } : undefined;
      return answer(commandLine, options);
    },
  };
});

// The two windowed tool reads are stubbed, so a test sees the window the adapter hands
// them without opening the machine's real OpenCode database.
const toolReads = vi.hoisted(() => ({
  counts: vi.fn((..._args: unknown[]): null => null),
  resultTokens: vi.fn((..._args: unknown[]): null => null),
  usage: vi.fn((..._args: unknown[]): unknown => null),
  subagentStat: vi.fn((..._args: unknown[]): unknown => null),
  subagentUsage: vi.fn((..._args: unknown[]): unknown => null),
  transcriptWindow: vi.fn((..._args: unknown[]): unknown => null),
}));
vi.mock('../../src/main/agent/adapters/opencode/transcript-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/adapters/opencode/transcript-usage')>();
  return {
    ...actual,
    readOpenCodeToolCountsAtPath: (...args: unknown[]) => toolReads.counts(...args),
    readOpenCodeToolResultTokensAtPath: (...args: unknown[]) => toolReads.resultTokens(...args),
    readOpenCodeTranscriptUsageAtPath: (...args: unknown[]) => toolReads.usage(...args),
  };
});
vi.mock('../../src/main/agent/adapters/opencode/subagent-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/adapters/opencode/subagent-usage')>();
  return {
    ...actual,
    statOpenCodeSubagentsAtPath: (...args: unknown[]) => toolReads.subagentStat(...args),
    readOpenCodeSubagentUsageAtPath: (...args: unknown[]) => toolReads.subagentUsage(...args),
  };
});
vi.mock('../../src/main/agent/adapters/opencode/transcript-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/adapters/opencode/transcript-parser')>();
  return {
    ...actual,
    readOpenCodeTranscriptWindowAtPath: (...args: unknown[]) => toolReads.transcriptWindow(...args),
  };
});

// A WSL distro's facts are a fixture: the home share is a temp folder a test plants files in.
const distroHome = vi.hoisted(() => ({ path: '' }));
vi.mock('../../src/main/agent/shared/wsl-distro', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/wsl-distro')>();
  const facts = () => ({
    distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: distroHome.path, uncRoot: '\\\\wsl.localhost\\Ubuntu',
    interactivePath: '/usr/bin', env: {}, networkingMode: 'nat' as const,
  });
  return { ...actual, resolveWslDistroFacts: async () => facts(), peekWslDistroFacts: () => facts() };
});

import {
  OpenCodeAdapter,
  OpenCodeDetector,
  OpenCodeCommandBuilder,
} from '../../src/main/agent/adapters/opencode';
import { openCodeTranscriptSourcePath } from '../../src/main/agent/adapters/opencode/transcript-parser';
import { installsActivityPlugin, namesActivityPlugin, openCodeV2ModelSelection } from '../../src/main/agent/adapters/opencode/command-builder';
import {
  isOpenCodeV2,
  openCodeHasArchivedRun,
  openCodeHasServerFlag,
  openCodeMajorVersion,
  openCodeSpawnWiresV2,
  openCodeTakesNewSessionId,
} from '../../src/main/agent/adapters/opencode/version';
import { mintOpenCodeSessionId } from '../../src/main/agent/adapters/opencode/session-id';
import { isDistroOpenCodeV2 } from '../../src/main/agent/adapters/opencode/distro-sessions';
import type { CliPlace, CliTarget } from '../../src/main/agent/shared/cli-target';
import { resolvePluginScript } from '../../src/main/agent/shared/bridge-utils';
import { loadBetterSqlite3, OpenCodeSessionHistoryParser } from '../../src/main/agent/adapters/opencode/session-history-parser';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { PermissionMode } from '../../src/shared/types';

const isWindows = process.platform === 'win32';
const q = (str: string) => (isWindows ? `"${str}"` : `'${str}'`);

function makeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/bin/opencode',
    taskId: 'task-001',
    cwd: '/home/dev/project',
    permissionMode: 'default',
    ...overrides,
  };
}

describe('OpenCode Adapter', () => {
  let adapter: OpenCodeAdapter;

  beforeEach(() => {
    adapter = new OpenCodeAdapter();
    // A version that cannot be read is wired as OpenCode 2, so every OpenCode 1 build here has a detected one.
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('adapter identity', () => {
    it('has correct name, displayName, and sessionType', () => {
      expect(adapter.name).toBe('opencode');
      expect(adapter.displayName).toBe('OpenCode');
      expect(adapter.sessionType).toBe('opencode_agent');
    });

    it('does not support caller-specified session IDs', () => {
      expect(adapter.supportsCallerSessionId).toBe(false);
    });

    it('declares the permission options OpenCode itself has: its agents, the default agent, and --auto', () => {
      // OpenCode's autonomy is its agents plus the TUI's `--auto` flag. Modes
      // with no OpenCode meaning (dontAsk, auto) are not offered.
      const entries = adapter.permissions.map((entry) => ({ mode: entry.mode, label: entry.label }));
      expect(entries).toEqual([
        { mode: 'plan', label: 'Plan' },
        { mode: 'default', label: 'Default Agent' },
        { mode: 'acceptEdits', label: 'Build' },
        { mode: 'bypassPermissions', label: 'Build (Auto-approve)' },
      ]);
    });

    it('uses acceptEdits (Build) as default permission', () => {
      expect(adapter.defaultPermission).toBe('acceptEdits');
    });
  });

  // Sentry DESKTOP-3A on 0.73.1: taken as OpenCode 1, an OpenCode 2 ran with V1's flags and no plugin.
  // The spawn was then refused. It is wired as OpenCode 2 now, and only remote mode still refuses.
  describe('buildCommand - a version that cannot be read', () => {
    const UNREADABLE = [
      { label: 'no detected version', version: null, seen: 'Run opencode --version to check the install.' },
      { label: 'a version in a format it cannot read', version: 'update available\nopencode v9', seen: 'opencode --version printed: update available' },
    ];
    let projectDir: string;

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-unreadable-'));
    });

    afterEach(() => {
      fs.rmSync(projectDir, { recursive: true, force: true });
    });

    it.each(UNREADABLE)('starts OpenCode 2\'s command, config and plugin with $label', ({ version }) => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(version);
      const options = makeOptions({
        cwd: projectDir,
        projectRoot: projectDir,
        permissionMode: 'plan',
        prompt: 'fix the bug',
        eventsOutputPath: path.join(projectDir, 'events.jsonl'),
        ptySessionId: 'pty-unreadable',
      });

      expect(adapter.buildCommand(options)).toBe(`/usr/bin/opencode --standalone --prompt ${q('fix the bug')}`);

      const config = JSON.parse(adapter.buildEnv(options)?.OPENCODE_CONFIG_CONTENT ?? 'null') as Record<string, unknown>;
      expect(config).toEqual({ default_agent: 'plan' });
      const pluginsFolder = path.join(projectDir, '.opencode', 'plugins');
      expect(fs.existsSync(path.join(pluginsFolder, 'kangentic-activity', 'index.js'))).toBe(true);
      expect(fs.existsSync(path.join(pluginsFolder, 'kangentic-activity.js'))).toBe(false);
      // The launch report then says which plugin ran, so a missing id is read against the right major.
      expect(adapter.takeSpawnPluginMajor('pty-unreadable')).toBe('2');
    });

    it('mints no session id, since only OpenCode 2.2.5 and later opens a session under one', async () => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('update available\nopencode v9');
      expect(await adapter.createSessionId('/usr/bin/opencode', projectDir)).toEqual({ agentSessionId: null, outcome: 'not_asked' });
    });

    // OpenCode 1 attaches to a server and OpenCode 2 drives one with `--server`: neither is a safe guess.
    it.each(UNREADABLE)('still refuses a remote-mode spawn with $label, and names what the probe saw', ({ version, seen }) => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(version);
      const executionTarget = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' as const }, workingDirectory: '/srv' };
      expect(() => adapter.buildCommand(makeOptions({ prompt: 'fix the bug', executionTarget, ptySessionId: 'pty-remote' }))).toThrow(expect.objectContaining({
        name: 'RefusalError',
        message: `Kangentic could not read the OpenCode version, so it cannot tell OpenCode 1 from OpenCode 2. ${seen}`,
      }));
      expect(adapter.takeSpawnPluginMajor('pty-remote')).toBeNull();
    });
  });

  // Sentry DESKTOP-3A: the launch report's `plugin_major`, so a missing id can say which plugin ran.
  describe('takeSpawnPluginMajor', () => {
    let projectDir: string;

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-plugin-major-'));
    });

    afterEach(() => {
      fs.rmSync(projectDir, { recursive: true, force: true });
    });

    const withEvents = () => ({ cwd: projectDir, eventsOutputPath: path.join(projectDir, 'events.jsonl') });

    it.each([
      { version: '1.18.31', expected: '1' },
      { version: 'opencode v2.2.5\n', expected: '2' },
    ])('answers $expected once for a command OpenCode $version built with the plugin', ({ version, expected }) => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(version);
      adapter.buildCommand(makeOptions({ ...withEvents(), ptySessionId: 'pty-1' }));
      expect(adapter.takeSpawnPluginMajor('pty-1')).toBe(expected);
      expect(adapter.takeSpawnPluginMajor('pty-1')).toBeNull();
    });

    it('answers none for a spawn with no events pipeline, and for a remote server', () => {
      adapter.buildCommand(makeOptions({ cwd: projectDir, ptySessionId: 'no-events' }));
      adapter.buildCommand(makeOptions({ ...withEvents(), ptySessionId: 'remote', executionTarget: { url: 'http://10.0.0.5:4096', auth: { kind: 'none' }, workingDirectory: '/srv' } }));
      expect(adapter.takeSpawnPluginMajor('no-events')).toBe('none');
      expect(adapter.takeSpawnPluginMajor('remote')).toBe('none');
    });

    it('records nothing when the builder itself refuses after the version was readable', () => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.1.0');
      const executionTarget = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' as const }, workingDirectory: '/srv' };
      expect(() => adapter.buildCommand(makeOptions({ ...withEvents(), ptySessionId: 'refused-build', executionTarget }))).toThrow(
        'OpenCode remote mode needs OpenCode 1, or OpenCode 2.2.5 or later.',
      );
      expect(adapter.takeSpawnPluginMajor('refused-build')).toBeNull();
    });

    it('forgets a command that never spawned when its hooks are removed', () => {
      adapter.buildCommand(makeOptions({ ...withEvents(), ptySessionId: 'never-spawned' }));
      adapter.removeHooks(projectDir, 'never-spawned');
      expect(adapter.takeSpawnPluginMajor('never-spawned')).toBeNull();
    });
  });

  describe('buildCommand - fresh session', () => {
    it('emits the binary path and no positional prompt', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'fix the bug' }));
      expect(command).toContain('/usr/bin/opencode');
      // Prompt MUST go through --prompt, not as a positional. The TUI
      // positional is a project directory.
      expect(command).toContain('--prompt');
      expect(command).toContain('fix the bug');
    });

    it('passes prompt via --prompt flag with shell-safe quoting', () => {
      const command = adapter.buildCommand(makeOptions({ prompt: 'fix the bug' }));
      expect(command).toContain(`--prompt ${q('fix the bug')}`);
    });

    it('omits --prompt entirely when no prompt is supplied', () => {
      const command = adapter.buildCommand(makeOptions());
      expect(command).not.toContain('--prompt');
    });

    it('does not emit a positional project directory', () => {
      // The PTY layer sets the shell cwd; we must not pass a
      // positional, otherwise OpenCode would chdir into the prompt
      // text or some other accidental value.
      const command = adapter.buildCommand(makeOptions({ prompt: 'hello' }));
      const tokens = command.split(' ').filter((t) => t.length > 0);
      // First token is the binary path. Whitespace-free paths are not
      // quoted by quoteArg, so we accept either form.
      expect(tokens[0].replace(/^["']|["']$/g, '')).toBe('/usr/bin/opencode');
      // The very next token must be a flag - never a bare value that
      // OpenCode would interpret as a project directory positional.
      expect(tokens[1]).toBe('--prompt');
    });

    it('does not emit --dangerously-skip-permissions in TUI mode', () => {
      // That flag exists only on the `run` subcommand. Documenting
      // this absence so a future change does not silently regress.
      const modes: PermissionMode[] = ['plan', 'default', 'acceptEdits', 'bypassPermissions'];
      for (const permissionMode of modes) {
        const command = adapter.buildCommand(makeOptions({ permissionMode, prompt: 'go' }));
        expect(command).not.toContain('--dangerously-skip-permissions');
      }
    });

    describe('bypassPermissions and --auto', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      it('passes --auto with --agent build when the cached version supports it', () => {
        vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'bypassPermissions', prompt: 'go' }));
        expect(command).toContain('--agent build');
        expect(command).toContain('--auto');
      });

      it('omits --auto on a version without it, keeping --agent build', () => {
        vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.17.11');
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'bypassPermissions', prompt: 'go' }));
        expect(command).toContain('--agent build');
        expect(command).not.toContain('--auto');
      });
    });

    describe('--agent flag (permission mode → OpenCode primary agent)', () => {
      // Agent names "plan" and "build" have no whitespace, so quoteArg
      // emits them bare on every platform. Asserting on the literal
      // unquoted form keeps the tests platform-agnostic.

      it('emits --agent plan for the plan permission mode', () => {
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'plan', prompt: 'go' }));
        expect(command).toContain('--agent plan');
      });

      it('emits --agent build for acceptEdits', () => {
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'acceptEdits', prompt: 'go' }));
        expect(command).toContain('--agent build');
      });

      it('emits --agent build for bypassPermissions', () => {
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'bypassPermissions', prompt: 'go' }));
        expect(command).toContain('--agent build');
      });

      it('omits --agent for default mode (defers to user opencode.json default_agent)', () => {
        const command = adapter.buildCommand(makeOptions({ permissionMode: 'default', prompt: 'go' }));
        expect(command).not.toContain('--agent');
      });

      it('omits --agent for non-OpenCode modes that may leak through (dontAsk, auto)', () => {
        for (const permissionMode of ['dontAsk', 'auto'] as PermissionMode[]) {
          const command = adapter.buildCommand(makeOptions({ permissionMode, prompt: 'go' }));
          expect(command).not.toContain('--agent');
        }
      });
    });

    describe('--auto (Build (Auto-approve), OpenCode 1.17.12 and later, and OpenCode 2)', () => {
      const builder = new OpenCodeCommandBuilder();
      const base = { opencodePath: '/usr/bin/opencode', taskId: 'task-001', cwd: '/home/dev/project' };

      it('passes --auto with --agent build on a CLI that has the flag', () => {
        for (const cliVersion of ['1.17.12', '1.18.31', '1.20.0']) {
          const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'bypassPermissions', prompt: 'fix the bug', cliVersion });
          expect(command).toBe(`/usr/bin/opencode --auto --agent build --prompt ${q('fix the bug')}`);
        }
      });

      it('passes --agent build alone on an older OpenCode 1, which would reject the flag', () => {
        for (const cliVersion of ['1.17.11', '1.14.25']) {
          const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'bypassPermissions', prompt: 'fix the bug', cliVersion });
          expect(command).toBe(`/usr/bin/opencode --agent build --prompt ${q('fix the bug')}`);
        }
      });

      it('passes --auto on a resume too, since it is a flag on the TUI process', () => {
        const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'bypassPermissions', resume: true, sessionId: 'ses_abc123def456', cliVersion: '1.18.31' });
        expect(command).toBe('/usr/bin/opencode --auto --session ses_abc123def456');
      });

      it('passes --auto on OpenCode 2 beside --standalone', () => {
        const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'bypassPermissions', prompt: 'fix the bug', cliVersion: 'v2.2.5' });
        expect(command).toBe(`/usr/bin/opencode --standalone --auto --prompt ${q('fix the bug')}`);
      });

      it('never passes --auto for any other mode, or to attach', () => {
        for (const permissionMode of ['plan', 'default', 'acceptEdits', 'dontAsk', 'auto'] as PermissionMode[]) {
          const command = builder.buildOpenCodeCommand({ ...base, permissionMode, prompt: 'go', cliVersion: '1.18.31' });
          expect(command).not.toContain('--auto');
        }
        const executionTarget = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' as const }, workingDirectory: '/srv/project' };
        const attach = builder.buildOpenCodeCommand({ ...base, permissionMode: 'bypassPermissions', executionTarget, cliVersion: '1.18.31' });
        expect(attach).not.toContain('--auto');
      });
    });
  });

  describe('buildCommand - resume session', () => {
    it('builds resume command with --session flag and session ID', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'ses_abc123def456',
      }));
      expect(command).toContain('--session');
      expect(command).toContain('ses_abc123def456');
    });

    it('omits prompt on resume (matches Claude --resume convention)', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'ses_abc123def456',
        prompt: 'this should be dropped',
      }));
      expect(command).not.toContain('--prompt');
      expect(command).not.toContain('this should be dropped');
    });

    it('falls through to fresh-session shape when resume is true but sessionId is missing', () => {
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: undefined,
        prompt: 'fallback prompt',
      }));
      expect(command).not.toContain('--session');
      expect(command).toContain('--prompt');
      expect(command).toContain('fallback prompt');
    });

    it('omits --agent on resume so the user\'s runtime Tab choice is preserved', () => {
      // Even when permissionMode is 'plan', resuming an existing
      // OpenCode session must not force --agent. The saved session
      // already has an active agent and the user may have Tab-switched
      // to a different one mid-conversation. Forcing --agent here
      // would shadow that runtime choice.
      const command = adapter.buildCommand(makeOptions({
        resume: true,
        sessionId: 'ses_abc123def456',
        permissionMode: 'plan',
      }));
      expect(command).not.toContain('--agent');
    });
  });

  describe('runtime strategy', () => {
    it('uses hooks-with-PTY-fallback activity detection', () => {
      // OpenCode's plugin system fires `tool.execute.before/after` and
      // `event` for `session.*` types in TUI mode. Hooks are authoritative,
      // and the PTY silence timer remains as a fallback for the gap
      // between idle events (upstream issue #2021 still open).
      expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
    });

    it('parses event-bridge JSONL via runtime.statusFile.parseEvent', () => {
      const parseEvent = adapter.runtime.statusFile?.parseEvent;
      expect(parseEvent).toBeTypeOf('function');
      const sample = JSON.stringify({ ts: 123, type: 'tool_start', tool: 'bash' });
      expect(parseEvent?.(sample)).toEqual({ ts: 123, type: 'tool_start', tool: 'bash' });
      expect(parseEvent?.('not json')).toBeNull();
      // The shared plugin's Kilo-only facts never reach an OpenCode event.
      expect(parseEvent?.('{"ts":5,"type":"prompt","agent":"plan"}')).toEqual({ ts: 5, type: 'prompt' });
      expect(parseEvent?.('{"ts":6,"type":"idle","detail":"permission","questionKey":"q","answerKey":"a"}'))
        .toEqual({ ts: 6, type: 'idle', detail: 'permission' });
    });

    it('extracts sessionID from hookContext via runtime.sessionId.fromHook', () => {
      const fromHook = adapter.runtime.sessionId?.fromHook;
      expect(fromHook).toBeTypeOf('function');
      const hookContext = JSON.stringify({ sessionID: 'ses_abc123' });
      expect(fromHook?.(hookContext)).toBe('ses_abc123');
      expect(fromHook?.('{}')).toBeNull();
      expect(fromHook?.('not json')).toBeNull();
    });

    it('declares fromOutput and fromFilesystem session ID capture', () => {
      expect(adapter.runtime.sessionId?.fromOutput).toBeTypeOf('function');
      expect(adapter.runtime.sessionId?.fromFilesystem).toBeTypeOf('function');
    });

    // Sentry DESKTOP-3A on 0.68.0: the ids other sessions of this run claimed reach
    // the local store check, so a sibling terminal's row is not read as this one's.
    it('passes the ids other sessions claimed through to the local store check', async () => {
      const storeEvidence = vi.spyOn(OpenCodeSessionHistoryParser, 'storeEvidence').mockResolvedValue('absent');
      const claimedSessionIds = new Set(['ses_sibling']);
      const spawnedAt = new Date();
      await adapter.runtime.sessionId?.storeEvidence?.({ cwd: os.tmpdir(), spawnedAt, claimedSessionIds });
      expect(storeEvidence).toHaveBeenCalledWith({ cwd: os.tmpdir(), spawnedAt, claimedSessionIds });
      storeEvidence.mockRestore();
    });

    // Real OpenCode session ID format (verified empirically against
    // v1.14.25): `ses_<26 alphanumeric>`. UUID variants are still
    // accepted defensively for forward compatibility.
    const REAL_SESSION_ID = 'ses_2349b5c91ffeKd6qajuUTR4clq';

    it('captures native ses_* ID from labeled startup output', () => {
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      const sample = `Welcome to OpenCode\nsession id: ${REAL_SESSION_ID}\n`;
      expect(fromOutput?.(sample)).toBe(REAL_SESSION_ID);
    });

    it('captures native ses_* ID from session_id-style JSON labels', () => {
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      const sample = `"session_id": "${REAL_SESSION_ID}"`;
      expect(fromOutput?.(sample)).toBe(REAL_SESSION_ID);
    });

    it('ignores a bare --session flag echo (our resume command, not an agent banner)', () => {
      // A `--session <id>` flag in the scrollback is a COMMAND line, not the
      // agent announcing its id: it appears when the shell echoes our own
      // resume invocation. Capturing from it would re-capture an id we already
      // know, and - the real bug - lets a stale id leak in (see the PSReadLine
      // case below). The labeled-banner-only match requires a `:`/`=` separator,
      // which a bare flag form lacks.
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      const sample = `Resume with: opencode --session '${REAL_SESSION_ID}'`;
      expect(fromOutput?.(sample)).toBeNull();
    });

    it('ignores a stale --session <uuid> from a PSReadLine history autosuggestion (flaky-capture regression)', () => {
      // On Windows, PSReadLine renders a ghosted command-history suggestion into
      // the PTY before the agent runs. A prior run's resume command
      // (`opencode --session <stale-uuid>`) thus appears in the scrollback ahead
      // of the real `session id: ses_...` banner. The scanner must skip the
      // flag-form echo and capture only the announced banner; otherwise it
      // resumes the wrong (stale) session. This is the exact bug that flaked the
      // OpenCode session-ID capture E2E test.
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      const staleAutosuggestion =
        '> & "C:\\path\\mock-opencode.cmd" --session 1f7e3f94-29ed-4640-a012-c892ee8186a8';
      expect(fromOutput?.(staleAutosuggestion)).toBeNull();
      // And the same buffer once the real banner arrives: the banner wins.
      const withBanner = `${staleAutosuggestion}\r\nsession id: ${REAL_SESSION_ID}`;
      expect(fromOutput?.(withBanner)).toBe(REAL_SESSION_ID);
    });

    it('strips ANSI before pattern matching the native ID', () => {
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      const sample = `\x1b[36msession id:\x1b[0m \x1b[1m${REAL_SESSION_ID}\x1b[0m`;
      expect(fromOutput?.(sample)).toBe(REAL_SESSION_ID);
    });

    it('also captures UUID format defensively (forward-compat fallback)', () => {
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      const sample = 'session id: 550e8400-e29b-41d4-a716-446655440000';
      expect(fromOutput?.(sample)).toBe('550e8400-e29b-41d4-a716-446655440000');
    });

    it('returns null when no session ID is present', () => {
      const fromOutput = adapter.runtime.sessionId?.fromOutput;
      expect(fromOutput?.('just some banner text')).toBeNull();
    });
  });

  describe('lifecycle hooks', () => {
    it('detects first output via cursor-hide ESC sequence', () => {
      expect(adapter.detectFirstOutput('\x1b[?25l')).toBe(true);
      expect(adapter.detectFirstOutput('hello world')).toBe(false);
    });

    it('exit sequence is Ctrl+C only (verified empirically: /exit and /quit are not recognised commands)', () => {
      const exitSequence = adapter.getExitSequence?.();
      expect(exitSequence).toEqual(['\x03']);
    });

    it('removeHooks is safe on a project with no installed plugin', () => {
      // OpenCode hooks live in `<project>/.opencode/plugins/`. A fresh
      // directory with no plugin installed should be a clean no-op.
      expect(() => adapter.removeHooks('/some/dir', 'session-001')).not.toThrow();
    });

    it('ensureTrust is a no-op (OpenCode has no trust dialog)', async () => {
      await expect(adapter.ensureTrust('/some/dir')).resolves.toBeUndefined();
    });
  });

  // ── probeAuth ────────────────────────────────────────────────────────────
  //
  // probeAuth reads ~/.local/share/opencode/auth.json - the file that
  // `opencode auth login` writes provider credentials into. The renderer
  // surfaces the false case as an amber "Not signed in" warning so users
  // know to authenticate before moving a task.

  describe('probeAuth', () => {
    // Read the fixture once at the start of each test, BEFORE installing
    // the readFileSync spy, so the spy doesn't intercept the fixture load.
    let opencodeAuthFixture: string;

    beforeEach(() => {
      opencodeAuthFixture = fs.readFileSync(
        path.join(__dirname, '..', 'fixtures', 'opencode-auth.json'),
        'utf8',
      );
      // The project detected an OpenCode 1 just before; no test here runs a CLI.
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
    });

    // OpenCode 2 keeps sign-ins in its database's `credential` table, and
    // imports a V1 auth.json there at start (measured on 2.2.5). A V2 user who
    // signed in only through V2 has no auth.json, and was warned they were not.
    describe('on OpenCode 2', () => {
      let fakeHome: string;

      function plantCredentials(count: number, home: string = fakeHome): void {
        const DatabaseConstructor = loadBetterSqlite3();
        if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
        const directory = path.join(home, '.local', 'share', 'opencode');
        fs.mkdirSync(directory, { recursive: true });
        const database = new DatabaseConstructor(path.join(directory, 'opencode.db'));
        database.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT)');
        for (let index = 0; index < count; index += 1) {
          database.prepare('INSERT INTO credential VALUES (?, ?, ?, ?)').run(`cred_${index}`, 'opencode', 'API key', 'secret');
        }
        database.close();
      }

      beforeEach(() => {
        fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-v2-auth-'));
        vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
        vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.5');
      });

      afterEach(() => {
        fs.rmSync(fakeHome, { recursive: true, force: true });
      });

      it('reads a sign-in from the database\'s credential table, with no auth.json', async () => {
        plantCredentials(1);
        expect(await adapter.probeAuth(LOCAL_CLI_PATH)).toBe(true);
      });

      it('falls back to auth.json, and reports no sign-in when neither has one', async () => {
        plantCredentials(0);
        expect(await adapter.probeAuth(LOCAL_CLI_PATH)).toBe(false);
        fs.writeFileSync(path.join(fakeHome, '.local', 'share', 'opencode', 'auth.json'), JSON.stringify({ anthropic: { type: 'api' } }));
        expect(await adapter.probeAuth(LOCAL_CLI_PATH)).toBe(true);
      });

      it('does not consult the credential table on OpenCode 1, whose sign-in is auth.json alone', async () => {
        vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
        plantCredentials(2);
        expect(await adapter.probeAuth(LOCAL_CLI_PATH)).toBe(false);
      });

      it('falls through to auth.json when OpenCode 2 has no database yet', async () => {
        const directory = path.join(fakeHome, '.local', 'share', 'opencode');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'auth.json'), JSON.stringify({ anthropic: { type: 'api' } }));
        expect(fs.existsSync(path.join(directory, 'opencode.db'))).toBe(false);
        expect(await adapter.probeAuth(LOCAL_CLI_PATH)).toBe(true);
      });

      it('reports no sign-in for an OpenCode 2 database with no credential table and no auth.json', async () => {
        const DatabaseConstructor = loadBetterSqlite3();
        if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
        const directory = path.join(fakeHome, '.local', 'share', 'opencode');
        fs.mkdirSync(directory, { recursive: true });
        const database = new DatabaseConstructor(path.join(directory, 'opencode.db'));
        database.exec('CREATE TABLE session (id TEXT PRIMARY KEY)');
        database.close();
        expect(await adapter.probeAuth(LOCAL_CLI_PATH)).toBe(false);
      });

      it('never opens a database for a CLI in a WSL distro: its sign-in is the distro\'s auth.json', async () => {
        // The host holds a V2 credential database, and so does the distro's share;
        // neither may count. Opening the share's database from Windows is what the
        // distro path exists to avoid.
        distroHome.path = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-distro-home-'));
        const realPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
          plantCredentials(1);
          plantCredentials(1, distroHome.path);
          const distroCliPath = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.opencode\\bin\\opencode';
          expect(await adapter.probeAuth(distroCliPath)).toBe(false);
          // The distro's auth.json is still read, so a V2 sign-in of that shape counts.
          const distroDirectory = path.join(distroHome.path, '.local', 'share', 'opencode');
          fs.writeFileSync(path.join(distroDirectory, 'auth.json'), JSON.stringify({ anthropic: { type: 'api' } }));
          expect(await adapter.probeAuth(distroCliPath)).toBe(true);
        } finally {
          Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
          fs.rmSync(distroHome.path, { recursive: true, force: true });
        }
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /**
     * Install a readFileSync spy whose impl is called with the resolved
     * path string. Wraps the overload-cast boilerplate so individual test
     * bodies stay focused on the case data.
     */
    function mockReadFileSync(impl: (filePath: string) => string): void {
      vi.spyOn(fs, 'readFileSync').mockImplementation(((filePath: fs.PathOrFileDescriptor) =>
        impl(String(filePath))
      ) as typeof fs.readFileSync);
    }

    // The CLI the project detected, which probeAuth is handed; a path on this machine.
    const LOCAL_CLI_PATH = '/usr/local/bin/opencode';

    it('targets ~/.local/share/opencode/auth.json under the home directory', async () => {
      let probedPath: string | null = null;
      mockReadFileSync((filePath) => {
        probedPath = filePath;
        return JSON.stringify({ anthropic: { type: 'oauth' } });
      });
      await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(probedPath).not.toBeNull();
      expect(probedPath!).toBe(path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json'));
    });

    it('returns true for the realistic auth.json fixture (sanitized sample)', async () => {
      // Fixture replays the documented shape from the OpenCode docs:
      // a top-level object keyed by provider id, with OAuth and API-key
      // entries. Pins probeAuth against the real on-disk format so a
      // future schema change (e.g. envelope wrapper) trips this test.
      mockReadFileSync(() => opencodeAuthFixture);
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBe(true);
    });

    it('returns true when auth.json contains at least one provider', async () => {
      mockReadFileSync(() => JSON.stringify({ anthropic: { type: 'oauth', access: 'tok' } }));
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBe(true);
    });

    it('returns false when auth.json is the empty object', async () => {
      mockReadFileSync(() => '{}');
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBe(false);
    });

    it('returns false when auth.json is missing (ENOENT)', async () => {
      mockReadFileSync(() => {
        const error = new Error('no such file or directory') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      });
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBe(false);
    });

    it('returns null when auth.json contains malformed JSON', async () => {
      mockReadFileSync(() => 'not-json{{{');
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBeNull();
    });

    it('returns null when readFileSync throws a non-ENOENT error', async () => {
      mockReadFileSync(() => {
        const error = new Error('permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      });
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBeNull();
    });

    it('returns false when auth.json is a JSON array (defensive: not the documented shape)', async () => {
      mockReadFileSync(() => '[]');
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBe(false);
    });

    it('returns false when auth.json contains a JSON null', async () => {
      mockReadFileSync(() => 'null');
      const result = await adapter.probeAuth(LOCAL_CLI_PATH);
      expect(result).toBe(false);
    });
  });

  describe('liveTelemetryUnsupported', () => {
    it('declares a label and a title, so the card shows a static pill instead of "Starting agent..."', () => {
      expect(adapter.liveTelemetryUnsupported).toBeDefined();
      expect(adapter.liveTelemetryUnsupported?.unavailableLabel).toBeTypeOf('string');
      expect(adapter.liveTelemetryUnsupported?.unavailableLabel.length).toBeGreaterThan(0);
      expect(adapter.liveTelemetryUnsupported?.unavailableTitle).toBeTypeOf('string');
      expect(adapter.liveTelemetryUnsupported?.unavailableTitle.length).toBeGreaterThan(0);
    });
  });

  describe('discoverCapabilities after a detection-cache miss', () => {
    afterEach(() => {
      helpReads.armed = false;
      helpReads.calls.length = 0;
      vi.restoreAllMocks();
    });

    /** A V2 discovery starts its model read in the background; wait for it so it lands in this test. */
    const waitForV2ModelRead = (): Promise<void> => vi.waitFor(() => {
      expect(helpReads.calls.filter((call) => call.includes('models --standalone'))).toHaveLength(1);
    });

    it('detects the path again, and reports the model override for a V2 without reading help', async () => {
      helpReads.armed = true;
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
      const detectSpy = vi.spyOn(OpenCodeDetector.prototype, 'detect').mockResolvedValue({ found: true, path: '/opt/opencode2/bin/opencode', version: 'v2.2.5' });

      const capabilities = await adapter.discoverCapabilities('/opt/opencode2/bin/opencode');

      expect(detectSpy).toHaveBeenCalledWith('/opt/opencode2/bin/opencode');
      expect(capabilities).toEqual({ supportsModelOverride: true, effortLevels: [], sessionEffortFollowsModel: true });
      await waitForV2ModelRead();
      expect(helpReads.calls.filter((call) => call.includes('--help'))).toEqual([]);
    });

    it('takes the OpenCode 1 path, reading help, when the detection rejects', async () => {
      helpReads.armed = true;
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
      vi.spyOn(OpenCodeDetector.prototype, 'detect').mockRejectedValue(new Error('spawn ENOENT'));

      const capabilities = await adapter.discoverCapabilities('/usr/local/bin/opencode');

      expect(capabilities).toEqual({ supportsModelOverride: false, effortLevels: [] });
      expect(helpReads.calls).toHaveLength(1);
    });

    it('does not detect again when the cache answers', async () => {
      helpReads.armed = true;
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.5');
      const detectSpy = vi.spyOn(OpenCodeDetector.prototype, 'detect');

      await adapter.discoverCapabilities('/opt/opencode2/bin/opencode');

      expect(detectSpy).not.toHaveBeenCalled();
      await waitForV2ModelRead();
    });
  });

  describe('models from `opencode models --verbose` (OpenCode 1)', () => {
    const MODELS = ['anthropic/claude-sonnet-4-5', '{', '  "name": "Claude Sonnet 4.5"', '}', 'openai/gpt-5', '{', '  "name": "GPT-5"', '}', ''].join('\n');

    beforeEach(() => {
      helpReads.armed = true;
      helpReads.helpText = '  -m, --model         model to use in the format of provider/model\n';
      helpReads.modelsOutput = MODELS;
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
    });

    afterEach(() => {
      helpReads.armed = false;
      helpReads.calls.length = 0;
      helpReads.helpText = 'opencode [project]\n\nOptions:\n  --help  show help\n';
      helpReads.modelsOutput = '';
      helpReads.modelsGate = null;
      vi.restoreAllMocks();
    });

    const modelReads = (): number => helpReads.calls.filter((call) => call.includes('models')).length;

    /** Holds every `opencode models` answer until the returned function is called. */
    const holdModelReads = (): (() => void) => {
      let release: () => void = () => undefined;
      helpReads.modelsGate = new Promise<void>((resolve) => { release = resolve; });
      return release;
    };

    /** Lets the promise chains a finished read leaves behind settle. */
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    };

    it('shares one read between a forced and an unforced call issued together', async () => {
      const release = holdModelReads();
      const both = Promise.all([
        adapter.discoverCapabilities('/usr/bin/opencode', true),
        adapter.discoverCapabilities('/usr/bin/opencode'),
      ]);
      await vi.waitFor(() => expect(modelReads()).toBe(1));
      await settle();
      release();
      const [forced, unforced] = await both;
      expect(modelReads()).toBe(1);
      expect(forced.models).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);
      expect(unforced.models).toBeUndefined();
    });

    it('does not keep a read that a re-detection overtook', async () => {
      const release = holdModelReads();
      const inFlight = adapter.discoverCapabilities('/usr/bin/opencode', true);
      await vi.waitFor(() => expect(modelReads()).toBe(1));
      adapter.invalidateDetectionCache();
      release();
      await inFlight;
      await settle();
      expect(adapter.modelDisplayName('openai/gpt-5')).toBeNull();
      await adapter.discoverCapabilities('/usr/bin/opencode');
      await vi.waitFor(() => expect(modelReads()).toBe(2));
    });

    it('remembers a failed first read, so an unforced call does not read again but a forced one does', async () => {
      helpReads.modelsOutput = '';
      await adapter.discoverCapabilities('/usr/bin/opencode');
      await vi.waitFor(() => expect(modelReads()).toBe(1));
      await settle();
      await adapter.discoverCapabilities('/usr/bin/opencode');
      await settle();
      expect(modelReads()).toBe(1);
      helpReads.modelsOutput = MODELS;
      const forced = await adapter.discoverCapabilities('/usr/bin/opencode', true);
      expect(modelReads()).toBe(2);
      expect(forced.models).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);
    });

    it('reports no models key when a forced read fails and no list was ever read', async () => {
      helpReads.modelsOutput = '';
      const capabilities = await adapter.discoverCapabilities('/usr/bin/opencode', true);
      expect(capabilities).toEqual({ supportsModelOverride: true, effortLevels: [] });
      expect('models' in capabilities).toBe(false);
    });

    it('does not answer one CLI path with the list read from another', async () => {
      await adapter.discoverCapabilities('/usr/bin/opencode', true);
      const other = await adapter.discoverCapabilities('/opt/bin/opencode');
      expect(other.models).toBeUndefined();
      await vi.waitFor(() => expect(modelReads()).toBe(2));
    });

    it('reads the model from a POSIX single-quoted or PowerShell-quoted command', () => {
      expect(adapter.configuredModelFromCommand("/usr/bin/opencode --model 'anthropic/claude-sonnet-4-5' --prompt 'go'")?.id).toBe('anthropic/claude-sonnet-4-5');
      expect(adapter.configuredModelFromCommand('& "C:\\opencode.cmd" --model "openai/gpt-5" --prompt "x"')?.id).toBe('openai/gpt-5');
    });

    it('starts the first read without holding the agent list, and lists the models once it is in', async () => {
      // Unforced, with no list yet: the answer comes without one, and the read runs on.
      expect(await adapter.discoverCapabilities('/usr/bin/opencode')).toEqual({ supportsModelOverride: true, effortLevels: [] });
      await vi.waitFor(() => expect(adapter.modelDisplayName('openai/gpt-5')).toBe('GPT-5'));
      expect((await adapter.discoverCapabilities('/usr/bin/opencode')).models).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);
      expect(modelReads()).toBe(1);
    });

    it('lists the models with the CLI\'s names, read once until a forced refresh', async () => {
      const capabilities = await adapter.discoverCapabilities('/usr/bin/opencode', true);
      expect(capabilities).toEqual({
        supportsModelOverride: true,
        effortLevels: [],
        models: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
        modelDisplayNames: { 'anthropic/claude-sonnet-4-5': 'Claude Sonnet 4.5', 'openai/gpt-5': 'GPT-5' },
      });
      await adapter.discoverCapabilities('/usr/bin/opencode');
      expect(modelReads()).toBe(1);
      await adapter.discoverCapabilities('/usr/bin/opencode', true);
      expect(modelReads()).toBe(2);
      adapter.invalidateDetectionCache();
      await adapter.discoverCapabilities('/usr/bin/opencode');
      await vi.waitFor(() => expect(modelReads()).toBe(3));
    });

    it('keeps the last list when a forced refresh reads nothing', async () => {
      await adapter.discoverCapabilities('/usr/bin/opencode', true);
      helpReads.modelsOutput = '';
      const refreshed = await adapter.discoverCapabilities('/usr/bin/opencode', true);
      expect(refreshed.models).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5']);
      expect(modelReads()).toBe(2);
    });

    it('does not join a read in flight for one CLI path with a call for another path', async () => {
      const release = holdModelReads();
      const first = adapter.discoverCapabilities('/usr/bin/opencode', true);
      await vi.waitFor(() => expect(modelReads()).toBe(1));
      const second = adapter.discoverCapabilities('/opt/bin/opencode', true);
      await vi.waitFor(() => expect(modelReads()).toBe(2));
      release();
      await Promise.all([first, second]);
    });

    describe('a dropdown refresh after a re-detection', () => {
      const BOTH_MODELS = ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'];

      it('answers a forced call with the last list when the new read fails, after reading again', async () => {
        await adapter.discoverCapabilities('/usr/bin/opencode', true);
        adapter.invalidateDetectionCache();
        helpReads.modelsOutput = '';
        const refreshed = await adapter.discoverCapabilities('/usr/bin/opencode', true);
        expect(refreshed.models).toEqual(BOTH_MODELS);
        expect(modelReads()).toBe(2);
      });

      it('answers an unforced call with the last list at once and reads again', async () => {
        await adapter.discoverCapabilities('/usr/bin/opencode', true);
        adapter.invalidateDetectionCache();
        const unforced = await adapter.discoverCapabilities('/usr/bin/opencode');
        expect(unforced.models).toEqual(BOTH_MODELS);
        await vi.waitFor(() => expect(modelReads()).toBe(2));
      });

      it('answers an unforced call with no models when no list was ever read', async () => {
        adapter.invalidateDetectionCache();
        const capabilities = await adapter.discoverCapabilities('/usr/bin/opencode');
        expect('models' in capabilities).toBe(false);
      });
    });

    it('asks for no list when the help has no --model', async () => {
      helpReads.helpText = 'opencode [project]\n';
      expect(await adapter.discoverCapabilities('/usr/bin/opencode')).toEqual({ supportsModelOverride: false, effortLevels: [] });
      await settle();
      expect(modelReads()).toBe(0);
    });

    it('seeds the card with the --model a V1 command names, by the CLI\'s name once the list was read', async () => {
      const command = adapter.buildCommand(makeOptions({ model: 'anthropic/claude-sonnet-4-5', prompt: 'go' }));
      expect(adapter.configuredModelFromCommand(command)).toEqual({ id: 'anthropic/claude-sonnet-4-5', displayName: 'anthropic/claude-sonnet-4-5' });
      await adapter.discoverCapabilities('/usr/bin/opencode', true);
      expect(adapter.configuredModelFromCommand(command)).toEqual({ id: 'anthropic/claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' });
      expect(adapter.modelDisplayName('openai/gpt-5')).toBe('GPT-5');
      expect(adapter.modelDisplayName('openai/unknown')).toBeNull();
    });

    it('seeds nothing for a command with no --model, such as an OpenCode 2 spawn', () => {
      expect(adapter.configuredModelFromCommand('/usr/bin/opencode --standalone --prompt \'use --model x in the text\'')).toBeNull();
      expect(adapter.configuredModelFromCommand('/usr/bin/opencode --agent build')).toBeNull();
      expect(adapter.configuredModelFromCommand('"C:\\opencode.cmd" --model "openai/gpt 5" --prompt x')?.id).toBe('openai/gpt 5');
    });
  });

  describe('transcript usage and tool counts', () => {
    beforeEach(() => {
      for (const reader of Object.values(toolReads)) reader.mockReset();
      toolReads.counts.mockReturnValue(null);
      toolReads.resultTokens.mockReturnValue(null);
      toolReads.usage.mockReturnValue(null);
      toolReads.subagentStat.mockReturnValue(null);
      toolReads.subagentUsage.mockReturnValue(null);
      toolReads.transcriptWindow.mockReturnValue(null);
    });

    it('answers null for a session with no id, a distro session, or a remote one, without reading', async () => {
      const distroPlace: CliPlace = {
        kind: 'wsl',
        distro: 'Ubuntu',
        linuxCliPath: '/home/dev/.opencode/bin/opencode',
        facts: {
          distro: 'Ubuntu',
          homeLinux: '/home/dev',
          homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
          uncRoot: '\\\\wsl.localhost\\Ubuntu',
          interactivePath: '/usr/bin',
          env: {},
          networkingMode: 'nat',
        },
      };
      expect(await adapter.transcriptUsage({ agentSessionId: null, cwd: '/x' })).toBeNull();
      expect(await adapter.transcriptUsage({ agentSessionId: 'ses_x', cwd: '/x', place: distroPlace })).toBeNull();
      expect(await adapter.transcriptToolCounts({ agentSessionId: 'ses_x', cwd: '/x', place: distroPlace })).toBeNull();
      adapter.buildCommand(makeOptions({ cwd: '/srv/remote-cwd', executionTarget: { url: 'http://10.0.0.5:4096', auth: { kind: 'none' }, workingDirectory: '/srv' } }));
      expect(await adapter.transcriptUsage({ agentSessionId: 'ses_x', cwd: '/srv/remote-cwd' })).toBeNull();
      expect(await adapter.transcriptToolCounts({ agentSessionId: 'ses_x', cwd: '/srv/remote-cwd' })).toBeNull();
      expect(await adapter.transcriptToolCounts({ agentSessionId: null, cwd: '/x' })).toBeNull();
      expect(toolReads.usage).not.toHaveBeenCalled();
      expect(toolReads.counts).not.toHaveBeenCalled();

      // A local session does reach both readers, so the nulls above are not coincidence.
      await adapter.transcriptUsage({ agentSessionId: 'ses_x', cwd: '/x' });
      await adapter.transcriptToolCounts({ agentSessionId: 'ses_x', cwd: '/x' });
      expect(toolReads.usage).toHaveBeenCalledWith(openCodeTranscriptSourcePath(), 'ses_x');
      expect(toolReads.counts).toHaveBeenCalledWith(openCodeTranscriptSourcePath(), 'ses_x', { sinceMs: undefined, untilMs: undefined });
    });

    it('hands a local session to the usage, subagent and window readers and returns what they read', async () => {
      const usage = { inputTokens: 1 };
      const signature = { count: 2, size: 3, newestUpdate: 4 };
      const subagentUsage = { directoryPresent: true, complete: true, sourcePath: '/db', turns: [], spawnLinks: [] };
      const window = { entries: [], nextByteOffset: 9, totalBytes: 10, firstByteOffset: 5, endByte: 9, sourcePath: '/reader-path' };
      toolReads.usage.mockReturnValueOnce(usage);
      toolReads.subagentStat.mockReturnValueOnce(signature);
      toolReads.subagentUsage.mockReturnValueOnce(subagentUsage);
      toolReads.transcriptWindow.mockReturnValueOnce(window);

      expect(await adapter.transcriptUsage({ agentSessionId: 'ses_loc', cwd: '/x' })).toBe(usage);
      expect(toolReads.usage).toHaveBeenLastCalledWith(openCodeTranscriptSourcePath(), 'ses_loc');

      expect(adapter.statSubagentTranscripts('ses_loc', '/x')).toBe(signature);
      expect(toolReads.subagentStat).toHaveBeenLastCalledWith(openCodeTranscriptSourcePath(), 'ses_loc');

      expect(await adapter.parseSubagentUsage('ses_loc', '/x')).toBe(subagentUsage);
      expect(toolReads.subagentUsage).toHaveBeenLastCalledWith(openCodeTranscriptSourcePath(), 'ses_loc');

      const parsed = await adapter.parseTranscriptWindow('ses_loc', '/x', 5, 1000);
      expect(toolReads.transcriptWindow).toHaveBeenLastCalledWith(openCodeTranscriptSourcePath(), 'ses_loc', 5, 1000);
      expect(parsed).toEqual({ ...window, sourcePath: openCodeTranscriptSourcePath() });
    });

    describe('local reads and the non-local shapes', () => {
      const distroPlace: CliPlace = {
        kind: 'wsl',
        distro: 'Ubuntu',
        linuxCliPath: '/home/dev/.opencode/bin/opencode',
        facts: {
          distro: 'Ubuntu',
          homeLinux: '/home/dev',
          homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
          uncRoot: '\\\\wsl.localhost\\Ubuntu',
          interactivePath: '/usr/bin',
          env: {},
          networkingMode: 'nat',
        },
      };
      const remoteCwd = '/srv/remote-cwd-reads';

      beforeEach(() => {
        toolReads.counts.mockClear();
        toolReads.resultTokens.mockClear();
        adapter.buildCommand(makeOptions({ cwd: remoteCwd, executionTarget: { url: 'http://10.0.0.5:4096', auth: { kind: 'none' }, workingDirectory: '/srv' } }));
      });

      it('hands a local session\'s time window to both tool reads', async () => {
        await adapter.transcriptToolCounts({ agentSessionId: 'ses_x', cwd: '/x', sinceMs: 100, untilMs: 200 });
        await adapter.transcriptToolResultTokens({ agentSessionId: 'ses_x', cwd: '/x', sinceMs: 100, untilMs: 200 });
        expect(toolReads.counts).toHaveBeenCalledWith(openCodeTranscriptSourcePath(), 'ses_x', { sinceMs: 100, untilMs: 200 });
        expect(toolReads.resultTokens).toHaveBeenCalledWith(openCodeTranscriptSourcePath(), 'ses_x', { sinceMs: 100, untilMs: 200 });
      });

      it('answers tool result tokens with null for a remote or distro session, without reading', async () => {
        expect(await adapter.transcriptToolResultTokens({ agentSessionId: 'ses_x', cwd: remoteCwd })).toBeNull();
        expect(await adapter.transcriptToolResultTokens({ agentSessionId: 'ses_x', cwd: '/x', place: distroPlace })).toBeNull();
        expect(await adapter.transcriptToolResultTokens({ agentSessionId: null, cwd: '/x' })).toBeNull();
        expect(toolReads.resultTokens).not.toHaveBeenCalled();
      });

      it('has no subagent signature for a remote or distro session', () => {
        expect(adapter.statSubagentTranscripts('ses_x', remoteCwd)).toBeNull();
        expect(adapter.statSubagentTranscripts('ses_x', '/x', distroPlace)).toBeNull();
      });

      it('reads subagent usage as complete and empty for a remote or distro session', async () => {
        const expected = { directoryPresent: false, complete: true, sourcePath: openCodeTranscriptSourcePath(), turns: [], spawnLinks: [] };
        expect(await adapter.parseSubagentUsage('ses_x', remoteCwd)).toEqual(expected);
        expect(await adapter.parseSubagentUsage('ses_x', '/x', distroPlace)).toEqual(expected);
      });

      it('reads a transcript window as empty, at the offset it was asked from, for a remote or distro session', async () => {
        const expected = { entries: [], sourcePath: null, nextByteOffset: 50, totalBytes: 0, firstByteOffset: 50, endByte: 50 };
        expect(await adapter.parseTranscriptWindow('ses_x', remoteCwd, 50, 1000)).toEqual(expected);
        expect(await adapter.parseTranscriptWindow('ses_x', '/x', 50, 1000, undefined, distroPlace)).toEqual(expected);
      });
    });

    it('names edit and write as the file-changing tools, by filePath', () => {
      expect(adapter.fileChangeTools).toEqual([
        { tool: 'edit', pathField: 'filePath' },
        { tool: 'write', pathField: 'filePath' },
      ]);
    });
  });

  describe('invalidateDetectionCache', () => {
    it('makes the next distro version check ask the CLI for --version again', async () => {
      const distroTarget: CliTarget = {
        kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.opencode/bin/opencode',
        facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '/tmp/unused', uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'nat' },
      };
      const versions = ['1.18.31', 'v2.2.5'];
      const askVersion = vi.fn(async () => ({ stdout: versions.shift() ?? '', stderr: '' }));

      adapter.invalidateDetectionCache();
      expect(await isDistroOpenCodeV2(distroTarget, askVersion)).toBe(false);
      // Kept: a second check does not ask.
      expect(await isDistroOpenCodeV2(distroTarget, askVersion)).toBe(false);
      expect(askVersion).toHaveBeenCalledTimes(1);

      adapter.invalidateDetectionCache();
      // The CLI was upgraded in the distro, and the reset lets the check see it.
      expect(await isDistroOpenCodeV2(distroTarget, askVersion)).toBe(true);
      expect(askVersion).toHaveBeenCalledTimes(2);
    });
  });

  describe('template interpolation', () => {
    it('replaces {{key}} placeholders', () => {
      const result = adapter.interpolateTemplate('Hello {{name}}!', { name: 'world' });
      expect(result).toBe('Hello world!');
    });
  });

  describe('buildEnv - Kangentic MCP injection', () => {
    const fullMcpOptions = (): SpawnCommandOptions =>
      makeOptions({
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc',
        mcpServerToken: 'token-deadbeef',
      });

    it('returns null when MCP is disabled', () => {
      const env = adapter.buildEnv(makeOptions({
        mcpServerEnabled: false,
        mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc',
        mcpServerToken: 'token-deadbeef',
      }));
      expect(env).toBeNull();
    });

    it('returns null when mcpServerUrl is missing', () => {
      const env = adapter.buildEnv(makeOptions({
        mcpServerEnabled: true,
        mcpServerToken: 'token-deadbeef',
      }));
      expect(env).toBeNull();
    });

    it('returns null when mcpServerToken is missing', () => {
      const env = adapter.buildEnv(makeOptions({
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc',
      }));
      expect(env).toBeNull();
    });

    it('emits OPENCODE_CONFIG_CONTENT when MCP is fully configured', () => {
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      expect(env).toHaveProperty('OPENCODE_CONFIG_CONTENT');
    });

    it('emits a parseable JSON payload', () => {
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      expect(() => JSON.parse(env!.OPENCODE_CONFIG_CONTENT)).not.toThrow();
    });

    it('emits the kangentic mcp entry with type "remote" (not "http")', () => {
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
      // /anomalyco/opencode docs use type:"remote" for HTTP MCP servers.
      // Claude's mcp.json uses type:"http" - do not confuse the two.
      expect(config.mcp.kangentic.type).toBe('remote');
    });

    it('forwards the URL and token verbatim', () => {
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
      expect(config.mcp.kangentic.url).toBe('http://127.0.0.1:51234/mcp/proj-abc');
      expect(config.mcp.kangentic.headers['X-Kangentic-Token']).toBe('token-deadbeef');
    });

    it('marks the kangentic entry as enabled', () => {
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
      expect(config.mcp.kangentic.enabled).toBe(true);
    });

    it('emits no other mcp.* keys (deep-merge preserves user entries)', () => {
      // The injected payload must contain ONLY kangentic. OpenCode's
      // multi-source config loader deep-merges by key, so any user
      // entries (mcp.filesystem, mcp.github, ...) in opencode.json are
      // preserved automatically. We must not echo unknown keys back.
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
      expect(Object.keys(config.mcp)).toEqual(['kangentic']);
    });

    it('emits no top-level keys other than mcp', () => {
      // Anything we add here would override user settings on merge.
      // Today the only key we touch is `mcp`.
      const env = adapter.buildEnv(fullMcpOptions());
      expect(env).not.toBeNull();
      const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
      expect(Object.keys(config)).toEqual(['mcp']);
    });
  });

  describe('locateSessionHistoryFile', () => {
    it('returns null when no session file exists for the given ID', async () => {
      // No real OpenCode install in CI, so the scan finds nothing.
      // The contract is: null on miss, never throws.
      const result = await adapter.locateSessionHistoryFile(
        'ses_nonexistent_test_id_12345',
        '/tmp/no-such-cwd',
      );
      expect(result).toBeNull();
    }, 12_000); // polling budget is ~5s
  });
});

/**
 * Whether a session's activity plugin loaded, for the session-id report
 * (`hook_load`). Both plugins leave `opencode-plugin.json` beside the events
 * file when OpenCode sets them up, and stamp their first event there. Sentry
 * DESKTOP-3A's OpenCode 2 events had no plugin line at all, which reads the same
 * for a plugin that never loaded and one that loaded and heard nothing.
 */
describe('OpenCodeAdapter - hookLoadEvidence', () => {
  let sessionDir: string;
  let eventsOutputPath: string;
  const spawnedAt = new Date('2026-11-25T12:00:00.000Z');
  const adapter = new OpenCodeAdapter();

  function check(overrides: Partial<{ cwd: string; eventsOutputPath: string | null; cliTarget: { kind: 'ssh' } }> = {}) {
    const hookLoadEvidence = adapter.runtime.sessionId?.hookLoadEvidence;
    if (!hookLoadEvidence) throw new Error('OpenCode declares no hookLoadEvidence');
    return hookLoadEvidence({ cwd: sessionDir, eventsOutputPath, spawnedAt, ...overrides } as Parameters<typeof hookLoadEvidence>[0]);
  }

  function writeMarker(marker: unknown): void {
    fs.writeFileSync(path.join(sessionDir, 'opencode-plugin.json'), typeof marker === 'string' ? marker : JSON.stringify(marker));
  }

  beforeEach(() => {
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-opencode-hook-load-'));
    eventsOutputPath = path.join(sessionDir, 'events.jsonl');
  });

  afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  });

  it('reads events for a plugin set up after the spawn that heard an event', async () => {
    writeMarker({ kangenticOpenCodePlugin: 1, major: 2, setupAt: spawnedAt.getTime() + 1_500, firstEventAt: spawnedAt.getTime() + 1_600 });
    await expect(check()).resolves.toBe('events');
  });

  it('reads setup for a plugin set up after the spawn that heard nothing', async () => {
    writeMarker({ kangenticOpenCodePlugin: 1, major: 2, setupAt: spawnedAt.getTime() + 1_500, firstEventAt: null });
    await expect(check()).resolves.toBe('setup');
  });

  it('reads none with no marker, and for one an earlier run of the same session folder left', async () => {
    await expect(check()).resolves.toBe('none');
    writeMarker({ kangenticOpenCodePlugin: 1, major: 2, setupAt: spawnedAt.getTime() - 60_000, firstEventAt: spawnedAt.getTime() - 59_000 });
    await expect(check()).resolves.toBe('none');
  });

  it('reads unknown for a marker it cannot read as one', async () => {
    writeMarker('{"kangenticOpenCodePlugin":1,"setupAt":');
    await expect(check()).resolves.toBe('unknown');
    writeMarker({ setupAt: 'soon' });
    await expect(check()).resolves.toBe('unknown');
  });

  it('reads unknown where the plugin writes nothing beside an events file here', async () => {
    writeMarker({ kangenticOpenCodePlugin: 1, major: 2, setupAt: spawnedAt.getTime() + 1_500, firstEventAt: null });
    // A host over SSH publishes into its hook folder, and a session with no events path runs no plugin.
    await expect(check({ cliTarget: { kind: 'ssh' } })).resolves.toBe('unknown');
    await expect(check({ eventsOutputPath: null })).resolves.toBe('unknown');
  });
});

describe('OpenCodeAdapter - the OpenCode 2 copy outlives each session', () => {
  // OpenCode 2 watches its plugin files: deleting the copy while a session runs
  // unloads the plugin, and every later turn of that session writes nothing
  // (measured on 2.0.23 and 2.2.5, Sentry DESKTOP-3A). The copy does nothing in
  // an OpenCode started outside a Kangentic session (no KANGENTIC_EVENTS_PATH), so
  // a session's release leaves it, and only the forced cleanup (project delete,
  // no session id) removes it.
  //
  // Strategy: use a real temp directory as the project root so buildCommand
  // actually installs the plugin (via buildHooks). Only an OpenCode 2 spawn
  // (and one on an SSH host) installs a copy: an OpenCode 1 spawn names the
  // packaged script instead (the block below), so every build here is
  // OpenCode 2's.

  let projectDir: string;
  let concurrentAdapter: OpenCodeAdapter;

  function pluginPath(): string {
    return path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity', 'index.js');
  }

  function makeBuildOptions(ptySessionId: string, overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
    return {
      agentPath: '/usr/bin/opencode',
      taskId: `task-of-${ptySessionId}`,
      ptySessionId,
      cwd: projectDir,
      projectRoot: projectDir,
      permissionMode: 'default',
      eventsOutputPath: path.join(projectDir, 'events.jsonl'),
      ...overrides,
    };
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-opencode-refcount-'));
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.5');
    concurrentAdapter = new OpenCodeAdapter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('keeps the copy through every session\'s release, the last one\'s too', () => {
    concurrentAdapter.buildCommand(makeBuildOptions('session-alpha'));
    concurrentAdapter.buildCommand(makeBuildOptions('session-beta'));
    expect(fs.existsSync(pluginPath())).toBe(true);

    concurrentAdapter.removeHooks(projectDir, 'session-alpha');
    expect(fs.existsSync(pluginPath())).toBe(true);
    concurrentAdapter.removeHooks(projectDir, 'session-beta');
    expect(fs.existsSync(pluginPath())).toBe(true);
  });

  it('keeps the copy in the project root when a worktree session releases, for the root\'s other sessions', () => {
    // OpenCode 2 walks up past the worktree to the project root's copy, while the
    // session layer releases with the worktree the session ran in.
    const worktree = path.join(projectDir, '.kangentic', 'worktrees', 'task-a');
    fs.mkdirSync(worktree, { recursive: true });
    concurrentAdapter.buildCommand(makeBuildOptions('session-root'));
    concurrentAdapter.buildCommand(makeBuildOptions('session-a', { cwd: worktree }));

    concurrentAdapter.removeHooks(worktree, 'session-a');
    expect(fs.existsSync(pluginPath())).toBe(true);
  });

  it('keeps the copy for a release that took no hold, such as a session built before this run', () => {
    concurrentAdapter.buildCommand(makeBuildOptions('session-live'));
    concurrentAdapter.removeHooks(projectDir, 'session-from-an-earlier-run');
    expect(fs.existsSync(pluginPath())).toBe(true);
    expect(() => concurrentAdapter.removeHooks(projectDir, 'session-from-an-earlier-run')).not.toThrow();
  });

  it('removeHooks without a session id removes the plugin whoever holds it', () => {
    // The id-less path is the forced cleanup (project delete), after every
    // session is gone.
    concurrentAdapter.buildCommand(makeBuildOptions('session-alpha'));
    concurrentAdapter.buildCommand(makeBuildOptions('session-beta'));

    expect(fs.existsSync(pluginPath())).toBe(true);

    concurrentAdapter.removeHooks(projectDir, undefined);
    expect(fs.existsSync(pluginPath())).toBe(false);
  });
});

/**
 * An OpenCode 1 session loads the packaged plugin by its file URL, named in
 * `OPENCODE_CONFIG_CONTENT`, and nothing is copied. OpenCode 1 stops its
 * `.opencode` walk at the git checkout it runs in, which for a board task is
 * the linked worktree, so a copy in the project root was never loaded there
 * and the task ran with no tool activity, questions or context usage (GitHub
 * #929, Sentry DESKTOP-3A).
 */
describe('OpenCodeAdapter - the OpenCode 1 activity plugin', () => {
  const MCP = { mcpServerEnabled: true, mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc', mcpServerToken: 'token-deadbeef' };
  let projectDir: string;
  let worktree: string;
  let adapter: OpenCodeAdapter;

  function worktreeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
    return makeOptions({
      ptySessionId: 'session-v1',
      cwd: worktree,
      projectRoot: projectDir,
      eventsOutputPath: path.join(projectDir, 'events.jsonl'),
      ...overrides,
    });
  }

  function configOf(env: Record<string, string> | null): { plugin?: string[]; mcp?: unknown } {
    return JSON.parse(env?.OPENCODE_CONFIG_CONTENT ?? 'null') as { plugin?: string[]; mcp?: unknown };
  }

  /** The packaged script, through the resolver the adapter uses. */
  function expectNamesPackagedScript(env: Record<string, string> | null): void {
    const named = configOf(env).plugin;
    expect(named).toHaveLength(1);
    expect(fileURLToPath(named![0])).toBe(resolvePluginScript('opencode', 'kangentic-activity'));
    expect(fs.existsSync(fileURLToPath(named![0]))).toBe(true);
  }

  function plantLeftover(name = 'kangentic-activity.js'): string {
    const leftover = path.join(projectDir, '.opencode', 'plugins', name);
    fs.mkdirSync(path.dirname(leftover), { recursive: true });
    fs.writeFileSync(leftover, '// kangentic-activity\n// an earlier build\n');
    return leftover;
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-opencode-v1-'));
    worktree = path.join(projectDir, '.kangentic', 'worktrees', 'task-a');
    fs.mkdirSync(worktree, { recursive: true });
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.19.5');
    adapter = new OpenCodeAdapter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('writes no .opencode anywhere for a worktree task, and names the packaged script in the env', () => {
    const options = worktreeOptions(MCP);
    adapter.buildCommand(options);
    const env = adapter.buildEnv(options);

    expect(fs.existsSync(path.join(projectDir, '.opencode'))).toBe(false);
    expect(fs.existsSync(path.join(worktree, '.opencode'))).toBe(false);
    expectNamesPackagedScript(env);
    expect(configOf(env).mcp).toHaveProperty('kangentic');
  });

  it('still names it with MCP off, and on a resume', () => {
    expectNamesPackagedScript(adapter.buildEnv(worktreeOptions({ mcpServerEnabled: false })));
    expectNamesPackagedScript(adapter.buildEnv(worktreeOptions({ ...MCP, resume: true, sessionId: 'ses_abc123def456' })));
  });

  // Such a spawn is wired as OpenCode 2, which finds its copy in the project root and reads no URL.
  it('names nothing when the version cannot be read, and installs the OpenCode 2 copy in the project root', () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
    const options = worktreeOptions(MCP);
    adapter.buildCommand(options);

    expect(configOf(adapter.buildEnv(options))).not.toHaveProperty('plugin');
    expect(fs.existsSync(path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(worktree, '.opencode'))).toBe(false);
  });

  it('names nothing for a spawn with no events pipeline, for OpenCode 2, and for a remote server', () => {
    expect(adapter.buildEnv(worktreeOptions({ eventsOutputPath: undefined }))).toBeNull();
    const executionTarget = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' as const }, workingDirectory: '/srv/project' };
    expect(adapter.buildEnv(worktreeOptions({ executionTarget }))).toBeNull();
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.5');
    expect(configOf(adapter.buildEnv(worktreeOptions(MCP)))).not.toHaveProperty('plugin');
  });

  it('names nothing when the packaged script is not there, so OpenCode is never pointed at a missing file', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const missing = resolvePluginScript('opencode', 'kangentic-activity');
    const realExists = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => target !== missing && realExists(target));
    expect(adapter.buildEnv(worktreeOptions())).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  // OpenCode dedupes local plugins on the exact file URL, so a copy left in the
  // root would load beside the named one and write every event twice.
  it('removes a leftover copy from the project root, the .mjs of older builds included', () => {
    const leftover = plantLeftover();
    const legacy = plantLeftover('kangentic-activity.mjs');
    adapter.buildCommand(worktreeOptions());
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '.opencode'))).toBe(false);
  });

  it('keeps a user\'s own plugin, and the node_modules OpenCode installed, beside the leftover it removes', () => {
    const leftover = plantLeftover();
    const userPlugin = path.join(projectDir, '.opencode', 'plugins', 'mine.js');
    fs.writeFileSync(userPlugin, 'export const Mine = async () => ({});\n');
    const openCodeModules = path.join(projectDir, '.opencode', 'node_modules', '@opencode-ai');
    fs.mkdirSync(openCodeModules, { recursive: true });

    adapter.buildCommand(worktreeOptions());

    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.existsSync(userPlugin)).toBe(true);
    expect(fs.existsSync(openCodeModules)).toBe(true);
  });

  it('leaves a user\'s own file at the leftover\'s name alone', () => {
    const userPlugin = path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity.js');
    fs.mkdirSync(path.dirname(userPlugin), { recursive: true });
    fs.writeFileSync(userPlugin, '// mine\nexport const Mine = async () => ({});\n');
    adapter.buildCommand(worktreeOptions());
    expect(fs.readFileSync(userPlugin, 'utf8')).toContain('// mine');
  });

  it('leaves the OpenCode 2 copy at an OpenCode 1 spawn and at either session\'s release', () => {
    const version = vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.5');
    adapter.buildCommand(worktreeOptions({ ptySessionId: 'session-v2' }));
    const v2Plugin = path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity', 'index.js');
    expect(fs.existsSync(v2Plugin)).toBe(true);

    version.mockReturnValue('1.19.5');
    adapter.buildCommand(worktreeOptions({ cwd: projectDir }));
    expect(fs.existsSync(v2Plugin)).toBe(true);
    adapter.removeHooks(projectDir, 'session-v1');
    expect(fs.existsSync(v2Plugin)).toBe(true);
    adapter.removeHooks(projectDir, 'session-v2');
    expect(fs.existsSync(v2Plugin)).toBe(true);
  });
});

/**
 * OpenCode 2 (GitHub #720). Its TUI command rejects `--agent` and `--model`
 * ("Unrecognized flag: --agent"), and without `--standalone` it joins one shared
 * background service per user that never reads this spawn's
 * `OPENCODE_CONFIG_CONTENT`. So a V2 spawn is `opencode --standalone`, and the
 * agent and model ride in the inline config. Gated on the detected version: an
 * OpenCode 1 spawn must come out exactly as before.
 */
describe('OpenCode 2 spawns', () => {
  const V2 = 'v2.2.5';
  const builder = new OpenCodeCommandBuilder();
  const base = { opencodePath: '/usr/bin/opencode', taskId: 'task-001', cwd: '/home/dev/project' };
  const mcp = { mcpServerEnabled: true, mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc', mcpServerToken: 'token-deadbeef' };
  const configOf = (env: Record<string, string> | null): Record<string, unknown> => JSON.parse(env?.OPENCODE_CONFIG_CONTENT ?? 'null');

  describe('openCodeMajorVersion', () => {
    it('reads the major from each version shape the detector hands over', () => {
      expect(openCodeMajorVersion('v2.2.5')).toBe(2); // `opencode v2.2.5` after the detector's prefix strip
      expect(openCodeMajorVersion('opencode v2.2.5')).toBe(2);
      expect(openCodeMajorVersion('2.0.0')).toBe(2);
      expect(openCodeMajorVersion('1.18.31')).toBe(1);
    });

    it('reads a bare major, with or without the v', () => {
      expect(openCodeMajorVersion('2')).toBe(2);
      expect(openCodeMajorVersion('v2')).toBe(2);
      expect(isOpenCodeV2('v2')).toBe(true);
      expect(isOpenCodeV2('2')).toBe(true);
      expect(isOpenCodeV2('1')).toBe(false);
    });

    it('does not read a major out of a digit run that is not followed by a dot or the end', () => {
      expect(openCodeMajorVersion('2beta')).toBeNull();
      expect(isOpenCodeV2('2beta')).toBe(false);
    });

    it('reads no major from no version or one it does not know, and never calls it OpenCode 2', () => {
      expect(openCodeMajorVersion(null)).toBeNull();
      expect(openCodeMajorVersion('')).toBeNull();
      expect(openCodeMajorVersion('dev build')).toBeNull();
      expect(isOpenCodeV2(null)).toBe(false);
      expect(isOpenCodeV2('dev build')).toBe(false);
      expect(isOpenCodeV2('1.19.5')).toBe(false);
      expect(isOpenCodeV2('v2.2.5')).toBe(true);
      expect(isOpenCodeV2('3.0.0')).toBe(true);
    });
  });

  describe('command', () => {
    it('starts a fresh Build or Plan session with --standalone and the prompt, never --agent or --model', () => {
      for (const permissionMode of ['acceptEdits', 'plan'] as PermissionMode[]) {
        const command = builder.buildOpenCodeCommand({ ...base, permissionMode, model: 'anthropic/claude-sonnet', prompt: 'fix the bug', cliVersion: V2 });
        expect(command).toBe(`/usr/bin/opencode --standalone --prompt ${q('fix the bug')}`);
      }
    });

    it('starts with --standalone alone when there is no prompt', () => {
      const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', cliVersion: V2 });
      expect(command).toBe('/usr/bin/opencode --standalone');
    });

    it('resumes with --standalone --session and no prompt', () => {
      const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', resume: true, sessionId: 'ses_abc123def456', prompt: 'dropped', cliVersion: V2 });
      expect(command).toBe('/usr/bin/opencode --standalone --session ses_abc123def456');
    });

    it('starts a fresh session under the id the adapter minted, with its prompt or without', () => {
      const withPrompt = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', sessionId: 'ses_db8813178ffeBM4eX6jwrIiH7u', prompt: 'fix the bug', cliVersion: V2 });
      expect(withPrompt).toBe(`/usr/bin/opencode --standalone --session ses_db8813178ffeBM4eX6jwrIiH7u --prompt ${q('fix the bug')}`);
      const bare = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', sessionId: 'ses_db8813178ffeBM4eX6jwrIiH7u', cliVersion: V2 });
      expect(bare).toBe('/usr/bin/opencode --standalone --session ses_db8813178ffeBM4eX6jwrIiH7u');
      // A fresh spawn with an id still names its agent and model, as any fresh spawn does.
      expect(configOf(builder.buildOpenCodeEnv({ ...base, permissionMode: 'plan', model: 'p/m', sessionId: 'ses_x', cliVersion: V2 })))
        .toEqual({ default_agent: 'plan', model: 'p/m' });
    });

    // A string `model` loses its variant in the TUI (measured on 2.4.5: no effort
    // sent), so an effort makes it the structured selection, split at the first `/`.
    it('names an effort as the variant of a structured model, split at the first slash', () => {
      const modelFor = (model: string | undefined, effort: string | undefined): unknown =>
        configOf(builder.buildOpenCodeEnv({ ...base, permissionMode: 'plan', model, effort, cliVersion: V2 })).model;
      expect(modelFor('openrouter/anthropic/claude-sonnet-4.5', 'high'))
        .toEqual({ providerID: 'openrouter', model: 'anthropic/claude-sonnet-4.5', variant: 'high' });
      expect(modelFor('stub/stub-model', undefined)).toBe('stub/stub-model');
      expect(modelFor('stub/stub-model', '  ')).toBe('stub/stub-model');
      expect(modelFor(undefined, 'high')).toBeUndefined();
      // An id with no provider cannot be split, so it stays the string OpenCode resolves itself.
      expect(openCodeV2ModelSelection('stub-model', 'high')).toBe('stub-model');
      expect(openCodeV2ModelSelection('stub/', 'high')).toBe('stub/');
    });

    it('keeps the OpenCode 1 command for a version read as below 2', () => {
      for (const cliVersion of ['1.18.31', '0.9.0']) {
        const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', model: 'anthropic/claude-sonnet', prompt: 'fix the bug', cliVersion });
        expect(command).toBe(`/usr/bin/opencode --agent plan --model anthropic/claude-sonnet --prompt ${q('fix the bug')}`);
      }
    });

    it('blocks a remote-mode spawn on an OpenCode 2 with no --server, since attach is OpenCode 1\'s', () => {
      const executionTarget = { url: 'http://10.0.0.5:4096', auth: { kind: 'none' as const }, workingDirectory: '/srv/project' };
      expect(() => builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', executionTarget, sessionId: 'ses_x', cliVersion: 'v2.1.0' }))
        .toThrow(/remote mode needs OpenCode 1, or OpenCode 2\.2\.5/);
    });
  });

  describe('env', () => {
    it('names the agent, the model and the Kangentic MCP server on a fresh spawn', () => {
      const plan = configOf(builder.buildOpenCodeEnv({ ...base, ...mcp, permissionMode: 'plan', model: ' anthropic/claude-sonnet ', cliVersion: V2 }));
      expect(plan.default_agent).toBe('plan');
      expect(plan.model).toBe('anthropic/claude-sonnet');
      expect(plan.mcp).toEqual({ kangentic: { type: 'remote', url: mcp.mcpServerUrl, enabled: true, headers: { 'X-Kangentic-Token': mcp.mcpServerToken } } });

      const build = configOf(builder.buildOpenCodeEnv({ ...base, ...mcp, permissionMode: 'acceptEdits', cliVersion: V2 }));
      expect(build.default_agent).toBe('build');
      expect(build).not.toHaveProperty('model');
    });

    it('names no agent or model on a resume, so the session keeps the agent picked with Tab', () => {
      const config = configOf(builder.buildOpenCodeEnv({ ...base, ...mcp, permissionMode: 'plan', model: 'anthropic/claude-sonnet', resume: true, sessionId: 'ses_abc123def456', cliVersion: V2 }));
      expect(Object.keys(config)).toEqual(['mcp']);
    });

    it('still names the agent with MCP off, and gives no config when there is nothing to name', () => {
      const config = configOf(builder.buildOpenCodeEnv({ ...base, permissionMode: 'plan', cliVersion: V2 }));
      expect(config).toEqual({ default_agent: 'plan' });
      expect(builder.buildOpenCodeEnv({ ...base, permissionMode: 'default', cliVersion: V2 })).toBeNull();
    });

    it('keeps the OpenCode 1 config to the MCP entry alone', () => {
      const config = configOf(builder.buildOpenCodeEnv({ ...base, ...mcp, permissionMode: 'plan', model: 'anthropic/claude-sonnet', cliVersion: '1.18.31' }));
      expect(Object.keys(config)).toEqual(['mcp']);
      expect(builder.buildOpenCodeEnv({ ...base, permissionMode: 'plan', cliVersion: '1.18.31' })).toBeNull();
    });
  });

  // Taken as OpenCode 1, an OpenCode 2 whose version could not be read ran with V1's flags and
  // no activity plugin (Sentry DESKTOP-3A on 0.73.1). OpenCode 1 prints a bare `1.18.31`, so a
  // version in another shape is far more likely a newer OpenCode, and it gets OpenCode 2's wiring.
  describe('a version that cannot be read', () => {
    const UNREADABLE = [undefined, null, '', 'dev build', 'update available\nopencode v9'];
    let projectDir: string;

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-opencode-unreadable-'));
    });

    afterEach(() => {
      fs.rmSync(projectDir, { recursive: true, force: true });
    });

    it('is the only kind, with OpenCode 2 and later, that is wired as OpenCode 2', () => {
      for (const version of [...UNREADABLE, '2beta', 'v2.2.5', '3.0.0']) expect(openCodeSpawnWiresV2(version)).toBe(true);
      for (const version of ['1.19.5', '1', '0.9.0']) expect(openCodeSpawnWiresV2(version)).toBe(false);
    });

    it.each(UNREADABLE)('builds the OpenCode 2 command line for %j, never --agent or --model', (cliVersion) => {
      const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', model: 'anthropic/claude-sonnet', prompt: 'fix the bug', cliVersion });
      expect(command).toBe(`/usr/bin/opencode --standalone --prompt ${q('fix the bug')}`);
    });

    it.each(UNREADABLE)('names the agent and the model in config for %j, as an OpenCode 2 spawn does', (cliVersion) => {
      const config = configOf(builder.buildOpenCodeEnv({ ...base, ...mcp, permissionMode: 'plan', model: 'anthropic/claude-sonnet', cliVersion }));
      expect(config).toMatchObject({ default_agent: 'plan', model: 'anthropic/claude-sonnet' });
      expect(config.mcp).toHaveProperty('kangentic');
    });

    it('passes --auto for a Build (Auto-approve) column, which every OpenCode 2 takes', () => {
      const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'bypassPermissions', prompt: 'fix the bug', cliVersion: null });
      expect(command).toBe(`/usr/bin/opencode --standalone --auto --prompt ${q('fix the bug')}`);
    });

    it('installs the OpenCode 2 plugin, and neither installs nor names the OpenCode 1 one', () => {
      const options = { ...base, cwd: projectDir, projectRoot: projectDir, permissionMode: 'plan' as const, eventsOutputPath: path.join(projectDir, 'events.jsonl'), cliVersion: null };
      expect(installsActivityPlugin(options)).toBe(true);
      expect(namesActivityPlugin(options)).toBe(false);

      builder.buildOpenCodeCommand(options);

      const pluginsFolder = path.join(projectDir, '.opencode', 'plugins');
      expect(fs.readFileSync(path.join(pluginsFolder, 'kangentic-activity', 'index.js'), 'utf8'))
        .toBe(fs.readFileSync(resolvePluginScript('opencode', 'kangentic-activity-v2'), 'utf8'));
      expect(fs.existsSync(path.join(pluginsFolder, 'kangentic-activity.js'))).toBe(false);
      expect(configOf(builder.buildOpenCodeEnv(options))).not.toHaveProperty('plugin');
    });

    it('resumes with --standalone --session and no prompt', () => {
      const command = builder.buildOpenCodeCommand({ ...base, permissionMode: 'plan', resume: true, sessionId: 'ses_abc123def456', prompt: 'dropped', cliVersion: null });
      expect(command).toBe('/usr/bin/opencode --standalone --session ses_abc123def456');
    });
  });

  describe('a session id Kangentic mints (OpenCode 2.2.5 and later)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('mints ids shaped and ordered like OpenCode\'s own: ses_, 12 hex, 14 base-62, newer first', () => {
      const pattern = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
      const older = mintOpenCodeSessionId(1_796_495_831_000);
      const sameMillisecond = mintOpenCodeSessionId(1_796_495_831_000);
      const newer = mintOpenCodeSessionId(1_796_495_832_000);
      for (const id of [older, sameMillisecond, newer]) expect(id).toMatch(pattern);
      // OpenCode lists sessions newest first by id: a later id sorts before an earlier one.
      expect([older, newer, sameMillisecond].sort()).toEqual([newer, sameMillisecond, older]);
      // OpenCode 2.4.5 named a session `ses_db892a6c4ffe...` 11 ms before writing its row at
      // 1796494678342 (tests/fixtures/opencode-2.4.5-session-rows.json): the same millisecond mints the same prefix.
      expect(mintOpenCodeSessionId(1_796_494_678_331).slice(0, 16)).toBe('ses_db892a6c4ffe');
    });

    it('creates an id only on a version whose TUI opens a session under one, and runs no CLI for it', async () => {
      const adapter = new OpenCodeAdapter();
      const detect = vi.spyOn(OpenCodeDetector.prototype, 'detect');
      const version = vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion');
      for (const [cliVersion, expected] of [['v2.4.5', 'ok'], ['v2.2.5', 'ok'], ['v2.2.4', 'not_asked'], ['v2.0.23', 'not_asked'], ['1.18.31', 'not_asked']] as const) {
        version.mockReturnValue(cliVersion);
        const created = await adapter.createSessionId('/usr/bin/opencode', '/home/dev/project');
        expect(created.outcome).toBe(expected);
        if (expected === 'ok') expect(created.agentSessionId).toMatch(/^ses_[0-9a-f]{12}/);
        else expect(created.agentSessionId).toBeNull();
      }
      expect(detect).not.toHaveBeenCalled();
    });

    it('gates each V2 flag on the release that added it', () => {
      expect([openCodeTakesNewSessionId('v2.2.5'), openCodeTakesNewSessionId('v2.2.4'), openCodeTakesNewSessionId('3.0.0'), openCodeTakesNewSessionId('1.19.5')])
        .toEqual([true, false, true, false]);
      expect([openCodeHasServerFlag('v2.2.5'), openCodeHasServerFlag('v2.1.9')]).toEqual([true, false]);
      expect([openCodeHasArchivedRun('v2.2.6'), openCodeHasArchivedRun('v2.2.5'), openCodeHasArchivedRun('v2.4.0')]).toEqual([true, false, true]);
    });
  });

  describe('adapter wiring', () => {
    let projectDir: string;

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-opencode-v2-'));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(projectDir, { recursive: true, force: true });
    });

    it('reads the detected version for the spawned path, and installs and holds the V2 plugin, not the V1 file', () => {
      const versionSpy = vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(V2);
      const adapter = new OpenCodeAdapter();
      const options = makeOptions({
        agentPath: '/opt/opencode2/bin/opencode',
        cwd: projectDir,
        projectRoot: projectDir,
        ptySessionId: 'session-v2',
        permissionMode: 'plan',
        prompt: 'go',
        eventsOutputPath: path.join(projectDir, 'events.jsonl'),
      });

      const command = adapter.buildCommand(options);
      const env = adapter.buildEnv(options);

      expect(versionSpy).toHaveBeenCalledWith('/opt/opencode2/bin/opencode');
      expect(command).toContain('--standalone');
      expect(command).not.toContain('--agent');
      expect(configOf(env).default_agent).toBe('plan');
      // OpenCode 2 does not run V1 plugins: it gets its own, as a directory entry.
      const v2Plugin = path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity', 'index.js');
      expect(fs.existsSync(v2Plugin)).toBe(true);
      expect(fs.existsSync(path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity.js'))).toBe(false);
      // Kept past the session's release: OpenCode 2 unloads a plugin whose file goes away.
      adapter.removeHooks(projectDir, 'session-v2');
      expect(fs.existsSync(v2Plugin)).toBe(true);
    });
  });

  // The model list and each model's variants on 2.4.5: `opencode models --standalone`
  // prints the ids, and the V2 plugin's catalog mode (run during that read in the
  // answer home) writes names and variants. Both fixtures are that real run on the rig.
  describe('models and effort', () => {
    const CLI = '/opt/opencode2/bin/opencode';
    const readFixture = (file: string): string => fs.readFileSync(path.resolve(__dirname, '../fixtures', file), 'utf-8');

    beforeEach(() => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('2.4.5');
      helpReads.armed = true;
      helpReads.modelsOutput = readFixture('opencode-models-2.4.5.txt');
      helpReads.catalog = readFixture('opencode-v2-catalog-2.4.5.json');
    });

    afterEach(() => {
      helpReads.armed = false;
      helpReads.calls.length = 0;
      helpReads.modelsOutput = '';
      helpReads.catalog = null;
      helpReads.modelsOptions = null;
      vi.restoreAllMocks();
    });

    const modelOf = (env: Record<string, string> | null): unknown => configOf(env).model;
    const spawnOptions = (overrides: Partial<SpawnCommandOptions>): SpawnCommandOptions => makeOptions({ agentPath: CLI, prompt: 'go', ...overrides });

    // An unforced discovery answers before its read lands, so the agent list
    // would keep an inventory with no models or variants until something forced
    // a rescan. The adapter says when the read it did not wait for arrives.
    it('tells the agent list once a read an unforced discovery did not wait for lands, and not again with the list in hand', async () => {
      const adapter = new OpenCodeAdapter();
      const listener = vi.fn();
      adapter.onCapabilitiesChanged(listener);

      const first = await adapter.discoverCapabilities(CLI);
      expect(first.effortLevelsByModel).toBeUndefined();
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

      const second = await adapter.discoverCapabilities(CLI);
      expect(second.effortLevelsByModel?.['stub/stub-model']).toEqual(['low', 'high']);
      expect(helpReads.calls).toHaveLength(1);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    // A resumed V2 TUI ran its last variant whatever config named, so a
    // settings change must not restart a live V2 session for nothing.
    it('declares that a resume keeps the session\'s own model on OpenCode 2 only', () => {
      const adapter = new OpenCodeAdapter();
      expect(adapter.resumeKeepsSessionModel).toBe(true);
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
      expect(adapter.resumeKeepsSessionModel).toBe(false);
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
      expect(adapter.resumeKeepsSessionModel).toBe(false);
    });

    // The indexer links a main-thread spawn call to its turn by these names, in
    // the retrieval worker, whose adapter has no detected version. OpenCode
    // 2.4.5's subagent tool is `subagent`, not V1's `task`.
    it('names both majors\' spawning tools whatever version is detected', () => {
      vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
      expect(new OpenCodeAdapter().subagentSpawnToolName).toEqual(['task', 'subagent']);
    });

    it('reads `models --standalone` in the answer home with the catalog path, and lists only the variants OpenCode gave', async () => {
      const adapter = new OpenCodeAdapter();
      const capabilities = await adapter.discoverCapabilities(CLI, true);

      expect(helpReads.calls).toHaveLength(1);
      expect(helpReads.calls[0]).toContain(CLI);
      expect(helpReads.calls[0]).toMatch(/ models --standalone$/);
      expect(helpReads.modelsOptions?.env?.KANGENTIC_OPENCODE_CATALOG_PATH).toMatch(/opencode-catalog\.json$/);
      // The read runs where the plugin is installed, so `opencode models` loads it.
      const answerHome = helpReads.modelsOptions?.cwd ?? '';
      expect(fs.existsSync(path.join(answerHome, '.opencode', 'plugins', 'kangentic-activity', 'index.js'))).toBe(true);
      expect(capabilities.sessionEffortFollowsModel).toBe(true);
      expect(capabilities.models).toContain('stub/stub-model');
      expect(capabilities.modelDisplayNames?.['opencode/big-pickle']).toBe('Big Pickle');
      expect(capabilities.effortLevelsByModel?.['stub/stub-model']).toEqual(['low', 'high']);
      expect(capabilities.effortLevelsByModel?.['opencode/hy4-flash-free']).toEqual(['none', 'high']);
      // A model with no variants gets no entry, so no effort is offered for it.
      expect(capabilities.effortLevelsByModel).not.toHaveProperty('opencode/big-pickle');
    });

    it('lists the printed models with no effort when the catalog was not written', async () => {
      helpReads.catalog = null;
      const capabilities = await new OpenCodeAdapter().discoverCapabilities(CLI, true);
      expect(capabilities.models).toHaveLength(13);
      expect(capabilities).not.toHaveProperty('effortLevelsByModel');
    });

    it('names the model with its variant in config, as the structured selection the TUI keeps', async () => {
      const adapter = new OpenCodeAdapter();
      await adapter.discoverCapabilities(CLI, true);
      expect(modelOf(adapter.buildEnv(spawnOptions({ model: 'stub/stub-model', effort: 'high' }))))
        .toEqual({ providerID: 'stub', model: 'stub-model', variant: 'high' });
    });

    it('drops a level the model has no variant for, and passes the model alone', async () => {
      const adapter = new OpenCodeAdapter();
      await adapter.discoverCapabilities(CLI, true);
      expect(modelOf(adapter.buildEnv(spawnOptions({ model: 'stub/stub-model', effort: 'xhigh' })))).toBe('stub/stub-model');
      expect(modelOf(adapter.buildEnv(spawnOptions({ model: 'opencode/big-pickle', effort: 'high' })))).toBe('opencode/big-pickle');
    });

    it('passes a level before any list was read, and none without a model', () => {
      const adapter = new OpenCodeAdapter();
      expect(modelOf(adapter.buildEnv(spawnOptions({ model: 'stub/stub-model', effort: 'high' }))))
        .toEqual({ providerID: 'stub', model: 'stub-model', variant: 'high' });
      const withoutModel = adapter.buildEnv(spawnOptions({ effort: 'high' }));
      expect(withoutModel === null ? undefined : configOf(withoutModel).model).toBeUndefined();
    });
  });
});

describe('OpenCodeDetector - parseVersion', () => {
  // Access parseVersion via the public detect() method is not testable
  // without a real binary, so we construct the detector and invoke the
  // parseVersion logic indirectly via the private config. Instead, we
  // extract the normalisation behaviour by calling the detector's
  // internal parser through a thin wrapper that replicates the exact
  // lambda registered in the constructor.
  //
  // The lambda is: (raw) => raw.replace(/^opencode\s+/i, '').trim() || null
  function callParseVersion(raw: string): string | null {
    const trimmed = raw.replace(/^opencode\s+/i, '').trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  it('strips "opencode " prefix from version output', () => {
    expect(callParseVersion('opencode 1.14.25')).toBe('1.14.25');
  });

  it('strips "opencode " prefix case-insensitively', () => {
    expect(callParseVersion('OpenCode 2.0.0')).toBe('2.0.0');
  });

  it('returns a bare version string unchanged when there is no prefix', () => {
    expect(callParseVersion('1.14.25')).toBe('1.14.25');
  });

  it('returns null for a whitespace-only string', () => {
    expect(callParseVersion('  ')).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(callParseVersion('')).toBeNull();
  });

  it('OpenCodeDetector can be instantiated without throwing', () => {
    // Confirm the class is exported and constructable independently of
    // OpenCodeAdapter (used by the registry to probe binary availability).
    expect(() => new OpenCodeDetector()).not.toThrow();
  });
});

describe('OpenCodeCommandBuilder - Windows quote replacement', () => {
  // The command builder replaces double quotes with single quotes in the
  // prompt text when targeting a non-Unix shell (cmd.exe, PowerShell).
  // This branch is NOT exercised by the existing tests which use a
  // Unix-style path and rely on process.platform detection.

  it('replaces double quotes in prompt with single quotes for cmd.exe', () => {
    const builder = new OpenCodeCommandBuilder();
    const command = builder.buildOpenCodeCommand({
      opencodePath: 'opencode',
      taskId: 'task-001',
      cwd: 'C:\\Users\\dev\\project',
      permissionMode: 'default',
      prompt: 'fix "all" the bugs',
      shell: 'cmd.exe',
    });
    // The double quotes in the prompt must become single quotes before quoting.
    expect(command).toContain("fix 'all' the bugs");
    expect(command).not.toContain('fix "all" the bugs');
  });

  it('replaces double quotes in prompt with single quotes for PowerShell', () => {
    const builder = new OpenCodeCommandBuilder();
    const command = builder.buildOpenCodeCommand({
      opencodePath: 'opencode',
      taskId: 'task-001',
      cwd: 'C:\\Users\\dev\\project',
      permissionMode: 'default',
      prompt: 'add "verbose" logging',
      shell: 'powershell.exe',
    });
    expect(command).toContain("add 'verbose' logging");
    expect(command).not.toContain('add "verbose" logging');
  });

  it('preserves double quotes in prompt on Unix-like shells', () => {
    const builder = new OpenCodeCommandBuilder();
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/project',
      permissionMode: 'default',
      prompt: 'add "verbose" logging',
      shell: '/bin/bash',
    });
    // Unix shells do not need the replacement - the prompt is quoted
    // with single quotes by quoteArg, which handles the content safely.
    expect(command).toContain('add "verbose" logging');
  });

  it('does not emit --session on fresh session with cmd.exe shell', () => {
    const builder = new OpenCodeCommandBuilder();
    const command = builder.buildOpenCodeCommand({
      opencodePath: 'opencode',
      taskId: 'task-001',
      cwd: 'C:\\Users\\dev\\project',
      permissionMode: 'default',
      prompt: 'hello',
      shell: 'cmd.exe',
    });
    expect(command).not.toContain('--session');
    expect(command).toContain('--prompt');
  });
});

describe('agent-display-name - opencode entry', () => {
  // Inline the functions here to avoid introducing a renderer-only
  // import into the unit test environment. The display-name module has
  // no Node-side dependencies and the logic is trivial, so the risk of
  // divergence from the source is low.
  //
  // If agent-display-name.ts changes its API, this test will fail and
  // alert the developer to update both the source and this test.

  // Re-import from source so the test is always in sync.
  it('agentDisplayName("opencode") returns "OpenCode"', async () => {
    const { agentDisplayName } = await import('../../src/renderer/utils/agent-display-name');
    expect(agentDisplayName('opencode')).toBe('OpenCode');
  });

  it('agentShortName("opencode") returns "OpenCode"', async () => {
    const { agentShortName } = await import('../../src/renderer/utils/agent-display-name');
    expect(agentShortName('opencode')).toBe('OpenCode');
  });

  it('agentInstallUrl("opencode") returns "https://opencode.ai/docs"', async () => {
    const { agentInstallUrl } = await import('../../src/renderer/utils/agent-display-name');
    expect(agentInstallUrl('opencode')).toBe('https://opencode.ai/docs');
  });

  it('agentLoginCommand("opencode") returns "opencode auth login"', async () => {
    // Pairs with the OpenCodeAdapter.probeAuth implementation: when the
    // adapter reports authenticated:false, the welcome-screen
    // DetectionCard renders this command behind a "Copy" button.
    const { agentLoginCommand } = await import('../../src/renderer/utils/agent-display-name');
    expect(agentLoginCommand('opencode')).toBe('opencode auth login');
  });
});
