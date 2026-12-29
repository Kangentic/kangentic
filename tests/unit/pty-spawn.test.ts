import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: vi.fn(),
}));

const shuttingDown = vi.hoisted(() => ({ value: false }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => shuttingDown.value, setShuttingDown: () => { shuttingDown.value = true; } }));

import {
  resolveShellArgs,
  buildSpawnEnv,
  resolveSpawnCwd,
  diagnoseSpawnFailure,
  recordSpawnFailure,
  FULL_REPAINT_ENV_KEY,
  SCROLL_SPEED_ENV_KEY,
  REMOTE_LINK_REFUSAL_MESSAGE,
} from '../../src/main/pty/spawn/pty-spawn';
import { reportHandledError } from '../../src/main/analytics/error-reporting';
import { trackEvent } from '../../src/main/analytics/analytics';
import { isRemoteLinkRefusal, preflightTagsOf, resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import { processNotStartedError } from '../../src/main/pty/host/root-pid-gate';
import { HOST_STDERR_SETTLE_MS, PtyHostExitedError, PtyHostTimeoutError, noteTimeoutFacts, type PtyHostLateAnswer } from '../../src/main/pty/host/pty-host-request-errors';
import { fromPtyHostError, toPtyHostError } from '../../src/main/pty/host/protocol';
import { buildSpawnClearPrelude } from '../../src/main/shared/paths';
import { HOST_NOT_CONNECTED_SENTENCE, HOST_UNREACHABLE_ERROR_NAME, HostUnreachableError } from '../../src/main/remote/link/host-unreachable-error';
import { parseWslShellSpec } from '../../src/main/pty/process-tag/task-process-tag';
import { SPAWN_REFUSED_LIVE_CODE, SPAWN_REFUSED_RETIRING_CODE } from '../../src/main/remote/protocol/messages';
import { noteLiveRefusal } from '../../src/main/remote/live-spawn-refusal';
import { HostRequestUnansweredError, isHostNoAnswerError, noteHostRequestWait } from '../../src/main/remote/link/host-request-unanswered-error';

describe('buildSpawnClearPrelude', () => {
  // The prelude makes the SHELL erase its own startup preamble and command
  // echo the moment the agent command executes - the source-level guard that
  // stays valid no matter how pwsh/ConPTY reshape their startup bytes (pwsh
  // 7.6 started emitting \x1b[?25l and \x1b[2J in the preamble, which broke
  // every heuristic that keyed on those markers).
  it('uses Clear-Host for the PowerShell family', () => {
    expect(buildSpawnClearPrelude('pwsh')).toBe('Clear-Host; ');
    expect(buildSpawnClearPrelude('powershell.exe')).toBe('Clear-Host; ');
    expect(buildSpawnClearPrelude('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('Clear-Host; ');
  });

  it('uses cls with cmd chaining for cmd.exe', () => {
    expect(buildSpawnClearPrelude('cmd')).toBe('cls & ');
    expect(buildSpawnClearPrelude('C:\\Windows\\System32\\cmd.exe')).toBe('cls & ');
  });

  it('uses clear for POSIX-ish shells (bash, zsh, fish, nu, WSL, git-bash)', () => {
    for (const shell of ['bash', 'zsh', 'fish', 'nu', 'wsl -d Ubuntu', 'C:\\Program Files\\Git\\bin\\bash.exe']) {
      expect(buildSpawnClearPrelude(shell)).toBe('clear; ');
    }
  });
});

describe('resolveShellArgs', () => {
  it('splits WSL specs into exe + args, appending .exe for the ConPTY resolver', () => {
    // node-pty's ConPTY executable search cannot resolve an extension-less
    // bare name; `wsl` spawns as exit -1 with zero output while `wsl.exe` works.
    expect(resolveShellArgs('wsl -d Ubuntu')).toEqual({ exe: 'wsl.exe', args: ['-d', 'Ubuntu'] });
  });

  it('does not double-append .exe when a hand-edited config already carries it', () => {
    // A hand-edited config may already store the WSL spec with the .exe
    // suffix. The gate must recognize `wsl.exe ...` as a WSL spec (not fall
    // through to the catch-all branch), and the suffix guard must not
    // append a second .exe on top of an already-suffixed executable.
    expect(resolveShellArgs('wsl.exe -d Ubuntu')).toEqual({ exe: 'wsl.exe', args: ['-d', 'Ubuntu'] });
  });

  it('preserves the original casing of an already-suffixed WSL executable', () => {
    // The gate lowercases the spec to decide whether it is a WSL invocation,
    // but the returned exe keeps the caller's original casing.
    expect(resolveShellArgs('WSL.EXE -d Ubuntu')).toEqual({ exe: 'WSL.EXE', args: ['-d', 'Ubuntu'] });
  });

  it('spawns a bare wsl or wsl.exe as wsl.exe with no args (the default distro)', () => {
    // A bare name used to fall through to the catch-all and spawn as
    // `wsl --login`, which the ConPTY resolver cannot find, while the absence
    // sweep and end settle already treated it as WSL.
    expect(resolveShellArgs('wsl')).toEqual({ exe: 'wsl.exe', args: [] });
    expect(resolveShellArgs('wsl.exe')).toEqual({ exe: 'wsl.exe', args: [] });
  });

  it('trims surrounding whitespace from a WSL spec instead of passing an empty arg', () => {
    expect(resolveShellArgs('  wsl -d Ubuntu ')).toEqual({ exe: 'wsl.exe', args: ['-d', 'Ubuntu'] });
  });

  it('agrees with parseWslShellSpec on every spec, so spawn and judging share one detector', () => {
    const specs = ['wsl', 'wsl.exe', ' wsl -d Ubuntu', 'WSL.EXE -d Ubuntu', 'pwsh', 'cmd.exe', '/bin/bash', 'wslbash'];
    for (const spec of specs) {
      const spawnsWsl = resolveShellArgs(spec).exe.toLowerCase() === 'wsl.exe';
      expect(spawnsWsl, spec).toBe(parseWslShellSpec(spec) !== null);
    }
  });

  it('returns cmd with no args', () => {
    expect(resolveShellArgs('cmd.exe')).toEqual({ exe: 'cmd.exe', args: [] });
  });

  it('passes -NoLogo to powershell/pwsh', () => {
    expect(resolveShellArgs('powershell')).toEqual({ exe: 'powershell', args: ['-NoLogo'] });
    expect(resolveShellArgs('pwsh')).toEqual({ exe: 'pwsh', args: ['-NoLogo'] });
  });

  // fish 4.1+ runs nothing for 10 s when its startup query gets no answer, and a
  // session whose terminal is not on screen has nobody to answer (Sentry DESKTOP-2J).
  it('starts fish with its terminal query off', () => {
    expect(resolveShellArgs('/usr/bin/fish')).toEqual({ exe: '/usr/bin/fish', args: ['--features=no-query-term'] });
    // By program name, ahead of the cmd and PowerShell substring gates.
    expect(resolveShellArgs('/opt/cmd/bin/fish')).toEqual({ exe: '/opt/cmd/bin/fish', args: ['--features=no-query-term'] });
  });

  it('passes nothing to nushell', () => {
    expect(resolveShellArgs('/usr/bin/nu')).toEqual({ exe: '/usr/bin/nu', args: [] });
    expect(resolveShellArgs('/home/dev/pwsh-tools/bin/nu')).toEqual({ exe: '/home/dev/pwsh-tools/bin/nu', args: [] });
  });

  it('defaults to --login for bash/zsh', () => {
    expect(resolveShellArgs('/bin/bash')).toEqual({ exe: '/bin/bash', args: ['--login'] });
    expect(resolveShellArgs('/bin/zsh')).toEqual({ exe: '/bin/zsh', args: ['--login'] });
    // Matched by program name: a path that merely contains "nu" or "fish" is
    // still a login shell.
    expect(resolveShellArgs('/opt/menu/bin/bash')).toEqual({ exe: '/opt/menu/bin/bash', args: ['--login'] });
    expect(resolveShellArgs('/opt/fisheye/bin/zsh')).toEqual({ exe: '/opt/fisheye/bin/zsh', args: ['--login'] });
  });

  it('is case-insensitive', () => {
    expect(resolveShellArgs('CMD.EXE')).toEqual({ exe: 'CMD.EXE', args: [] });
    expect(resolveShellArgs('PowerShell')).toEqual({ exe: 'PowerShell', args: ['-NoLogo'] });
  });
});

describe('buildSpawnEnv', () => {
  it('strips CLAUDECODE so a spawned Claude CLI does not abort', () => {
    const env = buildSpawnEnv({ CLAUDECODE: '1', OTHER: 'kept' });
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.OTHER).toBe('kept');
  });

  it('strips every parent Claude session identity marker (CLAUDE_CODE_*)', () => {
    // Leaked from a parent Claude session, these make the spawned child attach
    // to the parent's identity and never persist its own --session-id
    // transcript, so a later --resume reports "No conversation found".
    const env = buildSpawnEnv({
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_SESSION_ID: 'parent-session-uuid',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_EXECPATH: 'C:/Users/dev/.local/bin/claude.exe',
      OTHER: 'kept',
    });
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(env.CLAUDE_CODE_EXECPATH).toBeUndefined();
    expect(env.OTHER).toBe('kept');
  });

  it('keeps the renderer variables an adapter set for this spawn, and strips them inherited from main', () => {
    const explicit = buildSpawnEnv({ CLAUDE_CODE_NO_FLICKER: '1', CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1', CLAUDE_CODE_SESSION_ID: 'parent' });
    expect(explicit.CLAUDE_CODE_NO_FLICKER).toBe('1');
    expect(explicit.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBe('1');
    expect(explicit.CLAUDE_CODE_SESSION_ID).toBeUndefined();

    const previous = process.env.CLAUDE_CODE_NO_FLICKER;
    process.env.CLAUDE_CODE_NO_FLICKER = '1';
    try {
      expect(buildSpawnEnv({ OTHER: 'kept' }).CLAUDE_CODE_NO_FLICKER).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER;
      else process.env.CLAUDE_CODE_NO_FLICKER = previous;
    }
  });

  // A Kangentic started from an agent's terminal holds that session's MCP server. A session with its own
  // server off, or a plain shell, would otherwise act on that Kangentic's board as that session.
  it('passes on an MCP server set for this spawn, and drops one inherited from main', () => {
    const previous = { url: process.env.KANGENTIC_MCP_URL, token: process.env.KANGENTIC_MCP_TOKEN };
    process.env.KANGENTIC_MCP_URL = 'http://127.0.0.1:4100/mcp/outer';
    process.env.KANGENTIC_MCP_TOKEN = 'outer-token';
    try {
      const without = buildSpawnEnv({ OTHER: 'kept' });
      expect(without.KANGENTIC_MCP_URL).toBeUndefined();
      expect(without.KANGENTIC_MCP_TOKEN).toBeUndefined();

      const own = { KANGENTIC_MCP_URL: 'http://127.0.0.1:4100/mcp/own', KANGENTIC_MCP_TOKEN: 'own-token' };
      expect(buildSpawnEnv(own)).toMatchObject(own);
    } finally {
      if (previous.url === undefined) delete process.env.KANGENTIC_MCP_URL;
      else process.env.KANGENTIC_MCP_URL = previous.url;
      if (previous.token === undefined) delete process.env.KANGENTIC_MCP_TOKEN;
      else process.env.KANGENTIC_MCP_TOKEN = previous.token;
    }
  });

  // Sentry DESKTOP-3Y on 0.66.0: a wrapper's own setting, carried into a direct
  // start of its target, is the user's and not a leak from main.
  it('keeps a CLAUDE_CODE_* variable a .cmd shim set for what it starts, and still strips one it did not', () => {
    const shimEnvironment = { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SESSION_ID: 'parent' };
    const kept = buildSpawnEnv(shimEnvironment, new Set(['CLAUDE_CODE_USE_BEDROCK']));
    expect(kept.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    expect(kept.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(buildSpawnEnv(shimEnvironment).CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  });

  // The NO_COLOR strip targets a leak from a parent Claude. A wrapper that sets it for
  // what it starts is the user's own choice, so the shim's key set spares it.
  it('keeps a NO_COLOR a .cmd shim set for what it starts, and still strips one inherited from main', () => {
    const previousClaudeCode = process.env.CLAUDECODE;
    const previousNoColor = process.env.NO_COLOR;
    try {
      // Both only in main's environment: the input names neither.
      process.env.CLAUDECODE = '1';
      process.env.NO_COLOR = '1';
      expect(buildSpawnEnv({ OTHER: 'kept' }, new Set(['NO_COLOR'])).NO_COLOR).toBe('1');
      expect(buildSpawnEnv({ OTHER: 'kept' }).NO_COLOR).toBeUndefined();
      // A shim that set another variable is no reason to keep this one.
      expect(buildSpawnEnv({ OTHER: 'kept' }, new Set(['SOMETHING_ELSE'])).NO_COLOR).toBeUndefined();
    } finally {
      if (previousClaudeCode === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = previousClaudeCode;
      if (previousNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previousNoColor;
    }
  });

  it('keeps a CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN an adapter set for this spawn, and strips it inherited from main', () => {
    const previous = process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN;
    try {
      // Passed for this spawn: kept, with a parent session's marker beside it still stripped.
      process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = '1';
      const passed = buildSpawnEnv({ CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1', CLAUDE_CODE_SESSION_ID: 'parent' });
      expect(passed.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBe('1');
      expect(passed.CLAUDE_CODE_SESSION_ID).toBeUndefined();

      // Only inherited from main's own environment: stripped, so a classic-renderer export in the
      // shell Kangentic was started from never reaches a spawn that did not ask for it.
      expect(buildSpawnEnv({ OTHER: 'kept' }).CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBeUndefined();
      expect(buildSpawnEnv(undefined).CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN;
      else process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = previous;
    }
  });

  it('keeps the account prompt\'s off switch an adapter set for this spawn, and strips one inherited from main', () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG', '1');
    try {
      expect(buildSpawnEnv({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '0' }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBe('0');
      expect(buildSpawnEnv({ OTHER: 'kept' }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a passed renderer variable per key: passing one does not keep the other when it is only inherited', () => {
    const previousDisable = process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN;
    const previousNoFlicker = process.env.CLAUDE_CODE_NO_FLICKER;
    try {
      process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = '1';
      delete process.env.CLAUDE_CODE_NO_FLICKER;
      const onlyNoFlickerPassed = buildSpawnEnv({ CLAUDE_CODE_NO_FLICKER: '1' });
      expect(onlyNoFlickerPassed.CLAUDE_CODE_NO_FLICKER).toBe('1');
      expect(onlyNoFlickerPassed.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBeUndefined();

      delete process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN;
      process.env.CLAUDE_CODE_NO_FLICKER = '1';
      const onlyDisablePassed = buildSpawnEnv({ CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1' });
      expect(onlyDisablePassed.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBe('1');
      expect(onlyDisablePassed.CLAUDE_CODE_NO_FLICKER).toBeUndefined();
    } finally {
      if (previousDisable === undefined) delete process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN;
      else process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = previousDisable;
      if (previousNoFlicker === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER;
      else process.env.CLAUDE_CODE_NO_FLICKER = previousNoFlicker;
    }
  });

  it('preserves ANTHROPIC_* auth keys (BYOK / API auth must pass through)', () => {
    const env = buildSpawnEnv({ ANTHROPIC_API_KEY: 'sk-test', CLAUDE_CODE_SESSION_ID: 'parent' });
    expect(env.ANTHROPIC_API_KEY).toBe('sk-test');
    expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
  });

  it('inherits process.env but lets input override', () => {
    const original = process.env.PATH;
    const env = buildSpawnEnv({ PATH: '/custom' });
    expect(env.PATH).toBe('/custom');
    expect(original).toBe(process.env.PATH); // process.env untouched
  });

  it('handles undefined input', () => {
    const env = buildSpawnEnv(undefined);
    expect(env.CLAUDECODE).toBeUndefined();
  });
});

// The two renderer tuning flags are keeplisted: a value the user exported
// survives the identity-marker strip. Kangentic sets neither. Full repaint
// was defaulted on win32 until the claude-code#83714 workarounds came out on
// 2026-12-01 (scripts/probe-claude-wheel-omission/), so these pin that no
// default comes back and that the keeplist still holds.
describe.each([
  ['full-repaint', FULL_REPAINT_ENV_KEY, '0'],
  ['scroll-speed', SCROLL_SPEED_ENV_KEY, '5'],
] as const)('buildSpawnEnv %s keeplist', (_name, key, userValue) => {
  let savedHostValue: string | undefined;

  beforeEach(() => {
    // Hermetic: the host machine may legitimately export the key globally.
    savedHostValue = process.env[key];
    delete process.env[key];
  });

  afterEach(() => {
    if (savedHostValue === undefined) delete process.env[key];
    else process.env[key] = savedHostValue;
  });

  it('applies no default', () => {
    expect(buildSpawnEnv({})[key]).toBeUndefined();
  });

  it('applies no default on win32 either (CI runs Linux, so the platform is stubbed)', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(process.platform).toBe('win32');
      expect(buildSpawnEnv({})[key]).toBeUndefined();
      expect(buildSpawnEnv(undefined)[key]).toBeUndefined();
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('keeps a value inherited from main', () => {
    process.env[key] = userValue;
    expect(buildSpawnEnv(undefined)[key]).toBe(userValue);
  });

  it('keeplists an explicit value through the strip while identity markers still drop', () => {
    const env = buildSpawnEnv({
      [key]: userValue,
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'parent-session-uuid',
    });
    expect(env[key]).toBe(userValue);
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
  });
});

// Claude Code exports NO_COLOR=1 into its tool shells alongside CLAUDECODE, so
// a dev/preview Kangentic launched from inside a Claude Code session would
// otherwise force-dim every color-capable CLI in every agent PTY (agy honors
// NO_COLOR and drops to monochrome). The strip is provenance-gated: NO_COLOR
// is dropped only when CLAUDECODE proves it leaked from a Claude Code launch.
// A bare NO_COLOR is a deliberate user preference and passes through, and an
// explicit per-spawn NO_COLOR from a caller always survives.
describe('buildSpawnEnv NO_COLOR strip', () => {
  const hermeticKeys = ['NO_COLOR', 'CLAUDECODE'] as const;
  let savedHostValues: Record<string, string | undefined>;

  beforeEach(() => {
    // Hermetic: dogfood machines run this suite from inside Claude Code,
    // where both keys are genuinely exported.
    savedHostValues = {};
    for (const key of hermeticKeys) {
      savedHostValues[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of hermeticKeys) {
      if (savedHostValues[key] === undefined) delete process.env[key];
      else process.env[key] = savedHostValues[key];
    }
  });

  it('strips a NO_COLOR leaked from a Claude Code launch (the dev/preview scenario)', () => {
    process.env.NO_COLOR = '1';
    process.env.CLAUDECODE = '1';
    const env = buildSpawnEnv(undefined);
    expect(env.NO_COLOR).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
  });

  it('strips it when CLAUDECODE arrives via inputEnv (the check reads the merged env)', () => {
    process.env.NO_COLOR = '1';
    const env = buildSpawnEnv({ CLAUDECODE: '1' });
    expect(env.NO_COLOR).toBeUndefined();
  });

  it('preserves a bare NO_COLOR without CLAUDECODE (deliberate user preference)', () => {
    process.env.NO_COLOR = '1';
    expect(buildSpawnEnv(undefined).NO_COLOR).toBe('1');
    expect(buildSpawnEnv({}).NO_COLOR).toBe('1');
  });

  it('keeps an explicit inputEnv NO_COLOR while still stripping CLAUDECODE', () => {
    process.env.CLAUDECODE = '1';
    const env = buildSpawnEnv({ NO_COLOR: '1' });
    expect(env.NO_COLOR).toBe('1');
    expect(env.CLAUDECODE).toBeUndefined();
  });

  it('keeps an explicit inputEnv NO_COLOR even when CLAUDECODE rides inputEnv too', () => {
    const env = buildSpawnEnv({ CLAUDECODE: '1', NO_COLOR: '1' });
    expect(env.NO_COLOR).toBe('1');
    expect(env.CLAUDECODE).toBeUndefined();
  });
});

// node-pty turns the `name` spawn option into the child's TERM only on POSIX
// (unixTerminal.js assigns `env.TERM = name`; the Windows agent computes the
// name and never touches the env), so a child of a PowerShell-launched
// Kangentic sees no TERM at all and capability-detecting TUIs render
// monochrome. The default fills that gap without overriding anything the
// user's environment already carries.
describe('buildSpawnEnv TERM default', () => {
  let savedHostTerm: string | undefined;

  beforeEach(() => {
    // Hermetic: the host shell (Git Bash, CI's Linux runner) may export TERM.
    savedHostTerm = process.env.TERM;
    delete process.env.TERM;
  });

  afterEach(() => {
    if (savedHostTerm === undefined) delete process.env.TERM;
    else process.env.TERM = savedHostTerm;
  });

  it('defaults TERM to xterm-256color when absent (the PowerShell-launch case)', () => {
    expect(buildSpawnEnv(undefined).TERM).toBe('xterm-256color');
  });

  it('treats an empty TERM as absent', () => {
    process.env.TERM = '';
    expect(buildSpawnEnv(undefined).TERM).toBe('xterm-256color');
  });

  it('preserves an inherited TERM verbatim (user environment wins)', () => {
    process.env.TERM = 'screen';
    expect(buildSpawnEnv(undefined).TERM).toBe('screen');
  });

  it('preserves an explicit inputEnv TERM (per-spawn caller choice wins)', () => {
    expect(buildSpawnEnv({ TERM: 'xterm' }).TERM).toBe('xterm');
  });
});

// On Windows Chromium's Crashpad puts its handler pipe in the browser
// process's environment so Kangentic's own children can reach it. A terminal
// that inherited it handed it to every program it started, and an Electron
// program among them (VS Code's `code` CLI) registered with our handler, so
// its crash landed in our database (Sentry DESKTOP-1S).
describe('buildSpawnEnv Crashpad pipe name', () => {
  const pipeKey = 'CHROME_CRASHPAD_PIPE_NAME';
  const pipeName = '\\\\.\\pipe\\crashpad_1234_ABCDEFGHIJKLMNOP';
  let savedHostValue: string | undefined;

  beforeEach(() => {
    savedHostValue = process.env[pipeKey];
    delete process.env[pipeKey];
  });

  afterEach(() => {
    if (savedHostValue === undefined) delete process.env[pipeKey];
    else process.env[pipeKey] = savedHostValue;
  });

  it('drops it when it arrives in inputEnv', () => {
    const env = buildSpawnEnv({ [pipeKey]: pipeName, OTHER: 'kept' });
    expect(env[pipeKey]).toBeUndefined();
    expect(env.OTHER).toBe('kept');
  });

  it('drops the one main inherited, and leaves main its own copy', () => {
    process.env[pipeKey] = pipeName;
    const env = buildSpawnEnv(undefined);
    expect(env[pipeKey]).toBeUndefined();
    expect(process.env[pipeKey]).toBe(pipeName);
  });
});

describe('resolveSpawnCwd', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the cwd unchanged when it exists', () => {
    const existing = os.homedir();
    const result = resolveSpawnCwd({
      requestedCwd: existing,
      shellName: '/bin/bash',
      platform: 'linux',
    });
    expect(result.effectiveCwd).toBe(existing);
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('falls back to home when cwd does not exist', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const result = resolveSpawnCwd({
      requestedCwd: '/does/not/exist',
      shellName: '/bin/bash',
      platform: 'linux',
    });
    expect(result.effectiveCwd).toBe(os.homedir());
  });

  it('emits a pushd fixup for UNC paths under cmd.exe on Windows', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\project',
      shellName: 'cmd.exe',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe(os.homedir());
    expect(result.cwdFixupCommand).toBe('pushd "\\\\server\\share\\project"');
  });

  it('breaks each % out of the quotes in the pushd fixup, so cmd cannot expand it', () => {
    // Measured over \\localhost\C$, the raw form failed with "The system cannot
    // find the path specified", and this form mapped the drive and landed in
    // the folder. Windows collapses the doubled backslash before the %.
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\%TEMP%',
      shellName: 'cmd.exe',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBe('pushd "\\\\server\\share\\\\"^%"TEMP"^%""');
  });

  it('does NOT emit a pushd fixup for UNC paths under PowerShell', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\project',
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe('\\\\server\\share\\project');
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('does NOT emit a pushd fixup on non-Windows platforms', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\project',
      shellName: 'cmd.exe',
      platform: 'linux',
    });
    expect(result.cwdFixupCommand).toBeNull();
  });

  // Windows PowerShell 5.1 treats `[` / `]` in its startup path as wildcards
  // and falls back to $PSHOME, so the agent CLI runs in the wrong folder. The
  // Win32 cwd is still valid, so effectiveCwd is left unchanged and a
  // Set-Location -LiteralPath fixup corrects the provider location.
  it('emits a Set-Location fixup for bracketed paths under powershell on Windows', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe('C:\\Users\\dev\\[foo]\\bar');
    expect(result.cwdFixupCommand).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'");
  });

  it('emits the Set-Location fixup for pwsh too (family-wide)', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: 'pwsh',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'");
  });

  it('matches a full PowerShell 7 exe path (powershell substring in the folder name)', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[foo]\\bar'");
  });

  it('doubles single quotes inside a bracketed path for the fixup', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: "C:\\Users\\dev\\[o'brien]\\bar",
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBe("Set-Location -LiteralPath 'C:\\Users\\dev\\[o''brien]\\bar'");
  });

  it('doubles a curly apostrophe too, which also ends a PowerShell single-quoted string', () => {
    // Measured on pwsh 7.6.6 and Windows PowerShell 5.1.26100, doubling only
    // the ASCII quote left this fixup as a parse error ("The string is missing
    // the terminator"), so the agent ran in the wrong folder.
    const rightSingleQuote = String.fromCodePoint(0x2019);
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: `C:\\Users\\dev\\[Bob${rightSingleQuote}s]\\bar`,
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand)
      .toBe(`Set-Location -LiteralPath 'C:\\Users\\dev\\[Bob${rightSingleQuote}${rightSingleQuote}s]\\bar'`);
  });

  it('emits the Set-Location fixup for a bracketed UNC path under PowerShell', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\[x]',
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe('\\\\server\\share\\[x]');
    expect(result.cwdFixupCommand).toBe("Set-Location -LiteralPath '\\\\server\\share\\[x]'");
  });

  it('does NOT emit a fixup for a nonexistent bracketed cwd (falls back to home)', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    // Mock homedir to a bracket-free placeholder so the assertion is hermetic
    // and does not depend on the host's real home directory.
    vi.spyOn(os, 'homedir').mockReturnValue('C:\\Users\\dev');
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe(os.homedir());
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('does NOT emit a fixup for bracketed paths under cmd.exe (cmd is bracket-safe)', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: 'cmd.exe',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBeNull();
  });

  // A bracketed UNC path under cmd.exe must still take the UNC pushd branch
  // (which precedes the PowerShell bracket branch), not the Set-Location one:
  // cmd cannot use a UNC cwd, and cmd handles brackets fine. This pins the
  // branch precedence so a future reorder can't silently emit Set-Location.
  it('emits the pushd fixup (not Set-Location) for a bracketed UNC path under cmd.exe', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\[x]',
      shellName: 'cmd.exe',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe(os.homedir());
    expect(result.cwdFixupCommand).toBe('pushd "\\\\server\\share\\[x]"');
  });

  // The cmd branch matches on the basename (via isCmdShell), NOT a raw
  // substring: a shell whose PATH merely contains "cmd" (e.g. Cmder's
  // cmder.exe) must not be misclassified as cmd.exe and have its cwd
  // force-replaced with home plus a spurious pushd written into the PTY.
  it('does NOT emit a pushd fixup for a non-cmd shell whose path contains "cmd" (e.g. cmder)', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '\\\\server\\share\\project',
      shellName: 'C:\\tools\\cmder\\cmder.exe',
      platform: 'win32',
    });
    expect(result.effectiveCwd).toBe('\\\\server\\share\\project');
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('does NOT emit a fixup for bracketed paths under bash', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: '/bin/bash',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('does NOT emit a fixup for bracketed paths under WSL', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\[foo]\\bar',
      shellName: 'wsl -d Ubuntu',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('does NOT emit a fixup for a plain (bracket-free) path under PowerShell', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: 'C:\\Users\\dev\\project',
      shellName: 'powershell',
      platform: 'win32',
    });
    expect(result.cwdFixupCommand).toBeNull();
  });

  it('does NOT emit a Set-Location fixup for bracketed paths on non-Windows', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const result = resolveSpawnCwd({
      requestedCwd: '/home/dev/[foo]/bar',
      shellName: 'pwsh',
      platform: 'linux',
    });
    expect(result.cwdFixupCommand).toBeNull();
  });
});

describe('diagnoseSpawnFailure', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the raw posix_spawnp error, with no diagnosis and no fix to try', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => String(p).includes('/bin/bash'));
    const result = diagnoseSpawnFailure({
      err: new Error('posix_spawnp failed: EACCES'),
      shellExe: '/bin/bash',
      effectiveCwd: '/home/user/project',
      originalCwd: '/home/user/project',
    });
    expect(result.errorMessage).toContain('posix_spawnp');
    expect(result.kind).toBe('posix-spawnp');
    expect(result.scrollbackSuffix).toBe('\r\n\x1b[1;31mError: posix_spawnp failed: EACCES\x1b[0m\r\n');
    expect(result.shellExists).toBe(true);
    expect(result.cwdExists).toBe(false);
  });

  it('prints an error of no known shape too, which used to leave a blank terminal', () => {
    const result = diagnoseSpawnFailure({
      err: new Error('ENOENT: no such file'),
      shellExe: '/missing/shell',
      effectiveCwd: '/tmp',
      originalCwd: '/tmp',
    });
    expect(result.kind).toBe('other');
    expect(result.scrollbackSuffix).toContain('Error: ENOENT: no such file');
  });

  it('keeps a multi-line error\'s lines apart in the terminal', () => {
    const result = diagnoseSpawnFailure({ err: new Error('first\nsecond'), shellExe: 'pwsh', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    expect(result.scrollbackSuffix).toContain('first\r\nsecond');
  });

  it('carries the errno code through', () => {
    const err: NodeJS.ErrnoException = new Error('EACCES');
    err.code = 'EACCES';
    err.errno = -13;
    const result = diagnoseSpawnFailure({
      err,
      shellExe: '/bin/bash',
      effectiveCwd: '/tmp',
      originalCwd: '/tmp',
    });
    expect(result.errno).toBe('EACCES');
  });

  it('handles non-Error throwables', () => {
    const result = diagnoseSpawnFailure({
      err: 'weird string error',
      shellExe: '/bin/bash',
      effectiveCwd: '/tmp',
      originalCwd: '/tmp',
    });
    expect(result.errorMessage).toBe('weird string error');
  });

  it('shows a ConPTY whose output never connected as its raw error, from the error main rebuilt off the wire', () => {
    // The host's answer as main sees it: flattened for the wire and rebuilt.
    const spawnError = fromPtyHostError(toPtyHostError(processNotStartedError(-1, 5012, 4870)));
    const result = diagnoseSpawnFailure({
      err: spawnError,
      shellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      effectiveCwd: 'C:\\Users\\dev\\project',
      originalCwd: 'C:\\Users\\dev\\project',
    });
    expect(result.kind).toBe('output-not-connected');
    expect(result.errno).toBe('PTY_OUTPUT_NOT_CONNECTED');
    expect(result.scrollbackSuffix).toContain('Error: Terminal output never connected after 5012 ms, longest pty host stall 4870 ms (ConPTY error code: -1)');
  });

  it('asks this computer\'s disk nothing about a spawn on an SSH host (DESKTOP-5T)', () => {
    const existsSync = vi.spyOn(fs, 'existsSync');
    const result = diagnoseSpawnFailure({
      err: Object.assign(new Error('ENOENT: no such file or directory, mkdir'), { code: 'ENOENT' }),
      shellExe: '$LOGIN_SHELL',
      effectiveCwd: '/home/dev/api',
      originalCwd: '/tmp/shell-folder',
      remote: true,
    });
    expect(existsSync).not.toHaveBeenCalled();
    expect(result.cwdExists).toBeNull();
    expect(result.shellExists).toBeNull();
    expect(result.errno).toBe('ENOENT');
  });

  it('gives a real CreateProcessW failure no kind of its own, and prints it', () => {
    const spawnError = fromPtyHostError(toPtyHostError(processNotStartedError(267, 40, 10)));
    const result = diagnoseSpawnFailure({ err: spawnError, shellExe: 'pwsh', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    expect(result.kind).toBe('other');
    expect(result.scrollbackSuffix).toContain(`Error: ${spawnError.message}`);
    expect(result.errno).toBe('');
  });
});

describe('recordSpawnFailure', () => {
  const launchTags = preflightTagsOf({ agent: 'claude', agentCliVersion: '2.1.302', startPath: 'phone' });

  beforeEach(() => {
    resetLaunchReports();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.mocked(reportHandledError).mockClear();
    vi.mocked(trackEvent).mockClear();
    vi.restoreAllMocks();
  });

  function reportedFor(spawnError: Error): { error: Error; tags: Record<string, string> } {
    const diagnostic = diagnoseSpawnFailure({ err: spawnError, shellExe: 'pwsh', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    recordSpawnFailure({ diagnostic, shellExe: 'pwsh', launchTags });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [error, tags] = vi.mocked(reportHandledError).mock.calls[0];
    return { error: error as Error, tags: tags as Record<string, string> };
  }

  it('reports a ConPTY whose output never connected under its own error type, so it opens its own issue', () => {
    const { error, tags } = reportedFor(fromPtyHostError(toPtyHostError(processNotStartedError(-1, 5012, 4870))));
    expect(error.name).toBe('PtyOutputNotConnectedError');
    expect(error.message).toBe('Terminal output never connected after 5012 ms, longest pty host stall 4870 ms (ConPTY error code: -1)');
    expect(tags).toMatchObject({ source: 'pty_spawn', errno: 'PTY_OUTPUT_NOT_CONNECTED' });
  });

  it('keeps every other spawn failure a plain Error, and tags one with no errno as none', () => {
    const { error, tags } = reportedFor(fromPtyHostError(toPtyHostError(processNotStartedError(267, 40, 10))));
    expect(error.name).toBe('Error');
    expect(error.message).toBe('Cannot create process, error code: 267');
    expect(tags).toMatchObject({ source: 'pty_spawn', errno: 'none' });
  });

  it('names the agent, its version, the start path and the shell', () => {
    const { tags } = reportedFor(fromPtyHostError(toPtyHostError(processNotStartedError(267, 40, 10))));
    expect(tags).toMatchObject({
      stage: 'pty_spawn',
      cause: 'other',
      agent: 'claude',
      agent_cli_version: '2.1.302',
      start_path: 'phone',
      shell: 'pwsh',
    });
  });

  it('reports a cause once per run, so one broken machine cannot use up the quota', () => {
    const diagnostic = diagnoseSpawnFailure({ err: new Error('spawn failed'), shellExe: 'pwsh', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    recordSpawnFailure({ diagnostic, shellExe: 'pwsh', launchTags });
    recordSpawnFailure({ diagnostic, shellExe: 'pwsh', launchTags });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  // The link hub refuses a remote spawn whose host has no link, and the refusal
  // crosses the pty host's transport. It is the host's state, not a defect, so it
  // is counted and never filed, and it spends no key.
  it('counts a spawn the host link refused, files nothing, and still reports a real failure after it', () => {
    const refused = fromPtyHostError(toPtyHostError(new HostUnreachableError('host-a', HOST_NOT_CONNECTED_SENTENCE)));
    expect(refused.name).toBe(HOST_UNREACHABLE_ERROR_NAME);
    expect(isRemoteLinkRefusal(refused)).toBe(true);
    const refusedDiagnostic = diagnoseSpawnFailure({ err: refused, shellExe: 'bash', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    recordSpawnFailure({ diagnostic: refusedDiagnostic, shellExe: 'bash', launchTags, remoteLinkRefusal: isRemoteLinkRefusal(refused) });

    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(reportHandledError).not.toHaveBeenCalled();
    expect(vi.mocked(trackEvent).mock.calls[0][1]).toMatchObject({ source: 'pty_spawn', message: REMOTE_LINK_REFUSAL_MESSAGE });

    const realDiagnostic = diagnoseSpawnFailure({ err: new Error('spawn failed'), shellExe: 'bash', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    recordSpawnFailure({ diagnostic: realDiagnostic, shellExe: 'bash', launchTags });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  // The host service rewrites a refusal to name the host and its last connect's words, and a session
  // whose relay registration was refused fails its spawn with that text.
  it('counts a refused spawn under a fixed sentence, never the host\'s name or ssh\'s words', () => {
    const named = fromPtyHostError(toPtyHostError(new HostUnreachableError(
      'host-a',
      'Lab box is not connected: dev@lab.example.test: Permission denied (publickey).',
    )));
    const diagnostic = diagnoseSpawnFailure({ err: named, shellExe: 'bash', effectiveCwd: '/tmp', originalCwd: '/tmp' });
    recordSpawnFailure({ diagnostic, shellExe: 'bash', launchTags, remoteLinkRefusal: isRemoteLinkRefusal(named) });

    const sent = JSON.stringify(vi.mocked(trackEvent).mock.calls[0][1]);
    expect(sent).toContain(REMOTE_LINK_REFUSAL_MESSAGE);
    expect(sent).not.toContain('Lab box');
    expect(sent).not.toContain('lab.example.test');
  });

  // Sentry DESKTOP-6M: the helper's refusal names the task's id and a pid on the host, and was filed as
  // `cause=other` with that sentence as its message. Each refusal is its own issue, under a fixed message.
  describe('a spawn an SSH host refused', () => {
    const HELPER_LIVE_SENTENCE = 'refused: task 0f3c9a7e-1d2b-4c5e-9f80-1a2b3c4d5e6f already has a live PTY here (pid 48213)';

    function recordHostRefusal(wire: { message: string; code: string }, settle?: (error: Error) => void): void {
      const error = fromPtyHostError(wire);
      settle?.(error);
      const diagnostic = diagnoseSpawnFailure({ err: error, shellExe: 'host-login', effectiveCwd: '/srv/api', originalCwd: '/srv/api', remote: true });
      recordSpawnFailure({ diagnostic, shellExe: 'host-login', launchTags, remoteStep: 'spawn', error });
    }

    it('files a refusal beside a live terminal under its own name and cause, with no task id or pid in either message', () => {
      recordHostRefusal({ message: HELPER_LIVE_SENTENCE, code: SPAWN_REFUSED_LIVE_CODE }, (error) => {
        noteLiveRefusal(error, { outcome: 'still_live', ranForMs: 5_200 });
      });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
      expect(error.name).toBe('RemoteSpawnRefusedLiveError');
      expect(tags).toMatchObject({ cause: 'remote-refused-live', live_refusal: 'still_live', ran_for: '5-30s', remote_step: 'spawn' });
      const counted = vi.mocked(trackEvent).mock.calls[0][1] as Record<string, unknown>;
      for (const sent of [error.message, String(counted.message), JSON.stringify(tags)]) {
        expect(sent).not.toContain('0f3c9a7e');
        expect(sent).not.toContain('48213');
      }
      // The fixed sentence, in both the report and the count.
      expect(error.message).toBe('The host refused the start: the task already has a terminal alive there');
      expect(counted.message).toBe('The host refused the start: the task already has a terminal alive there');
    });

    it('tags a refusal whose one retry was skipped as retry_skipped', () => {
      recordHostRefusal({ message: HELPER_LIVE_SENTENCE, code: SPAWN_REFUSED_LIVE_CODE }, (error) => {
        noteLiveRefusal(error, { outcome: 'retry_skipped', ranForMs: 300 });
      });

      const [, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
      expect(tags.live_refusal).toBe('retry_skipped');
    });

    // Without it the next event cannot say whether the kill was never sent or was not enough (Sentry DESKTOP-6S).
    it('says what had been sent to a terminal the app had let go of, and nothing when there was none', () => {
      recordHostRefusal({ message: HELPER_LIVE_SENTENCE, code: SPAWN_REFUSED_LIVE_CODE }, (error) => {
        noteLiveRefusal(error, { outcome: 'let_go_outlived', ranForMs: 5_200, oldKill: 'over_10m' });
      });

      const [, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
      expect(tags).toMatchObject({ live_refusal: 'let_go_outlived', old_kill: 'over_10m' });
    });

    it('tags a refusal nothing settled as not_settled, with no ran_for', () => {
      recordHostRefusal({ message: HELPER_LIVE_SENTENCE, code: SPAWN_REFUSED_LIVE_CODE });

      const [, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
      expect(tags.live_refusal).toBe('not_settled');
      expect(tags).not.toHaveProperty('ran_for');
      expect(tags).not.toHaveProperty('old_kill');
    });

    it('files a refusal by a retiring program apart from one beside a live terminal', () => {
      recordHostRefusal({ message: 'refused: this program is exiting so the app can start its own version', code: SPAWN_REFUSED_RETIRING_CODE });

      const [error, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
      expect(error.name).toBe('RemoteSpawnRefusedRetiringError');
      expect(tags.cause).toBe('remote-refused-retiring');
      expect(tags).not.toHaveProperty('live_refusal');
      const counted = vi.mocked(trackEvent).mock.calls[0][1] as Record<string, unknown>;
      expect(error.message).toBe('The host refused the start: its program is exiting for the app\'s own version');
      expect(counted.message).toBe('The host refused the start: its program is exiting for the app\'s own version');
    });
  });

  it('still files a pty host that timed out on a spawn, which is ours to look at', () => {
    const timeout = new Error('The pty host did not answer');
    timeout.name = 'PtyHostTimeoutError';
    expect(isRemoteLinkRefusal(timeout)).toBe(false);
  });

  // Sentry DESKTOP-69: a resume's spawn request timed out after 15 s and read
  // `cause=other`, with nothing to say whether the host was held, the fork hung,
  // or main's own timer fired late.
  describe('a spawn the pty host did not answer', () => {
    function timedOutSpawn(options: { timerLateMs: number; hostHeld: boolean | null }): { error: PtyHostTimeoutError; answer: (value: PtyHostLateAnswer) => void } {
      const error = new PtyHostTimeoutError('spawn');
      let answer: (value: PtyHostLateAnswer) => void = () => undefined;
      noteTimeoutFacts(error, {
        method: 'spawn',
        timerLateMs: options.timerLateMs,
        hostHeld: () => options.hostHeld,
        lateAnswer: new Promise<PtyHostLateAnswer>((resolve) => { answer = resolve; }),
        execQueue: null,
      });
      return { error, answer };
    }

    function recordTimeout(error: Error): void {
      const diagnostic = diagnoseSpawnFailure({ err: error, shellExe: 'bash', effectiveCwd: '/tmp', originalCwd: '/tmp' });
      recordSpawnFailure({ diagnostic, shellExe: 'bash', launchTags, error });
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      shuttingDown.value = false;
    });

    it('sends nothing when the quit starts before the outcome settles',async () => {
      const { error, answer } = timedOutSpawn({ timerLateMs: 0, hostHeld: null });
      recordTimeout(error);
      shuttingDown.value = true;
      answer({ outcome: 'late', answeredAfterMs: 22_000 });
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('waits for the late answer and the watchdog settle, then reports host_timeout with the method, timer lateness and outcome', async () => {
      const { error, answer } = timedOutSpawn({ timerLateMs: 7_200, hostHeld: false });
      recordTimeout(error);
      // Counted at once; filed only at the outcome.
      expect(trackEvent).toHaveBeenCalledTimes(1);
      expect(reportHandledError).not.toHaveBeenCalled();

      answer({ outcome: 'late', answeredAfterMs: 22_000 });
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS - 1);
      expect(reportHandledError, 'the watchdog line may still be on its way').not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const [sent, tags] = vi.mocked(reportHandledError).mock.calls[0];
      expect((sent as Error).name).toBe('PtyHostTimeoutError');
      expect((sent as Error).message).toBe('The pty host did not answer spawn in time');
      expect(tags).toMatchObject({
        source: 'pty_spawn',
        stage: 'pty_spawn',
        cause: 'host_timeout',
        host_method: 'spawn',
        timer_late: '5-30s',
        host_answered: 'late',
        host_answered_after: '15-30',
        host_held: 'no',
      });
    });

    it('says none came and the host was held when the bound passes with a watchdog line', async () => {
      const { error, answer } = timedOutSpawn({ timerLateMs: 20, hostHeld: true });
      recordTimeout(error);
      answer({ outcome: 'none', answeredAfterMs: null });
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);

      expect(vi.mocked(reportHandledError).mock.calls[0][1]).toMatchObject({
        cause: 'host_timeout',
        timer_late: 'on_time',
        host_answered: 'none',
        host_answered_after: 'none',
        host_held: 'yes',
      });
    });

    it('claims its key at the timeout, so a second timeout while the first waits sends nothing', async () => {
      const first = timedOutSpawn({ timerLateMs: 0, hostHeld: null });
      const second = timedOutSpawn({ timerLateMs: 0, hostHeld: null });
      recordTimeout(first.error);
      recordTimeout(second.error);
      first.answer({ outcome: 'host_exited', answeredAfterMs: null });
      second.answer({ outcome: 'late', answeredAfterMs: 1_000 });
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reportHandledError).mock.calls[0][1]).toMatchObject({ host_answered: 'host_exited', host_held: 'unknown' });
    });

    it('reports a host that exited before it answered as host_exited, at once', () => {
      recordTimeout(new PtyHostExitedError());
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const [sent, tags] = vi.mocked(reportHandledError).mock.calls[0];
      expect((sent as Error).name).toBe('PtyHostExitedError');
      expect(tags).toMatchObject({ cause: 'host_exited' });
      expect(tags).not.toHaveProperty('host_method');
    });
  });

  it('names a host registration that failed as the host\'s, not this computer\'s shell or folder (DESKTOP-5T)', () => {
    const hostLaunchTags = preflightTagsOf({ agent: 'claude', agentCliVersion: '2.1.302', startPath: 'resume', place: 'ssh' });
    const diagnostic = diagnoseSpawnFailure({
      err: Object.assign(new Error('ENOENT: no such file or directory, mkdir'), { code: 'ENOENT' }),
      shellExe: '$LOGIN_SHELL',
      effectiveCwd: '/home/dev/api',
      originalCwd: '/tmp/shell-folder',
      remote: true,
    });
    recordSpawnFailure({ diagnostic, shellExe: '$LOGIN_SHELL', launchTags: hostLaunchTags, remoteStep: 'register' });

    expect(vi.mocked(reportHandledError).mock.calls[0][1]).toMatchObject({
      stage: 'pty_spawn',
      place: 'ssh',
      shell: 'host_login',
      shellExists: 'unknown',
      cwdExists: 'unknown',
      remote_step: 'register',
      errno: 'ENOENT',
    });
    expect(vi.mocked(trackEvent).mock.calls[0][1]).toMatchObject({ shell: 'host_login', shellExists: 'unknown', cwdExists: 'unknown' });
  });

  // Sentry DESKTOP-78: the relay's registration (`writeFiles`) waited out its 30 s on a link that was up,
  // and the report read `cause=other` with none of the wait's facts, grouped with every plain spawn failure.
  it('files a host request nobody answered at a host step under its own name, with the call, the wait and the link', () => {
    const hostLaunchTags = preflightTagsOf({ agent: 'codex', agentCliVersion: '0.50.0', startPath: 'startup_recovery', place: 'ssh' });
    const error = new HostRequestUnansweredError('Host request writeFiles got no answer within 30 s', 'no_answer');
    noteHostRequestWait(error, { method: 'writeFiles', waitedMs: 30_400, linkState: 'connected' });
    const diagnostic = diagnoseSpawnFailure({ err: error, shellExe: '$LOGIN_SHELL', effectiveCwd: '/home/dev/api', originalCwd: '/tmp/shell-folder', remote: true });
    recordSpawnFailure({ diagnostic, shellExe: '$LOGIN_SHELL', launchTags: hostLaunchTags, remoteStep: 'register', error });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [sent, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
    expect(sent.name).toBe('RemoteHostNoAnswerError');
    expect(sent.message).toBe('A host request got no answer within its wait');
    expect(tags).toMatchObject({
      stage: 'pty_spawn',
      cause: 'host_no_answer',
      host_method: 'writeFiles',
      ran_for: '30-60',
      link_state: 'connected',
      remote_step: 'register',
      errno: 'HOST_NO_ANSWER',
    });
    // The count is kept.
    expect(vi.mocked(trackEvent).mock.calls[0][1]).toMatchObject({ source: 'pty_spawn', errno: 'HOST_NO_ANSWER' });
  });

  it('files a host step whose answer a drop lost under its own name, with what the link knew of it', () => {
    const hostLaunchTags = preflightTagsOf({ agent: 'codex', agentCliVersion: '0.50.0', startPath: 'startup_recovery', place: 'ssh' });
    const error = new HostRequestUnansweredError('the host\'s answer to spawn was lost when the link dropped', 'reply_lost', { hostGap: 'yes', hostTookRequest: 'yes' });
    noteHostRequestWait(error, { method: 'spawn', waitedMs: 1_400, linkState: 'dropped' });
    const diagnostic = diagnoseSpawnFailure({ err: error, shellExe: '$LOGIN_SHELL', effectiveCwd: '/home/dev/api', originalCwd: '/tmp/shell-folder', remote: true });
    recordSpawnFailure({ diagnostic, shellExe: '$LOGIN_SHELL', launchTags: hostLaunchTags, remoteStep: 'spawn', error });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [sent, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
    expect(sent.name).toBe('RemoteHostReplyLostError');
    expect(sent.message).toBe('A host request lost its answer to a drop of the link');
    expect(tags).toMatchObject({
      cause: 'host_reply_lost',
      errno: 'HOST_REPLY_LOST',
      host_method: 'spawn',
      host_gap: 'yes',
      host_took_request: 'yes',
      remote_step: 'spawn',
    });
  });

  it('does not file a no-answer error under the host name for a local spawn, which has no host step', () => {
    const error = new HostRequestUnansweredError('Host request writeFiles got no answer within 30 s', 'no_answer');
    noteHostRequestWait(error, { method: 'writeFiles', waitedMs: 30_400, linkState: 'connected' });
    const diagnostic = diagnoseSpawnFailure({ err: error, shellExe: '/bin/bash', effectiveCwd: '/tmp', originalCwd: '/tmp', remote: false });
    recordSpawnFailure({ diagnostic, shellExe: '/bin/bash', launchTags, error });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [sent, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
    expect(sent.name).not.toBe('RemoteHostNoAnswerError');
    expect(tags.cause).not.toBe('host_no_answer');
    expect(tags).not.toHaveProperty('host_method');
    expect(tags).not.toHaveProperty('link_state');
  });

  it('files a no-answer error a registration wrapped as its cause under the host name, with the explicit errno', () => {
    const hostLaunchTags = preflightTagsOf({ agent: 'codex', agentCliVersion: '0.50.0', startPath: 'startup_recovery', place: 'ssh' });
    const noAnswer = new HostRequestUnansweredError('Host request writeFiles got no answer within 30 s', 'no_answer');
    noteHostRequestWait(noAnswer, { method: 'writeFiles', waitedMs: 30_400, linkState: 'connected' });
    const wrapper = new Error('registration failed', { cause: noAnswer });
    const diagnostic = diagnoseSpawnFailure({ err: wrapper, shellExe: '$LOGIN_SHELL', effectiveCwd: '/home/dev/api', originalCwd: '/tmp/shell-folder', remote: true });
    // The wrapper carries no code, so only the explicit errno can name it.
    expect(diagnostic.errno).toBeFalsy();
    recordSpawnFailure({ diagnostic, shellExe: '$LOGIN_SHELL', launchTags: hostLaunchTags, remoteStep: 'register', error: wrapper });

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const [sent, tags] = vi.mocked(reportHandledError).mock.calls[0] as [Error, Record<string, string>];
    expect(sent.name).toBe('RemoteHostNoAnswerError');
    expect(tags).toMatchObject({
      cause: 'host_no_answer',
      host_method: 'writeFiles',
      ran_for: '30-60',
      link_state: 'connected',
      remote_step: 'register',
      errno: 'HOST_NO_ANSWER',
    });
  });

  it('keeps a pty host timeout as host_timeout when its cause is also a no-answer error, never the host name', async () => {
    vi.useFakeTimers();
    try {
      const hostLaunchTags = preflightTagsOf({ agent: 'codex', agentCliVersion: '0.50.0', startPath: 'startup_recovery', place: 'ssh' });
      // Matches both: hostRequestCauseOf reads the bare PtyHostTimeoutError, isHostNoAnswerError reads its cause.
      const noAnswer = new HostRequestUnansweredError('Host request spawn got no answer within 30 s', 'no_answer');
      const error = Object.assign(new PtyHostTimeoutError('spawn'), { cause: noAnswer });
      const diagnostic = diagnoseSpawnFailure({ err: error, shellExe: '$LOGIN_SHELL', effectiveCwd: '/home/dev/api', originalCwd: '/tmp/shell-folder', remote: true });
      recordSpawnFailure({ diagnostic, shellExe: '$LOGIN_SHELL', launchTags: hostLaunchTags, remoteStep: 'spawn', error });
      await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS * 2);

      const sentNames = vi.mocked(reportHandledError).mock.calls.map((call) => (call[0] as Error).name);
      expect(sentNames).not.toContain('RemoteHostNoAnswerError');
      expect(sentNames).toEqual(['PtyHostTimeoutError']);
      expect(vi.mocked(reportHandledError).mock.calls[0][1]).toMatchObject({ cause: 'host_timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches only a wait that ran out on a link that was up, bare or wrapped, never a down or stopped link', () => {
    const noAnswer = new HostRequestUnansweredError('no answer', 'no_answer');
    expect(isHostNoAnswerError(noAnswer)).toBe(true);
    expect(isHostNoAnswerError(new Error('wrapped', { cause: noAnswer }))).toBe(true);
    expect(isHostNoAnswerError(new HostRequestUnansweredError('down', 'link_down'))).toBe(false);
    expect(isHostNoAnswerError(new HostRequestUnansweredError('stopped', 'link_stopped'))).toBe(false);
    // The copy rebuilt by the pty host's transport carries only the name and code.
    const crossed = Object.assign(new Error('no answer'), { name: 'HostRequestUnansweredError', code: 'HOST_NO_ANSWER' });
    expect(isHostNoAnswerError(crossed)).toBe(true);
  });

  it('sends no path to either service, whatever the shell setting holds', () => {
    const shellExe = '/Users/dev/.nix-profile/bin/zsh';
    const diagnostic = diagnoseSpawnFailure({ err: new Error('spawn failed'), shellExe, effectiveCwd: '/tmp', originalCwd: '/tmp' });
    recordSpawnFailure({ diagnostic, shellExe, launchTags });

    const [, analytics] = vi.mocked(trackEvent).mock.calls[0];
    expect(analytics).toMatchObject({ shell: 'zsh' });
    expect(analytics).not.toHaveProperty('shellArgs');
    const sent = JSON.stringify([analytics, vi.mocked(reportHandledError).mock.calls[0][1]]);
    expect(sent).not.toContain('/Users/dev');
  });
});
