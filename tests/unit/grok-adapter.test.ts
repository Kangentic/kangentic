/**
 * Grok Build adapter unit tests.
 *
 * Every empirical constant asserted here (version banner, session-store
 * encoding, updates.jsonl shapes, cost tick unit, hook payload fields) was
 * measured against grok 1.0.0 (3cd0d0cbce) - see the adapter files and
 * scripts/probe-grok.js for the provenance. The exceptions are not
 * measurements: the `grok-docs-1.0.45-*` hook fixtures and their describe
 * block, the `/model` and `/effort` live swap and the cache-backed
 * `modelDisplayName` were built from Grok's docs, and the Grok 2.x
 * agent-host cases (transcript lines, `usage.json`, the status-bar paint)
 * follow the contributor's 2.x layout and Cursor's agent-host format.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import { GrokAdapter, grokInitSessionId } from '../../src/main/agent/adapters/grok/grok-adapter';
import { GrokCommandBuilder, grokMcpWiringEnabled } from '../../src/main/agent/adapters/grok/command-builder';
import type { GrokCommandOptions } from '../../src/main/agent/adapters/grok/command-builder';
import { parseGrokVersion, GrokDetector } from '../../src/main/agent/adapters/grok/detector';
import { buildGrokHooks, writeHooksFile, removeHooksFile } from '../../src/main/agent/adapters/grok/hook-manager';
import { writeMcpConfig, removeMcpConfig } from '../../src/main/agent/adapters/grok/mcp-config';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';
import {
  grokAgentHostTranscriptPath,
  grokAgentHostUsageJsonPath,
  grokChatHistoryPath,
  grokSessionDir,
  grokUpdatesJsonlPath,
  cwdToSessionsDirName,
  locateGrokUpdatesFile,
} from '../../src/main/agent/adapters/grok/session-paths';
import {
  GrokSessionHistoryParser,
  clearGrokModelsCacheMemo,
  grokModelDisplayName,
} from '../../src/main/agent/adapters/grok/session-history-parser';
import {
  parseGrokTranscript,
  readGrokTranscriptPage,
  unwrapUserQuery,
  grokTranscriptUsage,
  grokTranscriptToolCounts,
} from '../../src/main/agent/adapters/grok/transcript-parser';
import {
  extractGrokUserTurn,
  createGrokCommandInjectionVerifier,
} from '../../src/main/agent/adapters/grok/command-injection-verifier';
import { cleanGrokTranscript } from '../../src/main/agent/adapters/grok/transcript-cleanup';
import { discoverGrokCapabilities, clearGrokCapabilityMemo } from '../../src/main/agent/adapters/grok/capability-discovery';
import { ensureAnswerHomeTrust, ensureWorktreeTrust, isFolderTrusted, normalizeForCompare, removeWorktreeTrust } from '../../src/main/agent/adapters/grok/trust-manager';
import { migrateGrokProjectData } from '../../src/main/agent/adapters/grok/project-relocation';
import { EventType } from '../../src/shared/types';
import type { PermissionMode } from '../../src/shared/types';
import { toForwardSlash } from '../../src/shared/paths';
import {
  buildForPlatform,
  CLI_ENVIRONMENT_REFERENCE,
  HOOK_PROBE_SEGMENT,
  installedPowerShellHosts,
  runAsHookShell,
} from './helpers/shell-argv-probe';
import { expectPagesTile } from './helpers/history-page-tiling';

const SESSION_ID = '01a00b63-e666-71b3-8a30-a1829680cfdc';

let tempGrokHome: string | null = null;
const originalGrokHome = process.env.GROK_HOME;

function useTempGrokHome(): string {
  tempGrokHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-home-'));
  process.env.GROK_HOME = tempGrokHome;
  clearGrokModelsCacheMemo();
  clearGrokCapabilityMemo();
  return tempGrokHome;
}

afterEach(() => {
  if (originalGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = originalGrokHome;
  if (tempGrokHome) {
    fs.rmSync(tempGrokHome, { recursive: true, force: true });
    tempGrokHome = null;
  }
  clearGrokModelsCacheMemo();
  clearGrokCapabilityMemo();
});

// ---------------------------------------------------------------------------
// Identity + registry
// ---------------------------------------------------------------------------

describe('GrokAdapter identity', () => {
  const adapter = new GrokAdapter();

  it('declares the expected identity', () => {
    expect(adapter.name).toBe('grok');
    expect(adapter.displayName).toBe('Grok Build');
    expect(adapter.sessionType).toBe('grok_agent');
    expect(adapter.supportsCallerSessionId).toBe(true);
  });

  it('offers all six permission modes (1:1 CLI passthrough) with acceptEdits default', () => {
    const modes = adapter.permissions.map((entry) => entry.mode);
    expect(modes).toEqual(['plan', 'default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']);
    expect(adapter.defaultPermission).toBe('acceptEdits');
  });

  it('declares the hooks-and-pty runtime with a live event parser and history tail', () => {
    expect(adapter.runtime.activity.kind).toBe('hooks_and_pty');
    expect(adapter.runtime.sessionId).toBeUndefined();
    expect(adapter.runtime.statusFile?.isFullRewrite).toBe(false);
    expect(adapter.runtime.statusFile?.parseStatus('{"anything": true}')).toBeNull();
    expect(adapter.runtime.statusFile?.parseEvent('{"ts":1,"type":"idle"}')).toEqual({ ts: 1, type: 'idle' });
    expect(adapter.runtime.sessionHistory?.isFullRewrite).toBe(false);
  });

  it('parseEvent returns null on malformed JSON rather than throwing', () => {
    // status-parser.ts's parseEvent is a bare JSON.parse with a try/catch;
    // pin the failure path so a future refactor cannot let a torn
    // events.jsonl line crash the reader instead of being skipped.
    expect(adapter.runtime.statusFile?.parseEvent('not json at all')).toBeNull();
  });

  it('is registered in the agent registry under name and session type', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    expect(agentRegistry.has('grok')).toBe(true);
    expect(agentRegistry.list()).toContain('grok');
    expect(agentRegistry.getBySessionType('grok_agent')?.name).toBe('grok');
  });

  it('has renderer display metadata', async () => {
    const { agentDisplayName, agentShortName, agentInstallUrl } = await import('../../src/renderer/utils/agent-display-name');
    expect(agentDisplayName('grok')).toBe('Grok Build');
    expect(agentShortName('grok')).toBe('Grok');
    expect(agentInstallUrl('grok')).toContain('grok-build');
  });

  it('detects first output on the cursor-hide sequence', () => {
    expect(adapter.detectFirstOutput('\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J')).toBe(true);
    expect(adapter.detectFirstOutput('plain shell noise')).toBe(false);
  });

  it('exits via Ctrl+C then /quit', () => {
    expect(adapter.getExitSequence()).toEqual(['\x03', '/quit\r']);
  });

  it('declares the confirm-only verification tier and no slash verification', () => {
    expect(adapter.canEscalateOnVerificationFailure()).toBe(false);
    expect(adapter.canVerifySlashSubmission()).toBe(false);
    expect(typeof adapter.getSubmissionVerifier('command-injection')).toBe('function');
    expect(adapter.getSubmissionVerifier('paste')).toBeNull();
  });

  // The Command Terminal's live swap, through grok's own `/model` and `/effort`
  // (04-slash-commands.md shipped with 1.0.0). Built from the docs.
  it('swaps a live model and effort with /model <id> then /effort <level>', () => {
    expect(adapter.getInjectionSequence({ model: 'grok-4.6', modelChanged: true, effort: 'high', effortChanged: true }))
      .toEqual(['/model grok-4.6', '/effort high']);
  });

  it('types only the setting that changed, and nothing for a cleared value', () => {
    expect(adapter.getInjectionSequence({ model: 'grok-4.6', modelChanged: true, effort: 'high', effortChanged: false }))
      .toEqual(['/model grok-4.6']);
    expect(adapter.getInjectionSequence({ model: 'grok-4.6', modelChanged: false, effort: 'low', effortChanged: true }))
      .toEqual(['/effort low']);
    expect(adapter.getInjectionSequence({ model: null, modelChanged: true, effort: null, effortChanged: true })).toEqual([]);
    expect(adapter.getInjectionSequence({ model: 'grok-4.6', modelChanged: false, effort: 'high', effortChanged: false })).toEqual([]);
  });

  it('skips a model or effort that is not one plain token, so it cannot type a second command', () => {
    for (const badModel of ['grok 4', 'grok-4\r/quit']) {
      expect(adapter.getInjectionSequence({ model: badModel, modelChanged: true, effort: null, effortChanged: false }))
        .toEqual([]);
    }
    expect(adapter.getInjectionSequence({ model: null, modelChanged: false, effort: 'high\n/quit', effortChanged: true }))
      .toEqual([]);
    // A valid effort beside an invalid model still goes through alone.
    expect(adapter.getInjectionSequence({ model: 'grok 4', modelChanged: true, effort: 'high', effortChanged: true }))
      .toEqual(['/effort high']);
    // Shell and TUI metacharacters are not part of a plain token either.
    for (const badModel of ['grok;rm', '$(x)', 'grok`x`', 'grok|x']) {
      expect(adapter.getInjectionSequence({ model: badModel, modelChanged: true, effort: null, effortChanged: false }))
        .toEqual([]);
    }
    // Every character class the guard allows, in one id.
    expect(adapter.getInjectionSequence({ model: 'org/model_1:tag@2+x.y-z', modelChanged: true, effort: null, effortChanged: false }))
      .toEqual(['/model org/model_1:tag@2+x.y-z']);
  });

  it('names a learned model id from the models cache, and leaves an unknown one to the raw id', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6-hidden': { info: { id: 'grok-4.6-hidden', name: 'Grok 4.6 Preview', hidden: true } } },
    }));
    expect(adapter.modelDisplayName('grok-4.6-hidden')).toBe('Grok 4.6 Preview');
    // Null, never the id echoed back. The list keeps a raw id for a miss.
    expect(adapter.modelDisplayName('grok-unknown')).toBeNull();
  });

  it('seeds the board card model from the built command', () => {
    expect(adapter.configuredModelFromCommand('grok -s x --model grok-4.6 -- "hi"')?.id).toBe('grok-4.6');
    expect(adapter.configuredModelFromCommand('grok -s x -- "hi"')).toBeNull();
  });

  it('resolves configuredModelFromCommand\'s displayName from the models cache, falling back to the raw id', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));
    expect(adapter.configuredModelFromCommand('grok -s x --model grok-4.6 -- "hi"'))
      .toEqual({ id: 'grok-4.6', displayName: 'Grok 4.6' });
    expect(adapter.configuredModelFromCommand('grok -s x --model grok-unlisted -- "hi"'))
      .toEqual({ id: 'grok-unlisted', displayName: 'grok-unlisted' });
  });

  it('only reads --model from the flag region before the end-of-options marker', () => {
    // A prompt that happens to contain the literal text "--model usage" must
    // never be misread as a real flag: only text BEFORE the ` -- ` marker
    // the builder emits ahead of the prompt is a candidate flag region
    // (the parseModelFromClaudeCommand precedent).
    expect(adapter.configuredModelFromCommand("grok -s x -- 'run --model usage now'")).toBeNull();
  });

  it('parses a single-quoted --model value (the unix quoteArg form)', () => {
    expect(adapter.configuredModelFromCommand("grok -s x --model 'my-model' -- 'hi'")?.id).toBe('my-model');
  });
});

// ---------------------------------------------------------------------------
// Detector
// ---------------------------------------------------------------------------

describe('parseGrokVersion', () => {
  it('accepts the real banner and rejects foreign products', () => {
    expect(parseGrokVersion('grok 1.0.0 (3cd0d0cbce) [stable]')).toBe('1.0.0');
    expect(parseGrokVersion('Cursor Agent 1.0.0')).toBeNull();
    expect(parseGrokVersion('2026.04.29-c83a488')).toBeNull();
    expect(parseGrokVersion('codex-cli 0.128.0')).toBeNull();
  });
});

describe('GrokDetector fallback paths (platform-conditional binary name)', () => {
  // Private-config-access pattern established for GrokDetector in
  // cursor-grok-binary-collision.test.ts / for AntigravityDetector in
  // antigravity-adapter.test.ts. process.platform must be overridden BEFORE
  // constructing the detector: the fallback path is computed once in the
  // constructor, not read lazily per call.
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  function grokDetectorFallbackPaths(): string[] | undefined {
    return (new GrokDetector() as unknown as { config: { fallbackPaths?: string[] } }).config.fallbackPaths;
  }

  it('appends the home-directory fallback as grok.exe on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fallbackPaths = grokDetectorFallbackPaths();
    expect(fallbackPaths?.at(-1)).toBe(path.join(os.homedir(), '.grok', 'bin', 'grok.exe'));
  });

  it('appends the extensionless home-directory fallback elsewhere (darwin/linux)', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const linuxFallbackPaths = grokDetectorFallbackPaths();
    expect(linuxFallbackPaths?.at(-1)).toBe(path.join(os.homedir(), '.grok', 'bin', 'grok'));

    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const darwinFallbackPaths = grokDetectorFallbackPaths();
    expect(darwinFallbackPaths?.at(-1)).toBe(path.join(os.homedir(), '.grok', 'bin', 'grok'));
  });
});

// ---------------------------------------------------------------------------
// Command builder
// ---------------------------------------------------------------------------

describe('GrokCommandBuilder', () => {
  const builder = new GrokCommandBuilder();
  const baseOptions = {
    grokPath: '/usr/bin/grok',
    taskId: 'task-1',
    cwd: '/project',
    permissionMode: 'acceptEdits' as PermissionMode,
    shell: 'bash',
  };

  it('builds a new session with -s, permission passthrough, and a guarded positional prompt', () => {
    const command = builder.buildGrokCommand({
      ...baseOptions,
      sessionId: SESSION_ID,
      prompt: 'fix the bug',
    });
    expect(command).toContain(`-s ${SESSION_ID}`);
    expect(command).toContain('--permission-mode acceptEdits');
    expect(command).toContain("-- 'fix the bug'");
    expect(command).not.toContain('--resume');
    expect(command).not.toContain('--cwd');
    expect(command).not.toContain('--fullscreen');
    expect(command).not.toContain('--minimal');
    expect(command).not.toContain('--always-approve');
  });

  it('passes every permission mode through 1:1', () => {
    const modes: PermissionMode[] = ['default', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions', 'auto'];
    for (const mode of modes) {
      const command = builder.buildGrokCommand({ ...baseOptions, permissionMode: mode });
      expect(command).toContain(`--permission-mode ${mode}`);
    }
  });

  it('resumes with --resume and never re-sends the prompt', () => {
    const command = builder.buildGrokCommand({
      ...baseOptions,
      sessionId: SESSION_ID,
      resume: true,
      prompt: 'fix the bug',
    });
    expect(command).toContain(`--resume ${SESSION_ID}`);
    expect(command).not.toContain(`-s ${SESSION_ID}`);
    expect(command).not.toContain('fix the bug');
  });

  it('emits model and effort flags only when set', () => {
    const bare = builder.buildGrokCommand({ ...baseOptions });
    expect(bare).not.toContain('--model');
    expect(bare).not.toContain('--reasoning-effort');

    const withOverrides = builder.buildGrokCommand({ ...baseOptions, model: 'grok-4.6', effort: 'xhigh' });
    expect(withOverrides).toContain('--model grok-4.6');
    expect(withOverrides).toContain('--reasoning-effort xhigh');
  });

  it('builds headless mode with -p and plain output', () => {
    const command = builder.buildGrokCommand({ ...baseOptions, nonInteractive: true, prompt: 'summarize this' });
    expect(command).toContain("-p 'summarize this'");
    expect(command).toContain('--output-format plain');
  });

  it('swaps double quotes on PowerShell to survive quoteArg escaping', () => {
    const command = builder.buildGrokCommand({
      ...baseOptions,
      shell: 'powershell',
      prompt: 'say "hello"',
    });
    expect(command).not.toContain('\\"hello\\"');
    expect(command).toContain("'hello'");
  });

  it('quotes the "--" end-of-options guard for PowerShell hosts', () => {
    // PowerShell's binder consumes a bare -- before a .ps1 shim sees $args,
    // so the guard must reach the process through quoteArg's quoted form.
    const command = builder.buildGrokCommand({
      ...baseOptions,
      shell: 'powershell',
      prompt: 'fix the bug',
    });
    expect(command).toContain('"--"');
  });

  it('routes per-session values through env, never argv', () => {
    const options = {
      ...baseOptions,
      eventsOutputPath: '/project/.kangentic/sessions/s1/events.jsonl',
      mcpServerUrl: 'http://127.0.0.1:4100/mcp/p1/s1',
      mcpServerToken: 'secret-token',
    };
    expect(grokMcpWiringEnabled(options)).toBe(true);
    const env = builder.buildGrokEnv(options);
    expect(env).toEqual({
      KANGENTIC_EVENTS_PATH: '/project/.kangentic/sessions/s1/events.jsonl',
      KANGENTIC_MCP_URL: 'http://127.0.0.1:4100/mcp/p1/s1',
      KANGENTIC_MCP_TOKEN: 'secret-token',
    });
  });

  it('never leaks the MCP URL or token into argv, and pre-approves kangentic MCP tools', () => {
    const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-cmd-'));
    try {
      const command = builder.buildGrokCommand({
        ...baseOptions,
        cwd: tempCwd,
        sessionId: SESSION_ID,
        prompt: 'go',
        mcpServerUrl: 'http://127.0.0.1:4100/mcp/p1/s1',
        mcpServerToken: 'secret-token',
      });
      expect(command).not.toContain('secret-token');
      expect(command).not.toContain('127.0.0.1:4100');
      // The Claude-parity allow rule: without it, a board-driven session
      // stalls on grok's approval prompt for kangentic's own MCP tools.
      expect(command).toContain("--allow 'MCPTool(kangentic__*)'");
    } finally {
      fs.rmSync(tempCwd, { recursive: true, force: true });
    }
  });

  it('emits no MCP allow rule when the server is not attached', () => {
    const command = builder.buildGrokCommand({ ...baseOptions, sessionId: SESSION_ID, prompt: 'go' });
    expect(command).not.toContain('--allow');
  });

  it('suppresses MCP env when disabled or incomplete', () => {
    expect(builder.buildGrokEnv({ ...baseOptions })).toBeNull();
    expect(builder.buildGrokEnv({
      ...baseOptions,
      mcpServerEnabled: false,
      mcpServerUrl: 'http://x',
      mcpServerToken: 't',
    })).toBeNull();
    expect(grokMcpWiringEnabled({ ...baseOptions, mcpServerUrl: 'http://x' })).toBe(false);
  });

  it('returns ONLY the events path when events output is set and MCP wiring is not enabled', () => {
    // Distinct from the "routes per-session values through env" test above
    // (which sets all three env vars) and the "suppresses" test (which
    // asserts null): this pins the partial shape when only events wiring
    // applies.
    const env = builder.buildGrokEnv({
      ...baseOptions,
      eventsOutputPath: '/project/.kangentic/sessions/s1/events.jsonl',
    });
    expect(env).toEqual({
      KANGENTIC_EVENTS_PATH: '/project/.kangentic/sessions/s1/events.jsonl',
    });
  });

  it('quotePrompt falls back to process.platform detection when shell is undefined', () => {
    // Transient / Command Terminal spawns pass no shell. Mirrors the
    // property-descriptor platform-override pattern from
    // command-builder.test.ts ("undefined shell falls back to platform
    // detection").
    const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const winCommand = builder.buildGrokCommand({
        ...baseOptions,
        shell: undefined,
        sessionId: SESSION_ID,
        prompt: 'say "hello"',
      });
      expect(winCommand).not.toContain('\\"hello\\"');
      expect(winCommand).toContain("'hello'");

      Object.defineProperty(process, 'platform', { value: 'linux' });
      const posixCommand = builder.buildGrokCommand({
        ...baseOptions,
        shell: undefined,
        sessionId: SESSION_ID,
        prompt: 'say "hello"',
      });
      expect(posixCommand).toContain('"hello"');
      expect(posixCommand).not.toContain("'hello'");
    } finally {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
  });
});

// ---------------------------------------------------------------------------
// Hook manager + MCP config files
// ---------------------------------------------------------------------------

function decodeDirective(token: string): { kind: string; payload: unknown } {
  const colonIndex = token.indexOf(':');
  const kind = token.slice(0, colonIndex);
  const payload = JSON.parse(Buffer.from(token.slice(colonIndex + 1), 'base64').toString('utf8'));
  return { kind, payload };
}

describe('buildGrokHooks', () => {
  const hooks = buildGrokHooks('/bridge/event-bridge.js');

  it('wires every lifecycle event through the env-sentinel bridge command', () => {
    const expectedEvents = [
      'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'Stop',
      'StopFailure', 'StopCancelled', 'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
      'PermissionDenied', 'Notification', 'PreCompact',
    ];
    expect(Object.keys(hooks).sort()).toEqual([...expectedEvents].sort());
    for (const entries of Object.values(hooks)) {
      for (const entry of entries) {
        for (const hook of entry.hooks) {
          expect(hook.command).toContain('"/bridge/event-bridge.js"');
          expect(hook.command).toContain('"env:KANGENTIC_EVENTS_PATH"');
        }
      }
    }
  });

  // grok runs a hook with `pwsh -NoProfile -NonInteractive -Command` on Windows
  // (measured on 1.0.0) and `sh -c` elsewhere, and replaces `$NAME` and
  // `${NAME}` in the command with the environment's values before either.
  it('quotes a Windows bridge path for PowerShell, with no $NAME left for grok to replace', () => {
    const windowsHooks = buildForPlatform('win32', () => buildGrokHooks('C:/Users/dev/$work/event-bridge.js'));
    for (const entries of Object.values(windowsHooks)) {
      const command = entries[0].hooks[0].command;
      expect(command.startsWith(`node C:"/Users/dev/"'$'"work/event-bridge.js" "env:KANGENTIC_EVENTS_PATH" `), command).toBe(true);
      expect(command).not.toMatch(CLI_ENVIRONMENT_REFERENCE);
    }
  });

  it.runIf(process.platform === 'win32')('a Windows hook writes its event through both PowerShells, wherever the bridge lives', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-hook-shell-'));
    try {
      const trickyDirectory = path.join(scratch, HOOK_PROBE_SEGMENT);
      fs.mkdirSync(trickyDirectory, { recursive: true });
      const bridgeCopy = path.join(trickyDirectory, 'event-bridge.js');
      fs.copyFileSync(path.resolve(__dirname, '../../src/main/agent/event-bridge.js'), bridgeCopy);
      const eventsOutput = path.join(trickyDirectory, 'events.jsonl');
      const preToolUse = buildGrokHooks(toForwardSlash(bridgeCopy)).PreToolUse[0].hooks[0].command;
      for (const host of installedPowerShellHosts()) {
        fs.rmSync(eventsOutput, { force: true });
        runAsHookShell(host, preToolUse, {
          input: JSON.stringify({ toolName: 'read_file', toolUseId: 'tool-1', toolInput: { target_file: 'a.ts' } }),
          env: { KANGENTIC_EVENTS_PATH: eventsOutput },
        });
        expect(fs.readFileSync(eventsOutput, 'utf-8'), host).toContain('"tool_start"');
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);

  it("extracts grok's camelCase payload fields on tool events", () => {
    // Command shape: node "<bridge>" "env:KANGENTIC_EVENTS_PATH" <type> <directives...>
    const preToolCommand = hooks.PreToolUse[0].hooks[0].command;
    const tokens = preToolCommand.split(' ');
    expect(tokens[3]).toBe('tool_start');
    const directives = tokens.slice(4).map(decodeDirective);
    expect(directives[0]).toEqual({ kind: 'extractTool', payload: { field: 'toolName' } });
    expect(directives[1]).toEqual({ kind: 'extractToolId', payload: { fields: ['toolUseId'] } });
    // Pinned exactly (not toMatchObject) so a field silently dropped from or
    // added to buildGrokHooks's PreToolUse detail list is caught here.
    expect(directives[2]).toEqual({
      kind: 'extractDetail',
      payload: {
        fields: ['command', 'target_file', 'file_path', 'path', 'query', 'pattern', 'url', 'description'],
        nested: 'toolInput',
      },
    });
  });

  it('maps PostToolUse to tool_end with tool-name/tool-id extraction and NO error-detail directive', () => {
    // Unlike PostToolUseFailure (asserted below), a successful tool
    // completion carries no error/errorDetails directive - only the
    // tool-name and tool-id extractors, and the background launch and kill
    // reports (task #859), which write their own events beside this one.
    const postToolUseTokens = hooks.PostToolUse[0].hooks[0].command.split(' ');
    expect(postToolUseTokens[3]).toBe('tool_end');
    const directives = postToolUseTokens.slice(4).map(decodeDirective);
    expect(directives.map((directive) => directive.kind)).toEqual([
      'extractTool', 'extractToolId', 'appendBackgroundLaunch', 'appendBackgroundStop',
    ]);
    expect(directives[0]).toEqual({ kind: 'extractTool', payload: { field: 'toolName' } });
    expect(directives[1]).toEqual({ kind: 'extractToolId', payload: { fields: ['toolUseId'] } });
    expect(directives.some((directive) => directive.kind === 'extractDetail')).toBe(false);
  });

  it('maps Stop to idle and remaps transient StopFailure classes to turn_retrying', () => {
    expect(hooks.Stop[0].hooks[0].command.split(' ')[3]).toBe('idle');

    const stopFailureTokens = hooks.StopFailure[0].hooks[0].command.split(' ');
    expect(stopFailureTokens[3]).toBe('turn_failed');
    const directives = stopFailureTokens.slice(4).map(decodeDirective);
    const remaps = directives.filter((directive) => directive.kind === 'setTypeWhenDetailContains');
    expect(remaps.map((directive) => (directive.payload as { contains: string }).contains).sort())
      .toEqual(['rate_limit', 'server_error']);
  });

  it('decodes payload fields for PostToolUseFailure, SessionEnd, SubagentStart/Stop, PermissionDenied, Notification, and PreCompact', () => {
    const postToolUseFailureTokens = hooks.PostToolUseFailure[0].hooks[0].command.split(' ');
    expect(postToolUseFailureTokens[3]).toBe('tool_end');
    const postFailureDirectives = postToolUseFailureTokens.slice(4).map(decodeDirective);
    expect(postFailureDirectives[0]).toEqual({ kind: 'extractTool', payload: { field: 'toolName' } });
    expect(postFailureDirectives[1]).toEqual({ kind: 'extractToolId', payload: { fields: ['toolUseId'] } });
    expect(postFailureDirectives[2]).toEqual({ kind: 'extractDetail', payload: { fields: ['error', 'errorDetails'] } });

    const sessionEndTokens = hooks.SessionEnd[0].hooks[0].command.split(' ');
    expect(sessionEndTokens[3]).toBe('session_end');
    expect(sessionEndTokens).toHaveLength(4);

    const subagentStartTokens = hooks.SubagentStart[0].hooks[0].command.split(' ');
    expect(subagentStartTokens[3]).toBe('subagent_start');
    expect(decodeDirective(subagentStartTokens[4])).toEqual({
      kind: 'extractDetail', payload: { fields: ['subagentType', 'agentType'] },
    });

    const subagentStopTokens = hooks.SubagentStop[0].hooks[0].command.split(' ');
    expect(subagentStopTokens[3]).toBe('subagent_stop');
    expect(decodeDirective(subagentStopTokens[4])).toEqual({
      kind: 'extractDetail', payload: { fields: ['subagentType', 'agentType'] },
    });

    const permissionDeniedTokens = hooks.PermissionDenied[0].hooks[0].command.split(' ');
    expect(permissionDeniedTokens[3]).toBe('notification');
    expect(decodeDirective(permissionDeniedTokens[4])).toEqual({
      kind: 'extractDetail', payload: { fields: ['toolName', 'message'] },
    });

    const notificationTokens = hooks.Notification[1].hooks[0].command.split(' ');
    expect(notificationTokens[3]).toBe('notification');
    expect(decodeDirective(notificationTokens[4])).toEqual({
      kind: 'extractDetail', payload: { fields: ['message', 'notification', 'text'] },
    });

    const preCompactTokens = hooks.PreCompact[0].hooks[0].command.split(' ');
    expect(preCompactTokens[3]).toBe('compact');
    expect(preCompactTokens).toHaveLength(4);
  });
});

/**
 * The hook entries built from Grok's docs, not from a capture (the 1.0.0 here
 * is too old for xAI's API). Each payload is a `grok-docs-1.0.45-*` fixture
 * shaped to 10-hooks.md on main (1.0.45) and 19-plan-mode.md shipped with
 * 1.0.0, run through the REAL event bridge with the directives
 * `buildGrokHooks` emits, so a directive that does not do what its comment
 * says fails here. Values the docs leave open (the subagent cancel's
 * `reason`, the notification text) are illustrative and decide nothing.
 */
describe('grok hooks built from the docs, through the real event bridge', () => {
  const EVENT_BRIDGE = path.resolve(__dirname, '../../src/main/agent/event-bridge.js');
  const FIXTURES = path.resolve(__dirname, '../fixtures/grok-hooks');
  const hooks = buildGrokHooks('/bridge/event-bridge.js');
  let scratch: string;
  let outputFile: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-docs-hooks-'));
    outputFile = path.join(scratch, 'events.jsonl');
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function fixture(file: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(FIXTURES, file), 'utf-8'));
  }

  /** Every line one hook command's event type and directives write for `payload`. */
  function runHook(command: string, payload: Record<string, unknown>): Array<Record<string, unknown>> {
    // Command shape: node "<bridge>" "env:KANGENTIC_EVENTS_PATH" <type> <directives...>
    const [eventType, ...directives] = command.split(' ').slice(3);
    fs.rmSync(outputFile, { force: true });
    execFileSync(process.execPath, [EVENT_BRIDGE, outputFile, eventType, ...directives], {
      input: JSON.stringify(payload),
      timeout: 5000,
    });
    if (!fs.existsSync(outputFile)) return [];
    return fs.readFileSync(outputFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
  }

  /** The lines every entry Grok runs for one event writes, in entry order. */
  function runEvent(entries: Array<{ hooks: Array<{ command: string }> }>, payload: Record<string, unknown>): Array<Record<string, unknown>> {
    return entries.flatMap((entry) => entry.hooks.flatMap((hook) => runHook(hook.command, payload)));
  }

  function typesOf(lines: Array<Record<string, unknown>>): unknown[] {
    return lines.map((line) => line.type);
  }

  it('reports a cancelled main-agent turn as an interrupt, with its reason', () => {
    const lines = runEvent(hooks.StopCancelled, fixture('grok-docs-1.0.45-stop-cancelled-user-interrupt.json'));
    expect(lines).toEqual([expect.objectContaining({ type: EventType.Interrupted, detail: 'user_interrupt' })]);
  });

  it("logs a subagent's cancelled turn, which must not end the session's turn", () => {
    const lines = runEvent(hooks.StopCancelled, fixture('grok-docs-1.0.45-stop-cancelled-subagent.json'));
    expect(lines).toEqual([expect.objectContaining({ type: EventType.Notification, detail: 'explore' })]);
  });

  it('turns a permission_prompt notification into an approval wait, beside its log line', () => {
    const lines = runEvent(hooks.Notification, fixture('grok-docs-1.0.45-notification-permission-prompt.json'));
    // The wait first: Grok runs the entries in order, and the log can lag.
    expect(lines).toEqual([
      expect.objectContaining({ type: EventType.Idle, detail: 'permission', waitKind: 'approval' }),
      expect.objectContaining({ type: EventType.Notification, detail: 'Grok wants to run a command' }),
    ]);
  });

  it('turns an idle_prompt notification into an idle hint, and opens no wait', () => {
    const lines = runEvent(hooks.Notification, fixture('grok-docs-1.0.45-notification-idle-prompt.json'));
    expect(lines).toEqual([expect.objectContaining({ type: EventType.IdleHint })]);
  });

  it('only logs any other notification type', () => {
    const lines = runEvent(hooks.Notification, fixture('grok-docs-1.0.45-notification-task-complete.json'));
    expect(lines).toEqual([expect.objectContaining({ type: EventType.Notification, detail: 'Task complete' })]);
  });

  it('opens a question wait after ask_user_question starts', () => {
    const lines = runEvent(hooks.PreToolUse, fixture('grok-docs-1.0.45-pre-tool-use-ask-user-question.json'));
    expect(lines).toEqual([
      expect.objectContaining({ type: EventType.ToolStart, tool: 'ask_user_question', toolId: 'call_docs_question' }),
      expect.objectContaining({ type: EventType.Idle, detail: 'permission', tool: 'ask_user_question', waitKind: 'question' }),
    ]);
  });

  it('opens an approval wait after exit_plan_mode starts, and never reports it as a plan exit', () => {
    const lines = runEvent(hooks.PreToolUse, fixture('grok-docs-1.0.45-pre-tool-use-exit-plan-mode.json'));
    expect(lines).toEqual([
      expect.objectContaining({ type: EventType.ToolStart, tool: 'exit_plan_mode' }),
      expect.objectContaining({ type: EventType.Idle, detail: 'permission', tool: 'exit_plan_mode', waitKind: 'approval' }),
    ]);
  });

  it('opens no wait for any other tool', () => {
    const lines = runEvent(hooks.PreToolUse, { toolName: 'read_file', toolUseId: 'tool-1', toolInput: { target_file: 'a.ts' } });
    expect(typesOf(lines)).toEqual([EventType.ToolStart]);
  });

  it("reports plan mode from permissionMode at a prompt and a turn end, and skips a subagent's", () => {
    const stop = fixture('grok-1.0.0-stop-with-background-tasks.json');
    expect(runEvent(hooks.Stop, { ...stop, permissionMode: 'plan' })[0]).toMatchObject({ type: EventType.Idle, planMode: true });
    expect(runEvent(hooks.Stop, { ...stop, permissionMode: 'default' })[0]).toMatchObject({ planMode: false });
    expect(runEvent(hooks.UserPromptSubmit, { permissionMode: 'plan' })[0]).toMatchObject({ type: EventType.Prompt, planMode: true });
    expect(runEvent(hooks.UserPromptSubmit, { permissionMode: 'default' })[0]).toMatchObject({ type: EventType.Prompt, planMode: false });
    expect(runEvent(hooks.Stop, { ...stop, permissionMode: 'plan', subagentType: 'plan' })[0]).not.toHaveProperty('planMode');
    expect(runEvent(hooks.UserPromptSubmit, { permissionMode: 'plan', subagentType: 'explore' })[0]).not.toHaveProperty('planMode');
  });
});

describe('git-exclude seeding', () => {
  const builder = new GrokCommandBuilder();
  let tempCwd: string;

  const excludePath = () => path.join(tempCwd, '.git', 'info', 'exclude');

  const build = (overrides: Partial<GrokCommandOptions> = {}) =>
    builder.buildGrokCommand({
      grokPath: '/usr/bin/grok',
      taskId: 'task-1',
      cwd: tempCwd,
      permissionMode: 'acceptEdits' as PermissionMode,
      shell: 'bash',
      ...overrides,
    });

  beforeEach(() => {
    tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-exclude-'));
    fs.mkdirSync(path.join(tempCwd, '.git'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempCwd, { recursive: true, force: true });
  });

  it('full spawn seeds the hook file, config.toml, and .kangentic/', () => {
    build({
      eventsOutputPath: path.join(tempCwd, '.kangentic', 'sessions', 's1', 'events.jsonl'),
      mcpServerUrl: 'http://127.0.0.1:4100/mcp/p1/s1',
      mcpServerToken: 'secret-token',
    });
    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).toContain('.grok/hooks/kangentic.json');
    expect(content).toContain('.grok/config.toml');
    expect(content).toContain('.kangentic/');
  });

  it('never excludes a pre-existing user config.toml, but still excludes the hook file', () => {
    // Also pins the seed-BEFORE-write ordering: after the build the managed
    // block has been appended, so a post-write existence check could never
    // distinguish the user's config.toml from a Kangentic-created one.
    fs.mkdirSync(path.join(tempCwd, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(tempCwd, '.grok', 'config.toml'), '[settings]\ntheme = "dark"\n');
    build({
      eventsOutputPath: path.join(tempCwd, '.kangentic', 'sessions', 's1', 'events.jsonl'),
      mcpServerUrl: 'http://127.0.0.1:4100/mcp/p1/s1',
      mcpServerToken: 'secret-token',
    });
    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).not.toContain('.grok/config.toml');
    expect(content).toContain('.grok/hooks/kangentic.json');
  });

  it('events-only spawn seeds the hook file and .kangentic/ but not config.toml', () => {
    build({
      eventsOutputPath: path.join(tempCwd, '.kangentic', 'sessions', 's1', 'events.jsonl'),
      mcpServerEnabled: false,
    });
    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).toContain('.grok/hooks/kangentic.json');
    expect(content).toContain('.kangentic/');
    expect(content).not.toContain('.grok/config.toml');
  });

  it('MCP-only spawn (no eventsOutputPath) seeds config.toml and .kangentic/ but not the hook file', () => {
    build({
      mcpServerUrl: 'http://127.0.0.1:4100/mcp/p1/s1',
      mcpServerToken: 'secret-token',
    });
    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).toContain('.grok/config.toml');
    expect(content).toContain('.kangentic/');
    expect(content).not.toContain('.grok/hooks/kangentic.json');
  });

  it('seeds nothing when neither events nor MCP are wired', () => {
    build({ mcpServerEnabled: false });
    expect(fs.existsSync(excludePath())).toBe(false);
  });
});

describe('hooks file + MCP config lifecycle', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-proj-'));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('writes a wholly-owned hooks file and prunes it (and empty dirs) on removal', () => {
    writeHooksFile(projectDir);
    const hooksPath = path.join(projectDir, '.grok', 'hooks', 'kangentic.json');
    const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
    expect(Object.keys(parsed.hooks)).toContain('Stop');

    removeHooksFile(projectDir);
    expect(fs.existsSync(hooksPath)).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '.grok'))).toBe(false);
  });

  it('never deletes user hook files or a non-empty .grok directory', () => {
    const userHookPath = path.join(projectDir, '.grok', 'hooks', 'my-hooks.json');
    fs.mkdirSync(path.dirname(userHookPath), { recursive: true });
    fs.writeFileSync(userHookPath, '{"hooks":{}}');

    writeHooksFile(projectDir);
    removeHooksFile(projectDir);
    expect(fs.existsSync(userHookPath)).toBe(true);
  });

  it('swallows a writeHooksFile filesystem failure via console.error and never throws', () => {
    // '.grok' exists as a plain FILE, so mkdirSync(recursive) for
    // '.grok/hooks' fails with ENOTDIR - the write is best-effort, so the
    // failure must be logged and swallowed, never thrown.
    fs.writeFileSync(path.join(projectDir, '.grok'), 'not a directory');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => writeHooksFile(projectDir)).not.toThrow();
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('swallows a removeHooksFile filesystem failure and never throws', () => {
    fs.writeFileSync(path.join(projectDir, '.grok'), 'not a directory');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => removeHooksFile(projectDir)).not.toThrow();
    consoleErrorSpy.mockRestore();
  });

  it('writes a static env-referencing MCP block and strips only its own block', () => {
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const userContent = '[mcp_servers.mine]\nurl = "https://example.com/mcp"\n';
    fs.writeFileSync(configPath, userContent);

    writeMcpConfig(projectDir);
    const written = fs.readFileSync(configPath, 'utf-8');
    expect(written).toContain(userContent.trim());
    expect(written).toContain('[mcp_servers.kangentic]');
    expect(written).toContain('url = "${KANGENTIC_MCP_URL}"');
    expect(written).toContain('"X-Kangentic-Token" = "${KANGENTIC_MCP_TOKEN}"');

    // Idempotent: a second write does not duplicate the block.
    writeMcpConfig(projectDir);
    const rewritten = fs.readFileSync(configPath, 'utf-8');
    expect(rewritten.match(/\[mcp_servers\.kangentic\]/g)).toHaveLength(1);

    removeMcpConfig(projectDir);
    const remaining = fs.readFileSync(configPath, 'utf-8');
    expect(remaining).toContain('[mcp_servers.mine]');
    expect(remaining).not.toContain('kangentic');
  });

  it('deletes the config file (and empty .grok dir) when only our block existed', () => {
    writeMcpConfig(projectDir);
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    expect(fs.existsSync(configPath)).toBe(true);

    removeMcpConfig(projectDir);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '.grok'))).toBe(false);
  });

  it('holds the wiring per session across concurrent sessions in one cwd', () => {
    const adapter = new GrokAdapter();
    const spawnOptions = {
      agentPath: '/usr/bin/grok',
      cwd: projectDir,
      permissionMode: 'acceptEdits' as PermissionMode,
      eventsOutputPath: path.join(projectDir, 'events.jsonl'),
    };
    adapter.buildCommand({ ...spawnOptions, taskId: 'task-a', ptySessionId: 'session-a' });
    adapter.buildCommand({ ...spawnOptions, taskId: 'task-b', ptySessionId: 'session-b' });
    const hooksPath = path.join(projectDir, '.grok', 'hooks', 'kangentic.json');
    expect(fs.existsSync(hooksPath)).toBe(true);

    adapter.removeHooks(projectDir, 'session-a');
    expect(fs.existsSync(hooksPath)).toBe(true);

    adapter.removeHooks(projectDir, 'session-b');
    expect(fs.existsSync(hooksPath)).toBe(false);
  });

  it('an older session of the same task releasing late keeps the newer session\'s wiring', () => {
    // A killed young session's PTY exits up to the grace after the task's
    // next session started; its late release must not strip the wiring.
    const adapter = new GrokAdapter();
    const spawnOptions = {
      agentPath: '/usr/bin/grok',
      cwd: projectDir,
      permissionMode: 'acceptEdits' as PermissionMode,
      eventsOutputPath: path.join(projectDir, 'events.jsonl'),
      taskId: 'task-a',
    };
    adapter.buildCommand({ ...spawnOptions, ptySessionId: 'old-session' });
    adapter.buildCommand({ ...spawnOptions, ptySessionId: 'new-session' });
    const hooksPath = path.join(projectDir, '.grok', 'hooks', 'kangentic.json');

    adapter.removeHooks(projectDir, 'old-session');
    expect(fs.existsSync(hooksPath)).toBe(true);

    adapter.removeHooks(projectDir, 'new-session');
    expect(fs.existsSync(hooksPath)).toBe(false);
  });

  it('writes the sentinel MCP block to disk for an MCP-only spawn and holds it per session', () => {
    // No eventsOutputPath: this spawn participates ONLY in the MCP wiring,
    // not the hooks-file wiring, so the hooks file must never appear while
    // the config.toml block is written and held exactly like the
    // events-driven case above.
    const adapter = new GrokAdapter();
    const spawnOptions = {
      agentPath: '/usr/bin/grok',
      cwd: projectDir,
      permissionMode: 'acceptEdits' as PermissionMode,
      mcpServerUrl: 'http://127.0.0.1:4100/mcp/p1/s1',
      mcpServerToken: 'secret-token',
    };
    adapter.buildCommand({ ...spawnOptions, taskId: 'task-a', ptySessionId: 'session-a' });

    const configPath = path.join(projectDir, '.grok', 'config.toml');
    const hooksPath = path.join(projectDir, '.grok', 'hooks', 'kangentic.json');
    expect(fs.existsSync(hooksPath)).toBe(false);
    const written = fs.readFileSync(configPath, 'utf-8');
    expect(written).toContain('[mcp_servers.kangentic]');
    expect(written).toContain('url = "${KANGENTIC_MCP_URL}"');
    expect(written).toContain('"X-Kangentic-Token" = "${KANGENTIC_MCP_TOKEN}"');

    adapter.buildCommand({ ...spawnOptions, taskId: 'task-b', ptySessionId: 'session-b' });
    adapter.removeHooks(projectDir, 'session-a');
    expect(fs.existsSync(configPath)).toBe(true);

    adapter.removeHooks(projectDir, 'session-b');
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('leaves no .kangentic-tmp or .kangentic-backup file behind after write and remove', () => {
    // writeMcpConfig / removeMcpConfig now go through the atomic
    // write-temp + rename helper with `backup: false` (config.toml is the
    // user's own file, and rename-replace already preserves the original on
    // any failure before the rename - a per-spawn backup file would litter
    // .grok/). Both the temp file and any backup file must be gone once the
    // write settles.
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '[settings]\ntheme = "dark"\n');

    writeMcpConfig(projectDir);
    expect(fs.existsSync(`${configPath}.kangentic-tmp`)).toBe(false);
    expect(fs.existsSync(`${configPath}.kangentic-backup`)).toBe(false);

    removeMcpConfig(projectDir);
    expect(fs.existsSync(`${configPath}.kangentic-tmp`)).toBe(false);
    expect(fs.existsSync(`${configPath}.kangentic-backup`)).toBe(false);
    expect(fs.readFileSync(configPath, 'utf-8')).toContain('[settings]');
  });

  it('recovers from a truncated managed block (BEGIN present, END missing) by dropping to EOF', () => {
    // Simulates a crash mid-flush: the sentinel BEGIN line landed on disk but
    // the write was cut off before the END sentinel. removeMcpConfig must
    // still drop the whole (partial) block rather than leaving a dangling
    // fragment, while preserving whatever preceded it.
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const userContent = '[mcp_servers.mine]\nurl = "https://example.com/mcp"\n';
    fs.writeFileSync(configPath, userContent);

    writeMcpConfig(projectDir);
    const wellFormed = fs.readFileSync(configPath, 'utf-8');
    const endSentinelIndex = wellFormed.indexOf('# END KANGENTIC MANAGED BLOCK');
    expect(endSentinelIndex).toBeGreaterThan(-1);
    const truncated = wellFormed.slice(0, endSentinelIndex);
    fs.writeFileSync(configPath, truncated);

    removeMcpConfig(projectDir);
    const remaining = fs.readFileSync(configPath, 'utf-8');
    expect(remaining).toContain(userContent.trim());
    expect(remaining).not.toContain('kangentic');
  });

  it('swallows a writeMcpConfig filesystem failure and never throws', () => {
    // Same ENOTDIR blocker as the hooks-file failure test above.
    fs.writeFileSync(path.join(projectDir, '.grok'), 'not a directory');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => writeMcpConfig(projectDir)).not.toThrow();
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('inserts a separator newline before the managed block when existing content has none', () => {
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    // Deliberately NO trailing newline.
    const userContent = '[mcp_servers.mine]\nurl = "https://example.com/mcp"';
    fs.writeFileSync(configPath, userContent);

    writeMcpConfig(projectDir);
    const written = fs.readFileSync(configPath, 'utf-8');
    expect(written).toContain(`${userContent}\n# BEGIN KANGENTIC MANAGED BLOCK`);
    // Guards against the separator being dropped (block glued onto the
    // last user line) or doubled (a blank line inserted).
    expect(written).not.toContain(`${userContent}# BEGIN`);
    expect(written).not.toContain(`${userContent}\n\n# BEGIN`);
  });

  it('removeMcpConfig no-ops when the file does not exist', () => {
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    expect(fs.existsSync(configPath)).toBe(false);
    expect(() => removeMcpConfig(projectDir)).not.toThrow();
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('removeMcpConfig no-ops when the file exists without the managed block marker', () => {
    const configPath = path.join(projectDir, '.grok', 'config.toml');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const userContent = '[mcp_servers.mine]\nurl = "https://example.com/mcp"\n';
    fs.writeFileSync(configPath, userContent);

    removeMcpConfig(projectDir);
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(userContent);
  });
});

// ---------------------------------------------------------------------------
// Session paths
// ---------------------------------------------------------------------------

describe('session paths', () => {
  it('URL-encodes the raw cwd exactly as the CLI does', () => {
    // Byte-for-byte against a real on-disk session directory name.
    expect(cwdToSessionsDirName('C:\\Users\\dev\\Documents\\GitHub\\kangentic'))
      .toBe('C%3A%5CUsers%5Cdev%5CDocuments%5CGitHub%5Ckangentic');
    expect(cwdToSessionsDirName('/home/dev/project')).toBe('%2Fhome%2Fdev%2Fproject');
  });

  it('honors GROK_HOME for the session store root', () => {
    const home = useTempGrokHome();
    const dir = grokSessionDir('/home/dev/project', SESSION_ID);
    expect(dir).toBe(path.join(home, 'sessions', '%2Fhome%2Fdev%2Fproject', SESSION_ID));
  });
});

// ---------------------------------------------------------------------------
// Session history parser (updates.jsonl)
// ---------------------------------------------------------------------------

function updateLine(update: Record<string, unknown>, paramsMeta?: Record<string, unknown>): string {
  return JSON.stringify({
    timestamp: 1786162871,
    method: 'session/update',
    params: { sessionId: SESSION_ID, update, ...(paramsMeta ? { _meta: paramsMeta } : {}) },
  });
}

describe('GrokSessionHistoryParser', () => {
  it('maps turn_completed to Idle with cumulative cost at 1e-10 USD per tick', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));

    const content = [
      updateLine({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' }, _meta: { modelId: 'grok-4.6' } }),
      updateLine({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }, { totalTokens: 50000 }),
      updateLine({
        sessionUpdate: 'turn_completed',
        stop_reason: 'end_turn',
        usage: { inputTokens: 541054, outputTokens: 1222, costUsdTicks: 236720000, apiDurationMs: 5980 },
      }),
    ].join('\n');

    const result = GrokSessionHistoryParser.parse(content, 'append');
    expect(result.activity).toBe('idle');
    expect(result.events).toEqual([]);
    expect(result.usage?.model.id).toBe('grok-4.6');
    expect(result.usage?.model.displayName).toBe('Grok 4.6');
    // Context occupancy comes from the running _meta.totalTokens, NEVER the
    // cumulative turn_completed inputTokens (541k would blow past the bar).
    expect(result.usage?.contextWindow.usedTokens).toBe(50000);
    expect(result.usage?.contextWindow.contextWindowSize).toBe(500000);
    expect(result.usage?.contextWindow.usedPercentage).toBeCloseTo(10, 5);
    // Pinned by a real headless run reporting both fields side by side.
    expect(result.usage?.cost.totalCostUsd).toBeCloseTo(0.023672, 6);
  });

  it('maps streaming chunks and tool activity to Thinking and holds through retries', () => {
    const thinking = GrokSessionHistoryParser.parse(
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file' }),
      'append',
    );
    expect(thinking.activity).toBe('thinking');
    expect(thinking.events).toEqual([]);

    const retrying = GrokSessionHistoryParser.parse(
      updateLine({ sessionUpdate: 'retry_state', type: 'retrying', message: 'server busy' }),
      'append',
    );
    expect(retrying.activity).toBe('thinking');

    const failed = GrokSessionHistoryParser.parse(
      updateLine({ sessionUpdate: 'retry_state', type: 'failed', message: 'API error' }),
      'append',
    );
    expect(failed.activity).toBeNull();
  });

  it('tolerates malformed lines and unknown update types', () => {
    const content = [
      'not json at all',
      '{"params": "shape mismatch"}',
      updateLine({ sessionUpdate: 'hook_execution', event_name: 'pre_tool_use' }),
      updateLine({ sessionUpdate: 'some_future_type' }),
    ].join('\n');
    const result = GrokSessionHistoryParser.parse(content, 'append');
    expect(result.activity).toBeNull();
    expect(result.events).toEqual([]);
  });

  it('harvests params._meta.totalTokens on an unknown dispatch type (hook_execution)', () => {
    // The totalTokens harvest runs BEFORE the dispatch-type guard (it is a
    // sibling of `update`, not type-specific), so an update type the parser
    // does not otherwise dispatch on still contributes its context total
    // instead of leaving the ContextBar stale at the last dispatch-type line.
    const content = updateLine(
      { sessionUpdate: 'hook_execution' },
      { totalTokens: 70000 },
    );
    const result = GrokSessionHistoryParser.parse(content, 'append');
    expect(result.usage?.contextWindow.usedTokens).toBe(70000);
    expect(result.usage?.contextWindow.totalInputTokens).toBe(70000);
  });

  it('falls back to the LAST modelUsage key for the model id when no user_message_chunk carried one', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4-fast': { info: { id: 'grok-4-fast', name: 'Grok 4 Fast', context_window: 128000 } } },
    }));

    // Only a turn_completed record - no user_message_chunk to carry
    // update._meta.modelId, so the model id must be resolved from the
    // modelUsage breakdown keys, taking the LAST one.
    const content = updateLine({
      sessionUpdate: 'turn_completed',
      stop_reason: 'end_turn',
      usage: {
        inputTokens: 500,
        outputTokens: 50,
        modelUsage: { 'grok-4-mini': { inputTokens: 200 }, 'grok-4-fast': { inputTokens: 300 } },
      },
    });

    const result = GrokSessionHistoryParser.parse(content, 'append');
    expect(result.usage?.model.id).toBe('grok-4-fast');
    expect(result.usage?.model.displayName).toBe('Grok 4 Fast');
  });

  it('harvests params._meta.totalTokens BEFORE the dispatch-type guard, so an all-unknown-type batch still yields context usage', () => {
    // Red-green: reverting the harvest to run AFTER isGrokDispatchType (its
    // pre-fix position) makes this go red, since hook_execution and
    // task_backgrounded are both unknown dispatch types and would be
    // skipped before ever reaching the totalTokens read.
    useTempGrokHome();
    const content = [
      updateLine({ sessionUpdate: 'hook_execution', event_name: 'pre_tool_use' }, { totalTokens: 12345 }),
      updateLine({ sessionUpdate: 'task_backgrounded' }, { totalTokens: 20000 }),
    ].join('\n');

    const result = GrokSessionHistoryParser.parse(content, 'append');
    expect(result.activity).toBeNull();
    expect(result.events).toEqual([]);
    // Both fields derive from the same harvested value.
    expect(result.usage?.contextWindow.usedTokens).toBe(20000);
    expect(result.usage?.contextWindow.totalInputTokens).toBe(20000);
    // No dispatch-type line ever carried a model id, so this is evidence the
    // usage came from the pre-dispatch harvest and not from some other path.
    expect(result.usage?.model).toBeUndefined();
  });

  it('buildUsage populates contextWindow.totalOutputTokens and cost.totalDurationMs from the raw usage fields', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));

    const content = [
      updateLine({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' }, _meta: { modelId: 'grok-4.6' } }),
      updateLine({
        sessionUpdate: 'turn_completed',
        stop_reason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 4321, apiDurationMs: 9876 },
      }),
    ].join('\n');

    const result = GrokSessionHistoryParser.parse(content, 'append');
    expect(result.usage?.contextWindow.totalOutputTokens).toBe(4321);
    expect(result.usage?.cost.totalDurationMs).toBe(9876);
  });
});

describe('grokModelDisplayName', () => {
  it('falls back to the raw model id when the model is absent from the cache', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));

    expect(grokModelDisplayName('grok-4.6')).toBe('Grok 4.6');
    expect(grokModelDisplayName('grok-does-not-exist')).toBe('grok-does-not-exist');
  });
});

// ---------------------------------------------------------------------------
// Transcript parser (chat_history.jsonl)
// ---------------------------------------------------------------------------

describe('parseGrokTranscript', () => {
  it('parses user turns, reasoning, assistant tool calls, and tool results', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    const records = [
      { type: 'system', content: 'You are Grok.' },
      { type: 'user', synthetic_reason: 'system_reminder', content: { type: 'text', text: 'injected context' } },
      { type: 'user', content: { type: 'text', text: '<user_query>\nfix the bug\n</user_query>' } },
      { type: 'reasoning', content: null, summary: 'Considering the fix.' },
      {
        type: 'assistant',
        content: 'On it.',
        model_id: 'grok-4.6',
        tool_calls: [{ id: 'call-1', name: 'read_file', arguments: '{"target_file":"a.ts"}' }],
      },
      { type: 'tool_result', tool_call_id: 'call-1', content: 'file contents' },
    ];
    fs.writeFileSync(
      path.join(sessionDir, 'chat_history.jsonl'),
      records.map((record) => JSON.stringify(record)).join('\n'),
    );

    const { entries, sourcePath } = await parseGrokTranscript(SESSION_ID, cwd);
    expect(sourcePath).toContain('chat_history.jsonl');
    expect(entries).toHaveLength(4);

    expect(entries[0]).toMatchObject({ kind: 'user', text: 'fix the bug' });
    // The reasoning record is its own thinking entry, named by its own line,
    // so no entry depends on the line before it.
    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      uuid: `${SESSION_ID}:3`,
      blocks: [{ type: 'thinking', text: 'Considering the fix.' }],
    });
    expect(entries[2]).toMatchObject({ kind: 'assistant', uuid: `${SESSION_ID}:4`, model: 'grok-4.6' });
    const assistantEntry = entries[2] as { blocks: Array<{ type: string }> };
    expect(assistantEntry.blocks.map((block) => block.type)).toEqual(['text', 'tool_use']);
    const toolUse = assistantEntry.blocks[1] as { type: string; name: string; input: unknown };
    expect(toolUse.name).toBe('read_file');
    expect(toolUse.input).toEqual({ target_file: 'a.ts' });
    expect(entries[3]).toMatchObject({ kind: 'tool_result', toolUseId: 'call-1', content: 'file contents' });
    expect(entries[3].origin).toEqual({ conversationId: SESSION_ID, position: expect.any(Number) });
  });

  it('yields a spawn link for a spawn_subagent tool call, through the adapter\'s declared spawn tool', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/spawn-link-project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    const records = [
      { type: 'user', content: { type: 'text', text: '<user_query>\nsplit the work\n</user_query>' } },
      {
        type: 'assistant',
        content: 'Delegating.',
        tool_calls: [
          { id: 'call-read', name: 'read_file', arguments: '{"target_file":"a.ts"}' },
          { id: 'call-spawn', name: 'spawn_subagent', arguments: '{"prompt":"look into it"}' },
        ],
      },
    ];
    fs.writeFileSync(
      path.join(sessionDir, 'chat_history.jsonl'),
      records.map((record) => JSON.stringify(record)).join('\n'),
    );

    const { entries } = await parseGrokTranscript(SESSION_ID, cwd);
    const { extractTurnSpawnLinks } = await import('../../src/main/retrieval/conversation/conversation-usage-store');
    const links = extractTurnSpawnLinks(entries, new GrokAdapter().subagentSpawnToolName);

    expect(links).toEqual([{ toolUseId: 'call-spawn', turnUuid: `${SESSION_ID}:1` }]);
  });

  it('returns empty on a missing file', async () => {
    useTempGrokHome();
    const { entries, sourcePath } = await parseGrokTranscript(SESSION_ID, '/nowhere');
    expect(entries).toEqual([]);
    expect(sourcePath).toBeNull();
  });

  it('parses a Grok 2.x unified agent-host JSONL, unwrapping timestamp and user_query', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/project';
    const filePath = grokAgentHostTranscriptPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const records = [
      {
        role: 'user',
        message: {
          content: [{
            type: 'text',
            text: '<timestamp>Monday, Aug 24, 2026, 3:16 PM (UTC+8)</timestamp>\n<user_query>\nfix the bug\n</user_query>',
          }],
        },
      },
      {
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'On it.' },
            { type: 'tool_use', id: 'call-1', name: 'read_file', input: { target_file: 'a.ts' } },
          ],
        },
      },
    ];
    fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n'));

    const { entries, sourcePath } = await parseGrokTranscript(SESSION_ID, cwd);
    expect(sourcePath).toBe(filePath);
    expect(sourcePath).toContain(home);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'fix the bug', tsPrecision: 'minute' });
    expect(entries[1]).toMatchObject({ kind: 'assistant', uuid: `${SESSION_ID}:1` });
    const assistantEntry = entries[1] as { blocks: Array<{ type: string }> };
    expect(assistantEntry.blocks.map((block) => block.type)).toEqual(['text', 'tool_use']);
  });

  it('prefers the 2.x agent-host JSONL when both generations are on disk', async () => {
    useTempGrokHome();
    const cwd = '/home/dev/project';
    const agentHost = grokAgentHostTranscriptPath(cwd, SESSION_ID);
    const chatHistory = grokChatHistoryPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(agentHost), { recursive: true });
    fs.mkdirSync(path.dirname(chatHistory), { recursive: true });
    fs.writeFileSync(agentHost, `${JSON.stringify({
      role: 'user',
      message: { content: [{ type: 'text', text: '<user_query>\nfrom 2.x\n</user_query>' }] },
    })}\n`);
    fs.writeFileSync(chatHistory, `${JSON.stringify({ type: 'user', content: '<user_query>\nfrom 1.x\n</user_query>' })}\n`);

    const { entries, sourcePath } = await parseGrokTranscript(SESSION_ID, cwd);
    expect(sourcePath).toBe(agentHost);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'from 2.x' });
  });

  it('keeps the raw arguments string when a tool call carries malformed JSON', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/malformed-args-project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    const records = [
      { type: 'user', content: { type: 'text', text: '<user_query>\nrun it\n</user_query>' } },
      {
        type: 'assistant',
        content: 'On it.',
        tool_calls: [{ id: 'call-1', name: 'read_file', arguments: '{not valid json' }],
      },
    ];
    fs.writeFileSync(
      path.join(sessionDir, 'chat_history.jsonl'),
      records.map((record) => JSON.stringify(record)).join('\n'),
    );

    const { entries } = await parseGrokTranscript(SESSION_ID, cwd);
    const assistantEntry = entries[1] as { blocks: Array<{ type: string; input?: unknown }> };
    const toolUse = assistantEntry.blocks.find((block) => block.type === 'tool_use') as { input: unknown };
    expect(toolUse.input).toBe('{not valid json');
  });

  it('anchors each uuid to the ABSOLUTE physical line index, counting blank and skipped lines', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/line-index-project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });

    // Deliberately interleaved with a blank line and a skipped 'system' record,
    // because `lineIndex` counts EVERY physical line - blank ones included -
    // while only some lines yield an entry. Written line by line rather than
    // via join() on the record list so the blanks are explicit.
    const lines = [
      JSON.stringify({ type: 'system', content: 'You are Grok.' }), // line 0, skipped
      '',                                                            // line 1, blank
      JSON.stringify({ type: 'user', content: { type: 'text', text: '<user_query>\nfix it\n</user_query>' } }), // line 2
      JSON.stringify({ type: 'assistant', content: 'On it.', model_id: 'grok-4.6' }), // line 3
      '',                                                            // line 4, blank
      JSON.stringify({ type: 'tool_result', tool_call_id: 'call-1', content: 'done' }), // line 5
    ];
    fs.writeFileSync(path.join(sessionDir, 'chat_history.jsonl'), lines.join('\n'));

    const { entries } = await parseGrokTranscript(SESSION_ID, cwd);

    // These uuids are the persisted citation anchors that `sliceTranscriptAroundUuid`
    // resolves against (see inspect-commands.ts), so the exact STRING is the
    // contract, not merely uniqueness or ordering. A reader that renumbers lines
    // (dropping blanks, or restarting the count inside a windowed read) still
    // produces well-formed, correctly ordered entries and would pass every other
    // assertion in this file while silently breaking every stored citation.
    expect(entries.map((entry) => entry.uuid)).toEqual([
      `${SESSION_ID}:2`,
      `${SESSION_ID}:3`,
      `${SESSION_ID}:5`,
    ]);
  });

  it('keeps uuids ABSOLUTE when the transcript exceeds the parse cap and only its tail is read', async () => {
    // The dangerous half of the line-index invariant. A large transcript is
    // read as a tail window, so line indices within that window start at 0 -
    // and numbering the entries from there would renumber every uuid the
    // moment a conversation grew past the cap, silently invalidating stored
    // citation anchors for exactly the longest sessions.
    const cap = 2 * 1024;
    setParseWindowBytesForTests(cap);
    try {
      const home = useTempGrokHome();
      const cwd = '/home/dev/absolute-uuid-project';
      const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
      fs.mkdirSync(sessionDir, { recursive: true });

      const lines: string[] = [];
      let totalLines = 0;
      let written = 0;
      while (written <= cap * 2) {
        const line = JSON.stringify({
          type: 'user',
          content: { type: 'text', text: `<user_query>\nturn ${totalLines} ${'z'.repeat(120)}\n</user_query>` },
        });
        lines.push(line);
        written += Buffer.byteLength(`${line}\n`, 'utf-8');
        totalLines += 1;
      }
      fs.writeFileSync(path.join(sessionDir, 'chat_history.jsonl'), `${lines.join('\n')}\n`);

      const { entries } = await parseGrokTranscript(SESSION_ID, cwd);

      // Truncated, so the first physical line is NOT in the window.
      expect(entries.length).toBeLessThan(totalLines);

      // Every uuid still names its absolute physical line, and the last entry
      // is the file's last line - not a window-relative index.
      const parsedIndexes = entries
        .filter((entry) => entry.uuid.startsWith(`${SESSION_ID}:`))
        .map((entry) => Number(entry.uuid.slice(SESSION_ID.length + 1)));
      expect(parsedIndexes[0]).toBeGreaterThan(0);
      expect(parsedIndexes[parsedIndexes.length - 1]).toBe(totalLines - 1);
      // Contiguous and ascending: one uuid per physical line of the window.
      for (let offset = 1; offset < parsedIndexes.length; offset += 1) {
        expect(parsedIndexes[offset]).toBe(parsedIndexes[offset - 1] + 1);
      }
    } finally {
      setParseWindowBytesForTests();
    }
  });

  it('pages its history in tiles that add up to the whole file, line-numbered uuids included', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/paging-project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    const filePath = path.join(sessionDir, 'chat_history.jsonl');
    let text = `${JSON.stringify({ type: 'system', content: 'You are Grok.' })}\n`;
    for (let turn = 0; turn < 20; turn += 1) {
      // A synthetic reminder yields no entry; the reasoning record yields its own.
      if (turn % 4 === 0) {
        text += `${JSON.stringify({ type: 'user', synthetic_reason: 'system_reminder', content: { type: 'text', text: 'injected context' } })}\n`;
      }
      text += `${JSON.stringify({ type: 'user', content: { type: 'text', text: `<user_query>\nquestion ${turn} ${'é漢'.repeat(turn % 5)}\n</user_query>` } })}\n`;
      text += `${JSON.stringify({ type: 'reasoning', content: null, summary: `Thinking about ${turn}.` })}\n`;
      text += `${JSON.stringify({
        type: 'assistant', content: `answer ${turn}`, model_id: 'grok-4.6',
        tool_calls: [{ id: `call-${turn}`, name: 'read_file', arguments: JSON.stringify({ target_file: `f${turn}.ts` }) }],
      })}\n`;
      text += `${JSON.stringify({ type: 'tool_result', tool_call_id: `call-${turn}`, content: `contents ${turn}` })}\n`;
    }
    fs.writeFileSync(filePath, text);
    // Grok records carry no timestamps, so every entry is stamped with parse
    // time. Freezing the clock makes the whole-file, tail and page parses
    // stamp the same ts, so the comparison covers every other field.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-01T09:00:00.000Z'));
    try {
      const whole = await expectPagesTile({
        filePath,
        conversationId: SESSION_ID,
        parseTail: async () => (await parseGrokTranscript(SESSION_ID, cwd)).entries,
        readPage: (request) => readGrokTranscriptPage(SESSION_ID, filePath, request),
        tailBytes: 1500,
        pageBytes: 700,
      });
      expect(whole.some((entry) => entry.uuid === `${SESSION_ID}:2`)).toBe(true);
      expect(whole.some((entry) => entry.kind === 'assistant' && entry.blocks[0]?.type === 'thinking')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // The index and the archive walk a conversation window by window. Every
  // window must mint the entries, uuids included, a whole-file parse mints for
  // its lines: the uuids are the citation anchors, and they number lines.
  it('walks the whole file in windows that mint the same entries as a whole-file parse', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/window-project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    let text = `${JSON.stringify({ type: 'system', content: 'You are Grok.' })}\n`;
    for (let turn = 0; turn < 12; turn += 1) {
      if (turn % 3 === 0) {
        text += `${JSON.stringify({ type: 'user', synthetic_reason: 'system_reminder', content: { type: 'text', text: 'injected context' } })}\n`;
      }
      text += `${JSON.stringify({ type: 'user', content: { type: 'text', text: `<user_query>\nquestion ${turn} ${'é漢'.repeat(turn % 4)}\n</user_query>` } })}\n`;
      text += `${JSON.stringify({ type: 'assistant', content: `answer ${turn}`, model_id: 'grok-4.6' })}\n`;
    }
    fs.writeFileSync(path.join(sessionDir, 'chat_history.jsonl'), text);
    const adapter = new GrokAdapter();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-01T09:00:00.000Z'));
    try {
      const whole = (await parseGrokTranscript(SESSION_ID, cwd)).entries;
      const walked: typeof whole = [];
      let offset = 0;
      // The windows tile the file: each starts where the last one's lines ended.
      let previousEndByte = 0;
      let totalBytes = -1;
      for (let windowIndex = 0; windowIndex < 200; windowIndex += 1) {
        const window = await adapter.parseTranscriptWindow(SESSION_ID, cwd, offset, 300);
        expect(window.sourcePath).toBe(await adapter.locateSessionHistoryFile(SESSION_ID, cwd));
        expect(window.firstByteOffset).toBe(previousEndByte);
        previousEndByte = window.endByte;
        totalBytes = window.totalBytes;
        walked.push(...window.entries);
        if (window.nextByteOffset <= offset || window.nextByteOffset >= window.totalBytes) break;
        offset = window.nextByteOffset;
      }
      expect(whole.length).toBeGreaterThan(20);
      expect(walked).toEqual(whole);
      expect(previousEndByte).toBe(totalBytes);
    } finally {
      vi.useRealTimers();
    }
  });

  // A Grok installed in a WSL distro keeps its sessions under the distro's home.
  it('reads the window from the session folder of the place the CLI runs in', async () => {
    useTempGrokHome();
    const distroShare = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-wsl-share-'));
    try {
      const place: CliPlace = {
        kind: 'wsl',
        distro: 'Ubuntu',
        facts: {
          distro: 'Ubuntu',
          homeLinux: '/home/dev',
          homeUnc: path.join(distroShare, 'home', 'dev'),
          uncRoot: distroShare,
          interactivePath: '',
          env: {},
          networkingMode: 'unknown',
        },
      };
      const cwd = '/home/dev/wsl-project';
      const chatHistoryPath = grokChatHistoryPath(cwd, SESSION_ID, place);
      expect(chatHistoryPath.startsWith(distroShare)).toBe(true);
      fs.mkdirSync(path.dirname(chatHistoryPath), { recursive: true });
      fs.writeFileSync(chatHistoryPath, `${JSON.stringify({ type: 'assistant', content: 'from the distro', model_id: 'grok-4.6' })}\n`);

      const window = await new GrokAdapter().parseTranscriptWindow(SESSION_ID, cwd, 0, 4096, undefined, place);
      expect(window.sourcePath).toBe(chatHistoryPath);
      expect(window.entries).toHaveLength(1);
    } finally {
      fs.rmSync(distroShare, { recursive: true, force: true });
    }
  });
});

describe('grokTranscriptUsage / grokTranscriptToolCounts', () => {
  it('takes the LAST turn_completed.usage, not the first or a sum', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/usage-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    const content = [
      updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: 100, outputTokens: 20 } }),
      updateLine({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'more' } }),
      updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: 300, outputTokens: 75 } }),
    ].join('\n');
    fs.writeFileSync(updatesPath, content);

    const usage = await grokTranscriptUsage(SESSION_ID, cwd);
    expect(usage).toEqual({ inputTokens: 300, outputTokens: 75 });
  });

  it('returns null when the updates file is missing', async () => {
    useTempGrokHome();
    const usage = await grokTranscriptUsage(SESSION_ID, '/nowhere');
    expect(usage).toBeNull();
  });

  it('reads Grok 2.x usage.json when updates.jsonl is absent', async () => {
    const home = useTempGrokHome();
    const usagePath = grokAgentHostUsageJsonPath(SESSION_ID);
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    fs.writeFileSync(usagePath, JSON.stringify({
      primaryModelId: 'grok-4.6',
      totalInputTokens: 1200,
      totalOutputTokens: 340,
    }));

    const usage = await grokTranscriptUsage(SESSION_ID, '/home/dev/project');
    expect(usage).toEqual({ inputTokens: 1200, outputTokens: 340 });
    expect(usagePath).toContain(home);
  });

  it('grokTranscriptToolCounts returns null when the updates file is missing', async () => {
    // A missing file is a distinct code path from "file exists with zero
    // tool_call records" (covered below): streamJsonlRecords resolves
    // readWholeFile=false for a missing file, which must short-circuit to
    // null rather than falling through to report a hollow zero-count object.
    useTempGrokHome();
    const counts = await grokTranscriptToolCounts(SESSION_ID, '/nowhere');
    expect(counts).toBeNull();
  });

  it('skips a turn_completed whose usage.inputTokens/outputTokens are not numbers', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/non-numeric-usage-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    const content = [
      updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: 100, outputTokens: 20 } }),
      // Malformed usage on the LAST turn_completed - must be skipped rather
      // than overwriting the valid earlier reading with garbage/NaN.
      updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: '300', outputTokens: 75 } }),
    ].join('\n');
    fs.writeFileSync(updatesPath, content);

    const usage = await grokTranscriptUsage(SESSION_ID, cwd);
    expect(usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });

  it('tolerates a garbled line mid-file between valid turn_completed records', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/garbled-mid-file-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    const content = [
      updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: 10, outputTokens: 1 } }),
      'not json at all - a partial write mid-flush',
      updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: 200, outputTokens: 30 } }),
    ].join('\n');
    fs.writeFileSync(updatesPath, content);

    const usage = await grokTranscriptUsage(SESSION_ID, cwd);
    expect(usage).toEqual({ inputTokens: 200, outputTokens: 30 });
  });

  it('dedupes tool calls by toolCallId, names from _meta with a title fallback, and sorts the breakdown by callCount', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/tool-counts-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    const content = [
      // Same toolCallId twice - the duplicate must not be double-counted.
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file' }),
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file' }),
      // Name resolved from _meta['x.ai/tool'].name, ignoring the title.
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'ignored', _meta: { 'x.ai/tool': { name: 'edit_file' } } }),
      // No _meta - name falls back to title. Three distinct ids, all counted.
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-3', title: 'grep' }),
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-4', title: 'grep' }),
      updateLine({ sessionUpdate: 'tool_call', toolCallId: 'call-5', title: 'grep' }),
    ].join('\n');
    fs.writeFileSync(updatesPath, content);

    const counts = await grokTranscriptToolCounts(SESSION_ID, cwd);
    expect(counts?.toolCallCount).toBe(5);
    // The sort-by-callCount contract only orders by count, so only the top
    // (unambiguous) entry is asserted by position; the two count-1 entries
    // (an incidental tie) are asserted by membership, not position.
    expect(counts?.toolBreakdown?.[0]).toEqual({ toolName: 'grep', callCount: 3, totalDurationMs: 0, interruptedCount: 0 });
    expect(counts?.toolBreakdown).toEqual(expect.arrayContaining([
      { toolName: 'read_file', callCount: 1, totalDurationMs: 0, interruptedCount: 0 },
      { toolName: 'edit_file', callCount: 1, totalDurationMs: 0, interruptedCount: 0 },
    ]));
    expect(counts?.toolBreakdown).toHaveLength(3);
  });

  it('returns null when there are no tool calls', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/no-tools-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    fs.writeFileSync(updatesPath, updateLine({ sessionUpdate: 'turn_completed', usage: { inputTokens: 1, outputTokens: 1 } }));

    const counts = await grokTranscriptToolCounts(SESSION_ID, cwd);
    expect(counts).toBeNull();
  });
});

describe('GrokAdapter.transcriptUsage / transcriptToolCounts (missing session context)', () => {
  // Everything above exercises grokTranscriptUsage / grokTranscriptToolCounts
  // directly. This proves the REAL adapter methods short-circuit to null
  // before ever touching the filesystem when the caller omits
  // agentSessionId or cwd, matching the codex-adapter.test.ts precedent for
  // this guard shape.
  const adapter = new GrokAdapter();

  it('transcriptUsage returns null when agentSessionId is missing', async () => {
    expect(await adapter.transcriptUsage({ agentSessionId: null, cwd: '/home/dev/project' })).toBeNull();
  });

  it('transcriptUsage returns null when cwd is missing', async () => {
    expect(await adapter.transcriptUsage({ agentSessionId: SESSION_ID, cwd: null })).toBeNull();
  });

  it('transcriptToolCounts returns null when agentSessionId is missing', async () => {
    expect(await adapter.transcriptToolCounts({ agentSessionId: null, cwd: '/home/dev/project' })).toBeNull();
  });

  it('transcriptToolCounts returns null when cwd is missing', async () => {
    expect(await adapter.transcriptToolCounts({ agentSessionId: SESSION_ID, cwd: null })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Command-injection extractor
// ---------------------------------------------------------------------------

describe('extractGrokUserTurn', () => {
  it('extracts a genuine typed turn, unwrapping <user_query>', () => {
    const line = JSON.stringify({ type: 'user', content: { type: 'text', text: '<user_query>\n/code-review\n</user_query>' } });
    expect(extractGrokUserTurn(line)).toEqual({ timestampMs: null, text: '/code-review' });
  });

  it('extracts a Grok 2.x user turn, stripping timestamp and user_query', () => {
    const line = JSON.stringify({
      role: 'user',
      message: {
        content: [{
          type: 'text',
          text: '<timestamp>Monday, Aug 24, 2026, 3:16 PM (UTC+8)</timestamp>\n<user_query>\nrun the tests\n</user_query>',
        }],
      },
    });
    expect(extractGrokUserTurn(line)).toEqual({ timestampMs: null, text: 'run the tests' });
  });

  it('rejects synthetic context records and non-user records', () => {
    expect(extractGrokUserTurn(JSON.stringify({ type: 'user', synthetic_reason: 'system_reminder', content: { type: 'text', text: 'x' } }))).toBeNull();
    expect(extractGrokUserTurn(JSON.stringify({ type: 'assistant', content: 'hello' }))).toBeNull();
    expect(extractGrokUserTurn('not json')).toBeNull();
  });

  it('rejects a JSON array line and a literal `null` line rather than treating them as records', () => {
    // JSON.parse succeeds for both, so the isRecord-style guard (typeof
    // === 'object' && !== null && !Array.isArray) is what must reject them.
    expect(extractGrokUserTurn(JSON.stringify(['user', 'hello']))).toBeNull();
    expect(extractGrokUserTurn('null')).toBeNull();
  });

  it('handles the wrapper edge cases via unwrapUserQuery', () => {
    expect(unwrapUserQuery('<user_query>\nplain\n</user_query>')).toBe('plain');
    expect(unwrapUserQuery('no wrapper at all')).toBe('no wrapper at all');
  });

  it('extracts text from a content array of plain strings, not just block objects', () => {
    // extractGrokUserTurn now delegates to the shared extractTextContent
    // (transcript-parser.ts), which accepts plain-string array items. The
    // pre-fix inline copy silently dropped them and returned null.
    const line = JSON.stringify({
      type: 'user',
      content: ['<user_query>\ntyped text\n</user_query>'],
    });
    expect(extractGrokUserTurn(line)).toEqual({ timestampMs: null, text: 'typed text' });
  });
});

describe('createGrokCommandInjectionVerifier (wiring)', () => {
  // Everything above exercises extractGrokUserTurn directly. This drives the
  // real chain the injection burst uses: build the verifier via the actual
  // production factory and confirm it reads a real chat_history.jsonl on
  // disk - the precedent is codex-command-injection-verifier.test.ts's
  // 'createSubmittedTextSubmissionVerifier (Codex wiring)' block.
  it('confirms a matching typed submission and rejects one that never landed', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/verifier-project';
    const sessionDir = path.join(home, 'sessions', cwdToSessionsDirName(cwd), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'chat_history.jsonl'),
      `${JSON.stringify({ type: 'user', content: { type: 'text', text: '<user_query>\nrun the tests\n</user_query>' } })}\n`,
    );

    const verifier = createGrokCommandInjectionVerifier();
    const sentAt = Date.now();

    expect(await verifier({
      type: 'command-injection',
      text: 'run the tests',
      agentSessionId: SESSION_ID,
      cwd,
      sentAt,
      mode: 'submitted',
    })).toBe(true);

    expect(await verifier({
      type: 'command-injection',
      text: 'a command that was never submitted',
      agentSessionId: SESSION_ID,
      cwd,
      sentAt,
      mode: 'submitted',
    })).toBe(false);
  });

  it('answers false, not a throw, when the transcript existence probe throws', async () => {
    useTempGrokHome();
    const cwd = '/home/dev/exists-throw-project';
    const realAccessSync = fs.accessSync.bind(fs);
    // Throw for both generation probes locateGrokTranscriptFile performs, so
    // this actually exercises the existence helper's own try/catch rather than
    // passing vacuously off some unrelated accessSync call elsewhere in the
    // verifier chain.
    const accessSyncSpy = vi.spyOn(fs, 'accessSync').mockImplementation((...args: Parameters<typeof fs.accessSync>) => {
      const [target] = args;
      const targetPath = String(target);
      if (targetPath.includes('agent-transcripts') || targetPath.includes('chat_history.jsonl')) {
        throw new Error('EPERM: simulated permission failure');
      }
      return realAccessSync(...args);
    });

    const verifier = createGrokCommandInjectionVerifier();
    const result = await verifier({
      type: 'command-injection',
      text: 'anything',
      agentSessionId: SESSION_ID,
      cwd,
      sentAt: Date.now(),
      mode: 'submitted',
    });

    expect(result).toBe(false);
    expect(accessSyncSpy.mock.calls.some((call) => String(call[0]).includes('chat_history.jsonl'))).toBe(true);
    accessSyncSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Transcript cleanup
// ---------------------------------------------------------------------------

describe('cleanGrokTranscript', () => {
  it("extracts the last turn from grok's exit dump and strips the resume trailer", () => {
    const raw = [
      'Grok Build  1.0.0',
      'Grok4.6ishere,tryitoutforfreeforalimitedtime!',
      '[Click here to Upgrade]',
      'Reply with exactly: PONG',
      '> Reply with exactly: PONG',
      '  PONG',
      'Resume this session with:',
      '  grok --resume 01a00b66-92e2-7812-a209-b80885090deb',
    ].join('\n');
    const cleaned = cleanGrokTranscript(raw);
    expect(cleaned).toContain('Reply with exactly: PONG');
    expect(cleaned).toContain('PONG');
    expect(cleaned).not.toContain('--resume');
    expect(cleaned).not.toContain('Upgrade');
    expect(cleaned).not.toContain('Grok Build  1.0.0');
  });

  it('returns finalized prose when no structural marker exists', () => {
    expect(cleanGrokTranscript('just some output\n\nwith prose')).toContain('just some output');
    expect(cleanGrokTranscript('   \n  ')).toBeNull();
  });

  it('strips the braille spinner/logo, telemetry opt-in prose, status/timer chrome, key-hint/status bar, and slash-palette noise patterns', () => {
    // One example line per untested GROK_NOISE_PATTERNS entry, derived
    // verbatim from the regexes in transcript-cleanup.ts. The welcome-banner
    // "Upgrade for more usage" / "New worktree ctrl+w" / "Resume session
    // ctrl+s" / "Changelog" / "Quit ctrl+q" variants are deliberately out of
    // scope here (already partially covered by the "extracts the last turn"
    // test above, and not named in this hole).
    const noiseLines = [
      '⠋⠙⠹⠸⠼⠴', // braille spinner/logo
      'Help improve Grok by sharing usage data', // telemetry opt-in prose
      '[Opt out] [Opt in]',
      'Opt-in to allow SpaceXAI to help train models',
      'Read Terms and Privacy Policy for details',
      '◆ Thinking…', // status/timer chrome
      'Thinking… 12.3s',
      'Thought for 4.2s',
      'Responding… 1.1s',
      'Worked for 30.5s',
      'Ctrl+x: shortcuts', // key hints and status bar
      'Enter: send',
      'Shift+Tab: mode',
      '[stable]',
      '/quit Quit the application', // slash-command palette entry
    ];
    const survivor = 'Fixed the failing test suite.';
    const raw = [survivor, ...noiseLines].join('\n');

    const cleaned = cleanGrokTranscript(raw);

    expect(cleaned).toContain(survivor);
    for (const noise of noiseLines) {
      expect(cleaned).not.toContain(noise);
    }
  });
});

// ---------------------------------------------------------------------------
// Capability discovery
// ---------------------------------------------------------------------------

describe('discoverGrokCapabilities', () => {
  it("reads models, display names, and effort levels from grok's models cache", async () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: {
        'grok-4.6': {
          info: {
            id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000, hidden: false,
            reasoning_efforts: [{ id: 'xhigh' }, { id: 'high' }, { id: 'medium' }, { id: 'low' }],
          },
        },
        'grok-secret': { info: { id: 'grok-secret', name: 'Hidden', hidden: true } },
      },
    }));

    const capabilities = await discoverGrokCapabilities('/usr/bin/grok');
    expect(capabilities.supportsModelOverride).toBe(true);
    expect(capabilities.models).toEqual(['grok-4.6']);
    expect(capabilities.modelDisplayNames).toEqual({ 'grok-4.6': 'Grok 4.6' });
    expect(capabilities.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('memoizes the result: a second call does not re-read models_cache.json', async () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));

    const first = await discoverGrokCapabilities('/usr/bin/grok');
    expect(first.models).toEqual(['grok-4.6']);

    // Change the on-disk cache after the memoized call. If the memo were not
    // honored, the second call would pick this up and report grok-5 instead.
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-5': { info: { id: 'grok-5', name: 'Grok 5', context_window: 1000000 } } },
    }));

    const second = await discoverGrokCapabilities('/usr/bin/grok');
    expect(second.models).toEqual(['grok-4.6']);
  });

  it('forceRefresh bypasses the memo and re-reads the current models_cache.json', async () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));

    await discoverGrokCapabilities('/usr/bin/grok');

    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-5': { info: { id: 'grok-5', name: 'Grok 5', context_window: 1000000 } } },
    }));

    const refreshed = await discoverGrokCapabilities('/usr/bin/grok', true);
    expect(refreshed.models).toEqual(['grok-5']);
  });
});

// ---------------------------------------------------------------------------
// Trust manager
// ---------------------------------------------------------------------------

describe('trust manager', () => {
  function worktreePathUnder(projectRoot: string): string {
    return path.join(projectRoot, '.kangentic', 'worktrees', 'task-slug');
  }

  it('pre-approves a Kangentic worktree with no covering decision', async () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const worktree = worktreePathUnder(projectRoot);

    await ensureWorktreeTrust(worktree);
    const store = fs.readFileSync(path.join(home, 'trusted_folders.toml'), 'utf-8');
    expect(store).toContain(`[folders.'${path.resolve(worktree)}']`);
    expect(store).toContain('trusted = true');
    expect(store).toMatch(/decided_at = \d+/);
  });

  it('is idempotent: calling it twice for the same worktree appends exactly one table', async () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const worktree = worktreePathUnder(projectRoot);

    await ensureWorktreeTrust(worktree);
    await ensureWorktreeTrust(worktree);

    const store = fs.readFileSync(path.join(home, 'trusted_folders.toml'), 'utf-8');
    const occurrences = store.split(`[folders.'${path.resolve(worktree)}']`).length - 1;
    expect(occurrences).toBe(1);
  });

  it('does nothing when a trusted ancestor already cascades over the worktree', async () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const storePath = path.join(home, 'trusted_folders.toml');
    fs.writeFileSync(storePath, `[folders.'${path.resolve(projectRoot)}']\ntrusted = true\ndecided_at = 1786162868\n`);

    await ensureWorktreeTrust(worktreePathUnder(projectRoot));
    const store = fs.readFileSync(storePath, 'utf-8');
    expect(store).not.toContain('worktrees');
  });

  it('respects an explicit ancestor deny', async () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const storePath = path.join(home, 'trusted_folders.toml');
    fs.writeFileSync(storePath, `[folders.'${path.resolve(projectRoot)}']\ntrusted = false\ndecided_at = 1786162868\n`);

    await ensureWorktreeTrust(worktreePathUnder(projectRoot));
    const store = fs.readFileSync(storePath, 'utf-8');
    expect(store).not.toContain('worktrees');
    expect(store).toContain('trusted = false');
  });

  it('never auto-trusts a plain project root', async () => {
    const home = useTempGrokHome();
    await ensureWorktreeTrust(path.join(home, 'fake-project'));
    expect(fs.existsSync(path.join(home, 'trusted_folders.toml'))).toBe(false);
  });

  // Grok loads a project's MCP servers only in a folder the user trusted in Grok,
  // and Kangentic never decides that for them. A project root left undecided
  // runs a workflow's agent with no Kangentic tools, so it could not save a plan.
  it('reads a folder as trusted only when the nearest decision covering it trusts it', () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const storePath = path.join(home, 'trusted_folders.toml');

    expect(isFolderTrusted(projectRoot)).toBe(false);

    fs.writeFileSync(storePath, `[folders.'${path.resolve(home)}']\ntrusted = true\ndecided_at = 1786162868\n`);
    expect(isFolderTrusted(projectRoot)).toBe(true);

    fs.appendFileSync(storePath, `[folders.'${path.resolve(projectRoot)}']\ntrusted = false\ndecided_at = 1786162869\n`);
    expect(isFolderTrusted(projectRoot)).toBe(false);
  });

  it('names an untrusted folder as the reason Kangentic\'s tools would not load, and nothing for a trusted one', () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const adapter = new GrokAdapter();

    const reason = adapter.kangenticMcpBlockedReason(projectRoot);
    expect(reason).toContain('Grok Build');
    expect(reason).toContain(path.resolve(projectRoot));

    fs.writeFileSync(path.join(home, 'trusted_folders.toml'), `[folders.'${path.resolve(projectRoot)}']\ntrusted = true\ndecided_at = 1786162868\n`);
    expect(adapter.kangenticMcpBlockedReason(projectRoot)).toBeNull();
  });

  /**
   * A real folder and a link to it, both under the temp Grok home so the
   * afterEach cleanup removes them. `realFolder` is the path the OS reports for
   * the folder, with links, Windows short names and macOS's /var -> /private/var
   * resolved. That is the spelling Grok records, because Grok runs in the folder
   * the OS reports.
   */
  function makeLinkedFolder(home: string): { realFolder: string; linkFolder: string } {
    const target = path.join(home, 'real-project');
    const linkFolder = path.join(home, 'linked-project');
    fs.mkdirSync(target);
    fs.symlinkSync(target, linkFolder, process.platform === 'win32' ? 'junction' : 'dir');
    const realFolder = fs.realpathSync.native(target);
    // Preconditions: the link resolves to the folder, and the two spellings are
    // different keys. Otherwise the cases below would pass with a link that is
    // not one.
    expect(fs.realpathSync.native(linkFolder)).toBe(realFolder);
    expect(normalizeForCompare(realFolder)).not.toBe(normalizeForCompare(linkFolder));
    return { realFolder, linkFolder };
  }

  // Grok records the folder it runs in, which the OS reports with links
  // resolved. A project Kangentic opened through a link (a project opened as
  // /tmp/app that Grok trusted as /private/tmp/app) is the same folder, so a
  // decision on the real path covers it. Before the real path was read first,
  // this read as untrusted and the workflow agent was refused for a folder the
  // user had trusted.
  it('reads a project opened through a link as trusted when Grok trusted its real path', () => {
    const home = useTempGrokHome();
    const { realFolder, linkFolder } = makeLinkedFolder(home);
    fs.writeFileSync(path.join(home, 'trusted_folders.toml'), `[folders.'${realFolder}']\ntrusted = true\ndecided_at = 1786162868\n`);

    expect(isFolderTrusted(linkFolder)).toBe(true);
    expect(new GrokAdapter().kangenticMcpBlockedReason(linkFolder)).toBeNull();
  });

  it('lets a decision on the real path win over the opposite decision on the link', () => {
    const home = useTempGrokHome();
    const { realFolder, linkFolder } = makeLinkedFolder(home);
    fs.writeFileSync(
      path.join(home, 'trusted_folders.toml'),
      `[folders.'${path.resolve(linkFolder)}']\ntrusted = true\ndecided_at = 1786162868\n\n[folders.'${realFolder}']\ntrusted = false\ndecided_at = 1786162869\n`,
    );

    expect(isFolderTrusted(linkFolder)).toBe(false);
    // The reason still names the folder as the project was opened, which is the
    // path the user recognizes and has to trust.
    const reason = new GrokAdapter().kangenticMcpBlockedReason(linkFolder);
    expect(reason).toContain('Grok Build');
    expect(reason).toContain(path.resolve(linkFolder));
  });

  it('falls back to the path as given when nothing is decided on the real path', () => {
    const home = useTempGrokHome();
    const { linkFolder } = makeLinkedFolder(home);
    fs.writeFileSync(path.join(home, 'trusted_folders.toml'), `[folders.'${path.resolve(linkFolder)}']\ntrusted = true\ndecided_at = 1786162868\n`);

    expect(isFolderTrusted(linkFolder)).toBe(true);
  });

  it('trusts the answer home once, so its search server starts, and never again', async () => {
    // Untrusted, Grok silently never starts a project MCP server, so an answer
    // run could not reach the search tool. `--trust` also works, and records
    // the folder permanently: one entry per question.
    const home = useTempGrokHome();
    const answerHome = path.join(home, 'kangentic-ask-home');
    await ensureAnswerHomeTrust(answerHome);
    await ensureAnswerHomeTrust(answerHome);
    const store = fs.readFileSync(path.join(home, 'trusted_folders.toml'), 'utf-8');
    expect(store.split(`[folders.'${path.resolve(answerHome)}']`).length - 1).toBe(1);
    expect(store).toContain('trusted = true');
  });

  it('leaves an answer home the user explicitly distrusted alone', async () => {
    const home = useTempGrokHome();
    const answerHome = path.join(home, 'kangentic-ask-home');
    const storePath = path.join(home, 'trusted_folders.toml');
    fs.writeFileSync(storePath, `[folders.'${path.resolve(answerHome)}']\ntrusted = false\ndecided_at = 1786162868\n`);
    await ensureAnswerHomeTrust(answerHome);
    expect(fs.readFileSync(storePath, 'utf-8')).not.toContain('trusted = true');
  });

  it('writes nothing for a worktree path containing a single quote (cannot be a TOML literal key)', async () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const worktree = path.join(projectRoot, '.kangentic', 'worktrees', "task's-slug");

    await ensureWorktreeTrust(worktree);
    expect(fs.existsSync(path.join(home, 'trusted_folders.toml'))).toBe(false);
  });

  it('removeWorktreeTrust no-ops when the trust store file does not exist', async () => {
    const home = useTempGrokHome();
    const storePath = path.join(home, 'trusted_folders.toml');
    expect(fs.existsSync(storePath)).toBe(false);

    await expect(removeWorktreeTrust(worktreePathUnder(path.join(home, 'fake-project')))).resolves.toBeUndefined();
    expect(fs.existsSync(storePath)).toBe(false);
  });

  it('logs and does not throw when the trust store write fails', async () => {
    const home = useTempGrokHome();
    const worktree = worktreePathUnder(path.join(home, 'fake-project'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const appendFileSyncSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
      throw new Error('EACCES: simulated permission failure');
    });

    await expect(ensureWorktreeTrust(worktree)).resolves.toBeUndefined();
    expect(consoleErrorSpy).toHaveBeenCalled();

    appendFileSyncSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('removes only tables Kangentic could have written, atomically', async () => {
    const home = useTempGrokHome();
    const projectRoot = path.join(home, 'fake-project');
    const worktree = worktreePathUnder(projectRoot);
    const storePath = path.join(home, 'trusted_folders.toml');
    const userTable = `[folders.'${path.resolve(projectRoot)}']\ntrusted = true\ndecided_at = 1786162868\ncustom_key = "user data"\n`;
    fs.writeFileSync(storePath, userTable);

    await ensureWorktreeTrust(worktree);
    await removeWorktreeTrust(worktree);
    const store = fs.readFileSync(storePath, 'utf-8');
    expect(store).not.toContain('worktrees');
    expect(store).toContain('custom_key = "user data"');

    // A table with foreign keys at the WORKTREE path itself survives too.
    fs.writeFileSync(storePath, `[folders.'${path.resolve(worktree)}']\ntrusted = true\nother = 1\n`);
    await removeWorktreeTrust(worktree);
    expect(fs.readFileSync(storePath, 'utf-8')).toContain('other = 1');
  });
});

describe('GrokAdapter.onWorktreeRemoved', () => {
  // Everything above exercises removeWorktreeTrust directly. This proves the
  // REAL adapter method is wired to it - nothing else in the suite calls
  // onWorktreeRemoved through the adapter itself (the codex-adapter.test.ts
  // 'onWorktreeRemoved' block is the precedent for this shape).
  it('delegates to trust-manager removal for a real worktree entry', async () => {
    const home = useTempGrokHome();
    const adapter = new GrokAdapter();
    const projectRoot = path.join(home, 'delegation-project');
    const worktree = path.join(projectRoot, '.kangentic', 'worktrees', 'task-slug');
    const storePath = path.join(home, 'trusted_folders.toml');

    await adapter.ensureTrust(worktree);
    expect(fs.readFileSync(storePath, 'utf-8')).toContain(`[folders.'${path.resolve(worktree)}']`);

    await adapter.onWorktreeRemoved(worktree);

    expect(fs.readFileSync(storePath, 'utf-8')).not.toContain(`[folders.'${path.resolve(worktree)}']`);
  });
});

// ---------------------------------------------------------------------------
// Project relocation
// ---------------------------------------------------------------------------

describe('migrateGrokProjectData', () => {
  it('renames the encoded session directory and rewrites trust paths', async () => {
    const home = useTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const sessionsRoot = path.join(home, 'sessions');
    const oldSessionDir = path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(oldProject)), SESSION_ID);
    fs.mkdirSync(oldSessionDir, { recursive: true });
    fs.writeFileSync(path.join(oldSessionDir, 'updates.jsonl'), '');
    fs.writeFileSync(
      path.join(home, 'trusted_folders.toml'),
      `[folders.'${path.resolve(oldProject)}']\ntrusted = true\ndecided_at = 1786162868\n`,
    );

    await migrateGrokProjectData(oldProject, newProject);

    expect(fs.existsSync(path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(newProject)), SESSION_ID))).toBe(true);
    expect(fs.existsSync(oldSessionDir)).toBe(false);
    const store = fs.readFileSync(path.join(home, 'trusted_folders.toml'), 'utf-8');
    expect(store).toContain(`[folders.'${path.resolve(newProject)}']`);
    expect(store).not.toContain(`[folders.'${path.resolve(oldProject)}']`);
  });

  it('falls back to a scan-and-decode match when the on-disk key carries a stray trailing separator', async () => {
    // cwdToSessionsDirName is bare encodeURIComponent (no normalization), but
    // normalizeForCompare resolves and strips a trailing separator. A key
    // encoded with a trailing separator is therefore a genuine STRING
    // mismatch against the exact-encoded key (unlike a same-machine drive-
    // letter casing difference, which Windows' case-insensitive filesystem
    // already tolerates at the exact-match existsSync check, making that
    // scenario unable to exercise this fallback at all) - real fs calls only,
    // no mocking needed, and platform-neutral since normalizeForCompare's
    // trailing-separator strip is not win32-gated.
    const home = useTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const sessionsRoot = path.join(home, 'sessions');

    const resolvedOld = path.resolve(oldProject);
    const keyWithTrailingSep = resolvedOld + path.sep;
    const mismatchedSessionDir = path.join(sessionsRoot, cwdToSessionsDirName(keyWithTrailingSep), SESSION_ID);
    fs.mkdirSync(mismatchedSessionDir, { recursive: true });
    fs.writeFileSync(path.join(mismatchedSessionDir, 'updates.jsonl'), '');

    await migrateGrokProjectData(oldProject, newProject);

    const newSessionDir = path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(newProject)), SESSION_ID);
    expect(fs.existsSync(newSessionDir)).toBe(true);
    expect(fs.existsSync(mismatchedSessionDir)).toBe(false);
  });

  it('skips a sessions-root sibling whose name is malformed percent-encoding, without logging a rename failure', async () => {
    // findSessionsDirForCwd's scan-and-decode fallback calls
    // decodeURIComponent(cwdKey) on every sibling in the sessions root; a
    // THIRD-PARTY (grok-written) directory name that is not valid
    // percent-encoding (e.g. a lone "%" not followed by two hex digits) must
    // be skipped, not propagate an uncaught URIError out of the scan.
    //
    // Deliberately no decodable match exists in this sessions root (only the
    // malformed sibling), so this assertion cannot pass by accident of
    // readdirSync ordering: on correct behavior the scan exhausts safely,
    // falls back to the (non-existent) exact-encoded path, and
    // renameOrMergeDirectory silently no-ops (relocation-utils.ts returns
    // early when the source does not exist) - no warning is logged. On
    // broken behavior (the guarding try/catch removed) decodeURIComponent
    // throws INSIDE the scan; that throw propagates, uncaught, out of
    // findSessionsDirForCwd and into migrateGrokProjectData's per-pair
    // try/catch, which DOES log "[GROK_RELOCATE] Failed to migrate
    // sessions" - so the assertion below is genuinely red against the
    // unguarded scan, not vacuously true.
    const home = useTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const sessionsRoot = path.join(home, 'sessions');

    fs.mkdirSync(path.join(sessionsRoot, '%zz-not-percent-encoded'), { recursive: true });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(migrateGrokProjectData(oldProject, newProject)).resolves.toBeUndefined();

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('[GROK_RELOCATE] Failed to migrate sessions'),
      expect.anything(),
    );

    warnSpy.mockRestore();
  });

  it('rewrites a double-quoted trust header for the old path, leaving an unrelated header untouched', async () => {
    // grok itself always writes single-quoted literals, but a double-quoted
    // key is legal TOML and must not be silently left pointing at the old
    // path. POSIX-style paths (no backslashes) keep the naive quote
    // extraction exact - a Windows path would need backslash escaping to be
    // a valid double-quoted TOML basic string.
    const home = useTempGrokHome();
    const oldProjectPath = '/old/project/path';
    const newProjectPath = path.join(home, 'new-project');
    const unrelatedPath = '/some/other/project';
    const storePath = path.join(home, 'trusted_folders.toml');
    fs.writeFileSync(
      storePath,
      `[folders."${oldProjectPath}"]\ntrusted = true\ndecided_at = 1786162868\n\n`
      + `[folders."${unrelatedPath}"]\ntrusted = true\ndecided_at = 1786162868\n`,
    );

    await migrateGrokProjectData(oldProjectPath, newProjectPath);

    const store = fs.readFileSync(storePath, 'utf-8');
    expect(store).toContain(`[folders.'${path.resolve(newProjectPath)}']`);
    expect(store).not.toContain(`[folders."${oldProjectPath}"]`);
    expect(store).toContain(`[folders."${unrelatedPath}"]`);
  });

  it('logs a per-pair rename failure without aborting migration of the remaining pairs', async () => {
    const home = useTempGrokHome();
    const oldProject = path.join(home, 'blocked-old-project');
    const newProject = path.join(home, 'blocked-new-project');
    const sessionsRoot = path.join(home, 'sessions');

    // Project-root pair: seed the OLD session dir, then preempt the NEW
    // location with a plain FILE so the merge-rename inside
    // renameOrMergeDirectory throws instead of succeeding.
    const oldRootSessionDir = path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(oldProject)));
    fs.mkdirSync(oldRootSessionDir, { recursive: true });
    fs.writeFileSync(path.join(oldRootSessionDir, 'updates.jsonl'), '');
    const newRootSessionDir = path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(newProject)));
    fs.writeFileSync(newRootSessionDir, 'not a directory');

    // Worktree pair: a normal rename that MUST still succeed even though
    // the project-root pair above fails first.
    fs.mkdirSync(path.join(newProject, '.kangentic', 'worktrees', 'task-a'), { recursive: true });
    const oldWorktreeSessionDir = path.join(
      sessionsRoot,
      cwdToSessionsDirName(path.join(path.resolve(oldProject), '.kangentic', 'worktrees', 'task-a')),
    );
    fs.mkdirSync(oldWorktreeSessionDir, { recursive: true });
    fs.writeFileSync(path.join(oldWorktreeSessionDir, 'updates.jsonl'), '');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(migrateGrokProjectData(oldProject, newProject)).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[GROK_RELOCATE] Failed to migrate sessions'),
      expect.anything(),
    );

    const newWorktreeSessionDir = path.join(
      sessionsRoot,
      cwdToSessionsDirName(path.join(path.resolve(newProject), '.kangentic', 'worktrees', 'task-a')),
    );
    expect(fs.existsSync(newWorktreeSessionDir)).toBe(true);
    expect(fs.existsSync(oldWorktreeSessionDir)).toBe(false);

    warnSpy.mockRestore();
  });

  it('rewriteTrustedFolderPaths no-ops when the trust store file does not exist', async () => {
    const home = useTempGrokHome();
    const oldProject = path.join(home, 'no-store-old');
    const newProject = path.join(home, 'no-store-new');

    await expect(migrateGrokProjectData(oldProject, newProject)).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(home, 'trusted_folders.toml'))).toBe(false);
  });

  it('skips rewriting a trust header when the new path contains a single quote', async () => {
    const home = useTempGrokHome();
    const oldProjectPath = path.join(home, 'quote-old-project');
    const newProjectPath = path.join(home, "task's-new-project");
    const storePath = path.join(home, 'trusted_folders.toml');
    fs.writeFileSync(
      storePath,
      `[folders.'${path.resolve(oldProjectPath)}']\ntrusted = true\ndecided_at = 1786162868\n`,
    );

    await migrateGrokProjectData(oldProjectPath, newProjectPath);

    const store = fs.readFileSync(storePath, 'utf-8');
    expect(store).toContain(`[folders.'${path.resolve(oldProjectPath)}']`);
    expect(store).not.toContain(path.resolve(newProjectPath));
  });
});

describe('GrokAdapter.onProjectRelocated', () => {
  // Everything above exercises migrateGrokProjectData directly. This proves
  // the REAL adapter method is wired to it.
  it('delegates to migrateGrokProjectData for the real session directory', async () => {
    const home = useTempGrokHome();
    const adapter = new GrokAdapter();
    const oldProject = path.join(home, 'delegation-old');
    const newProject = path.join(home, 'delegation-new');
    const sessionsRoot = path.join(home, 'sessions');
    const oldSessionDir = path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(oldProject)), SESSION_ID);
    fs.mkdirSync(oldSessionDir, { recursive: true });
    fs.writeFileSync(path.join(oldSessionDir, 'updates.jsonl'), '');

    await adapter.onProjectRelocated(oldProject, newProject);

    expect(fs.existsSync(path.join(sessionsRoot, cwdToSessionsDirName(path.resolve(newProject)), SESSION_ID))).toBe(true);
    expect(fs.existsSync(oldSessionDir)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// locate: caller-owned id, deterministic path
// ---------------------------------------------------------------------------

describe('session history locate', () => {
  it('finds the updates file at the deterministic encoded path', async () => {
    const home = useTempGrokHome();
    const cwd = '/home/dev/project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    fs.writeFileSync(updatesPath, '');

    const located = await GrokSessionHistoryParser.locate({ agentSessionId: SESSION_ID, cwd });
    expect(located).toBe(updatesPath);
    expect(located).toContain(home);
  });

  it('gives up (null) when nothing appears within the budget', async () => {
    useTempGrokHome();
    const located = await (await import('../../src/main/agent/adapters/grok/session-paths')).locateGrokUpdatesFile({
      agentSessionId: SESSION_ID,
      cwd: '/nowhere',
      maxAttempts: 1,
    });
    expect(located).toBeNull();
  });

  it('recovers via a cross-cwd scan when the file lives under a differently-encoded cwd key', async () => {
    // The caller-owned session UUID is globally unique, so once the CLI has
    // written ANYTHING, a one-level scan of the sessions root finds it even
    // when the cwd key was encoded differently than expected (e.g. a
    // drive-letter casing difference). This is the attach-time locator's
    // fallback, deliberately absent from GrokAdapter.locateSessionHistoryFile
    // (see the "GrokAdapter.locateSessionHistoryFile" block below).
    const home = useTempGrokHome();
    const foreignCwdKey = encodeURIComponent('/some/other/machine-path');
    const sessionDir = path.join(home, 'sessions', foreignCwdKey, SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    const updatesPath = path.join(sessionDir, 'updates.jsonl');
    fs.writeFileSync(updatesPath, '');

    const located = await locateGrokUpdatesFile({
      agentSessionId: SESSION_ID,
      cwd: '/home/dev/project-not-matching',
      maxAttempts: 1,
    });
    expect(located).toBe(updatesPath);
  });
});

describe('GrokAdapter.locateSessionHistoryFile (strict cwd-scoped probe)', () => {
  // This MUST NOT reuse GrokSessionHistoryParser.locate's cross-cwd scan
  // (see the preceding "recovers via a cross-cwd scan" test): callers like
  // resume-cwd-migration's reachability gate depend on this probe answering
  // ONLY for the exact (cwd, sessionId) pair, never a scan hit under a
  // different cwd's encoded directory.
  // It names chat_history.jsonl, the file parseTranscriptWindow walks: the
  // index, the archive and the message trail size and offset what this returns.
  it('returns chat_history.jsonl when it exists at the cwd-scoped encoded path', async () => {
    const home = useTempGrokHome();
    const adapter = new GrokAdapter();
    const cwd = '/home/dev/probe-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    const chatHistoryPath = path.join(path.dirname(updatesPath), 'chat_history.jsonl');
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    fs.writeFileSync(updatesPath, '');
    fs.writeFileSync(chatHistoryPath, '');

    const located = await adapter.locateSessionHistoryFile(SESSION_ID, cwd);
    expect(located).toBe(chatHistoryPath);
    expect(located).toContain(home);
  });

  it('returns null when the session id exists ONLY under a different cwd\'s encoded directory', async () => {
    // Red-green: the pre-fix implementation reused the cross-cwd scan and
    // would have found this session under the foreign cwd, falsely
    // reporting it reachable from the cwd under test - the exact bug that
    // broke resume-cwd-migration's "already reachable from the NEW cwd?"
    // gate.
    const home = useTempGrokHome();
    const adapter = new GrokAdapter();
    const foreignCwd = '/home/dev/other-project';
    const foreignUpdatesPath = grokUpdatesJsonlPath(foreignCwd, SESSION_ID);
    fs.mkdirSync(path.dirname(foreignUpdatesPath), { recursive: true });
    fs.writeFileSync(foreignUpdatesPath, '');
    fs.writeFileSync(path.join(path.dirname(foreignUpdatesPath), 'chat_history.jsonl'), '');

    const located = await adapter.locateSessionHistoryFile(SESSION_ID, '/home/dev/probe-project');
    expect(located).toBeNull();
  });

  it('returns null for a session folder that holds updates.jsonl but no chat_history.jsonl yet', async () => {
    // Before a session's first turn only updates.jsonl exists. The window
    // walkers read chat_history.jsonl, so there is nothing to locate yet.
    useTempGrokHome();
    const adapter = new GrokAdapter();
    const cwd = '/home/dev/probe-project';
    const updatesPath = grokUpdatesJsonlPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    fs.writeFileSync(updatesPath, '');

    expect(await adapter.locateSessionHistoryFile(SESSION_ID, cwd)).toBeNull();
  });

  it('returns the 2.x agent-host JSONL when that file exists', async () => {
    const home = useTempGrokHome();
    const adapter = new GrokAdapter();
    const cwd = '/home/dev/probe-project';
    const agentHost = grokAgentHostTranscriptPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(agentHost), { recursive: true });
    fs.writeFileSync(agentHost, '');

    const located = await adapter.locateSessionHistoryFile(SESSION_ID, cwd);
    expect(located).toBe(agentHost);
    expect(located).toContain(home);
  });

  it('prefers the 2.x agent-host JSONL when 1.x chat_history.jsonl is also present', async () => {
    useTempGrokHome();
    const adapter = new GrokAdapter();
    const cwd = '/home/dev/probe-project';
    const agentHost = grokAgentHostTranscriptPath(cwd, SESSION_ID);
    const chatHistory = grokChatHistoryPath(cwd, SESSION_ID);
    fs.mkdirSync(path.dirname(agentHost), { recursive: true });
    fs.mkdirSync(path.dirname(chatHistory), { recursive: true });
    fs.writeFileSync(agentHost, '');
    fs.writeFileSync(chatHistory, '');

    expect(await adapter.locateSessionHistoryFile(SESSION_ID, cwd)).toBe(agentHost);
  });
});

describe('GrokAdapter.usageFromOutput', () => {
  const adapter = new GrokAdapter();

  it('reads occupancy and the live model from a TUI status bar, and emits no events', () => {
    useTempGrokHome();
    expect(adapter.runtime.streamOutput?.suppressesPtyFallback).toBe(false);
    const usage = adapter.usageFromOutput!('thinking...\nGrok 4.6 \u00b7 9.2% \u00b7 1 file edited\n');
    expect(usage?.contextWindow?.usedPercentage).toBe(9.2);
    expect(usage?.model).toEqual({
      id: 'Grok 4.6',
      displayName: 'Grok 4.6',
      reportedByAgent: true,
    });
  });

  it('resolves a TUI display name to the models-cache id when the cache names it', () => {
    const home = useTempGrokHome();
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
      models: { 'grok-4.6': { info: { id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000 } } },
    }));

    const usage = adapter.usageFromOutput!('Grok 4.6 \u00b7 7.8%\n');
    expect(usage?.model).toEqual({
      id: 'grok-4.6',
      displayName: 'Grok 4.6',
      reportedByAgent: true,
    });
  });

  it('returns null when the chunk names no occupancy', () => {
    expect(adapter.usageFromOutput!('ready\n')).toBeNull();
  });

  it('reads occupancy as a compact token fraction and the model from the unified footer', () => {
    const usage = adapter.usageFromOutput!(
      'task-352aa497 worktree ~/M/.k/worktrees/6                    17k / 256k | [Dashboard]\n'
      + 'Grok 4.6 (high) \u00b7 always-approve                            [unified]\n',
    );
    expect(usage?.contextWindow?.usedTokens).toBe(17_000);
    expect(usage?.contextWindow?.contextWindowSize).toBe(256_000);
    expect(usage?.contextWindow?.usedPercentage).toBeCloseTo((17_000 / 256_000) * 100, 5);
    expect(usage?.model).toEqual({
      id: 'Grok 4.6',
      displayName: 'Grok 4.6',
      reportedByAgent: true,
    });
  });

  it('reads a compact fraction with no spaces, and uppercase units', () => {
    const usage = adapter.usageFromOutput!('header 17K/256K\n');
    expect(usage?.contextWindow?.usedTokens).toBe(17_000);
    expect(usage?.contextWindow?.contextWindowSize).toBe(256_000);
    expect(usage?.model).toBeUndefined();
  });

  it('reads occupancy through ANSI color around the fraction', () => {
    const usage = adapter.usageFromOutput!('\x1b[38;5;245m17k / 256k\x1b[0m\n');
    expect(usage?.contextWindow?.usedTokens).toBe(17_000);
    expect(usage?.contextWindow?.contextWindowSize).toBe(256_000);
  });

  it('ignores a compact fraction whose window is conversation-sized', () => {
    expect(adapter.usageFromOutput!('copied 3k / 5k of the file\n')).toBeNull();
  });

  it('reads the live model from the footer when occupancy is absent', () => {
    const usage = adapter.usageFromOutput!('Grok 4.6 (high) \u00b7 always-approve\n');
    expect(usage?.contextWindow).toBeUndefined();
    expect(usage?.model).toEqual({
      id: 'Grok 4.6',
      displayName: 'Grok 4.6',
      reportedByAgent: true,
    });
  });

  it('keeps occupancy across a chunk boundary and skips an identical redraw', () => {
    const parser = adapter.runtime.streamOutput!.createParser();
    const first = parser.parseTelemetry('prompt\n17k / 25');
    expect(first).toBeNull();
    const second = parser.parseTelemetry('6k | [Dashboard]\n');
    expect(second?.usage?.contextWindow?.usedTokens).toBe(17_000);
    expect(second?.usage?.contextWindow?.contextWindowSize).toBe(256_000);
    expect(parser.parseTelemetry('17k / 256k | [Dashboard]\n')).toBeNull();
    const third = parser.parseTelemetry('18k / 256k | [Dashboard]\n');
    expect(third?.usage?.contextWindow?.usedTokens).toBe(18_000);
  });
});

describe('grokInitSessionId', () => {
  it('reads the session id off the streaming-messages-json init line, and nothing else', () => {
    expect(grokInitSessionId(JSON.stringify({ type: 'system', subtype: 'init', session_id: SESSION_ID, model: 'grok-4.7' }))).toBe(SESSION_ID);
    expect(grokInitSessionId(JSON.stringify({ type: 'result', subtype: 'init', session_id: SESSION_ID }))).toBeNull();
    expect(grokInitSessionId(JSON.stringify({ type: 'assistant', message: { content: 'init' } }))).toBeNull();
    expect(grokInitSessionId('not json "init"')).toBeNull();
  });
});
