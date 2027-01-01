/**
 * What a spawn types into a shell. A line past the kernel's canonical limit loses
 * its tail and its Enter while the shell is still starting, so the agent never
 * starts (TYPED_LINE_BYTE_BUDGET). `typed-launch-round-trip.test.ts` runs these
 * lines through real shells; this file pins the choice per shell and platform,
 * including the ones CI has no shell for.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import type { FolderAccountSupport } from '../../src/main/accounts/account-support';
import {
  buildEnvReassertPrelude,
  buildTypedLaunch,
  CMD_COMMAND_LINE_LIMIT,
  CMD_TYPED_LINE_BYTE_BUDGET,
  cmdWouldActOn,
  commandFitsShell,
  commandLineLimit,
  launchRefusal,
  LINUX_ARGUMENT_BYTE_LIMIT,
  shellArgumentValues,
  TYPED_LINE_BYTE_BUDGET,
  WINDOWS_COMMAND_LINE_LIMIT,
  type TypedLaunchInput,
} from '../../src/main/pty/spawn/typed-launch';
import {
  AgentBatchShimUnresolvedError,
  AgentCommandTooLongError,
  type AgentStartRefusedError,
} from '../../src/main/pty/spawn/agent-start-refused';
import { directLaunchOfBatchShim, type BatchShimGiveUpDetail } from '../../src/main/agent/shared/npm-shim-target';
import { npmCmdShim } from '../fixtures/npm-shim-fixtures';
import { classifyLaunchOutput } from '../../src/main/pty/agent-launch-report';
import { buildSpawnClearPrelude, quoteArg } from '../../src/main/shared/paths';
import { accountHomeEnvOf } from '../../src/main/pty/spawn/account-home-env';
import type { AgentParser } from '../../src/shared/types';

const SESSION_DIRECTORY = path.join(path.sep, 'projects', 'demo', '.kangentic', 'sessions', 'session-1');
const CMD_SHELL = 'C:\\Windows\\System32\\cmd.exe';
const NO_SHIM = (): null => null;

/** A command of `bytes` bytes, in single-byte text. */
function commandOfBytes(bytes: number): string {
  return `agent ${'x'.repeat(bytes - 'agent '.length)}`;
}

// Sentry DESKTOP-4R. The real-shell round trip is in typed-launch-round-trip.test.ts; this pins the
// shells and platforms CI has no shell for, which must get no line at all.
describe('buildEnvReassertPrelude', () => {
  const ACCOUNT_ENV = { CLAUDE_CONFIG_DIR: '/home/dev/.config/kangentic/accounts/claude/account two' };

  it('exports each variable for a POSIX shell and sets it globally for fish, quoted', () => {
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, '/bin/bash', 'linux')).toBe(
      `export CLAUDE_CONFIG_DIR=${quoteArg(ACCOUNT_ENV.CLAUDE_CONFIG_DIR, '/bin/bash')}; `,
    );
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, '/bin/zsh', 'darwin')).toBe(
      `export CLAUDE_CONFIG_DIR=${quoteArg(ACCOUNT_ENV.CLAUDE_CONFIG_DIR, '/bin/zsh')}; `,
    );
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, '/usr/bin/fish', 'linux')).toBe(
      `set -gx CLAUDE_CONFIG_DIR ${quoteArg(ACCOUNT_ENV.CLAUDE_CONFIG_DIR, '/usr/bin/fish')}; `,
    );
  });

  it('types nothing on Windows, for nushell or PowerShell, or with no variables', () => {
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, 'bash', 'win32')).toBe('');
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, 'wsl -d Ubuntu', 'win32')).toBe('');
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, '/usr/bin/nu', 'linux')).toBe('');
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, '/usr/bin/pwsh', 'linux')).toBe('');
    expect(buildEnvReassertPrelude(ACCOUNT_ENV, '/bin/tcsh', 'linux')).toBe('');
    expect(buildEnvReassertPrelude(undefined, '/bin/bash', 'linux')).toBe('');
  });

  it('skips a name a shell would not read as a variable', () => {
    expect(buildEnvReassertPrelude({ 'BAD NAME': 'x', 'A;B': 'y', GOOD_NAME: 'z' }, '/bin/bash', 'linux')).toBe('export GOOD_NAME=z; ');
  });

  it('exports for sh, dash and ksh too', () => {
    for (const shell of ['/bin/sh', '/usr/bin/dash', '/usr/bin/ksh']) {
      expect(buildEnvReassertPrelude(ACCOUNT_ENV, shell, 'linux')).toBe(
        `export CLAUDE_CONFIG_DIR=${quoteArg(ACCOUNT_ENV.CLAUDE_CONFIG_DIR, shell)}; `,
      );
    }
  });

  it('keeps a run of spaces and a leading space exactly', () => {
    const value = '/home/dev/my  accounts/ x';
    const literal = "export CLAUDE_CONFIG_DIR='/home/dev/my  accounts/ x'; ";
    expect(buildEnvReassertPrelude({ CLAUDE_CONFIG_DIR: value }, '/bin/bash', 'linux')).toBe(literal);
    expect(buildEnvReassertPrelude({ CLAUDE_CONFIG_DIR: value }, '/bin/bash', 'linux')).toBe(
      `export CLAUDE_CONFIG_DIR=${quoteArg(value, '/bin/bash', { multiline: true })}; `,
    );
    expect(buildEnvReassertPrelude({ CLAUDE_CONFIG_DIR: value }, '/usr/bin/fish', 'linux')).toBe(
      "set -gx CLAUDE_CONFIG_DIR '/home/dev/my  accounts/ x'; ",
    );
  });

  it('quotes a value with a single quote so it round-trips', () => {
    expect(buildEnvReassertPrelude({ NOTE: "it's" }, '/bin/bash', 'linux')).toBe("export NOTE='it'\\''s'; ");
    const fish = buildEnvReassertPrelude({ NOTE: "it's" }, '/usr/bin/fish', 'linux');
    expect(fish).toBe(`set -gx NOTE ${quoteArg("it's", '/usr/bin/fish', { multiline: true })}; `);
    expect(fish).toBe("set -gx NOTE 'it\\'s'; ");
  });

  it('skips a value with a line break and still emits the others', () => {
    const prelude = buildEnvReassertPrelude(
      { LF_VAR: 'a\nb', CR_VAR: 'a\rb', KEPT_ONE: '/x', KEPT_TWO: '/y' },
      '/bin/bash',
      'linux',
    );
    expect(prelude).toBe('export KEPT_ONE=/x; export KEPT_TWO=/y; ');
  });

  it('runs after the clear prelude and before the command', () => {
    const launch = buildTypedLaunch({
      command: 'claude --resume abc',
      shell: '/bin/bash',
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'linux',
      batchShimLaunch: NO_SHIM,
      reassertEnv: { CLAUDE_CONFIG_DIR: '/accounts/claude/2' },
    });
    expect(launch.typedLine).toBe(`${buildSpawnClearPrelude('/bin/bash')}export CLAUDE_CONFIG_DIR=/accounts/claude/2; claude --resume abc`);
  });
});

describe('accountHomeEnvOf', () => {
  const folderAdapter = { name: 'agent', accounts: { kind: 'folder', homeEnvVars: ['AGENT_HOME'] } } as unknown as AgentParser;

  it('picks the adapter\'s home variables the spawn sets, and nothing else', () => {
    expect(accountHomeEnvOf({ agentParser: folderAdapter, env: { AGENT_HOME: '/accounts/agent/2', OTHER: 'x' } })).toEqual({ AGENT_HOME: '/accounts/agent/2' });
  });

  it('is undefined for the agent\'s own login, an agent with no folder accounts, or no adapter', () => {
    expect(accountHomeEnvOf({ agentParser: folderAdapter, env: { OTHER: 'x' } })).toBeUndefined();
    const keyFileAdapter = { name: 'keys', accounts: { kind: 'key-file', keyEnvVars: ['AGENT_HOME'] } } as unknown as AgentParser;
    expect(accountHomeEnvOf({ agentParser: keyFileAdapter, env: { AGENT_HOME: 'k' } })).toBeUndefined();
    expect(accountHomeEnvOf({ agentParser: undefined, env: { AGENT_HOME: 'x' } })).toBeUndefined();
    expect(accountHomeEnvOf({ agentParser: folderAdapter, env: undefined })).toBeUndefined();
  });

  it('returns exactly the home variables of every real folder adapter', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-home-env-'));
    try {
      const folderAdapters = agentRegistry.list()
        .flatMap((name) => agentRegistry.get(name) ?? [])
        .filter((adapter) => adapter.accounts?.kind === 'folder');
      expect(folderAdapters.length).toBeGreaterThan(0);
      for (const adapter of folderAdapters) {
        const support = adapter.accounts as FolderAccountSupport;
        const env = support.accountEnv(path.join(base, 'account'), path.join(base, 'home'));
        const parser = adapter as unknown as AgentParser;
        const expected = Object.fromEntries(support.homeEnvVars.map((name) => [name, env[name]]));
        expect({ agent: adapter.name, picked: accountHomeEnvOf({ agentParser: parser, env }) })
          .toEqual({ agent: adapter.name, picked: expected });

        // Only the first home variable set: just that one comes back.
        const [first] = support.homeEnvVars;
        expect(accountHomeEnvOf({ agentParser: parser, env: { [first]: env[first] } })).toEqual({ [first]: env[first] });
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('commandLineLimit', () => {
  const nativeProgram = 'C:\\Users\\dev\\.local\\bin\\claude.exe';
  const shim = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.CMD';

  it('reads the process limit for a native program, and for an npm `.ps1` or sh sibling', () => {
    expect(commandLineLimit({ program: nativeProgram, shell: 'powershell', platform: 'win32' })).toBe(WINDOWS_COMMAND_LINE_LIMIT);
    expect(commandLineLimit({ program: 'C:\\npm\\claude.ps1', shell: 'pwsh', platform: 'win32' })).toBe(WINDOWS_COMMAND_LINE_LIMIT);
    expect(commandLineLimit({ program: 'C:\\npm\\claude', shell: 'C:\\Program Files\\Git\\bin\\bash.exe', platform: 'win32' })).toBe(WINDOWS_COMMAND_LINE_LIMIT);
  });

  it('reads cmd.exe\'s limit for a batch shim under any shell, and for any program under cmd.exe', () => {
    expect(commandLineLimit({ program: shim, shell: 'powershell', platform: 'win32' })).toBe(CMD_COMMAND_LINE_LIMIT);
    expect(commandLineLimit({ program: shim, shell: 'C:\\Program Files\\Git\\bin\\bash.exe', platform: 'win32' })).toBe(CMD_COMMAND_LINE_LIMIT);
    expect(commandLineLimit({ program: nativeProgram, shell: 'cmd.exe', platform: 'win32' })).toBe(CMD_COMMAND_LINE_LIMIT);
  });

  it('reads none on POSIX or in a WSL distro, which have no limit in characters', () => {
    expect(commandLineLimit({ program: '/usr/local/bin/claude', shell: '/bin/bash', platform: 'linux' })).toBeNull();
    expect(commandLineLimit({ program: '/usr/local/bin/claude', shell: '/bin/zsh', platform: 'darwin' })).toBeNull();
    expect(commandLineLimit({ program: '/usr/local/bin/claude', shell: 'wsl -d Ubuntu', platform: 'win32' })).toBeNull();
  });
});

describe('commandFitsShell', () => {
  const head = '"C:\\Users\\dev\\.local\\bin\\claude.exe"';
  const commandOf = (length: number): string => `${head} ${'x'.repeat(length - head.length - 1)}`;

  it('fits at the limit, and refuses one past it', () => {
    expect(commandFitsShell({ command: commandOf(WINDOWS_COMMAND_LINE_LIMIT), shell: 'powershell', platform: 'win32' })).toBe(true);
    expect(commandFitsShell({ command: commandOf(WINDOWS_COMMAND_LINE_LIMIT + 1), shell: 'powershell', platform: 'win32' })).toBe(false);
  });

  it('reads the head through its quotes, and past spaces in its path', () => {
    const shimCommand = (length: number, quote: string): string => {
      const quotedHead = `${quote}C:\\Program Files\\npm\\claude.cmd${quote}`;
      return `${quotedHead} ${'x'.repeat(length - quotedHead.length - 1)}`;
    };
    for (const quote of ['"', '\'']) {
      expect(commandFitsShell({ command: shimCommand(CMD_COMMAND_LINE_LIMIT, quote), shell: 'powershell', platform: 'win32' })).toBe(true);
      expect(commandFitsShell({ command: shimCommand(CMD_COMMAND_LINE_LIMIT + 1, quote), shell: 'powershell', platform: 'win32' })).toBe(false);
    }
  });

  it('counts a PowerShell escape once: it is spent before the process starts', () => {
    const escapedNewlines = '`n'.repeat(WINDOWS_COMMAND_LINE_LIMIT / 2);
    const command = `${head} ${escapedNewlines}`;
    expect(command.length).toBeGreaterThan(WINDOWS_COMMAND_LINE_LIMIT);
    expect(commandFitsShell({ command, shell: 'pwsh', platform: 'win32' })).toBe(true);
  });

  it('counts a double quote twice under Git Bash, where it reaches the program as \\"', () => {
    const quotes = '"'.repeat(WINDOWS_COMMAND_LINE_LIMIT / 2 + 1);
    expect(commandFitsShell({ command: `claude ${quotes}`, shell: 'C:\\Program Files\\Git\\bin\\bash.exe', platform: 'win32' })).toBe(false);
  });

  it('counts a cmd.exe command as written, its `%` escapes included', () => {
    const command = `claude ${'"^%"'.repeat(CMD_COMMAND_LINE_LIMIT / 4 + 1)}`;
    expect(commandFitsShell({ command, shell: 'cmd.exe', platform: 'win32' })).toBe(false);
  });

  it('leaves the terminating NUL out of what a process can take', () => {
    expect(WINDOWS_COMMAND_LINE_LIMIT).toBe(32_766);
  });

  it('reads a batch shim past an apostrophe a POSIX shell quoted', () => {
    const quotedHead = "'C:\\Users\\O'\\''Brien\\npm\\claude.cmd'";
    const command = `${quotedHead} ${'x'.repeat(CMD_COMMAND_LINE_LIMIT)}`;
    expect(commandFitsShell({ command, shell: 'C:\\Program Files\\Git\\bin\\bash.exe', platform: 'win32' })).toBe(false);
  });

  it('holds a Linux launch and a WSL distro to one argument\'s bytes, in multi-byte text', () => {
    const fits = `claude ${'x'.repeat(LINUX_ARGUMENT_BYTE_LIMIT - 'claude '.length)}`;
    const threeByteText = `claude ${'界'.repeat(LINUX_ARGUMENT_BYTE_LIMIT / 3)}`;
    expect(commandFitsShell({ command: fits, shell: '/bin/bash', platform: 'linux' })).toBe(true);
    expect(commandFitsShell({ command: `${fits}x`, shell: '/bin/bash', platform: 'linux' })).toBe(false);
    expect(commandFitsShell({ command: threeByteText, shell: '/bin/bash', platform: 'linux' })).toBe(false);
    expect(commandFitsShell({ command: threeByteText, shell: 'wsl -d Ubuntu', platform: 'win32' })).toBe(false);
  });

  it('never refuses on macOS, which has no limit per argument', () => {
    expect(commandFitsShell({ command: commandOf(LINUX_ARGUMENT_BYTE_LIMIT * 2), shell: '/bin/zsh', platform: 'darwin' })).toBe(true);
  });
});

describe('buildTypedLaunch', () => {
  it('types a command within the budget as it is, with no launcher', () => {
    const launch = buildTypedLaunch({
      command: 'claude --resume abc',
      shell: '/bin/zsh',
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.typedLine).toBe('clear; claude --resume abc');
    expect(launch.launcher).toBeNull();
    expect(launch.typedLineBytes).toBe('clear; claude --resume abc\r'.length);
  });

  it('holds the budget at the exact byte, Enter and prelude included', () => {
    const overhead = 'clear; \r'.length;
    const atBudget = buildTypedLaunch({
      command: commandOfBytes(TYPED_LINE_BYTE_BUDGET - overhead),
      shell: '/bin/zsh',
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(atBudget.typedLineBytes).toBe(TYPED_LINE_BYTE_BUDGET);
    expect(atBudget.launcher).toBeNull();

    const overBudget = buildTypedLaunch({
      command: commandOfBytes(TYPED_LINE_BYTE_BUDGET - overhead + 1),
      shell: '/bin/zsh',
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(overBudget.launcher).not.toBeNull();
    expect(overBudget.typedLineBytes).toBeLessThan(TYPED_LINE_BYTE_BUDGET);
  });

  it('counts bytes, not characters: multi-byte text past the budget in bytes alone moves to a file', () => {
    // 500 characters, 1000 bytes.
    const command = `agent ${'é'.repeat(500)}`;
    expect(command.length).toBeLessThan(TYPED_LINE_BYTE_BUDGET);
    const launch = buildTypedLaunch({
      command,
      shell: '/bin/zsh',
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.launcher?.contents).toBe(`${command}\n`);
  });

  it.each([
    { shell: '/bin/zsh', fileName: 'launch.sh', statement: 'clear; eval "$(cat' },
    { shell: '/bin/bash', fileName: 'launch.sh', statement: 'clear; eval "$(cat' },
    { shell: '/bin/dash', fileName: 'launch.sh', statement: 'clear; eval "$(cat' },
    { shell: '/usr/bin/fish', fileName: 'launch.fish', statement: 'clear; source' },
    { shell: '/opt/homebrew/bin/nu', fileName: 'launch.nu', statement: 'clear; source' },
    { shell: '/usr/local/bin/pwsh', fileName: 'launch.ps1', statement: 'Clear-Host; .' },
  ])('runs $fileName from $shell with its own statement', ({ shell, fileName, statement }) => {
    const launch = buildTypedLaunch({
      command: commandOfBytes(2000),
      shell,
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'linux',
      batchShimLaunch: NO_SHIM,
    });
    // A Linux platform joins with POSIX separators on every computer, since its folder is an SSH host's.
    expect(launch.launcher?.filePath).toBe(path.posix.join(SESSION_DIRECTORY, fileName));
    expect(launch.typedLine.startsWith(`${statement} `)).toBe(true);
    expect(launch.typedLine).toContain(fileName);
  });

  it('puts the command in the file adapted for its shell, without the prelude', () => {
    const quotedHead = `"/opt/homebrew/opt/node@22/bin/agent"`;
    const command = `${quotedHead} ${'x'.repeat(2000)}`;
    const launch = buildTypedLaunch({
      command,
      shell: '/opt/homebrew/bin/nu',
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.launcher?.contents).toBe(`^${command}\n`);
  });

  it('keeps a run of spaces in the path it sources', () => {
    const directory = path.join(path.sep, 'projects', 'two  spaces', 'session-1');
    const launch = buildTypedLaunch({
      command: commandOfBytes(2000),
      shell: '/bin/zsh',
      sessionDirectory: directory,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.typedLine).toContain('two  spaces');
  });

  it('stays under the budget on every shell family with a long project path', () => {
    const longDirectory = path.join(path.sep, 'p'.repeat(300), '.kangentic', 'sessions', 'd1e2f3a4-0000-4000-8000-000000000000');
    for (const shell of ['/bin/zsh', '/bin/bash', '/usr/bin/fish', '/usr/bin/nu', '/usr/bin/pwsh']) {
      const launch = buildTypedLaunch({
        command: commandOfBytes(5000),
        shell,
        sessionDirectory: longDirectory,
        platform: 'linux',
        batchShimLaunch: NO_SHIM,
      });
      expect(launch.typedLineBytes, shell).toBeLessThan(TYPED_LINE_BYTE_BUDGET);
    }
  });

  it('sources the path the distro sees from a WSL shell, and writes the Windows path', () => {
    const windowsDirectory = 'C:\\Users\\dev\\project\\.kangentic\\sessions\\session-1';
    const launch = buildTypedLaunch({
      command: commandOfBytes(5000),
      shell: 'wsl -d Ubuntu',
      sessionDirectory: windowsDirectory,
      platform: 'win32',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.launcher?.filePath.startsWith('C:')).toBe(true);
    expect(launch.typedLine).toBe('clear; eval "$(cat /mnt/c/Users/dev/project/.kangentic/sessions/session-1/launch.sh)"');
  });

  describe('a WSL shell with a session folder on a Windows share', () => {
    // Backslash paths on purpose: these are Windows UNC names. The code under
    // test reads either slash, so they hold on a POSIX runner too.
    const WSL_FOLDER_SUFFIX = 'home\\dev\\p\\.kangentic\\sessions\\s';

    function launchFor(shell: string, sessionDirectory: string) {
      return buildTypedLaunch({
        command: commandOfBytes(5000),
        shell,
        sessionDirectory,
        platform: 'win32',
        batchShimLaunch: NO_SHIM,
      });
    }

    it('types the whole command when the folder is on a plain network share', () => {
      const launch = launchFor('wsl -d Ubuntu', '\\\\server\\share\\project\\.kangentic\\sessions\\s');
      expect(launch.launcher).toBeNull();
      expect(launch.typedLine).toBe(`clear; ${commandOfBytes(5000)}`);
    });

    it('types the whole command when the folder is another distro\'s', () => {
      const launch = launchFor('wsl -d Ubuntu', `\\\\wsl.localhost\\Debian\\${WSL_FOLDER_SUFFIX}`);
      expect(launch.launcher).toBeNull();
      expect(launch.typedLine).toBe(`clear; ${commandOfBytes(5000)}`);
    });

    it('sources the folder\'s own path in the distro, comparing the distro name without case', () => {
      const launch = launchFor('wsl -d Ubuntu', `\\\\wsl.localhost\\ubuntu\\${WSL_FOLDER_SUFFIX}`);
      expect(launch.launcher).not.toBeNull();
      expect(launch.typedLine).toBe('clear; eval "$(cat /home/dev/p/.kangentic/sessions/s/launch.sh)"');
    });

    it('sources it under a bare wsl, which runs the default distro', () => {
      const launch = launchFor('wsl', `\\\\wsl.localhost\\Ubuntu\\${WSL_FOLDER_SUFFIX}`);
      expect(launch.launcher).not.toBeNull();
      expect(launch.typedLine).toBe('clear; eval "$(cat /home/dev/p/.kangentic/sessions/s/launch.sh)"');
    });

    it('writes a POSIX launcher for a distro whose name contains pwsh, never a PowerShell one', () => {
      const launch = launchFor('wsl -d my-pwsh', `\\\\wsl.localhost\\my-pwsh\\${WSL_FOLDER_SUFFIX}`);
      expect(launch.typedLine).toBe('clear; eval "$(cat /home/dev/p/.kangentic/sessions/s/launch.sh)"');
      expect(launch.launcher?.filePath.endsWith('launch.sh')).toBe(true);
      expect(launch.launcher?.contents).toBe(`${commandOfBytes(5000)}\n`);
      expect(launch.launcher?.contents.startsWith('& ')).toBe(false);
    });
  });

  it.each([
    { label: 'PowerShell', shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
    { label: 'cmd', shell: 'C:\\Windows\\System32\\cmd.exe' },
    { label: 'Git Bash', shell: 'C:\\Program Files\\Git\\bin\\bash.exe' },
  ])('types a command past the POSIX budget whole under a native Windows shell: $label', ({ shell }) => {
    const launch = buildTypedLaunch({
      command: commandOfBytes(5000),
      shell,
      sessionDirectory: SESSION_DIRECTORY,
      platform: 'win32',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.launcher).toBeNull();
    expect(launch.typedLine).toContain(commandOfBytes(5000));
  });

  it('types a long command whole when the session has no folder for a launcher', () => {
    const launch = buildTypedLaunch({
      command: commandOfBytes(5000),
      shell: '/bin/zsh',
      sessionDirectory: null,
      platform: 'darwin',
      batchShimLaunch: NO_SHIM,
    });
    expect(launch.launcher).toBeNull();
    expect(launch.typedLine).toBe(`clear; ${commandOfBytes(5000)}`);
  });

  describe('cmd, which refuses a line past 8190 characters', () => {
    function cmdLaunch(command: string, overrides: Partial<TypedLaunchInput> = {}) {
      return buildTypedLaunch({
        command,
        shell: CMD_SHELL,
        sessionDirectory: SESSION_DIRECTORY,
        platform: 'win32',
        batchShimLaunch: NO_SHIM,
        ...overrides,
      });
    }
    /** The lines of a launcher, split as cmd reads them. */
    function launcherLines(launch: ReturnType<typeof cmdLaunch>): string[] {
      return (launch.launcher?.contents ?? '').split('\r\n');
    }

    it('types a line under its budget, so most launches do not change', () => {
      const launch = cmdLaunch(commandOfBytes(CMD_TYPED_LINE_BYTE_BUDGET - 'cls & \r'.length));
      expect(launch.typedLineBytes).toBe(CMD_TYPED_LINE_BYTE_BUDGET);
      expect(launch.launcher).toBeNull();
    });

    it('counts UTF-8 bytes, so multi-byte text well under 8190 characters still moves to launch.cmd', () => {
      // 3600 characters, 7200 bytes: far under cmd's 8190-character limit, past the byte budget.
      const command = `agent ${'é'.repeat(3600)}`;
      expect(`cls & ${command}\r`.length).toBeLessThan(CMD_TYPED_LINE_BYTE_BUDGET);
      expect(Buffer.byteLength(`cls & ${command}\r`, 'utf8')).toBeGreaterThan(CMD_TYPED_LINE_BYTE_BUDGET);
      const launch = cmdLaunch(command);
      expect(launch.launcher?.filePath).toBe(path.join(SESSION_DIRECTORY, 'launch.cmd'));
      expect(launch.typedLine.startsWith('cls & call "')).toBe(true);
    });

    it('moves a line past the budget to launch.cmd and calls it, with the clear first', () => {
      const launch = cmdLaunch(commandOfBytes(CMD_TYPED_LINE_BYTE_BUDGET + 1));
      expect(launch.launcher?.filePath).toBe(path.join(SESSION_DIRECTORY, 'launch.cmd'));
      expect(launch.typedLine.startsWith('cls & call "')).toBe(true);
      expect(launch.typedLineBytes).toBeLessThan(TYPED_LINE_BYTE_BUDGET);
    });

    it('sets the code page first, then runs the command with its echo off', () => {
      const command = commandOfBytes(9000);
      const [program, argument] = command.split(' ');
      expect(launcherLines(cmdLaunch(command))).toEqual(['@chcp 65001 >nul', `@"${program}" ${argument}`, '']);
    });

    it('turns quoteArg\'s typed percent escape into what a batch file reads', () => {
      const prompt = quoteArg(`100% of %PATH% in C:\\dir\\%HOME% ${'x'.repeat(8000)}`, 'cmd.exe');
      expect(prompt).toContain('"^%"');
      const [, line] = launcherLines(cmdLaunch(`agent.exe ${prompt}`));
      expect(line.startsWith('@"agent.exe" ^"100%% of %%PATH%% in C:\\dir\\%%HOME%% ')).toBe(true);
      expect(line).not.toContain('"^%"');
    });

    // Past 8191 characters cmd's parser forgets it is inside a quote, and a `&` runs
    // the rest of the prompt as a command. So nothing here is ever inside one.
    it('never puts cmd inside a quote, whatever the argument holds', () => {
      const prompt = quoteArg(`a&b|c<d>e(f)g^h "i" ${'x'.repeat(8000)} & del /q *`, 'cmd.exe');
      const [, line] = launcherLines(cmdLaunch(`"C:\\tools\\agent.exe" ${prompt}`));
      const argumentsText = line.slice('@"C:\\tools\\agent.exe"'.length);
      expect(argumentsText).toContain('a^&b^|c^<d^>e^(f^)g^^h');
      expect(argumentsText.endsWith(`^& del /q *^"`)).toBe(true);
      // Every quote and metacharacter sits behind a caret: read left to right, an
      // escape takes the character after it, and nothing live is left.
      expect(argumentsText.replace(/\^./g, '')).not.toMatch(/["&|<>()^]/);
    });

    it('doubles a percent the quoting left bare, such as one in a bare word', () => {
      const [, line] = launcherLines(cmdLaunch(`agent.exe 50% ${'x'.repeat(8000)}`));
      expect(line.startsWith('@"agent.exe" 50%% ')).toBe(true);
    });

    it('escapes a content caret, which cmd then removes one of', () => {
      const [, line] = launcherLines(cmdLaunch(`agent.exe "a^b ${'x'.repeat(8000)}"`));
      expect(line).toContain('a^^b');
    });

    it('calls a percent in the folder through the escape a prompt needs', () => {
      const launch = cmdLaunch(commandOfBytes(9000), { sessionDirectory: 'C:\\Users\\dev\\%X%dir' });
      expect(launch.typedLine.startsWith('cls & call "')).toBe(true);
      expect(launch.typedLine).toContain('"^%"');
    });

    it('drops call for a folder holding a caret, whose path call cannot find', () => {
      const launch = cmdLaunch(commandOfBytes(9000), { sessionDirectory: 'C:\\Users\\dev\\a^b' });
      expect(launch.typedLine.startsWith('cls & "')).toBe(true);
    });

    it('keeps a run of spaces in the path it calls', () => {
      const launch = cmdLaunch(commandOfBytes(9000), { sessionDirectory: 'C:\\Users\\dev\\two  spaces' });
      expect(launch.typedLine).toContain('two  spaces');
    });

    it('types the whole line with no folder for a launcher, and cmd names the refusal', () => {
      const command = commandOfBytes(9000);
      const launch = cmdLaunch(command, { sessionDirectory: null });
      expect(launch.launcher).toBeNull();
      expect(launch.typedLine).toBe(`cls & ${command}`);
    });

    describe('with a .cmd shim at the head', () => {
      const shim = 'C:\\tools\\npm\\claude.cmd';
      const tail = `--session-id abc "${'x'.repeat(8000)}"`;
      const escapedTail = `--session-id abc ^"${'x'.repeat(8000)}^"`;
      const command = `"${shim}" ${tail}`;

      it('runs what the shim would start, never the shim', () => {
        const launch = cmdLaunch(command, {
          batchShimLaunch: () => ({ program: 'C:\\tools\\npm\\node.exe', script: 'C:\\tools\\npm\\cli.js' }),
        });
        expect(launcherLines(launch)[1]).toBe(`@"C:\\tools\\npm\\node.exe" "C:\\tools\\npm\\cli.js" ${escapedTail}`);
        expect(launch.launcher?.contents).not.toContain('claude.cmd');
      });

      it('runs a binary target alone', () => {
        const launch = cmdLaunch(command, {
          batchShimLaunch: () => ({ program: 'C:\\tools\\claude.exe', script: null }),
        });
        expect(launcherLines(launch)[1]).toBe(`@"C:\\tools\\claude.exe" ${escapedTail}`);
      });

      it('takes .JS off PATHEXT for a bare node, as the shim does', () => {
        const launch = cmdLaunch(command, {
          batchShimLaunch: () => ({ program: 'node', script: 'C:\\tools\\npm\\cli.js' }),
        });
        expect(launcherLines(launch)[1]).toBe('@set "PATHEXT=%PATHEXT:;.JS;=;%"');
        expect(launcherLines(launch)[2].startsWith('@"node" ')).toBe(true);
      });

      // Sentry DESKTOP-3Y: a shim that runs a `.ps1` starts the PowerShell it names.
      describe('whose target is a .ps1', () => {
        const script = 'C:\\tools\\npm\\claude.ps1';
        const barePwsh = () => ({ program: 'pwsh', programArguments: ['-NoProfile', '-File'], script });

        it('runs the shim\'s PowerShell with its flags bare, then the script, with .JS off PATHEXT for a bare name', () => {
          expect(launcherLines(cmdLaunch(command, { batchShimLaunch: barePwsh }))).toEqual([
            '@chcp 65001 >nul',
            '@set "PATHEXT=%PATHEXT:;.JS;=;%"',
            `@"pwsh" -NoProfile -File "${script}" ${escapedTail}`,
            '',
          ]);
        });

        // DESKTOP-3Y on 0.66.0: a shim that sets a variable before its `.ps1`.
        it('hands back the variables the shim sets for the PTY, and writes no set line for them', () => {
          const launch = cmdLaunch(command, { batchShimLaunch: () => ({ ...barePwsh(), environment: { FOO: 'bar' } }) });
          expect(launch.environment).toEqual({ FOO: 'bar' });
          expect(launch.launcher?.contents).not.toContain('FOO');
          expect(cmdLaunch(command, { batchShimLaunch: barePwsh }).environment).toBeNull();
        });

        it('carries nothing for a line typed through the shim, which sets them itself', () => {
          const launch = cmdLaunch(`"${shim}" --resume abc`, { batchShimLaunch: () => ({ ...barePwsh(), environment: { FOO: 'bar' }, unset: ['BAR'] }) });
          expect(launch.route).toBe('typed');
          expect(launch.environment).toBeNull();
          expect(launch.unset).toBeNull();
        });

        // DESKTOP-3Y on 0.72.0: a shim that unsets a variable (`SET NAME=`) before its `.ps1`.
        it('hands back the variables the shim unsets for the PTY, and writes no line for them', () => {
          const launch = cmdLaunch(command, { batchShimLaunch: () => ({ ...barePwsh(), unset: ['BAR'] }) });
          expect(launch.unset).toEqual(['BAR']);
          expect(launch.environment).toBeNull();
          expect(launch.launcher?.contents).not.toContain('BAR');
          expect(cmdLaunch(command, { batchShimLaunch: barePwsh }).unset).toBeNull();
        });

        it('leaves PATHEXT alone for a pwsh.exe named by its path, and puts the script straight after a program given no flags', () => {
          const launch = cmdLaunch(command, { batchShimLaunch: () => ({ program: 'C:\\tools\\npm\\pwsh.exe', script }) });
          expect(launcherLines(launch)).toEqual(['@chcp 65001 >nul', `@"C:\\tools\\npm\\pwsh.exe" "${script}" ${escapedTail}`, '']);
        });

        it('reads a program path written with forward slashes as a path too, so it gets no PATHEXT line', () => {
          const launch = cmdLaunch(command, { batchShimLaunch: () => ({ program: 'C:/tools/npm/pwsh.exe', script }) });
          expect(launcherLines(launch)).toEqual(['@chcp 65001 >nul', `@"C:/tools/npm/pwsh.exe" "${script}" ${escapedTail}`, '']);
        });

        it('fits a process at the longest command a .cmd head may have', () => {
          const head = `"${shim}" `;
          const longest = `${head}${'x'.repeat(CMD_COMMAND_LINE_LIMIT - head.length)}`;
          expect(longest.length).toBe(CMD_COMMAND_LINE_LIMIT);
          const launch = cmdLaunch(longest, { batchShimLaunch: barePwsh });
          expect(launchRefusal({ command: longest, shell: CMD_SHELL, platform: 'win32', typedLaunch: launch, shimGiveUpDetailOf: () => ({ gaveUp: 'target_ps1' }) })).toBeNull();
          // The batch line is never shorter than what the process receives: cmd
          // only takes carets and doubled percents away.
          const line = launcherLines(launch)[2];
          expect(line.startsWith(`@"pwsh" -NoProfile -File "${script}" `)).toBe(true);
          expect(line.length).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_LIMIT);
        });
      });

      it('finds a shim whose folder holds a percent, and doubles it in what it starts', () => {
        const percentHead = `"C:\\tools\\"^%"X"^%"\\claude.cmd"`;
        const seen: string[] = [];
        const launch = cmdLaunch(`${percentHead} ${tail}`, {
          batchShimLaunch: (shimPath) => {
            seen.push(shimPath);
            return { program: 'C:\\tools\\%X%\\claude.exe', script: null };
          },
        });
        expect(seen).toEqual(['C:\\tools\\%X%\\claude.cmd']);
        expect(launcherLines(launch)[1].startsWith('@"C:\\tools\\%%X%%\\claude.exe" ')).toBe(true);
      });

      it('names a shim it cannot get past, and writes nothing', () => {
        const launch = cmdLaunch(command);
        expect(launch.launcher).toBeNull();
        expect(launch.typedLine).toBe('cls & echo The command line is too long.');
        expect(launch.refusedShimPath).toBe(shim);
      });

      describe('launchRefusal, which an agent start reads before it has a PTY', () => {
        const refusalOf = (typedCommand: string, giveUpDetail: BatchShimGiveUpDetail | null = { gaveUp: 'node_path' }): AgentStartRefusedError | null => {
          const typedLaunch = cmdLaunch(typedCommand);
          return launchRefusal({ command: typedCommand, shell: CMD_SHELL, platform: 'win32', typedLaunch, shimGiveUpDetailOf: () => giveUpDetail });
        };

        it('refuses a start past the budget whose shim it cannot get past, naming why, with a card reason', () => {
          const refusal = refusalOf(command, { gaveUp: 'node_path' });
          expect(refusal).toBeInstanceOf(AgentBatchShimUnresolvedError);
          expect(refusal?.reason).toBe('prompt-too-long');
          expect((refusal as AgentBatchShimUnresolvedError).shimGaveUp).toBe('node_path');
        });

        it('carries the shape of a shim that did not parse onto the refusal', () => {
          const refusal = refusalOf(command, { gaveUp: 'unparsed', shape: 'env_var_path' }) as AgentBatchShimUnresolvedError;
          expect(refusal.shimGaveUp).toBe('unparsed');
          expect(refusal.shimShape).toBe('env_var_path');
          expect((refusalOf(command) as AgentBatchShimUnresolvedError).shimShape).toBeUndefined();
        });

        it('carries which refusal a .ps1 target was onto the refusal', () => {
          const refusal = refusalOf(command, { gaveUp: 'target_ps1', ps1: 'no_program' }) as AgentBatchShimUnresolvedError;
          expect(refusal.shimGaveUp).toBe('target_ps1');
          expect(refusal.shimPs1).toBe('no_program');
          expect((refusalOf(command) as AgentBatchShimUnresolvedError).shimPs1).toBeUndefined();
        });

        it('names a shim that changed into one it can read as unreadable, never as nothing', () => {
          expect((refusalOf(command, null) as AgentBatchShimUnresolvedError).shimGaveUp).toBe('unreadable');
        });

        it('refuses nothing for a shim it can get past, or a line within the budget', () => {
          const typedLaunch = cmdLaunch(command, { batchShimLaunch: () => ({ program: 'C:\\tools\\claude.exe', script: null }) });
          expect(launchRefusal({ command, shell: CMD_SHELL, platform: 'win32', typedLaunch, shimGiveUpDetailOf: () => ({ gaveUp: 'node_path' }) })).toBeNull();
          expect(refusalOf(`"${shim}" --resume abc`)).toBeNull();
        });

        it('refuses a command past its shell\'s limit as too long, as before', () => {
          const tooLong = `"C:\\tools\\claude.exe" ${'x'.repeat(CMD_COMMAND_LINE_LIMIT)}`;
          expect(launchRefusal({ command: tooLong, shell: CMD_SHELL, platform: 'win32', typedLaunch: null, shimGiveUpDetailOf: () => null }))
            .toBeInstanceOf(AgentCommandTooLongError);
        });
      });

      it('types a line under the budget through the shim as before', () => {
        const short = `"${shim}" --resume abc`;
        const launch = cmdLaunch(short);
        expect(launch.typedLine).toBe(`cls & ${short}`);
      });

      it('echoes a sentence the launch report classifies as a line too long', () => {
        const launch = cmdLaunch(command);
        const sentence = launch.typedLine.slice(`${buildSpawnClearPrelude(CMD_SHELL.toLowerCase())}echo `.length);
        expect(classifyLaunchOutput(`${sentence}\r\n`)).toBe('line_too_long');
      });
    });

    describe('a shim that stayed under PowerShell or Git Bash, whose %* line has cmd\'s limit', () => {
      const POWERSHELL = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
      const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
      const shim = 'C:\\tools\\npm\\claude.cmd';
      const direct = () => ({ program: 'C:\\tools\\npm\\node.exe', script: 'C:\\tools\\npm\\cli.js' });
      const longArguments = `--session-id abc -- ${'x'.repeat(CMD_TYPED_LINE_BYTE_BUDGET)}`;

      it('starts what the shim would have under PowerShell, with no launcher', () => {
        const launch = cmdLaunch(`"${shim}" ${longArguments}`, { shell: POWERSHELL, batchShimLaunch: direct });
        expect(launch.launcher).toBeNull();
        expect(launch.route).toBe('shim_direct');
        expect(launch.typedLine).toBe(`Clear-Host; & "C:\\tools\\npm\\node.exe" "C:\\tools\\npm\\cli.js" ${longArguments}`);
        expect(launch.environment).toBeNull();
      });

      it('hands back the variables the shim sets, for the PTY, and keeps them off the typed line', () => {
        const launch = cmdLaunch(`"${shim}" ${longArguments}`, {
          shell: POWERSHELL,
          batchShimLaunch: () => ({ ...direct(), environment: { ANTHROPIC_BASE_URL: 'https://proxy.invalid' } }),
        });
        expect(launch.route).toBe('shim_direct');
        expect(launch.environment).toEqual({ ANTHROPIC_BASE_URL: 'https://proxy.invalid' });
        expect(launch.typedLine).not.toContain('proxy.invalid');
      });

      it('hands back the variables the shim unsets, for the PTY, and keeps them off the typed line', () => {
        const launch = cmdLaunch(`"${shim}" ${longArguments}`, { shell: POWERSHELL, batchShimLaunch: () => ({ ...direct(), unset: ['KANGENTIC_TEST_UNSET'] }) });
        expect(launch.route).toBe('shim_direct');
        expect(launch.unset).toEqual(['KANGENTIC_TEST_UNSET']);
        expect(launch.typedLine).not.toContain('KANGENTIC_TEST_UNSET');
      });

      it('starts it under Git Bash, with the program as bash reads it and the script as node does', () => {
        const launch = cmdLaunch(`'${shim}' ${longArguments}`, { shell: GIT_BASH, batchShimLaunch: direct });
        expect(launch.typedLine).toBe(`clear; '/c/tools/npm/node.exe' 'C:\\tools\\npm\\cli.js' ${longArguments}`);
      });

      it('starts a bare node and a binary target', () => {
        const bareNode = cmdLaunch(`"${shim}" ${longArguments}`, {
          shell: POWERSHELL,
          batchShimLaunch: () => ({ program: 'node', script: 'C:\\tools\\npm\\cli.js' }),
        });
        expect(bareNode.typedLine.startsWith('Clear-Host; & node "C:\\tools\\npm\\cli.js" ')).toBe(true);
        const binary = cmdLaunch(`"${shim}" ${longArguments}`, {
          shell: POWERSHELL,
          batchShimLaunch: () => ({ program: 'C:\\tools\\claude.exe', script: null }),
        });
        expect(binary.typedLine.startsWith('Clear-Host; & "C:\\tools\\claude.exe" --session-id ')).toBe(true);
      });

      it('starts a .ps1 target through the PowerShell its shim names, under both shells', () => {
        const viaPowerShell = () => ({
          program: 'powershell',
          programArguments: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
          script: 'C:\\tools\\npm\\claude.ps1',
        });
        const underPowerShell = cmdLaunch(`"${shim}" ${longArguments}`, { shell: POWERSHELL, batchShimLaunch: viaPowerShell });
        expect(underPowerShell.launcher).toBeNull();
        expect(underPowerShell.typedLine)
          .toBe(`Clear-Host; & powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\tools\\npm\\claude.ps1" ${longArguments}`);
        expect(underPowerShell.typedLine.length).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_LIMIT);

        const underGitBash = cmdLaunch(`'${shim}' ${longArguments}`, { shell: GIT_BASH, batchShimLaunch: viaPowerShell });
        expect(underGitBash.launcher).toBeNull();
        expect(underGitBash.typedLine)
          .toBe(`clear; powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\\tools\\npm\\claude.ps1' ${longArguments}`);
      });

      it('names a shim it cannot get past, as a line each shell prints as one sentence', () => {
        const refused = cmdLaunch(`"${shim}" ${longArguments}`, { shell: POWERSHELL });
        expect(refused.refusedShimPath).toBe(shim);
        expect(refused.typedLine)
          .toBe('Clear-Host; echo "The command line is too long."');
        expect(cmdLaunch(`'${shim}' ${longArguments}`, { shell: GIT_BASH }).typedLine)
          .toBe("clear; echo 'The command line is too long.'");
      });

      // Sentry DESKTOP-3Y on 0.74.0. cmd's limit is in characters and the budget in bytes, so text in
      // any script but plain ASCII was refused at a length that always ran in ASCII.
      describe('a line past the budget only in bytes, whose shim it cannot get past', () => {
        /** A command whose typed line is `characters` long with its Enter, about half of it past ASCII. */
        const lineOf = (characters: number, shell: string, tail = ''): string => {
          const head = `${quoteArg(shim, shell)} -- `;
          const empty = cmdLaunch(`${head}${quoteArg('å b', shell)}`, { shell }).typedLine.length + 1 - 'å b'.length;
          const wanted = characters - empty;
          return `${head}${quoteArg(`å b${'日x'.repeat(wanted)}`.slice(0, wanted - tail.length) + tail, shell)}`;
        };

        it.each([
          ['PowerShell', POWERSHELL],
          ['Git Bash', GIT_BASH],
        ])('runs the shim up to the budget in characters under %s, says so, and refuses one character more', (_label, shell) => {
          const command = lineOf(CMD_TYPED_LINE_BYTE_BUDGET, shell);
          const launch = cmdLaunch(command, { shell });
          expect(launch.typedLine.length + 1).toBe(CMD_TYPED_LINE_BYTE_BUDGET);
          expect(launch.typedLineBytes).toBeGreaterThan(CMD_TYPED_LINE_BYTE_BUDGET);
          expect(launch).toMatchObject({ throughUnreadShim: true, refusedShimPath: null, refusedFor: null, route: 'typed', launcher: null });
          expect(launch.typedLine).toContain('claude.cmd');
          expect(launch.typedLine.endsWith(command.slice(quoteArg(shim, shell).length))).toBe(true);
          expect(launchRefusal({ command, shell, platform: 'win32', typedLaunch: launch, shimGiveUpDetailOf: () => ({ gaveUp: 'node_path' }) })).toBeNull();

          const longer = cmdLaunch(lineOf(CMD_TYPED_LINE_BYTE_BUDGET + 1, shell), { shell });
          expect(longer).toMatchObject({ throughUnreadShim: false, refusedShimPath: shim, refusedFor: 'too_long' });
        });

        it('starts what the shim would have when its target can be read, as before', () => {
          const launch = cmdLaunch(lineOf(CMD_TYPED_LINE_BYTE_BUDGET, POWERSHELL), { shell: POWERSHELL, batchShimLaunch: direct });
          expect(launch).toMatchObject({ route: 'shim_direct', throughUnreadShim: false });
        });

        it('is still refused with something cmd would act on, and as a raw command', () => {
          const percent = cmdLaunch(lineOf(CMD_TYPED_LINE_BYTE_BUDGET, POWERSHELL, ' 50%'), { shell: POWERSHELL });
          expect(percent).toMatchObject({ throughUnreadShim: false, refusedShimPath: shim });
          const raw = cmdLaunch(lineOf(CMD_TYPED_LINE_BYTE_BUDGET, POWERSHELL), { shell: POWERSHELL, rawCommand: true });
          expect(raw).toMatchObject({ throughUnreadShim: false, refusedShimPath: shim });
        });

        it('runs the shim under cmd itself up to the same length, and refuses one character more or a raw command', () => {
          const longest = lineOf(CMD_TYPED_LINE_BYTE_BUDGET, CMD_SHELL);
          const launch = cmdLaunch(longest);
          expect(launch.typedLine).toBe(`cls & ${longest}`);
          expect(launch.typedLine.length + 1).toBe(CMD_TYPED_LINE_BYTE_BUDGET);
          expect(launch).toMatchObject({ throughUnreadShim: true, refusedShimPath: null, route: 'typed', launcher: null });
          expect(cmdLaunch(lineOf(CMD_TYPED_LINE_BYTE_BUDGET + 1, CMD_SHELL))).toMatchObject({ throughUnreadShim: false, refusedShimPath: shim });
          expect(cmdLaunch(longest, { rawCommand: true })).toMatchObject({ throughUnreadShim: false, refusedShimPath: shim });
          expect(cmdLaunch(longest, { batchShimLaunch: direct })).toMatchObject({ route: 'launcher', throughUnreadShim: false });
        });

        it('says nothing of a line under the budget, which was never at the limit', () => {
          expect(cmdLaunch(`"${shim}" --resume abc`, { shell: POWERSHELL }).throughUnreadShim).toBe(false);
        });
      });

      it('echoes a sentence the launch report classifies as a line too long, once the shell\'s quotes are off', () => {
        const launch = cmdLaunch(`"${shim}" ${longArguments}`, { shell: POWERSHELL });
        const prelude = buildSpawnClearPrelude(POWERSHELL.toLowerCase());
        expect(launch.typedLine.startsWith(`${prelude}echo `)).toBe(true);
        const sentence = launch.typedLine.slice(`${prelude}echo `.length).replace(/^"|"$/g, '');
        expect(classifyLaunchOutput(`${sentence}\r\n`)).toBe('line_too_long');
      });

      it('starts what the shim would have with no folder for a launcher, since PowerShell needs none', () => {
        const launch = cmdLaunch(`"${shim}" ${longArguments}`, { shell: POWERSHELL, batchShimLaunch: direct, sessionDirectory: null });
        expect(launch.launcher).toBeNull();
        expect(launch.typedLine).toBe(`Clear-Host; & "C:\\tools\\npm\\node.exe" "C:\\tools\\npm\\cli.js" ${longArguments}`);
      });

      it('does the same under Git Bash with no folder for a launcher', () => {
        const launch = cmdLaunch(`'${shim}' ${longArguments}`, { shell: GIT_BASH, batchShimLaunch: direct, sessionDirectory: null });
        expect(launch.launcher).toBeNull();
        expect(launch.typedLine).toBe(`clear; '/c/tools/npm/node.exe' 'C:\\tools\\npm\\cli.js' ${longArguments}`);
      });

      it('types a line under the budget through the shim as before', () => {
        const short = `"${shim}" --resume abc`;
        expect(cmdLaunch(short, { shell: POWERSHELL, batchShimLaunch: direct }).typedLine).toBe(`Clear-Host; & ${short}`);
      });

      it('leaves a WSL shell alone, which cannot start a .cmd at all', () => {
        const launch = cmdLaunch(`'${shim}' ${longArguments}`, { shell: 'wsl -d Ubuntu', batchShimLaunch: direct });
        expect(launch.launcher?.filePath.endsWith('launch.sh')).toBe(true);
      });

      // Sentry DESKTOP-4Z on 0.65.0: Codex's `hooks.state` trust keys read `C:\<session-flags>\config.toml`,
      // and PowerShell hands them to the shim's cmd bare. cmd reads `<session-flags...` as a redirect,
      // prints "The system cannot find the file specified." and never runs the shim.
      describe('a line under the budget whose arguments hold a cmd operator', () => {
        const hookState = 'hooks.state={"C:\\<session-flags>\\config.toml:pre_tool_use:0:0"={enabled=true},x=1}';

        it('starts what the shim would have under PowerShell, however short the line', () => {
          const command = `"${shim}" -c ${quoteArg(hookState, POWERSHELL)}`;
          const launch = cmdLaunch(command, { shell: POWERSHELL, batchShimLaunch: direct });
          expect(launch.typedLineBytes).toBeLessThan(TYPED_LINE_BYTE_BUDGET);
          expect(launch.launcher).toBeNull();
          expect(launch.refusedShimPath).toBeNull();
          expect(launch.route).toBe('shim_direct');
          expect(launch.typedLine).toBe(`Clear-Host; & "C:\\tools\\npm\\node.exe" "C:\\tools\\npm\\cli.js" -c ${quoteArg(hookState, POWERSHELL)}`);
        });

        it('starts it under Git Bash too', () => {
          const launch = cmdLaunch(`'${shim}' -c ${quoteArg(hookState, GIT_BASH)}`, { shell: GIT_BASH, batchShimLaunch: direct });
          expect(launch.typedLine).toBe(`clear; '/c/tools/npm/node.exe' 'C:\\tools\\npm\\cli.js' -c ${quoteArg(hookState, GIT_BASH)}`);
        });

        // Sentry DESKTOP-3Y on 0.75.0. Read by the real shim reader, since a stub that answers node
        // and a script would pass whatever the reader makes of a script with no extension.
        it.each([
          ['a bare < under PowerShell', POWERSHELL, 'a<b'],
          ['a percent under PowerShell', POWERSHELL, 'Reach 50% of the <task>'],
          ['a bare < under Git Bash', GIT_BASH, 'a<b'],
          ['a percent under Git Bash', GIT_BASH, 'Reach 50% of the <task>'],
        ])('starts an npm shim whose node script has no extension, for %s', (_label, shell, prompt) => {
          const directory = path.join(os.tmpdir(), 'npm');
          const kiloShim = path.join(directory, 'kilo.cmd');
          const script = path.join(directory, 'node_modules', '@kilocode', 'cli', 'bin', 'kilo');
          const shimRest = ` --prompt ${quoteArg(prompt, shell)}`;
          const launch = cmdLaunch(`${quoteArg(kiloShim, shell)}${shimRest}`, {
            shell,
            batchShimLaunch: (shimPath) => directLaunchOfBatchShim(shimPath, {
              readFile: () => npmCmdShim('node_modules\\@kilocode\\cli\\bin\\kilo'),
              fileExists: (candidate) => candidate === script,
            }),
          });
          expect(launch.refusedFor).toBeNull();
          expect(launch.route).toBe('shim_direct');
          expect(launch.typedLine).toContain(`node ${quoteArg(script, shell, { multiline: true })}${shimRest}`);
          expect(launch.typedLine).not.toContain('kilo.cmd');
        });

        // Sentry DESKTOP-3Y on 0.77.0, read by the real shim reader against the spawn's environment.
        it.each([
          ['an ampersand under PowerShell', POWERSHELL, 'build&test'],
          ['a pipe under PowerShell', POWERSHELL, 'a|b'],
          ['an ampersand under Git Bash', GIT_BASH, 'build&test'],
          ['a pipe under Git Bash', GIT_BASH, 'a|b'],
          ['both around a double quote under Git Bash', GIT_BASH, 'Fix "a & b" | c'],
        ])('starts a program its launcher names through a variable, for %s', (_label, shell, prompt) => {
          const program = 'C:\\Program Files\\codex\\codex.exe';
          const codexShim = 'C:\\tools\\codex.cmd';
          const shimRest = ` -c model=x ${quoteArg(prompt, shell)}`;
          const launchWith = (environment: Record<string, string>) => cmdLaunch(`${quoteArg(codexShim, shell)}${shimRest}`, {
            shell,
            batchShimLaunch: (shimPath) => directLaunchOfBatchShim(shimPath, {
              readFile: () => '@echo off\r\n"%CODEX_FOLDER%\\codex.exe" %*\r\n',
              fileExists: (candidate) => candidate === program,
              environment,
            }),
          });
          const launch = launchWith({ CODEX_FOLDER: 'C:\\Program Files\\codex' });
          expect(launch.refusedFor).toBeNull();
          expect(launch.route).toBe('shim_direct');
          expect(launch.typedLine.endsWith(`codex.exe${shell === GIT_BASH ? "'" : '"'}${shimRest}`)).toBe(true);
          expect(launch.typedLine).not.toContain('codex.cmd');

          expect(launchWith({}).refusedFor).toBe('cmd_operator');
        });

        it('starts it for a prompt holding a percent, which cmd would expand', () => {
          const prompt = quoteArg('Reach 50% of %PATH% coverage', POWERSHELL);
          const launch = cmdLaunch(`"${shim}" ${prompt}`, { shell: POWERSHELL, batchShimLaunch: direct });
          expect(launch.typedLine).toBe(`Clear-Host; & "C:\\tools\\npm\\node.exe" "C:\\tools\\npm\\cli.js" ${prompt}`);
        });

        it('types a line with no operator through the shim, as before', () => {
          const short = `"${shim}" --resume abc`;
          const launch = cmdLaunch(short, { shell: POWERSHELL, batchShimLaunch: direct });
          expect(launch.typedLine).toBe(`Clear-Host; & ${short}`);
          expect(launch.route).toBe('typed');
        });

        it('names a shim it cannot get past when the operator is one cmd acts on', () => {
          const launch = cmdLaunch(`"${shim}" -c ${quoteArg(hookState, POWERSHELL)}`, { shell: POWERSHELL });
          expect(launch.refusedShimPath).toBe(shim);
          expect(launch.refusedFor).toBe('cmd_operator');
          expect(launch.launcher).toBeNull();
        });

        it.each(['50% done', 'a^b', 'a|b', 'a&b', 'a>b'])('refuses %s through a shim it cannot get past, which cmd would read', (text) => {
          const launch = cmdLaunch(`"${shim}" ${quoteArg(text, POWERSHELL)}`, { shell: POWERSHELL });
          expect(launch.refusedShimPath).toBe(shim);
          expect(launch.refusedFor).toBe('cmd_operator');
        });

        // Every prompt holds a `<`: `{{task_xml}}` wraps it in `<task>`. With a space the value
        // reaches cmd in double quotes, where cmd reads `< > & | ^` as text, so the launch types as
        // before instead of being refused (Code Review's finding on the first cut, which counted
        // every operator in the line).
        it.each([
          ['PowerShell', POWERSHELL],
          ['Git Bash', GIT_BASH],
        ])('types a prompt whose operators sit in a quoted argument through a shim it cannot get past, under %s', (_label, shell) => {
          const prompt = 'Fix the <task> & ship';
          const head = shell === GIT_BASH ? `'${shim}'` : `"${shim}"`;
          const command = `${head} ${quoteArg(prompt, shell)}`;
          const launch = cmdLaunch(command, { shell });
          expect(launch.refusedShimPath).toBeNull();
          expect(launch.refusedFor).toBeNull();
          expect(launch.route).toBe('typed');
          expect(launchRefusal({ command, shell, platform: 'win32', typedLaunch: launch, shimGiveUpDetailOf: () => ({ gaveUp: 'node_path' }) })).toBeNull();
        });

        it('refuses a bare percent under the budget, which cmd expands', () => {
          const launch = cmdLaunch(`"${shim}" ${quoteArg('a%b', POWERSHELL)}`, { shell: POWERSHELL });
          expect(launch.typedLineBytes).toBeLessThan(TYPED_LINE_BYTE_BUDGET);
          expect(launch.refusedShimPath).toBe(shim);
          expect(launch.refusedFor).toBe('cmd_operator');
        });

        it.each(['a>b', 'a<b', 'a&b', 'a|b', 'a^b', 'a%b', hookState])('refuses the bare value %s under Git Bash through a shim it cannot get past', (text) => {
          const launch = cmdLaunch(`'${shim}' ${quoteArg(text, GIT_BASH)}`, { shell: GIT_BASH });
          expect(launch.refusedShimPath).toBe(shim);
          expect(launch.refusedFor).toBe('cmd_operator');
        });

        // Git Bash passes a `"` as `\"`, which cmd does not read as an escape: each one flips cmd's quote
        // state, so the text after it is bare. Measured: `'<shim>.cmd' 'Fix "a <b> & c" now'` printed
        // "& was unexpected at this time." and ran nothing.
        describe('a prompt holding a double quote, under Git Bash', () => {
          const quotedPrompt = 'Fix "a <b> & c" now';
          const command = `'${shim}' ${quoteArg(quotedPrompt, GIT_BASH)}`;

          it('is refused through a shim it cannot get past, though its value has a space', () => {
            const launch = cmdLaunch(command, { shell: GIT_BASH, batchShimLaunch: () => null });
            expect(launch.refusedShimPath).toBe(shim);
            expect(launch.refusedFor).toBe('cmd_operator');
          });

          it('starts what the shim would have when its target can be read', () => {
            const launch = cmdLaunch(command, { shell: GIT_BASH, batchShimLaunch: direct });
            expect(launch.refusedShimPath).toBeNull();
            expect(launch.route).toBe('shim_direct');
          });

          it('counts an operator in a later spaced value when an earlier value holds the quote', () => {
            const rest = ` ${quoteArg('a"b', GIT_BASH)} ${quoteArg('x <y> z', GIT_BASH)}`;
            expect(cmdWouldActOn(rest, GIT_BASH.toLowerCase())).toBe(true);
          });

          it('keeps a spaced prompt with no double quote typed, as before', () => {
            const launch = cmdLaunch(`'${shim}' ${quoteArg('Fix a <b> & c now', GIT_BASH)}`, { shell: GIT_BASH, batchShimLaunch: () => null });
            expect(launch.refusedShimPath).toBeNull();
            expect(launch.route).toBe('typed');
          });
        });

        it('still refuses a quoted prompt holding a percent, which cmd expands inside quotes too', () => {
          const launch = cmdLaunch(`"${shim}" ${quoteArg('Fix the <task> at 50% & ship', POWERSHELL)}`, { shell: POWERSHELL });
          expect(launch.refusedFor).toBe('cmd_operator');
        });

        it('types a line with no operator through a shim it cannot get past, as before', () => {
          const short = `"${shim}" --resume abc`;
          const launch = cmdLaunch(short, { shell: POWERSHELL });
          expect(launch.refusedShimPath).toBeNull();
          expect(launch.typedLine).toBe(`Clear-Host; & ${short}`);
        });

        it('refuses the start through launchRefusal with its own card reason', () => {
          const command = `"${shim}" -c ${quoteArg(hookState, POWERSHELL)}`;
          const typedLaunch = cmdLaunch(command, { shell: POWERSHELL });
          const refusal = launchRefusal({ command, shell: POWERSHELL, platform: 'win32', typedLaunch, shimGiveUpDetailOf: () => ({ gaveUp: 'node_path' }) });
          expect(refusal).toBeInstanceOf(AgentBatchShimUnresolvedError);
          expect(refusal?.reason).toBe('shim-unreadable');
          expect((refusal as AgentBatchShimUnresolvedError).refusedFor).toBe('cmd_operator');
          expect((refusal as AgentBatchShimUnresolvedError).shimGaveUp).toBe('node_path');
        });

        it('keeps the too-long refusal past the budget', () => {
          const command = `"${shim}" ${longArguments}`;
          const typedLaunch = cmdLaunch(command, { shell: POWERSHELL });
          const refusal = launchRefusal({ command, shell: POWERSHELL, platform: 'win32', typedLaunch, shimGiveUpDetailOf: () => ({ gaveUp: 'node_path' }) });
          expect(refusal?.reason).toBe('prompt-too-long');
          expect((refusal as AgentBatchShimUnresolvedError).refusedFor).toBe('too_long');
        });

        it('names the line too long when it is past the budget and also holds an operator', () => {
          for (const operatorText of ['%PATH%', '<in.txt']) {
            const command = `"${shim}" ${'x'.repeat(CMD_TYPED_LINE_BYTE_BUDGET)} ${operatorText}`;
            const typedLaunch = cmdLaunch(command, { shell: POWERSHELL });
            expect(typedLaunch.refusedShimPath, operatorText).toBe(shim);
            expect(typedLaunch.refusedFor, operatorText).toBe('too_long');
            const refusal = launchRefusal({ command, shell: POWERSHELL, platform: 'win32', typedLaunch, shimGiveUpDetailOf: () => ({ gaveUp: 'node_path' }) });
            expect(refusal?.reason, operatorText).toBe('prompt-too-long');
            expect((refusal as AgentBatchShimUnresolvedError).refusedFor, operatorText).toBe('too_long');
          }
        });

        describe('a raw command, whose operators are the user\'s own', () => {
          const rawLine = `"${shim}" --in < input.txt > out.txt`;

          it('is typed unchanged where the same line from an agent is refused', () => {
            const raw = cmdLaunch(rawLine, { shell: POWERSHELL, rawCommand: true });
            expect(raw.route).toBe('typed');
            expect(raw.refusedShimPath).toBeNull();
            expect(raw.refusedFor).toBeNull();
            expect(raw.typedLine).toContain(rawLine);

            const agent = cmdLaunch(rawLine, { shell: POWERSHELL });
            expect(agent.refusedShimPath).toBe(shim);
            expect(agent.refusedFor).toBe('cmd_operator');
          });

          it('is still refused as too long past the budget when its shim cannot be read', () => {
            const launch = cmdLaunch(`"${shim}" ${longArguments} < input.txt`, { shell: POWERSHELL, rawCommand: true });
            expect(launch.refusedShimPath).toBe(shim);
            expect(launch.refusedFor).toBe('too_long');
          });
        });
      });
    });

    describe('reading the arguments as the shell hands them on', () => {
      const POWERSHELL = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
      const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

      it.each([
        ['a prompt with a space', 'Fix the <task> & ship'],
        ['a bare hook value', 'hooks.state={"C:\\<session-flags>\\x"=1}'],
        ['an apostrophe', "it's <here>"],
        ['a dollar and a backtick', 'cost $5 `tick` <x>'],
        ['a curly quote', 'say \u201Chi\u201D <now>'],
      ])('reads back %s exactly under both shells', (_label, value) => {
        for (const shell of [POWERSHELL, GIT_BASH]) {
          expect(shellArgumentValues(`--flag ${quoteArg(value, shell)}`, shell.toLowerCase()), shell).toEqual(['--flag', value.replace(/"/g, shell === POWERSHELL ? "'" : '"')]);
        }
      });

      it('says cmd acts on a bare value and on a percent anywhere, and not on a quoted operator', () => {
        const shell = POWERSHELL.toLowerCase();
        expect(cmdWouldActOn(` ${quoteArg('a<b', POWERSHELL)}`, shell)).toBe(true);
        expect(cmdWouldActOn(` ${quoteArg('a < b', POWERSHELL)}`, shell)).toBe(false);
        expect(cmdWouldActOn(` ${quoteArg('50% of it', POWERSHELL)}`, shell)).toBe(true);
        expect(cmdWouldActOn(' --resume abc', shell)).toBe(false);
      });

      it('says cmd acts on a percent in a value with no space', () => {
        expect(cmdWouldActOn(` ${quoteArg('a%b', POWERSHELL)}`, POWERSHELL.toLowerCase())).toBe(true);
      });

      it('counts only a space or a tab as quoting whitespace, not a no-break space', () => {
        const value = 'a<b c';
        expect(cmdWouldActOn(` ${quoteArg(value, POWERSHELL)}`, POWERSHELL.toLowerCase())).toBe(true);
        expect(cmdWouldActOn(` ${quoteArg(value, GIT_BASH)}`, GIT_BASH.toLowerCase())).toBe(true);
        expect(cmdWouldActOn(` ${quoteArg('a<b\tc', POWERSHELL)}`, POWERSHELL.toLowerCase())).toBe(false);
      });

      it('counts every operator in text it cannot split, so the launch steps around the shim', () => {
        expect(shellArgumentValues(' "unclosed <x', POWERSHELL.toLowerCase())).toBeNull();
        expect(cmdWouldActOn(' "unclosed a < b', POWERSHELL.toLowerCase())).toBe(true);
      });
    });

    describe('the route a launch reports', () => {
      it('is typed for a short line', () => {
        expect(cmdLaunch('agent --resume abc').route).toBe('typed');
        expect(buildTypedLaunch({
          command: 'agent --resume abc',
          shell: '/bin/bash',
          sessionDirectory: SESSION_DIRECTORY,
          platform: 'linux',
          batchShimLaunch: NO_SHIM,
        }).route).toBe('typed');
      });

      it('is launcher for a POSIX line past the typed budget', () => {
        const launch = buildTypedLaunch({
          command: commandOfBytes(TYPED_LINE_BYTE_BUDGET + 100),
          shell: '/bin/bash',
          sessionDirectory: SESSION_DIRECTORY,
          platform: 'linux',
          batchShimLaunch: NO_SHIM,
        });
        expect(launch.launcher).not.toBeNull();
        expect(launch.route).toBe('launcher');
      });

      it('is launcher for a cmd.exe line past its budget whose head is not a .cmd shim', () => {
        const launch = cmdLaunch(commandOfBytes(CMD_TYPED_LINE_BYTE_BUDGET + 100));
        expect(launch.launcher?.filePath.endsWith('launch.cmd')).toBe(true);
        expect(launch.route).toBe('launcher');
      });
    });

    it('leaves PowerShell and Git Bash on Windows typed at any length', () => {
      for (const shell of ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Program Files\\Git\\bin\\bash.exe']) {
        const launch = cmdLaunch(commandOfBytes(15_000), { shell });
        expect(launch.launcher, shell).toBeNull();
        expect(launch.typedLine, shell).toContain(commandOfBytes(15_000));
      }
    });
  });
});
