/**
 * Unit tests for the Antigravity adapter's file-writing subsystems: the
 * hooks.json event wiring (with its space-free relative-token constraint),
 * the workspace MCP plugin, the trustedWorkspaces trust store, and project
 * relocation. All filesystem writes are sandboxed under os.tmpdir() and the
 * home directory is mocked per test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { HookNodeState } from '../../src/main/agent/shared/hook-node';

// Mock os.homedir() to redirect ~/.gemini/antigravity-cli/* to a temp dir.
let tmpHome: string;
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    default: { ...actual, homedir: () => tmpHome },
    homedir: () => tmpHome,
  };
});

// Point the bridge resolver at a real scratch file so the workspace copy
// (deployWorkspaceBridgeCopy's copyFileSync) has something to copy.
let fakeBridgeSource: string;
vi.mock('../../src/main/agent/shared/bridge-utils', () => ({
  resolveBridgeScript: vi.fn(() => fakeBridgeSource),
}));

// What the boot's node lookup found. A test run never looks, which reads as `unknown`.
let nodeState: HookNodeState = 'yes';
let lookupAwaits = 0;
vi.mock('../../src/main/agent/shared/hook-node', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/agent/shared/hook-node')>(),
  hookNodeStateNow: () => nodeState,
  awaitHookNode: async () => {
    lookupAwaits += 1;
    return nodeState;
  },
}));

import {
  AntigravityAdapter,
  AntigravityCommandBuilder,
  ensureAntigravityWorkspaceTrust,
  removeAntigravityWorkspaceTrust,
} from '../../src/main/agent/adapters/antigravity';
import {
  buildHooks,
  filterOurHooks,
  removeHooks,
  deployWorkspaceBridgeCopy,
  spaceFreeAgentsToken,
  KANGENTIC_HOOK_NAME,
  AGY_BRIDGE_COPY_NAME,
  AGY_QUESTION_TOOL,
  type AntigravityHooksFile,
} from '../../src/main/agent/adapters/antigravity/hook-manager';
import { migrateAntigravityProjectData } from '../../src/main/agent/adapters/antigravity/project-relocation';
import { transformHookEvent, hookReplyFrom } from '../../src/main/agent/event-bridge';
import { normalizeForCompare } from '../../src/main/agent/adapters/antigravity/trust-manager';
import { toForwardSlash } from '../../src/main/shared/paths';
import type { SessionIdHookLoadEvidence, SessionIdHookLoadEvidenceOptions, StoredCliTarget } from '../../src/shared/types';

let tmpRoot: string;
let workspace: string;

function settingsPath(): string {
  return path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json');
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(settingsPath(), 'utf-8'));
}

function writeSettings(contents: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(contents));
}

function hooksPath(): string {
  return path.join(workspace, '.agents', 'hooks.json');
}

function readHooks(): AntigravityHooksFile {
  return JSON.parse(fs.readFileSync(hooksPath(), 'utf-8'));
}

beforeEach(() => {
  nodeState = 'yes';
  lookupAwaits = 0;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-adapter-'));
  tmpHome = path.join(tmpRoot, 'home');
  workspace = path.join(tmpRoot, 'ws');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fakeBridgeSource = path.join(tmpRoot, 'event-bridge.js');
  fs.writeFileSync(fakeBridgeSource, '// bridge stub');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Hook building
// ---------------------------------------------------------------------------

describe('buildHooks', () => {
  it('wires SessionStart, PreInvocation, PreToolUse, PostToolUse and Stop, but never PostInvocation', () => {
    const merged = buildHooks('../.kangentic/agy-event-bridge.cjs', '../.kangentic/sessions/s1/events.jsonl', {});
    const entry = merged[KANGENTIC_HOOK_NAME];
    expect(entry.SessionStart).toHaveLength(1);
    expect(entry.PreInvocation).toHaveLength(1);
    expect(entry.PostToolUse).toHaveLength(1);
    expect(entry.Stop).toHaveLength(1);
    expect(entry.PreToolUse).toHaveLength(1);
    expect(entry.PostInvocation).toBeUndefined();
  });

  it('starts every tool on PreToolUse, waits only on ask_question, and always answers allow (#452)', () => {
    // A reply with no `decision` is a DENY to agy (observed: `{}` put the model
    // in a tool-denied retry loop), so the every-tool entry must carry the allow
    // reply. The bridge runs (and the reply) are pinned against agy 1.3.4's
    // captured payloads in event-bridge-wait-kind.test.ts.
    const entry = buildHooks('../bridge.cjs', '../.kangentic/events.jsonl', {})[KANGENTIC_HOOK_NAME];
    expect(entry.PreToolUse!.map((group) => group.matcher)).toEqual(['*']);
    const command = entry.PreToolUse![0].hooks[0].command;
    expect(command).toContain(' tool_start ');
    expect(command).toContain('appendPermissionWaitForTool:');
    expect(command).toContain('replyJson:');
    const waitToken = command.split(' ').find((token) => token.startsWith('appendPermissionWaitForTool:'))!;
    const wait = JSON.parse(Buffer.from(waitToken.slice(waitToken.indexOf(':') + 1), 'base64').toString('utf8')) as { tool: string };
    expect(wait.tool).toBe(AGY_QUESTION_TOOL);
  });

  it('starts a run_command call with its command line as the detail, through the real bridge transform', () => {
    // agy 1.3.4's captured PreToolUse stdin for a run_command call.
    const payload = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'antigravity-hooks', 'agy-1.3.4-pre-tool-use-run-command.json'), 'utf-8');
    const entry = buildHooks('../bridge.cjs', '../.kangentic/events.jsonl', {})[KANGENTIC_HOOK_NAME];
    const directives = entry.PreToolUse![0].hooks[0].command.split(' ').slice(4);
    const lines = transformHookEvent({ eventType: 'tool_start', directives, input: payload, now: 1, logError: () => undefined })
      .map((line: string) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({ type: 'tool_start', tool: 'run_command', detail: 'echo kangentic-probe > agy-probe.txt' }),
    ]);
    expect(hookReplyFrom(directives)).toBe('{"decision":"allow"}');
  });

  // Measured on agy 1.5.13 from a board start with a long opening prompt (Sentry
  // DESKTOP-4J). Each payload carries the whole prompt as `lastUserInput`, so the
  // bridge's 2048-character cut lands inside it and the captured JSON no longer
  // parses. The id must still come out of the first hook, or a fresh session has
  // none until its shutdown summary is scanned at a suspend.
  describe('the real agy 1.5.13 payloads, through the commands buildHooks writes', () => {
    const fixture = (name: string): string =>
      fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'antigravity-hooks', name), 'utf-8');
    const entry = (): ReturnType<typeof buildHooks>[string] => buildHooks('../bridge.cjs', '../.kangentic/events.jsonl', {})[KANGENTIC_HOOK_NAME];

    /** One hook command run on its payload, as the bridge writes it: the events it appends. */
    function runCommand(command: string, payload: string): Array<Record<string, unknown>> {
      const [, , , eventType, ...directives] = command.split(' ');
      return transformHookEvent({ eventType, directives, input: payload, now: 1, logError: () => undefined })
        .map((line: string) => JSON.parse(line) as Record<string, unknown>);
    }

    /** The conversation id the adapter reads off an event the bridge wrote, or null. */
    function idFrom(event: Record<string, unknown>): string | null {
      const hookContext = event.hookContext;
      if (typeof hookContext !== 'string') return null;
      return new AntigravityAdapter().runtime.sessionId!.fromHook!(hookContext);
    }

    const ZERO_ID = '00000000-0000-0000-0000-000000000000';

    it('reads the id from the first hook, SessionStart, though the prompt cuts its payload short', () => {
      const payload = fixture('agy-1.5.13-session-start.json');
      expect(payload.length).toBeGreaterThan(2048);
      const [event] = runCommand(entry().SessionStart![0].command, payload);
      expect(event.type).toBe('session_start');
      expect(idFrom(event)).toBe(ZERO_ID);
    });

    // Every PreInvocation carries the whole prompt as `lastUserInput`, so a full
    // capture wrote about 2 KB of the user's prompt to events.jsonl per turn, cut
    // mid-JSON. The entry captures the id alone.
    it('reads the id from the first PreInvocation, which a resumed conversation still fires, and writes nothing else of the payload', () => {
      const [event] = runCommand(entry().PreInvocation![0].command, fixture('agy-1.5.13-pre-invocation.json'));
      expect(event.type).toBe('prompt');
      expect(idFrom(event)).toBe(ZERO_ID);
      expect(JSON.parse(event.hookContext as string)).toEqual({ conversationId: ZERO_ID });
    });

    it('names read_file\'s file, which 1.5.13 passes as Path', () => {
      const [event] = runCommand(entry().PreToolUse![0].hooks[0].command, fixture('agy-1.5.13-pre-tool-use-read-file.json'));
      expect(event).toMatchObject({ type: 'tool_start', tool: 'read_file', detail: 'C:\\Users\\dev\\repo\\README.md' });
    });

    // 1.5.13 sends no `rootConversationId`, which must not read as a subagent's payload.
    it('turns a fully idle Stop into the turn end, and closes the background hold', () => {
      expect(runCommand(entry().Stop![0].command, fixture('agy-1.5.13-stop.json'))).toEqual([
        { ts: 1, type: 'background_shell_end', detail: 'background-work' },
        { ts: 1, type: 'idle' },
      ]);
    });

    // Measured on 1.5.28 with a `ping` left running. The hold is written ahead of the turn end,
    // or the column's On agent turn end automations would run between the two lines.
    it('holds the task ahead of the turn end when Stop says a background command still runs', () => {
      expect(runCommand(entry().Stop![0].command, fixture('agy-1.5.28-stop-background-running.json'))).toEqual([
        { ts: 1, type: 'background_shell_start', detail: 'background-work', expiresAfterMs: 30 * 60_000 },
        { ts: 1, type: 'idle' },
      ]);
    });

    // A subagent fires the same hooks under its own conversation id (1.5.28). Its Stop would end the
    // task's turn while the main agent waits for it, and its SessionStart would name the wrong session.
    it('writes nothing for a subagent\'s SessionStart, PreInvocation or Stop', () => {
      const payload = fixture('agy-1.5.28-subagent-stop.json');
      for (const command of [entry().SessionStart![0].command, entry().PreInvocation![0].command, entry().Stop![0].command]) {
        expect(runCommand(command, payload), command).toEqual([]);
      }
    });

    it('names the MCP tool of a call_mcp_tool call, under the call\'s own id', () => {
      const payload = fixture('agy-1.5.28-pre-tool-use-mcp-tool.json');
      const [start] = runCommand(entry().PreToolUse![0].hooks[0].command, payload);
      expect(start).toMatchObject({ type: 'tool_start', tool: 'call_mcp_tool', detail: 'probe_echo', toolId: 'call_10220711069270586566' });
      const [end] = runCommand(entry().PostToolUse![0].hooks[0].command, payload);
      expect(end).toMatchObject({ type: 'tool_end', toolId: start.toolId });
    });

    // Measured on 1.5.19 (2026-11-28, a board start under PowerShell in a /preview, after Sentry
    // DESKTOP-4J reported a 1.5.19 run with no hook line): every event fired, and the SessionStart
    // payload kept 1.5.13's keys.
    it('reads the id from 1.5.19\'s SessionStart, whose payload kept 1.5.13\'s keys', () => {
      const payload = fixture('agy-1.5.19-session-start.json');
      expect(Object.keys(JSON.parse(payload))).toEqual(Object.keys(JSON.parse(fixture('agy-1.5.13-session-start.json'))));
      const [event] = runCommand(entry().SessionStart![0].command, payload);
      expect(event.type).toBe('session_start');
      expect(idFrom(event)).toBe(ZERO_ID);
    });
  });

  it('wires no PreToolUse for a WSL agy, whose hook transport carries no reply, but keeps SessionStart', () => {
    const eventCommand = (eventType: string, ...directives: string[]): string => ['sh', 'hook.sh', 'event', eventType, ...directives].join(' ');
    const entry = buildHooks('../bridge.cjs', '../.kangentic/events.jsonl', {}, eventCommand)[KANGENTIC_HOOK_NAME];
    expect(entry.PreToolUse).toBeUndefined();
    expect(entry.Stop).toHaveLength(1);
    expect(entry.SessionStart![0].command).toMatch(/^sh hook\.sh event session_start /);
  });

  it('emits unquoted, space-free command tokens (agy keeps quote chars literal)', () => {
    const merged = buildHooks('../.kangentic/agy-event-bridge.cjs', '../.kangentic/sessions/s1/events.jsonl', {});
    const entry = merged[KANGENTIC_HOOK_NAME];
    const commands = [
      entry.SessionStart![0].command,
      entry.PreInvocation![0].command,
      entry.PreToolUse![0].hooks[0].command,
      entry.PostToolUse![0].hooks[0].command,
      entry.Stop![0].command,
    ];
    for (const command of commands) {
      expect(command).not.toContain('"');
      expect(command.startsWith('node ../.kangentic/agy-event-bridge.cjs ../.kangentic/sessions/s1/events.jsonl ')).toBe(true);
      // Every token must be space-free except the separators themselves.
      for (const token of command.split(' ')) expect(token).not.toContain('"');
    }
  });

  it('maps events to prompt/tool_end/idle and captures the conversation id on PreInvocation', () => {
    const merged = buildHooks('../bridge.cjs', '../.kangentic/events.jsonl', {});
    const entry = merged[KANGENTIC_HOOK_NAME];
    expect(entry.PreInvocation![0].command).toContain(' prompt ');
    expect(entry.PreInvocation![0].command).toContain('captureHookContextFields:');
    expect(entry.PostToolUse![0].matcher).toBe('*');
    expect(entry.PostToolUse![0].hooks[0].command).toContain(' tool_end ');
    expect(entry.PostToolUse![0].hooks[0].command).toContain('extractToolPath:');
    expect(entry.Stop![0].command).toContain(' idle ');
  });

  it('preserves user hooks and strips a stale Kangentic entry', () => {
    const userHook = { PreInvocation: [{ type: 'command', command: './my-hook.sh' }] };
    const stale = { Stop: [{ type: 'command', command: 'node ../.kangentic/agy-event-bridge.cjs ../.kangentic/old/events.jsonl idle' }] };
    const merged = buildHooks('../bridge.cjs', '../.kangentic/events.jsonl', {
      'my-hook': userHook,
      'kangentic-events': stale,
    });
    expect(merged['my-hook']).toEqual(userHook);
    expect(merged[KANGENTIC_HOOK_NAME].Stop![0].command).toContain('../.kangentic/events.jsonl');
  });

  // Decodes the ACTUAL base64 directive payloads the production call in
  // hook-manager.ts writes (extractToolPath/extractDetailPath on PostToolUse,
  // captureHookContextFields on PreInvocation), rather than substring-matching the
  // opaque wire tokens like the tests above. A typo'd path segment or a
  // dropped field in that call is invisible to `.toContain('extractToolPath:')`
  // but must fail this decode.
  it('decodes the production extractToolPath / extractDetailPath / captureHookContextFields payloads written to hooks.json', () => {
    const merged = buildHooks('../.kangentic/agy-event-bridge.cjs', '../.kangentic/sessions/s1/events.jsonl', {});
    const entry = merged[KANGENTIC_HOOK_NAME];

    function decodeDirective(token: string): { kind: string; payload: unknown } {
      const separatorIndex = token.indexOf(':');
      const kind = token.slice(0, separatorIndex);
      const base64Payload = token.slice(separatorIndex + 1);
      const payload: unknown = JSON.parse(Buffer.from(base64Payload, 'base64').toString('utf8'));
      return { kind, payload };
    }

    const postToolUseTokens = entry.PostToolUse![0].hooks[0].command.split(' ');
    const decodedToolPath = decodeDirective(postToolUseTokens[4]);
    expect(decodedToolPath.kind).toBe('extractToolPath');
    expect(decodedToolPath.payload).toEqual({ path: ['toolCall', 'name'] });

    const decodedDetailPath = decodeDirective(postToolUseTokens[5]);
    expect(decodedDetailPath.kind).toBe('extractDetailPath');
    expect(decodedDetailPath.payload).toEqual({
      parents: ['toolCall', 'args'],
      fields: ['TargetFile', 'CommandLine', 'DirectoryPath', 'AbsolutePath', 'Path', 'Query', 'ToolName', 'ServerName'],
    });

    // PreToolUse reads the same tool name and detail as PostToolUse.
    const preToolUseTokens = entry.PreToolUse![0].hooks[0].command.split(' ');
    expect(decodeDirective(preToolUseTokens[4])).toEqual(decodedToolPath);
    expect(decodeDirective(preToolUseTokens[5])).toEqual(decodedDetailPath);

    const preInvocationTokens = entry.PreInvocation![0].command.split(' ');
    const decodedCapture = decodeDirective(preInvocationTokens[4]);
    expect(decodedCapture.kind).toBe('captureHookContextFields');
    expect(decodedCapture.payload).toEqual({ fields: ['conversationId'] });
  });
});

describe('the Antigravity idle footer', () => {
  function idleDetector(): (data: string) => boolean {
    const { activity } = new AntigravityAdapter().runtime;
    if (activity.kind !== 'hooks_and_pty' || !activity.detectIdle) throw new Error('no idle detector declared');
    return activity.detectIdle;
  }

  it('ends a turn the hooks left open, so an Esc interrupt that fires no Stop does not stay thinking', () => {
    expect(new AntigravityAdapter().runtime.idlePromptEndsOpenTurn).toBe(true);
  });

  it('reads the ? for shortcuts footer as idle through ANSI color codes', () => {
    expect(idleDetector()('\x1b[2m\x1b[38;5;244m? for shortcuts\x1b[0m')).toBe(true);
  });

  it('does not read the running footer esc to cancel as idle', () => {
    expect(idleDetector()('\x1b[2m\x1b[38;5;244mesc to cancel\x1b[0m')).toBe(false);
  });
});

describe('buildHooks with no node to run the PreToolUse hook', () => {
  // agy denies a tool whose PreToolUse handler never answers, so a machine with
  // no node would have every tool denied.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A lookup with no answer yet counts as no node: a hook wrongly left in denies every tool, and one
  // wrongly left out only loses the tool starts.
  it.each(['no', 'unknown'] as const)('leaves PreToolUse out, warns, and keeps the hooks whose failure harms nothing (node: %s)', (state) => {
    nodeState = state;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const entry = buildHooks('../bridge.cjs', '../events.jsonl', {})[KANGENTIC_HOOK_NAME];
    expect(entry.PreToolUse).toBeUndefined();
    expect(entry.SessionStart).toHaveLength(1);
    expect(entry.PreInvocation).toHaveLength(1);
    expect(entry.PostToolUse).toHaveLength(1);
    expect(entry.Stop).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No node found'));
  });

  it.each(['yes', 'login_shell'] as const)('keeps the every-tool entry, with no warning, when node resolves (node: %s)', (state) => {
    nodeState = state;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const entry = buildHooks('../bridge.cjs', '../events.jsonl', {})[KANGENTIC_HOOK_NAME];
    expect(entry.PreToolUse?.map((group) => group.matcher)).toEqual(['*']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('never warns about node for an agy in a WSL distro, which runs no node hook', () => {
    nodeState = 'no';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    buildHooks('script', 'script', {}, (eventType) => `transport ${eventType}`);
    expect(warn).not.toHaveBeenCalled();
  });

  it('waits for the boot\'s lookup before a launch is built, and not for a WSL agy', async () => {
    const adapter = new AntigravityAdapter();
    await adapter.ensureTrust(workspace);
    expect(lookupAwaits).toBe(1);

    const distroHome = path.join(tmpRoot, 'distro-home');
    await adapter.ensureTrust(workspace, {
      kind: 'wsl', distro: 'Ubuntu',
      facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: distroHome, uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'nat' },
    });
    expect(lookupAwaits).toBe(1);
  });
});

describe('filterOurHooks', () => {
  it('drops kangentic-prefixed names and command-fingerprint matches, keeps user hooks', () => {
    const root: AntigravityHooksFile = {
      'kangentic-events': { Stop: [{ type: 'command', command: 'node x idle' }] },
      renamed: { Stop: [{ type: 'command', command: 'node event-bridge.cjs ../.kangentic/e.jsonl idle' }] },
      mine: { Stop: [{ type: 'command', command: './notify.sh' }] },
    };
    const kept = filterOurHooks(root);
    expect(Object.keys(kept)).toEqual(['mine']);
  });

  // Per-handler (not entry-level) filtering: a user-named entry mixing their
  // own handler with a stale/renamed Kangentic command must lose only the
  // Kangentic handler, never the user's own handler alongside it. Red against
  // the old wholesale-drop code, which dropped the whole entry as soon as ANY
  // handler fingerprinted as ours.
  it('keeps the user handler and drops only the Kangentic-fingerprinted handler within the same named entry', () => {
    const root: AntigravityHooksFile = {
      mixed: {
        PreInvocation: [
          { type: 'command', command: './my-notify.sh' },
          { type: 'command', command: 'node event-bridge.cjs ../.kangentic/e.jsonl prompt' },
        ],
      },
    };
    const kept = filterOurHooks(root);
    expect(Object.keys(kept)).toEqual(['mixed']);
    expect(kept.mixed.PreInvocation).toEqual([{ type: 'command', command: './my-notify.sh' }]);
  });

  it('drops a named entry whole when every one of its handlers is Kangentic-fingerprinted', () => {
    const root: AntigravityHooksFile = {
      allOurs: {
        PreInvocation: [{ type: 'command', command: 'node event-bridge.cjs ../.kangentic/e.jsonl prompt' }],
        Stop: [{ type: 'command', command: 'node event-bridge.cjs ../.kangentic/e.jsonl idle' }],
      },
    };
    expect(filterOurHooks(root)).toEqual({});
  });

  it('strips a Kangentic SessionStart handler from a user entry and keeps the user\'s own', () => {
    const root: AntigravityHooksFile = {
      mine: {
        SessionStart: [
          { type: 'command', command: './init-env.sh' },
          { type: 'command', command: 'node event-bridge.cjs ../.kangentic/e.jsonl session_start' },
        ],
      },
      allOurs: {
        SessionStart: [{ type: 'command', command: 'node event-bridge.cjs ../.kangentic/e.jsonl session_start' }],
      },
    };
    const kept = filterOurHooks(root);
    expect(Object.keys(kept)).toEqual(['mine']);
    expect(kept.mine.SessionStart).toEqual([{ type: 'command', command: './init-env.sh' }]);
  });

  it('leaves a handler-less user entry untouched (nothing to fingerprint)', () => {
    const root: AntigravityHooksFile = {
      disabledPlaceholder: { enabled: false },
    };
    expect(filterOurHooks(root)).toEqual({ disabledPlaceholder: { enabled: false } });
  });
});

describe('spaceFreeAgentsToken', () => {
  it('yields the forward-slash relative token even when cwd itself contains a space', () => {
    // The space lives entirely in the SHARED ancestor (cwd), which the
    // relative diff drops via ".." (never a literal name), so it never
    // reaches the returned token even though the caller's cwd is spacy.
    const spacyCwd = path.join(tmpRoot, 'work space');
    const target = path.join(spacyCwd, '.kangentic', 'x.cjs');
    expect(spaceFreeAgentsToken(spacyCwd, target)).toBe('../.kangentic/x.cjs');
  });

  it.runIf(process.platform === 'win32')(
    'falls back to the space-free absolute path when the target is cross-drive (relative cannot express it at all)',
    () => {
      // On Windows, path.relative across drives returns the ABSOLUTE target
      // path rather than a ".." traversal (verified: path.win32.relative
      // returns "D:\\shared\\x.cjs" for a C:-rooted cwd), so
      // path.isAbsolute(relative) is true regardless of spaces and the
      // function falls through to the space-free-absolute fallback. POSIX
      // has a single root and structurally cannot reach this branch (see
      // the down-portion-is-a-suffix-of-absolute argument in the "both
      // contain spaces" test below), so it is Windows-only.
      expect(spaceFreeAgentsToken('C:\\repo\\ws', 'D:\\shared\\x.cjs')).toBe('D:/shared/x.cjs');
    },
  );

  it('returns null when both the relative and the absolute forms contain a space', () => {
    // The target is a SIBLING of cwd (not nested under it), so its own
    // "other project" segment survives into both the relative diff's
    // down-portion and the raw absolute path - there is no way to have a
    // space in one without the other for a target reached this way.
    const cwd = path.join(tmpRoot, 'ws');
    const target = path.join(tmpRoot, 'other project', 'x.cjs');
    expect(spaceFreeAgentsToken(cwd, target)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Command-builder side effects (hooks file, bridge copy, MCP plugin)
// ---------------------------------------------------------------------------

describe('AntigravityCommandBuilder side effects', () => {
  const builder = new AntigravityCommandBuilder();

  function eventsPathFor(cwd: string): string {
    return path.join(cwd, '.kangentic', 'sessions', 's1', 'events.jsonl');
  }

  it('writes hooks.json and deploys the .cjs bridge copy when events are wired', () => {
    builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      eventsOutputPath: eventsPathFor(workspace),
    });
    expect(fs.existsSync(path.join(workspace, '.kangentic', AGY_BRIDGE_COPY_NAME))).toBe(true);
    const entry = readHooks()[KANGENTIC_HOOK_NAME];
    expect(entry.PreInvocation![0].command).toContain('../.kangentic/');
  });

  describe('the MCP workspace plugin, which every session in the folder shares', () => {
    const pluginDir = (): string => path.join(workspace, '.agents', 'plugins', 'kangentic');
    const pluginText = (): string => fs.readFileSync(path.join(pluginDir(), 'mcp_config.json'), 'utf-8');

    function buildFor(mcpServerUrl: string): Record<string, string> | null {
      const options = {
        agyPath: '/usr/bin/agy',
        taskId: 't1',
        cwd: workspace,
        permissionMode: 'default' as const,
        shell: 'bash',
        mcpServerUrl,
        mcpServerToken: 'token-abc',
      };
      builder.buildAntigravityCommand(options);
      return builder.buildAntigravityEnv(options);
    }

    it('starts the relay, whose URL and token are only in the session\'s environment', () => {
      const env = buildFor('http://127.0.0.1:4123/mcp/one');
      expect(JSON.parse(fs.readFileSync(path.join(pluginDir(), 'plugin.json'), 'utf-8'))).toEqual({ name: 'kangentic' });
      expect(JSON.parse(pluginText()).mcpServers.kangentic).toEqual({ command: 'node', args: [toForwardSlash(fakeBridgeSource)] });
      expect(env).toEqual({ KANGENTIC_MCP_URL: 'http://127.0.0.1:4123/mcp/one', KANGENTIC_MCP_TOKEN: 'token-abc' });
    });

    it('is the same file for two sessions', () => {
      buildFor('http://127.0.0.1:4123/mcp/one');
      const first = pluginText();
      buildFor('http://127.0.0.1:4123/mcp/two');
      expect(pluginText()).toBe(first);
    });

    it.each(['no', 'unknown'] as const)('keeps the URL and token header with no node to run the relay (node: %s)', (state) => {
      nodeState = state;
      buildFor('http://127.0.0.1:4123/mcp');
      expect(JSON.parse(pluginText()).mcpServers.kangentic).toEqual({
        serverUrl: 'http://127.0.0.1:4123/mcp',
        headers: { 'X-Kangentic-Token': 'token-abc' },
      });
    });
  });

  it('suppresses MCP wiring only on an explicit mcpServerEnabled: false', () => {
    builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      mcpServerEnabled: false,
      mcpServerUrl: 'http://127.0.0.1:4123/mcp',
      mcpServerToken: 'token-abc',
    });
    expect(fs.existsSync(path.join(workspace, '.agents', 'plugins'))).toBe(false);
  });

  it('suppresses MCP wiring when only mcpServerUrl is set (token missing)', () => {
    builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      mcpServerUrl: 'http://127.0.0.1:4123/mcp',
    });
    expect(fs.existsSync(path.join(workspace, '.agents', 'plugins'))).toBe(false);
  });

  it('suppresses MCP wiring when only mcpServerToken is set (URL missing)', () => {
    builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      mcpServerToken: 'token-abc',
    });
    expect(fs.existsSync(path.join(workspace, '.agents', 'plugins'))).toBe(false);
  });

  it('sanitizePrompt keeps embedded double quotes for a Unix-like shell', () => {
    const command = builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      prompt: 'Say "hello" now',
    });
    expect(command).toContain(`'Say "hello" now'`);
  });

  it('sanitizePrompt swaps embedded double quotes to single quotes for PowerShell', () => {
    const command = builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'powershell',
      prompt: 'Say "hello" now',
    });
    expect(command).toContain(`"Say 'hello' now"`);
  });

  it('wires hooks for an events path that cannot be made space-free, naming it through the environment', () => {
    // A space anywhere under the events path defeats BOTH the relative and
    // the absolute space-free checks in spaceFreeAgentsToken. Named by path,
    // such a session used to get no hooks at all. The entry now names the
    // file as `env:KANGENTIC_EVENTS_PATH`, so no command carries the path.
    const spacyEventsPath = path.join(workspace, 'space dir', 'events.jsonl');
    expect(spaceFreeAgentsToken(workspace, spacyEventsPath)).toBeNull();

    const command = builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      eventsOutputPath: spacyEventsPath,
    });

    const hooksText = fs.readFileSync(hooksPath(), 'utf-8');
    expect(hooksText).not.toContain('space dir');
    expect(readHooks()[KANGENTIC_HOOK_NAME].Stop![0].command).toMatch(/^node \.\.\/\.kangentic\/agy-event-bridge\.cjs env:KANGENTIC_EVENTS_PATH idle /);
    expect(command).toContain('/usr/bin/agy');
  });
});

describe('writeMergedHooks corrupt existing-file recovery', () => {
  it('treats corrupt JSON in an existing hooks.json as empty, merging successfully without throwing', () => {
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    fs.writeFileSync(hooksPath(), 'not valid json {');
    const builder = new AntigravityCommandBuilder();

    expect(() => builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      eventsOutputPath: path.join(workspace, '.kangentic', 'sessions', 's1', 'events.jsonl'),
    })).not.toThrow();

    expect(Object.keys(readHooks())).toEqual([KANGENTIC_HOOK_NAME]);
  });

  it('treats a JSON string literal (valid JSON, not an object) in hooks.json as empty', () => {
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    fs.writeFileSync(hooksPath(), JSON.stringify('just a string'));
    const builder = new AntigravityCommandBuilder();

    expect(() => builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      eventsOutputPath: path.join(workspace, '.kangentic', 'sessions', 's1', 'events.jsonl'),
    })).not.toThrow();

    expect(Object.keys(readHooks())).toEqual([KANGENTIC_HOOK_NAME]);
  });
});

describe('deployWorkspaceBridgeCopy failure path', () => {
  it('returns null and does not throw when the bridge source cannot be copied', () => {
    // Reuse the module-level resolveBridgeScript mock (set up in beforeEach
    // for the happy-path copy test above) but point it at a path that does
    // not exist, so fs.copyFileSync throws inside the try/catch.
    fakeBridgeSource = path.join(tmpRoot, 'does-not-exist.js');
    expect(deployWorkspaceBridgeCopy(workspace)).toBeNull();
  });
});

describe('removeHooks', () => {
  it('strips the Kangentic hook and plugin, preserving user hooks', () => {
    fs.mkdirSync(path.join(workspace, '.agents', 'plugins', 'kangentic'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.agents', 'plugins', 'kangentic', 'mcp_config.json'), '{}');
    fs.writeFileSync(hooksPath(), JSON.stringify({
      'kangentic-events': { Stop: [{ type: 'command', command: 'node ../.kangentic/agy-event-bridge.cjs ../.kangentic/e.jsonl idle' }] },
      mine: { Stop: [{ type: 'command', command: './notify.sh' }] },
    }));

    removeHooks(workspace);

    expect(Object.keys(readHooks())).toEqual(['mine']);
    expect(fs.existsSync(path.join(workspace, '.agents', 'plugins', 'kangentic'))).toBe(false);
  });

  it('does not rewrite hooks.json when it holds no Kangentic-owned hooks (transform is a no-op)', () => {
    // filterOurHooks(root) keeps the same key count as root here, so
    // safelyUpdateSettingsFile's transform returns null and the file must be
    // left byte-for-byte untouched - no backup written, no rewrite. Use
    // compact (non-pretty-printed) JSON so any rewrite (which always
    // pretty-prints via JSON.stringify(next, null, 2)) would change the text.
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    const original = JSON.stringify({ mine: { Stop: [{ type: 'command', command: './notify.sh' }] } });
    fs.writeFileSync(hooksPath(), original);

    removeHooks(workspace);

    expect(fs.readFileSync(hooksPath(), 'utf-8')).toBe(original);
    expect(fs.existsSync(hooksPath() + '.kangentic-bak')).toBe(false);
  });

  it('deletes hooks.json (and a now-empty .agents dir) when only Kangentic hooks existed', () => {
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    fs.writeFileSync(hooksPath(), JSON.stringify({
      'kangentic-events': { Stop: [{ type: 'command', command: 'node ../.kangentic/agy-event-bridge.cjs ../.kangentic/e.jsonl idle' }] },
    }));

    removeHooks(workspace);

    expect(fs.existsSync(hooksPath())).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.agents'))).toBe(false);
  });

  // Holds are keyed by the session's own id (`ptySessionId`), never by its task.
  const spawnSession = (adapter: AntigravityAdapter, ptySessionId: string, taskId = `task-of-${ptySessionId}`) => adapter.buildCommand({
    agentPath: '/usr/bin/agy',
    taskId,
    ptySessionId,
    cwd: workspace,
    permissionMode: 'default',
    shell: 'bash',
    eventsOutputPath: path.join(workspace, '.kangentic', 'sessions', ptySessionId, 'events.jsonl'),
  });

  it('adapter-level removeHooks holds concurrent sessions per directory', () => {
    const adapter = new AntigravityAdapter();
    spawnSession(adapter, 'session-a');
    spawnSession(adapter, 'session-b');

    adapter.removeHooks(workspace, 'session-a');
    expect(fs.existsSync(hooksPath())).toBe(true); // session-b still holds

    adapter.removeHooks(workspace, 'session-b');
    expect(fs.existsSync(hooksPath())).toBe(false);
  });

  it('an older session of the same task releasing late keeps the newer session\'s hooks', () => {
    // A killed young session's PTY exits up to the grace after the task's
    // next session started; its late release must not strip the hooks.
    const adapter = new AntigravityAdapter();
    spawnSession(adapter, 'old-session', 'task-a');
    spawnSession(adapter, 'new-session', 'task-a');

    adapter.removeHooks(workspace, 'old-session');
    expect(fs.existsSync(hooksPath())).toBe(true);

    adapter.removeHooks(workspace, 'new-session');
    expect(fs.existsSync(hooksPath())).toBe(false);
  });

  it('an MCP-only spawn (no events pipeline) holds the plugin dir against a neighbour\'s release', () => {
    // The gate is `eventsOutputPath || antigravityMcpWiringEnabled(...)`: a
    // spawn that writes only the MCP plugin dir still holds the folder. Were
    // the gate events-only, session-a would hold nothing, session-b would be
    // the folder's last holder, and its exit would strip the plugin dir out
    // from under the running MCP-only session.
    const adapter = new AntigravityAdapter();
    const pluginDir = path.join(workspace, '.agents', 'plugins', 'kangentic');
    adapter.buildCommand({
      agentPath: '/usr/bin/agy',
      taskId: 'task-of-session-a',
      ptySessionId: 'session-a',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      mcpServerEnabled: true,
      mcpServerUrl: 'http://127.0.0.1:4123/mcp',
      mcpServerToken: 'token-abc',
    });
    spawnSession(adapter, 'session-b');
    expect(fs.existsSync(path.join(pluginDir, 'mcp_config.json'))).toBe(true);

    adapter.removeHooks(workspace, 'session-b');
    expect(fs.existsSync(pluginDir)).toBe(true); // session-a still holds

    adapter.removeHooks(workspace, 'session-a');
    expect(fs.existsSync(pluginDir)).toBe(false);
  });

  it('removeHooks with no session id (project-delete cleanup) strips the hook whoever holds it', () => {
    const adapter = new AntigravityAdapter();
    spawnSession(adapter, 'session-a');
    spawnSession(adapter, 'session-b');
    expect(fs.existsSync(hooksPath())).toBe(true);

    // No session id: the project-delete cleanup path, after every session is
    // gone. session-b still holds the folder, but this call must not wait on it.
    adapter.removeHooks(workspace);

    expect(fs.existsSync(hooksPath())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Trust store
// ---------------------------------------------------------------------------

describe('ensureAntigravityWorkspaceTrust', () => {
  it('creates settings.json with the workspace entry when absent', async () => {
    await ensureAntigravityWorkspaceTrust(path.join(tmpRoot, 'proj'));
    expect(readSettings().trustedWorkspaces).toEqual([path.join(tmpRoot, 'proj')]);
  });

  it('preserves unrelated settings keys and existing entries', async () => {
    writeSettings({ enableTelemetry: false, trustedWorkspaces: ['/other/project'] });
    await ensureAntigravityWorkspaceTrust('/repo');
    const settings = readSettings();
    expect(settings.enableTelemetry).toBe(false);
    expect(settings.trustedWorkspaces).toEqual(['/other/project', '/repo']);
  });

  it('writes a per-worktree entry even when the repository root above it is trusted', async () => {
    // agy trust is EXACT-PATH: it prompted for a task worktree whose repo
    // root was already trusted (observed live), so no ancestor skip exists.
    writeSettings({ trustedWorkspaces: ['/repo'] });
    await ensureAntigravityWorkspaceTrust('/repo/.kangentic/worktrees/task-1');
    expect(readSettings().trustedWorkspaces).toEqual(['/repo', '/repo/.kangentic/worktrees/task-1']);
  });

  it('does not duplicate an existing entry across separator styles', async () => {
    writeSettings({ trustedWorkspaces: ['C:\\Users\\dev\\repo'] });
    await ensureAntigravityWorkspaceTrust('C:/Users/dev/repo/');
    expect(readSettings().trustedWorkspaces).toEqual(['C:\\Users\\dev\\repo']);
  });

  it('recovers from a corrupt settings.json (does not throw, starts fresh)', async () => {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), 'not json at all');
    await ensureAntigravityWorkspaceTrust(path.join(tmpRoot, 'proj'));
    expect(readSettings().trustedWorkspaces).toEqual([path.join(tmpRoot, 'proj')]);
  });
});

describe('normalizeForCompare', () => {
  it('folds separators and trailing slashes always', () => {
    const expected = process.platform === 'win32' ? 'c:/users/dev/repo' : 'C:/Users/dev/repo';
    expect(normalizeForCompare('C:\\Users\\dev\\repo\\')).toBe(expected);
    expect(normalizeForCompare('/repo/worktree/')).toBe('/repo/worktree');
  });

  it('folds case only on win32', () => {
    // Windows paths are case-insensitive, POSIX paths are not - folding case
    // unconditionally would treat two genuinely different POSIX directories
    // as the same trust entry. Same win32 gate as the Gemini/Qwen trust
    // managers' normalizeForCompare.
    const upper = normalizeForCompare('/Repo/Worktree');
    const lower = normalizeForCompare('/repo/worktree');
    if (process.platform === 'win32') {
      expect(upper).toBe(lower);
    } else {
      expect(upper).not.toBe(lower);
    }
  });
});

describe('removeAntigravityWorkspaceTrust', () => {
  it('removes only the exact-path entry', async () => {
    writeSettings({ trustedWorkspaces: ['/repo', '/repo/.kangentic/worktrees/t1'] });
    await removeAntigravityWorkspaceTrust('/repo/.kangentic/worktrees/t1');
    expect(readSettings().trustedWorkspaces).toEqual(['/repo']);
  });

  it('is a no-op when the entry is absent or the file is missing', async () => {
    await removeAntigravityWorkspaceTrust('/never-trusted');
    expect(fs.existsSync(settingsPath())).toBe(false);
  });

  it('is a silent no-op on a corrupt settings.json (never throws, leaves the file untouched)', async () => {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), 'not json at all');

    await expect(removeAntigravityWorkspaceTrust('/repo')).resolves.toBeUndefined();

    expect(fs.readFileSync(settingsPath(), 'utf-8')).toBe('not json at all');
  });
});

// ---------------------------------------------------------------------------
// Local git excludes for the runtime files (seeding POLICY only; the shared
// mechanism itself is covered in tests/unit/git-exclude.test.ts)
// ---------------------------------------------------------------------------

describe('git-exclude seeding', () => {
  function excludePath(): string {
    return path.join(workspace, '.git', 'info', 'exclude');
  }

  it('builder seeds excludes: hooks.json only when Kangentic creates it', () => {
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    const builder = new AntigravityCommandBuilder();
    const build = () => builder.buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      eventsOutputPath: path.join(workspace, '.kangentic', 'sessions', 's1', 'events.jsonl'),
      mcpServerUrl: 'http://127.0.0.1:4123/mcp',
      mcpServerToken: 'token-abc',
    });

    // First spawn: no user hooks.json -> all three patterns excluded.
    build();
    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).toContain('.agents/plugins/kangentic/');
    expect(content).toContain('.agents/hooks.json');
    expect(content).toContain('.kangentic/');
  });

  it('builder never excludes a pre-existing user hooks.json', () => {
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.agents'), { recursive: true });
    fs.writeFileSync(hooksPath(), JSON.stringify({
      mine: { Stop: [{ type: 'command', command: './notify.sh' }] },
    }));

    new AntigravityCommandBuilder().buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      eventsOutputPath: path.join(workspace, '.kangentic', 'sessions', 's1', 'events.jsonl'),
    });

    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).not.toContain('.agents/hooks.json');
    expect(content).toContain('.kangentic/');
  });

  it('seeds excludes for an MCP-only spawn (no eventsOutputPath) - the OR-gate\'s MCP disjunct', () => {
    // Every other seeding test wires events AND MCP together; isolate the
    // second half of the OR so an accidental AND-gating regression (seeding
    // only when BOTH wirings are present) is caught.
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    new AntigravityCommandBuilder().buildAntigravityCommand({
      agyPath: '/usr/bin/agy',
      taskId: 't1',
      cwd: workspace,
      permissionMode: 'default',
      shell: 'bash',
      mcpServerUrl: 'http://127.0.0.1:4123/mcp',
      mcpServerToken: 'token-abc',
    });

    const content = fs.readFileSync(excludePath(), 'utf-8');
    expect(content).toContain('.agents/plugins/kangentic/');
    expect(content).not.toContain('.kangentic/');
    expect(content).not.toContain('.agents/hooks.json');
  });
});

// ---------------------------------------------------------------------------
// Command-injection verifier (adapter-level, through the mocked home dir)
// ---------------------------------------------------------------------------

describe('getSubmissionVerifier (command-injection)', () => {
  const CONVERSATION_ID = '3db42741-6af4-4632-99cf-e5f230f7bc94';
  const STEP_TIME = '2026-08-16T16:09:01Z';

  function writeBrainTranscript(text: string): void {
    const logsDir = path.join(
      tmpHome, '.gemini', 'antigravity-cli', 'brain', CONVERSATION_ID,
      '.system_generated', 'logs',
    );
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: STEP_TIME,
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
      }) + '\n',
    );
  }

  it('confirms a submitted turn recorded in the brain-dir transcript', async () => {
    writeBrainTranscript('run the full test suite');
    const adapter = new AntigravityAdapter();
    const verifier = adapter.getSubmissionVerifier('command-injection')!;

    const sentAt = Date.parse(STEP_TIME);
    await expect(verifier({
      type: 'command-injection', text: 'run the full test suite',
      agentSessionId: CONVERSATION_ID, cwd: workspace, sentAt,
    })).resolves.toBe(true);
    await expect(verifier({
      type: 'command-injection', text: 'some other command',
      agentSessionId: CONVERSATION_ID, cwd: workspace, sentAt,
    })).resolves.toBe(false);
  });

  it('reports false without a captured conversation id or for the paste context', async () => {
    const adapter = new AntigravityAdapter();
    const verifier = adapter.getSubmissionVerifier('command-injection')!;
    await expect(verifier({ type: 'command-injection', text: 'x' })).resolves.toBe(false);
    expect(adapter.getSubmissionVerifier('paste')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Project relocation
// ---------------------------------------------------------------------------

describe('migrateAntigravityProjectData', () => {
  it('re-keys the trust entry and the last_conversations mapping', async () => {
    writeSettings({ trustedWorkspaces: ['/old/repo', '/other'] });
    const cachePath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json');
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify({ '/old/repo': 'conv-uuid-1', '/other': 'conv-uuid-2' }));

    await migrateAntigravityProjectData('/old/repo', '/new/repo');

    expect(readSettings().trustedWorkspaces).toEqual(['/other', '/new/repo']);
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
    expect(cache).toEqual({ '/other': 'conv-uuid-2', '/new/repo': 'conv-uuid-1' });
  });

  it('is a no-op when neither file mentions the old path', async () => {
    writeSettings({ trustedWorkspaces: ['/other'] });
    await migrateAntigravityProjectData('/old/repo', '/new/repo');
    expect(readSettings().trustedWorkspaces).toEqual(['/other']);
  });

  it('does not duplicate the trust entry when newPath is already present', async () => {
    writeSettings({ trustedWorkspaces: ['/old/repo', '/new/repo'] });
    await migrateAntigravityProjectData('/old/repo', '/new/repo');
    expect(readSettings().trustedWorkspaces).toEqual(['/new/repo']);
  });

  it('collapses a duplicate: when newPath is already a trusted entry, migration leaves exactly one entry for it', async () => {
    writeSettings({ trustedWorkspaces: ['/old/repo', '/new/repo', '/other'] });
    await migrateAntigravityProjectData('/old/repo', '/new/repo');
    const trustedWorkspaces = readSettings().trustedWorkspaces as string[];
    expect(trustedWorkspaces.filter((entry) => entry === '/new/repo')).toHaveLength(1);
    expect(trustedWorkspaces).toEqual(['/other', '/new/repo']);
  });

  it('logs and never throws when both settings.json and last_conversations.json are corrupt', async () => {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), 'not json at all');
    const cachePath = path.join(tmpHome, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json');
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, 'not json at all');

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(migrateAntigravityProjectData('/old/repo', '/new/repo')).resolves.toBeUndefined();
      // Both the trust migration and the last_conversations migration hit
      // their catch block (a SyntaxError, not ENOENT) and must each log
      // rather than throw or silently drop the failure. Assert the two
      // distinct messages (not just a call count) so a regression that
      // silences ONE path while the other still logs cannot pass.
      const loggedMessages = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(loggedMessages).toContain('Failed to migrate trustedWorkspaces');
      expect(loggedMessages).toContain('Failed to migrate last_conversations');
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// Sentry DESKTOP-4J on 0.65.0: agy 1.5.19 sent no hook line for a whole run, with node on PATH, and
// `hook_load` read `unknown` because the adapter had no check. The check reads the wiring the real
// builder writes.
describe('the Antigravity hook load evidence', () => {
  const builder = new AntigravityCommandBuilder();

  function eventsPathFor(cwd: string, sessionId = 's1'): string {
    return path.join(cwd, '.kangentic', 'sessions', sessionId, 'events.jsonl');
  }

  function wire(cwd: string, eventsOutputPath: string): void {
    fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
    builder.buildAntigravityCommand({ agyPath: '/usr/bin/agy', taskId: 't1', cwd, permissionMode: 'default', shell: 'bash', eventsOutputPath });
  }

  function ask(cwd: string, eventsOutputPath: string, extra: Partial<SessionIdHookLoadEvidenceOptions> = {}): Promise<SessionIdHookLoadEvidence> {
    // Built per call, inside the test: the detector the adapter constructs reads os.homedir(), which
    // this file mocks to `tmpHome`, set only in beforeEach. Built at collection it is undefined, and on
    // Linux the Unix fallback paths join it and throw.
    const hookLoadEvidence = new AntigravityAdapter().runtime.sessionId?.hookLoadEvidence;
    if (!hookLoadEvidence) throw new Error('Antigravity declares no hook load evidence');
    return hookLoadEvidence({ cwd, eventsOutputPath, phase: 'window', ...extra });
  }

  it('reads setup for a wired session whose events file holds no line', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    wire(workspace, eventsOutputPath);
    fs.writeFileSync(eventsOutputPath, '');
    expect(await ask(workspace, eventsOutputPath)).toBe('setup');
  });

  it('reads events once a line arrived, at the window or the outcome', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    wire(workspace, eventsOutputPath);
    fs.writeFileSync(eventsOutputPath, '{"ts":1,"type":"session_start"}\n');
    expect(await ask(workspace, eventsOutputPath)).toBe('events');
    expect(await ask(workspace, eventsOutputPath, { phase: 'outcome' })).toBe('events');
  });

  it('wires a session whose events path has no space-free token, through the environment, and reads setup', async () => {
    // A cwd and an events folder that share no space-free relative path: the folder holds a space.
    // Named by path, such a session got no hooks at all.
    const spaced = path.join(tmpRoot, 'with space', 'sessions', 's1', 'events.jsonl');
    expect(spaceFreeAgentsToken(workspace, spaced)).toBeNull();
    wire(workspace, spaced);
    expect(readHooks()[KANGENTIC_HOOK_NAME].SessionStart![0].command).toContain(' env:KANGENTIC_EVENTS_PATH ');
    expect(await ask(workspace, spaced)).toBe('setup');
  });

  // agy re-reads .agents/hooks.json on every event (measured on 1.5.19), so an entry that named a
  // session's events file by path sent an earlier session's hooks to the latest spawn's file.
  it('keeps two sessions in one folder on their own events files: the entry names neither', async () => {
    const earlier = eventsPathFor(workspace, 's1');
    const later = eventsPathFor(workspace, 's2');
    wire(workspace, earlier);
    const firstEntry = JSON.stringify(readHooks()[KANGENTIC_HOOK_NAME]);
    wire(workspace, later);
    expect(JSON.stringify(readHooks()[KANGENTIC_HOOK_NAME])).toBe(firstEntry);
    expect(firstEntry).not.toContain('sessions/s1');
    expect(await ask(workspace, earlier)).toBe('setup');
    expect(await ask(workspace, later)).toBe('setup');
  });

  it('reads replaced for an entry an earlier build wrote that names another session by path', async () => {
    const mine = eventsPathFor(workspace, 's1');
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    const theirs = spaceFreeAgentsToken(workspace, eventsPathFor(workspace, 's2'));
    fs.writeFileSync(hooksPath(), JSON.stringify({ [KANGENTIC_HOOK_NAME]: { Stop: [{ type: 'command', command: `node ../.kangentic/agy-event-bridge.cjs ${theirs} idle` }] } }));
    expect(await ask(workspace, mine)).toBe('replaced');
    const ownToken = spaceFreeAgentsToken(workspace, mine);
    fs.writeFileSync(hooksPath(), JSON.stringify({ [KANGENTIC_HOOK_NAME]: { Stop: [{ type: 'command', command: `node ../.kangentic/agy-event-bridge.cjs ${ownToken} idle` }] } }));
    expect(await ask(workspace, mine)).toBe('setup');
  });

  it('reads none at the window for a folder with no Kangentic entry', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
    expect(await ask(workspace, eventsOutputPath)).toBe('none');
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    fs.writeFileSync(hooksPath(), JSON.stringify({ 'user-hook': { Stop: [{ type: 'command', command: 'echo hi' }] } }));
    expect(await ask(workspace, eventsOutputPath)).toBe('none');
  });

  it('reads unknown at the outcome with no line, since teardown may have rewritten the file', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    wire(workspace, eventsOutputPath);
    removeHooks(workspace);
    expect(await ask(workspace, eventsOutputPath, { phase: 'outcome' })).toBe('unknown');
  });

  it('reads unknown for a session folder that is gone, a hooks file that does not parse, a host and a distro', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    expect(await ask(workspace, eventsOutputPath)).toBe('unknown');
    wire(workspace, eventsOutputPath);
    fs.writeFileSync(hooksPath(), '{ not json');
    expect(await ask(workspace, eventsOutputPath)).toBe('unknown');
    const host: StoredCliTarget = { kind: 'ssh', hostId: 'host-1', linuxCliPath: '/usr/bin/agy' } as StoredCliTarget;
    expect(await ask(workspace, eventsOutputPath, { cliTarget: host })).toBe('unknown');
    const distro: StoredCliTarget = { kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/usr/bin/agy' } as StoredCliTarget;
    expect(await ask(workspace, eventsOutputPath, { cliTarget: distro })).toBe('unknown');
  });

  it('reads unknown when no events path was given', async () => {
    const hookLoadEvidence = new AntigravityAdapter().runtime.sessionId?.hookLoadEvidence;
    if (!hookLoadEvidence) throw new Error('Antigravity declares no hook load evidence');
    expect(await hookLoadEvidence({ cwd: workspace, eventsOutputPath: null, phase: 'window' })).toBe('unknown');
  });

  it('reads unknown at the window for a hooks file whose JSON root is an array', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    fs.writeFileSync(hooksPath(), '[]');
    expect(await ask(workspace, eventsOutputPath)).toBe('unknown');
  });

  it('reads unknown when the hooks file cannot be read for a reason other than being absent', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
    fs.mkdirSync(hooksPath(), { recursive: true });
    expect(await ask(workspace, eventsOutputPath)).toBe('unknown');
  });

  it('reads setup when only a grouped PreToolUse handler carries the environment events path', async () => {
    const eventsOutputPath = eventsPathFor(workspace);
    fs.mkdirSync(path.dirname(eventsOutputPath), { recursive: true });
    fs.mkdirSync(path.dirname(hooksPath()), { recursive: true });
    fs.writeFileSync(hooksPath(), JSON.stringify({
      [KANGENTIC_HOOK_NAME]: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node ../.kangentic/agy-event-bridge.cjs env:KANGENTIC_EVENTS_PATH tool_start' }] }],
      },
    }));
    expect(await ask(workspace, eventsOutputPath)).toBe('setup');
  });
});
