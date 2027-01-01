/**
 * Unit tests for KimiAdapter against Kimi Code CLI 2.x: detection, the command,
 * the session environment, id capture, and registry integration.
 *
 * Every flag and format comes from the CLI's docs and source at 2.4.1 (see the
 * adapter's header). Few have been checked against a real run, so most of these
 * pin our reading of them, and a change of the CLI's shape needs a real probe
 * first.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { KimiCommandBuilder, kimiPermissionFlags } from '../../src/main/agent/adapters/kimi/command-builder';
import { lastAssistantText, parseKimiVersion } from '../../src/main/agent/adapters/kimi/kimi-adapter';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { HookNodeState } from '../../src/main/agent/shared/hook-node';
import { EventType, type PermissionMode, type SessionIdLoginEvidence, type StoredCliTarget } from '../../src/shared/types';
import {
  agentDisplayName,
  agentShortName,
  agentInstallUrl,
} from '../../src/renderer/utils/agent-display-name';

let mockWhichResult: string | Error = '/usr/bin/kimi';
let mockExecVersionStdout = '2.4.1\n';
let mockExecVersionShouldFail = false;
let execVersionCallCount = 0;

vi.mock('which', () => ({
  default: async () => {
    if (mockWhichResult instanceof Error) throw mockWhichResult;
    return mockWhichResult;
  },
}));

vi.mock('../../src/main/agent/shared/exec-version', () => ({
  execVersion: async () => {
    execVersionCallCount++;
    if (mockExecVersionShouldFail) throw new Error('command not found');
    return { stdout: mockExecVersionStdout, stderr: '' };
  },
}));

const RELAY_PATH = '/opt/kangentic/mcp-relay-bridge.js';
let nodeState: HookNodeState = 'yes';
/** What the boot's node lookup answers when it is awaited. */
let lookupAnswer: HookNodeState | null = null;
let lookupAwaits = 0;

vi.mock('../../src/main/agent/shared/bridge-utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/bridge-utils')>();
  return {
    ...original,
    resolveBridgeScript: (name: string) => (name === 'mcp-relay-bridge' ? RELAY_PATH : original.resolveBridgeScript(name)),
  };
});
vi.mock('../../src/main/agent/shared/hook-node', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/hook-node')>(),
  hookNodeStateNow: () => nodeState,
  awaitHookNode: async () => {
    lookupAwaits += 1;
    if (lookupAnswer !== null) nodeState = lookupAnswer;
    return nodeState;
  },
}));

const { KimiAdapter } = await import('../../src/main/agent/adapters/kimi');

const SESSION_ID = 'session_73013240-b192-422f-99a3-7cf37eac045a';

function makeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/bin/kimi',
    taskId: 'task-1',
    cwd: '/projects/my-app',
    permissionMode: 'default',
    shell: 'bash',
    mcpServerEnabled: false,
    ...overrides,
  };
}

describe('KimiAdapter', () => {
  let adapter: InstanceType<typeof KimiAdapter>;
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    adapter = new KimiAdapter();
    mockWhichResult = '/usr/bin/kimi';
    mockExecVersionStdout = '2.4.1\n';
    mockExecVersionShouldFail = false;
    execVersionCallCount = 0;
    nodeState = 'yes';
    lookupAnswer = null;
    lookupAwaits = 0;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-kimi-adapter-'));
    savedHome = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = home;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  describe('declarations', () => {
    it('owns no session id, and captures the CLI\'s own', () => {
      expect(adapter.supportsCallerSessionId).toBe(false);
      expect(adapter.capturesInteractiveSessionId).toBe(true);
    });

    it('types every prompt in: its interactive session takes none on the command line', () => {
      expect(adapter.freshPromptDelivery).toBe('typed');
      expect(adapter.resumePromptDelivery).toBe('typed');
    });

    it('offers each of the CLI\'s modes, and the ones it lacks not at all', () => {
      expect(adapter.permissions.map((entry) => entry.mode)).toEqual(['plan', 'default', 'auto', 'bypassPermissions']);
      expect(adapter.defaultPermission).toBe('default');
    });

    it('names the tools its transcripts are read by', () => {
      expect(adapter.subagentSpawnToolName).toBe('Agent');
      expect(adapter.fileChangeTools).toEqual([{ tool: 'Write', pathField: 'path' }, { tool: 'Edit', pathField: 'path' }]);
    });

    it('cannot be the Workflow agent', async () => {
      const { canBeWorkflowAgent } = await import('../../src/main/agent/shared/workflow-agent-capability');
      expect(canBeWorkflowAgent(adapter)).toBe(false);
      // Each reason stands on its own.
      expect(canBeWorkflowAgent({ kangenticMcp: 'per-session', supportsCallerSessionId: true, freshPromptDelivery: 'typed' })).toBe(false);
      expect(canBeWorkflowAgent({ kangenticMcp: 'per-session', supportsCallerSessionId: true })).toBe(true);
      // The folder-shared server alone rules it out: the id and prompt delivery would pass.
      expect(canBeWorkflowAgent({ kangenticMcp: 'shared-folder', supportsCallerSessionId: true })).toBe(false);
    });

    it('reads turn ends from the wire, keeps a parser per session, and scopes transcript reads by time', () => {
      expect(adapter.runtime.reportsTurnEnd).toBe(true);
      expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
      expect(typeof adapter.runtime.sessionHistory?.createParse).toBe('function');
      expect(adapter.scopesTranscriptReadsByTime).toBe(true);
    });
  });

  // The parser follows the session's own stamp, whatever the node lookup says
  // when the history file is attached: a mismatch leaves a hold its agent can
  // never release.
  describe('the session history parser and the session\'s stamp', () => {
    const wireLines = fs.readFileSync(
      path.resolve(__dirname, '../fixtures/kimi-background/kimi-2.9.1-wire-launch.jsonl'),
      'utf-8',
    ).trim().split('\n');

    const backgroundEventCount = (reportsBackgroundCommands: boolean): number => {
      const parseChunk = adapter.runtime.sessionHistory!.createParse!({ reportsBackgroundCommands });
      return wireLines
        .flatMap((line) => parseChunk(line + '\n', 'append').events)
        .filter((event) => event.type === EventType.BackgroundShellStart || event.type === EventType.BackgroundShellEnd)
        .length;
    };

    it.each<[HookNodeState, boolean, number]>([
      ['yes', false, 0],
      ['no', true, 2],
      ['yes', true, 2],
      ['no', false, 0],
    ])('with node %s and a stamp of %s reports %i background events', (state, stamp, expectedCount) => {
      nodeState = state;
      expect(backgroundEventCount(stamp)).toBe(expectedCount);
    });
  });

  describe('prompt and first-output detection', () => {
    const detectIdle = (data: string): boolean => {
      const activity = adapter.runtime.activity;
      return activity.kind === 'hooks_and_pty' ? activity.detectIdle?.(data) ?? false : false;
    };

    it.each(['x\n> ', 'x\n❯ ', '\x1b[?25l> '])('sees an input prompt glyph alone on the cursor row in %j', (data) => {
      expect(detectIdle(data)).toBe(true);
    });

    it('does not take working output for a prompt', () => {
      expect(detectIdle('Doing work...')).toBe(false);
      expect(detectIdle('a > b')).toBe(false);
    });

    it('takes the cursor hiding as the first drawn frame, and nothing else', () => {
      expect(adapter.detectFirstOutput('\x1b[?25l')).toBe(true);
      expect(adapter.detectFirstOutput('plain shell banner')).toBe(false);
    });
  });

  describe('detect', () => {
    /** The detector stats what it probes, so the path has to exist. */
    function installedCli(): string {
      const cliPath = path.join(home, 'kimi');
      fs.writeFileSync(cliPath, '');
      return cliPath;
    }

    it('reads the bare version 2.x prints', async () => {
      const cliPath = installedCli();
      expect(await adapter.detect(cliPath)).toMatchObject({ found: true, path: cliPath, version: '2.4.1' });
    });

    it('falls back to which when no override path', async () => {
      mockWhichResult = installedCli();
      expect(await adapter.detect()).toMatchObject({ found: true, path: mockWhichResult });
    });

    it('does not take the archived 1.x CLI for Kimi Code, which runs no agent from 1.52', async () => {
      mockExecVersionStdout = 'kimi, version 1.52.0\nkimi-cli is no longer maintained.\n';
      expect((await adapter.detect(installedCli())).found).toBe(false);
    });

    it('caches detection until invalidated', async () => {
      const cliPath = installedCli();
      await adapter.detect(cliPath);
      await adapter.detect(cliPath);
      expect(execVersionCallCount).toBe(1);
      adapter.invalidateDetectionCache();
      await adapter.detect(cliPath);
      expect(execVersionCallCount).toBe(2);
    });
  });

  describe('parseKimiVersion', () => {
    it.each([
      ['2.4.1', '2.4.1'],
      ['v2.5.0-canary.20261102033430-40590f6', '2.5.0-canary.20261102033430-40590f6'],
      ['kimi 3.0.0', '3.0.0'],
      // Kimi Code's own releases before 2.0.0, which print the same bare version.
      ['0.43.1', '0.43.1'],
    ])('reads %s', (raw, version) => {
      expect(parseKimiVersion(raw)).toBe(version);
    });

    it.each(['kimi, version 1.37.0', 'kimi-cli, version 1.0.0', 'not a version', ''])('refuses %s', (raw) => {
      expect(parseKimiVersion(raw)).toBeNull();
    });
  });

  describe('buildCommand', () => {
    it('starts the CLI bare, with no working-directory flag', () => {
      const command = adapter.buildCommand(makeOptions());
      expect(command).toContain('/usr/bin/kimi');
      expect(command).not.toContain('-w');
      expect(command).not.toContain('--work-dir');
    });

    it('never carries a prompt, fresh or resumed', () => {
      expect(adapter.buildCommand(makeOptions({ prompt: 'do the thing' }))).not.toContain('do the thing');
      expect(adapter.buildCommand(makeOptions({ prompt: 'do the thing', sessionId: SESSION_ID, resume: true }))).not.toContain('do the thing');
    });

    it('resumes by --session, and continues only when asked', () => {
      expect(adapter.buildCommand(makeOptions({ sessionId: SESSION_ID, resume: true }))).toContain(`--session ${SESSION_ID}`);
      const builder = new KimiCommandBuilder();
      const base = { kimiPath: '/usr/bin/kimi', taskId: 't', cwd: '/w', permissionMode: 'default' as const, shell: 'bash' };
      expect(builder.buildKimiCommand({ ...base, useContinueFallback: true })).toContain('--continue');
      // The two conflict in the CLI, and the explicit id wins.
      const both = builder.buildKimiCommand({ ...base, sessionId: SESSION_ID, useContinueFallback: true });
      expect(both).toContain('--session');
      expect(both).not.toContain('--continue');
    });

    it('passes a model alias, and none when blank', () => {
      expect(adapter.buildCommand(makeOptions({ model: 'kimi-code/k3' }))).toContain('--model');
      expect(adapter.buildCommand(makeOptions({ model: '  ' }))).not.toContain('--model');
    });

    it('maps every permission mode to the CLI\'s flag', () => {
      const expected: Array<[PermissionMode, string[]]> = [
        ['plan', ['--plan']],
        ['default', []],
        ['auto', ['--yolo']],
        ['bypassPermissions', ['--auto']],
        ['acceptEdits', []],
        ['dontAsk', []],
      ];
      for (const [mode, flags] of expected) expect(kimiPermissionFlags(mode)).toEqual(flags);
    });

    it('writes Kangentic\'s server into the folder, and strips it with the last session', () => {
      const cwd = path.join(home, 'project');
      fs.mkdirSync(cwd);
      const session = path.join(home, 'session');
      const configPath = path.join(cwd, '.kimi-code', 'mcp.json');
      const options = (ptySessionId: string) => makeOptions({
        cwd,
        ptySessionId,
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:9000/mcp/p',
        mcpServerToken: 'secret-token',
        statusOutputPath: path.join(session, 'status.json'),
      });

      const command = adapter.buildCommand(options('session-1'));
      adapter.buildCommand(options('session-2'));
      expect(command).not.toContain('secret-token');
      expect(JSON.parse(fs.readFileSync(configPath, 'utf-8')).mcpServers.kangentic).toEqual({ command: 'node', args: [RELAY_PATH] });
      expect(fs.readFileSync(configPath, 'utf-8')).not.toContain('secret-token');

      adapter.removeHooks(cwd, 'session-1');
      expect(fs.existsSync(configPath)).toBe(true);
      adapter.removeHooks(cwd, 'session-2');
      expect(fs.existsSync(configPath)).toBe(false);
    });

    it('writes nothing with no token, which the server would refuse', () => {
      const cwd = path.join(home, 'project');
      fs.mkdirSync(cwd);
      adapter.buildCommand(makeOptions({ cwd, mcpServerEnabled: true, mcpServerUrl: 'http://127.0.0.1:9000/mcp/p', statusOutputPath: path.join(home, 'status.json') }));
      expect(fs.existsSync(path.join(cwd, '.kimi-code'))).toBe(false);
    });
  });

  describe('the node its MCP relay runs on', () => {
    // A 'per-session' answer over an HTTP entry would offer the mark tool on a URL another session shares.
    it.each([
      ['yes', 'per-session'],
      ['login_shell', 'per-session'],
      ['no', 'shared-folder'],
      ['unknown', 'shared-folder'],
    ] as const)('with node %s, declares %s, as the entry it writes does, and background commands to match', (state, declared) => {
      nodeState = state;
      const cwd = path.join(home, 'project');
      fs.mkdirSync(cwd);
      adapter.buildCommand(makeOptions({
        cwd,
        ptySessionId: 'session-1',
        mcpServerEnabled: true,
        mcpServerUrl: 'http://127.0.0.1:9000/mcp/p',
        mcpServerToken: 'secret-token',
        statusOutputPath: path.join(home, 'session', 'status.json'),
      }));
      const written = fs.readFileSync(path.join(cwd, '.kimi-code', 'mcp.json'), 'utf-8');

      expect(adapter.kangenticMcp).toBe(declared);
      expect(written.includes('http://127.0.0.1:9000/mcp/p')).toBe(declared === 'shared-folder');
      expect(written).not.toContain('secret-token');
      expect(adapter.backgroundCommands).toEqual(
        declared === 'per-session' ? { source: 'session-history', launchHint: false } : undefined,
      );
    });

    it('waits for the boot\'s lookup before a launch is built', async () => {
      nodeState = 'unknown';
      lookupAnswer = 'yes';
      await adapter.ensureTrust('/projects/my-app');
      expect(lookupAwaits).toBe(1);
      expect(adapter.kangenticMcp).toBe('per-session');
    });

    it('does not wait for a WSL place, whose relay needs no node', async () => {
      nodeState = 'unknown';
      await adapter.ensureTrust('/projects/my-app', { kind: 'wsl', distro: 'Ubuntu' } as SpawnCommandOptions['cliTarget']);
      expect(lookupAwaits).toBe(0);
    });
  });

  describe('buildEnv', () => {
    it('answers the folder trust prompt and the update preflight for the process', () => {
      const env = adapter.buildEnv(makeOptions());
      expect(env?.KIMI_CODE_TRUST_WORKSPACE).toBe('1');
      expect(env?.KIMI_CODE_NO_AUTO_UPDATE).toBe('1');
    });

    // The folder's mcp.json names neither value, so without them the relay lists no tools.
    it('carries the MCP URL and token, only for a session whose MCP is wired', () => {
      const wired = makeOptions({ mcpServerEnabled: true, mcpServerUrl: 'http://127.0.0.1:9000/mcp/p', mcpServerToken: 'token-1' });
      expect(adapter.buildEnv(wired)).toMatchObject({ KANGENTIC_MCP_URL: 'http://127.0.0.1:9000/mcp/p', KANGENTIC_MCP_TOKEN: 'token-1' });
      for (const unwired of [makeOptions(), { ...wired, mcpServerEnabled: false }, { ...wired, mcpServerToken: undefined }]) {
        const env = adapter.buildEnv(unwired);
        expect(env).not.toHaveProperty('KANGENTIC_MCP_URL');
        expect(env).not.toHaveProperty('KANGENTIC_MCP_TOKEN');
      }
    });

    // The screen's default is "Migrate now", so the typed first prompt's Enter
    // would pick it. A relative name needs no translation for a WSL distro.
    it('points the legacy data folder at a relative path, which turns the migration screen off', () => {
      const shareDir = adapter.buildEnv(makeOptions())?.KIMI_SHARE_DIR ?? '';
      expect(shareDir).not.toBe('');
      expect(path.isAbsolute(shareDir)).toBe(false);
    });

    it('carries a column\'s effort, which has no flag', () => {
      expect(adapter.buildEnv(makeOptions({ effort: 'high' }))?.KIMI_MODEL_THINKING_EFFORT).toBe('high');
    });
  });

  // Kimi's session file appears at the first message and carries no launch time, so its scan cannot
  // bound a match to the spawn window. Declaring it would let the manager drop a late capture.
  it('does not declare filesystemMatchWithinSpawnWindow', () => {
    expect(adapter.runtime.sessionId?.filesystemMatchWithinSpawnWindow).not.toBe(true);
  });

  describe('runtime.sessionId.fromOutput', () => {
    const fromOutput = (data: string) => adapter.runtime.sessionId?.fromOutput?.(data) ?? null;

    it('reads the welcome box on a resume', () => {
      expect(fromOutput(`│ Directory: /w │\n│ Session:   ${SESSION_ID} │`)).toBe(SESSION_ID);
    });

    it('reads the exit hint', () => {
      expect(fromOutput(`To resume this session: kimi -r ${SESSION_ID}`)).toBe(SESSION_ID);
    });

    it('reads the ULID form the docs show', () => {
      expect(fromOutput('Session:   01HZ5K3M9QXV7T2B4N8R6WYCDE')).toBe('01HZ5K3M9QXV7T2B4N8R6WYCDE');
    });

    it('takes a ULID of exactly 26 characters and nothing longer', () => {
      const ulid = '01HZ5K3M9QXV7T2B4N8R6WYCDE';
      expect(ulid).toHaveLength(26);
      expect(fromOutput(`Session: ${ulid}`)).toBe(ulid);
      expect(fromOutput(`Session: ${'A'.repeat(30)}`)).toBeNull();
      expect(fromOutput(`kimi -r ${'A'.repeat(30)}`)).toBeNull();
    });

    it('reads nothing from a new session\'s empty line or plain text', () => {
      expect(fromOutput('Session:   \nNo session yet')).toBeNull();
      expect(fromOutput('the session: it went well')).toBeNull();
    });
  });

  describe('getExitSequence', () => {
    it('stops a running turn, pauses, then quits, with no Ctrl+C an idle prompt only arms', () => {
      expect(adapter.getExitSequence()).toEqual(['\x1b', { delayMs: 400 }, '/exit\r']);
    });
  });

  describe('configuredModelFromCommand', () => {
    it('reads the alias from each shell\'s quoting', () => {
      expect(adapter.configuredModelFromCommand("'/usr/bin/kimi' --model 'kimi-code/k3'")?.id).toBe('kimi-code/k3');
      expect(adapter.configuredModelFromCommand('"C:/kimi.exe" --model "kimi-code/k3"')?.id).toBe('kimi-code/k3');
    });

    it('names it from the config, else by the alias', () => {
      fs.writeFileSync(path.join(home, 'config.toml'), '[models."kimi-code/k3"]\ndisplay_name = "K3"\n');
      expect(adapter.configuredModelFromCommand('kimi --model kimi-code/k3')?.displayName).toBe('K3');
      expect(adapter.configuredModelFromCommand('kimi --model other')?.displayName).toBe('other');
      expect(adapter.modelDisplayName('other')).toBeNull();
    });

    it('finds nothing with no flag', () => {
      expect(adapter.configuredModelFromCommand('kimi --plan')).toBeNull();
    });
  });

  describe('probeAuth', () => {
    it('is true with a credential, and with a configured model', async () => {
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBe(false);
      fs.mkdirSync(path.join(home, 'credentials'));
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBe(false);
      fs.writeFileSync(path.join(home, 'credentials', 'kimi-code.json'), '{}');
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBe(true);
      fs.rmSync(path.join(home, 'credentials'), { recursive: true, force: true });
      fs.writeFileSync(path.join(home, 'config.toml'), '[models.mine]\nmodel = "x"\n');
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBe(true);
    });
  });

  describe('probeAuth: unreadable and empty credential folders', () => {
    it('cannot tell when credentials is a file, rather than guessing signed out', async () => {
      fs.writeFileSync(path.join(home, 'credentials'), 'not a folder');
      fs.writeFileSync(path.join(home, 'config.toml'), '[models.mine]\nmodel = "x"\n');
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBeNull();
    });

    it('falls through to the configured models when the folder holds no credential file', async () => {
      fs.mkdirSync(path.join(home, 'credentials'));
      fs.writeFileSync(path.join(home, 'credentials', 'x.txt'), 'note');
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBe(false);
      fs.writeFileSync(path.join(home, 'config.toml'), '[models.mine]\nmodel = "x"\n');
      await expect(adapter.probeAuth('/usr/bin/kimi')).resolves.toBe(true);
    });
  });

  // What the missed session id report's `login` tag says (Sentry DESKTOP-6Z). `signed_out` can drop
  // that report, so it must be proven, and everything else this cannot tell is `unknown`.
  describe('runtime.sessionId.loginEvidence', () => {
    const MODEL_WITH_NO_DEFAULT = '[models.mine]\nmodel = "x"\n';
    const DEFAULT_MODEL = `default_model = "mine"\n${MODEL_WITH_NO_DEFAULT}`;
    let savedModelName: string | undefined;
    let distroHome: string;

    beforeEach(() => {
      savedModelName = process.env.KIMI_MODEL_NAME;
      delete process.env.KIMI_MODEL_NAME;
      distroHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-kimi-distro-'));
    });

    afterEach(() => {
      if (savedModelName === undefined) delete process.env.KIMI_MODEL_NAME;
      else process.env.KIMI_MODEL_NAME = savedModelName;
      fs.rmSync(distroHome, { recursive: true, force: true });
    });

    function evidence(options: { cliPath?: string | null; cliTarget?: StoredCliTarget | null } = {}): Promise<SessionIdLoginEvidence> {
      const check = adapter.runtime.sessionId?.loginEvidence;
      if (!check) throw new Error('Kimi declares no login evidence');
      return check({ cliPath: '/usr/bin/kimi', cliTarget: null, accountHome: null, ...options });
    }

    function saveCredential(kimiHome: string): void {
      fs.mkdirSync(path.join(kimiHome, 'credentials'), { recursive: true });
      fs.writeFileSync(path.join(kimiHome, 'credentials', 'kimi-code.json'), '{}');
    }

    it('is signed_out with no credential and no model, which is when Kimi refuses a prompt', async () => {
      await expect(evidence()).resolves.toBe('signed_out');
      // An MCP server's own login sits in a subfolder and is not Kimi's.
      fs.mkdirSync(path.join(home, 'credentials', 'mcp'), { recursive: true });
      fs.writeFileSync(path.join(home, 'credentials', 'mcp', 'server.json'), '{}');
      await expect(evidence()).resolves.toBe('signed_out');
    });

    // Kimi picks no model from the list by itself, but a column's `--model` may name one of them.
    it('is unknown when models are configured with no default', async () => {
      fs.writeFileSync(path.join(home, 'config.toml'), MODEL_WITH_NO_DEFAULT);
      await expect(evidence()).resolves.toBe('unknown');
    });

    it.each<[string, () => void]>([
      ['a credential', () => saveCredential(home)],
      ['a default model', () => fs.writeFileSync(path.join(home, 'config.toml'), DEFAULT_MODEL)],
      ['a model named in the environment', () => { process.env.KIMI_MODEL_NAME = 'example-model'; }],
    ])('is signed_in with %s', async (_label, arrange) => {
      arrange();
      await expect(evidence()).resolves.toBe('signed_in');
    });

    it.each<[string, () => void]>([
      ['the credentials folder', () => fs.writeFileSync(path.join(home, 'credentials'), 'not a folder')],
      ['config.toml', () => fs.mkdirSync(path.join(home, 'config.toml'))],
    ])('is unknown when %s cannot be read', async (_label, arrange) => {
      arrange();
      await expect(evidence()).resolves.toBe('unknown');
    });

    // Every interactive launch makes the home folder, so a missing one means the CLI's is elsewhere.
    it('is unknown when the home folder is not there', async () => {
      process.env.KIMI_CODE_HOME = path.join(home, 'elsewhere');
      await expect(evidence()).resolves.toBe('unknown');
    });

    // Windows answers ENOENT for a path under a file, which would read as an empty home.
    it('is unknown when the home is a file', async () => {
      const homeFile = path.join(home, 'home-file');
      fs.writeFileSync(homeFile, 'not a folder');
      process.env.KIMI_CODE_HOME = homeFile;
      await expect(evidence()).resolves.toBe('unknown');
    });

    it('is unknown with no CLI to speak for, and for a session on an SSH host', async () => {
      await expect(evidence({ cliPath: null })).resolves.toBe('unknown');
      const sshTarget: StoredCliTarget = { kind: 'ssh', hostId: 'host-1', home: '/home/dev', shellName: 'bash', localHome: distroHome, roots: [] };
      fs.mkdirSync(path.join(distroHome, '.kimi-code'));
      await expect(evidence({ cliTarget: sshTarget })).resolves.toBe('unknown');
    });

    it('reads a WSL install in its distro\'s home, never in this computer\'s', async () => {
      const distroKimiHome = path.join(distroHome, '.kimi-code');
      const wslTarget: StoredCliTarget = {
        kind: 'wsl', distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: distroHome, uncRoot: '\\\\wsl.localhost\\Ubuntu',
      };
      // A distro with no home folder yet, while this computer has one.
      await expect(evidence({ cliTarget: wslTarget })).resolves.toBe('unknown');

      fs.mkdirSync(distroKimiHome);
      saveCredential(home);
      fs.writeFileSync(path.join(home, 'config.toml'), DEFAULT_MODEL);
      process.env.KIMI_MODEL_NAME = 'example-model';
      await expect(evidence({ cliTarget: wslTarget })).resolves.toBe('signed_out');

      fs.rmSync(path.join(home, 'credentials'), { recursive: true, force: true });
      fs.rmSync(path.join(home, 'config.toml'), { force: true });
      delete process.env.KIMI_MODEL_NAME;
      saveCredential(distroKimiHome);
      await expect(evidence({ cliTarget: wslTarget })).resolves.toBe('signed_in');

      // A distro stored without its homes cannot be read, and this computer's home is no answer for it.
      await expect(evidence({ cliTarget: { kind: 'wsl', distro: 'Ubuntu' } })).resolves.toBe('unknown');
    });
  });

  describe('transcript reads by session', () => {
    const stepEnd = (input: number, output: number, time: number) => JSON.stringify({
      type: 'context.append_loop_event',
      event: { type: 'step.end', uuid: `s${input}`, usage: { inputOther: input, output } },
      time,
    });
    const toolCall = (toolCallId: string, name: string, time: number) => JSON.stringify({
      type: 'context.append_loop_event',
      event: { type: 'tool.call', stepUuid: 's', toolCallId, name, args: {} },
      time,
    });

    function indexSession(sessionDir: string): void {
      fs.appendFileSync(
        path.join(home, 'session_index.jsonl'),
        JSON.stringify({ sessionId: SESSION_ID, sessionDir, workDir: '/projects/my-app' }) + '\n',
      );
    }

    function writeFile(filePath: string, lines: string[]): string {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, lines.join('\n') + '\n');
      return filePath;
    }

    it('reads the wire file the index locates in preference to a stale transcriptPath', async () => {
      const sessionDir = path.join(home, 'sessions', 'ws', SESSION_ID);
      writeFile(path.join(sessionDir, 'agents', 'main', 'wire.jsonl'), [stepEnd(100, 7, 1_792_000_000_000), toolCall('c1', 'Read', 1_792_000_000_000)]);
      const stale = writeFile(path.join(home, 'stale.jsonl'), [stepEnd(1, 1, 1_792_000_000_000), toolCall('c9', 'Bash', 1_792_000_000_000)]);
      indexSession(sessionDir);

      await expect(adapter.transcriptUsage({ transcriptPath: stale, agentSessionId: SESSION_ID })).resolves.toEqual({ inputTokens: 100, outputTokens: 7 });
      const counts = await adapter.transcriptToolCounts({ transcriptPath: stale, agentSessionId: SESSION_ID, sinceMs: 0, untilMs: 1_792_000_000_001 });
      expect(counts?.toolBreakdown.map((stat) => stat.toolName)).toEqual(['Read']);
    });

    it('falls back to transcriptPath for a session the index does not know, and answers nothing with neither', async () => {
      const given = writeFile(path.join(home, 'given.jsonl'), [stepEnd(5, 2, 1_792_000_000_000)]);
      await expect(adapter.transcriptUsage({ transcriptPath: given, agentSessionId: SESSION_ID })).resolves.toEqual({ inputTokens: 5, outputTokens: 2 });
      await expect(adapter.transcriptUsage({ agentSessionId: SESSION_ID })).resolves.toBeNull();
      await expect(adapter.transcriptToolCounts({})).resolves.toBeNull();
    });

    it('signs and reads a session\'s subagent files, and reports an unknown session as having none', async () => {
      const sessionDir = path.join(home, 'sessions', 'ws', SESSION_ID);
      writeFile(path.join(sessionDir, 'agents', 'main', 'wire.jsonl'), [
        JSON.stringify({ type: 'subagent.spawned', subagentId: 'agent-0', subagentName: 'explore', parentToolCallId: 'call-1', time: 1 }),
      ]);
      writeFile(path.join(sessionDir, 'agents', 'agent-0', 'wire.jsonl'), [stepEnd(40, 3, 1_792_000_000_000)]);
      indexSession(sessionDir);

      expect(adapter.statSubagentTranscripts(SESSION_ID, '/projects/my-app')?.fileCount).toBe(1);
      const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/projects/my-app');
      expect(parsed).toMatchObject({ directoryPresent: true, complete: true });
      expect(parsed.turns).toHaveLength(1);
      expect(parsed.turns[0]).toMatchObject({ subagentId: 'agent-0', agentType: 'explore', parentToolUseId: 'call-1' });

      expect(adapter.statSubagentTranscripts('session_unknown', '/projects/my-app')).toBeNull();
      await expect(adapter.parseSubagentUsage('session_unknown', '/projects/my-app')).resolves.toMatchObject({ directoryPresent: false, turns: [], spawnLinks: [] });
    });
  });

  describe('proveConversationGone', () => {
    it('proves only what the index records', async () => {
      await expect(adapter.proveConversationGone({ agentSessionId: SESSION_ID })).resolves.toBe(false);
      fs.writeFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: SESSION_ID, deleted: true }) + '\n');
      await expect(adapter.proveConversationGone({ agentSessionId: SESSION_ID })).resolves.toBe(true);
    });
  });

  describe('getInjectionSequence', () => {
    it('types nothing, since /model opens a picker', () => {
      expect(adapter.getInjectionSequence({ model: 'a', modelChanged: true, effort: null, effortChanged: false })).toEqual([]);
    });
  });
});

describe('lastAssistantText', () => {
  it('takes the last assistant line of a stream-json run', () => {
    const stdout = [
      JSON.stringify({ role: 'meta', type: 'system.version', version: '2.4.1' }),
      JSON.stringify({ role: 'assistant', content: 'first' }),
      JSON.stringify({ role: 'tool', tool_call_id: 'c', content: 'output' }),
      JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'Fix the login flow' }] }),
      JSON.stringify({ role: 'assistant', tool_calls: [] }),
      JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 's' }),
      'not json',
    ].join('\n');
    expect(lastAssistantText(stdout)).toBe('Fix the login flow');
  });

  it('is empty with no assistant line, which fails the run', () => {
    expect(lastAssistantText('nothing here')).toBe('');
  });
});

describe('Agent Registry', () => {
  it('registers the adapter by name and session type', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    expect(agentRegistry.getOrThrow('kimi').sessionType).toBe('kimi_agent');
    expect(agentRegistry.getBySessionType('kimi_agent')?.name).toBe('kimi');
  });
});

describe('agent-display-name - kimi entry', () => {
  it('names Kimi Code and points at its live repo, not the archived one', () => {
    expect(agentDisplayName('kimi')).toBe('Kimi Code');
    expect(agentShortName('kimi')).toBe('Kimi');
    expect(agentInstallUrl('kimi')).toBe('https://github.com/MoonshotAI/kimi-code');
  });
});
