/**
 * A long launch through a real cmd.exe in a real ConPTY, built by the real Claude
 * builder and `buildTypedLaunch`, with `launch.cmd` written as `performSpawn` writes
 * it. Tests read the argv the child received, never the scrollback.
 *
 * cmd refuses a typed line past 8190 characters (Sentry DESKTOP-2D), and a batch
 * file does not read a line the way a prompt does, so these catch what a string pin
 * cannot: percent expansion, the code page a batch file is read in, `call` parsing
 * its line twice, and the parser losing its place in a quote past 8191 characters,
 * where a `&` runs the rest of the prompt as a command. That is why every awkward
 * character here appears at the head of the prompt and again at its tail, and why a
 * test watches for what a command in the tail would have written: a filler of one
 * repeated letter ran 15769 characters clean. node-pty rather than `typeAtCmdPrompt`,
 * which refuses non-ASCII text, and `chcp` needs a real console.
 *
 * "Exact" means what typing the line would have delivered: cmd writes a content `"`
 * as `'`, the trade every Windows prompt quote makes (`escapeForDoubleQuotedShell`).
 *
 * A shim that stayed under PowerShell or Git Bash meets the same limit with no
 * `launch.cmd` at all, so those two cases are here as well.
 *
 * Windows only, in shell-quoting-windows.yml.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn as ptySpawn, type IPty } from 'node-pty';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandBuilder } from '../../src/main/agent/adapters/claude';
import { directLaunchOfBatchShim } from '../../src/main/agent/shared/npm-shim-target';
import { classifyLaunchOutput } from '../../src/main/pty/agent-launch-report';
import { buildTypedLaunch, type TypedLaunch } from '../../src/main/pty/spawn/typed-launch';
import { stripAnsiControlCodes } from '../../src/shared/terminal/ansi-strip';
import { quoteArg } from '../../src/main/shared/paths';

const CMD = 'cmd.exe';
const DEADLINE_MS = 20_000;
const POLL_MS = 50;
/** The agent head the builder is given, swapped for a real program by `headFor`. */
const AGENT_HEAD = 'C:\\agent\\agent.exe';
/** Where Git for Windows installs by default. A machine with it elsewhere skips those cases. */
const GIT_BASH = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');

/** npm's cmd-shim, as in shell-argv-probe.ts, with the script beside it. */
const NPM_STYLE_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\receiver.js" %*',
  '',
].join('\r\n');

/**
 * A hand-written trampoline: a `.cmd` that hands the `.ps1` beside it to Windows
 * PowerShell, the one every Windows has. Its execution policy flag is the
 * shim's own, so the launch that starts what it starts carries it too, and
 * this runs under whatever policy the machine has.
 */
const PS1_TRAMPOLINE = ['@echo off', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0receiver.ps1" %*', ''].join('\r\n');

/** The `.ps1` it runs, which passes its arguments on to node as npm's `.ps1` shim does. */
const PS1_RECEIVER = ['& node "$PSScriptRoot/receiver.js" $args', 'exit $LASTEXITCODE', ''].join('\r\n');

const RECEIVER = `const fs = require('node:fs');
fs.writeFileSync(process.env.KANGENTIC_RECEIVER_OUT, JSON.stringify(process.argv.slice(2)), 'utf8');
fs.writeFileSync(\`\${process.env.KANGENTIC_RECEIVER_OUT}.tty\`, JSON.stringify({ stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true }), 'utf8');
fs.writeFileSync(\`\${process.env.KANGENTIC_RECEIVER_OUT}.env\`, JSON.stringify({ shimVariable: process.env.KANGENTIC_SHIM_VARIABLE ?? null }), 'utf8');
`;

/** How long a shell gets to print a prompt `endsAtPrompt` recognizes before its line is typed anyway. */
const PROMPT_WAIT_MS = 5000;

/**
 * Whether a shell's output so far ends at a prompt: `PS C:\dir> ` or `bash-5.2$ `,
 * once the escape sequences ConPTY and the shell wrap it in are taken off.
 */
function endsAtPrompt(output: string): boolean {
  return /[$>] ?$/.test(stripAnsiControlCodes(output));
}

const AWKWARD = `Fix %PATH% at 100% with %KNG_PROBE% and %NOTSET% café 日本語 \u{1F389} a&b a|b a<b a>b a^b !bang! ; say "hi" C:\\dir\\%KNG_PROBE%\\x`;
/** What a command in the tail would write, if cmd ever read the tail as a command. */
const INJECTED_FILE = 'injected.txt';
const INJECTION = `& echo pwned> ${INJECTED_FILE} & rem `;
const FILLER = 'filler text '.repeat(760);
const PROMPT = `${AWKWARD} ${FILLER}${AWKWARD} ${INJECTION}<task> </task> END`;

describe.runIf(process.platform === 'win32')('launch.cmd through a real cmd', () => {
  let root: string;
  const shells: IPty[] = [];
  const promptWaits: NodeJS.Timeout[] = [];

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-launcher-'));
    expect(PROMPT.length).toBeGreaterThan(9000);
  });

  afterEach(() => {
    for (const promptWait of promptWaits.splice(0)) clearTimeout(promptWait);
    for (const shell of shells.splice(0)) {
      try {
        shell.kill();
      } catch {
        // Already gone.
      }
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  /** A session folder and a receiver, under a folder of this name. */
  function folderNamed(name: string): { directory: string; receiver: string; resultFile: string } {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    const receiver = path.join(directory, 'receiver.js');
    fs.writeFileSync(receiver, RECEIVER);
    return { directory, receiver, resultFile: path.join(directory, 'argv.json') };
  }

  function builtCommand(cliPath: string, { prompt = PROMPT, shell = CMD } = {}): string {
    return new CommandBuilder().buildClaudeCommand({
      cliPath,
      taskId: 'task-1',
      cwd: root,
      permissionMode: 'default',
      sessionId: 'session-1',
      shell,
      prompt,
    });
  }

  /** The builder's command with its head swapped for node and the receiver, an `.exe` head. */
  function exeCommand(receiver: string): string {
    const built = builtCommand(AGENT_HEAD);
    const head = quoteArg(AGENT_HEAD, CMD);
    expect(built.startsWith(`${head} `)).toBe(true);
    // By hand, not `quoteArg`: it collapses a run of spaces, and the folder holds one.
    return `${quoteArg(process.execPath, CMD)} "${receiver.replace(/(\\*)%/g, '$1$1"^%"')}"${built.slice(head.length)}`;
  }

  function launchFor(command: string, directory: string): TypedLaunch {
    return buildTypedLaunch({
      command,
      shell: CMD,
      sessionDirectory: path.join(directory, 'session'),
      platform: 'win32',
      batchShimLaunch: directLaunchOfBatchShim,
    });
  }

  /**
   * Type a launch as `performSpawn` does, 100 ms after cmd starts. `atPrompt` types
   * when the shell prints its prompt instead, for PowerShell and Git Bash, which take
   * longer to reach one.
   *
   * At the prompt and not after a fixed wait, which is what this used to do (1500 ms).
   * Measured on Git for Windows on a busy machine: a 9000 character line typed into a
   * bash already idle at its prompt arrived 1088 characters short in 4 of 15 tries (at
   * 400, 800 and 1500 ms), always that count, with nothing printed. Typed as the prompt
   * appeared it arrived whole in 18 of 18, and at 100 ms, before bash reads anything,
   * which is when a spawn types, in 18 of 18. Windows PowerShell lost nothing at any
   * delay. Typed from the output that brings the prompt and not from a poll: again in
   * Git Bash, 50 ms or more after the prompt lost the same 1088 characters in 3 of 60
   * tries, and 25 ms or less lost nothing in 60.
   */
  function run(
    launch: TypedLaunch,
    resultFile: string,
    { program = CMD, args = [] as string[], atPrompt = false } = {},
  ): { output: () => string } {
    if (launch.launcher) {
      fs.mkdirSync(path.dirname(launch.launcher.filePath), { recursive: true });
      fs.writeFileSync(launch.launcher.filePath, launch.launcher.contents, { encoding: 'utf8', mode: 0o600 });
    }
    const shell = ptySpawn(program, args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: path.dirname(resultFile),
      env: {
        ...process.env,
        // What a shim's chain sets for its target goes on the PTY, as `performSpawn` puts it there.
        ...(launch.environment ?? {}),
        KNG_PROBE: 'EXPANDED',
        KANGENTIC_RECEIVER_OUT: resultFile,
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });
    shells.push(shell);
    let output = '';
    let typed = false;
    const type = (): void => {
      if (typed) return;
      typed = true;
      shell.write(`${launch.typedLine}\r`);
    };
    shell.onData((chunk) => {
      output += chunk;
      if (atPrompt && !typed && endsAtPrompt(output)) type();
    });
    // A prompt this does not recognize still gets its line, as the fixed wait gave it.
    promptWaits.push(setTimeout(type, atPrompt ? PROMPT_WAIT_MS : 100));
    return { output: () => output };
  }

  async function waitFor(condition: () => boolean, label: () => string): Promise<void> {
    const deadline = Date.now() + DEADLINE_MS;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label()}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }

  async function argvReceived(resultFile: string, runOutput: () => string): Promise<string[]> {
    await waitFor(() => fs.existsSync(resultFile), () => `the child, with output: ${JSON.stringify(runOutput().slice(-400))}`);
    return JSON.parse(fs.readFileSync(resultFile, 'utf8')) as string[];
  }

  const delivered = PROMPT.replaceAll('"', "'");

  it.each([
    { label: 'a plain folder', name: 'plain' },
    { label: 'a folder holding a run of spaces', name: 'two  spaces' },
    { label: 'a folder holding %NAME%', name: '%KNG_PROBE%dir' },
    { label: 'a folder holding a caret and an ampersand', name: 'a^b & c' },
    { label: 'a folder holding non-ASCII text', name: 'café' },
  ])('delivers the whole prompt to an .exe from $label', async ({ name }) => {
    const { directory, receiver, resultFile } = folderNamed(`exe-${name}`);
    const launch = launchFor(exeCommand(receiver), directory);
    expect(launch.launcher).not.toBeNull();

    const { output } = run(launch, resultFile);

    expect((await argvReceived(resultFile, output)).at(-1)).toBe(delivered);
    expect(fs.existsSync(path.join(directory, INJECTED_FILE))).toBe(false);
  }, 30_000);

  it('leaves the agent a real console: a TUI needs stdin and stdout on it', async () => {
    const { directory, receiver, resultFile } = folderNamed('console');
    const { output } = run(launchFor(exeCommand(receiver), directory), resultFile);

    await argvReceived(resultFile, output);
    await waitFor(() => fs.existsSync(`${resultFile}.tty`), () => 'the console report');

    expect(JSON.parse(fs.readFileSync(`${resultFile}.tty`, 'utf8'))).toEqual({ stdin: true, stdout: true });
  }, 30_000);

  it('carries a far longer command whole, with an escape across every alignment of the limit', async () => {
    const { directory, receiver, resultFile } = folderNamed('far-longer');
    const longPrompt = `${AWKWARD} ${'^&'.repeat(4400)} ${'filler text '.repeat(1800)}${INJECTION}END`;
    const built = builtCommand(AGENT_HEAD, { prompt: longPrompt });
    const head = quoteArg(AGENT_HEAD, CMD);
    const command = `${quoteArg(process.execPath, CMD)} "${receiver}"${built.slice(head.length)}`;
    const launch = launchFor(command, directory);
    expect(launch.launcher).not.toBeNull();

    const { output } = run(launch, resultFile);

    expect((await argvReceived(resultFile, output)).at(-1)).toBe(longPrompt.replaceAll('"', "'"));
    expect(fs.existsSync(path.join(directory, INJECTED_FILE))).toBe(false);
  }, 30_000);

  it.each([
    { label: 'a plain folder', name: 'plain' },
    { label: 'a folder holding %NAME%', name: '%KNG_PROBE%dir' },
  ])('delivers the whole prompt past an npm .cmd shim from $label', async ({ name }) => {
    const { directory, resultFile } = folderNamed(`shim-${name}`);
    const shimPath = path.join(directory, 'agent.cmd');
    fs.writeFileSync(shimPath, NPM_STYLE_SHIM);
    const launch = launchFor(builtCommand(shimPath), directory);
    expect(launch.launcher?.contents).not.toContain('agent.cmd');

    const { output } = run(launch, resultFile);

    expect((await argvReceived(resultFile, output)).at(-1)).toBe(delivered);
    expect(fs.existsSync(path.join(directory, INJECTED_FILE))).toBe(false);
  }, 30_000);

  // Sentry DESKTOP-3Y: a shim that runs a `.ps1` was refused past the budget.
  it('delivers the whole prompt past a .cmd shim that runs a .ps1, through the PowerShell it names', async () => {
    const { directory, resultFile } = folderNamed('ps1-shim');
    const shimPath = path.join(directory, 'agent.cmd');
    fs.writeFileSync(shimPath, PS1_TRAMPOLINE);
    fs.writeFileSync(path.join(directory, 'receiver.ps1'), PS1_RECEIVER);
    const launch = launchFor(builtCommand(shimPath), directory);
    expect(launch.launcher?.contents).not.toContain('agent.cmd');
    expect(launch.launcher?.contents).toContain('@"powershell" -NoProfile -ExecutionPolicy Bypass -File "');

    const { output } = run(launch, resultFile);

    expect((await argvReceived(resultFile, output)).at(-1)).toBe(delivered);
    expect(fs.existsSync(path.join(directory, INJECTED_FILE))).toBe(false);
  }, 30_000);

  // DESKTOP-3Y on 0.66.0: a shim that sets a variable before its `.ps1` was refused
  // past the budget. The variable now rides the PTY's environment to the agent.
  it('carries a variable the shim sets to the program behind its .ps1, through a real console', async () => {
    const { directory, resultFile } = folderNamed('ps1-shim-variable');
    const shimPath = path.join(directory, 'agent.cmd');
    fs.writeFileSync(shimPath, [
      '@echo off',
      'set "KANGENTIC_SHIM_VARIABLE=%~dp0carried"',
      'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0receiver.ps1" %*',
      '',
    ].join('\r\n'));
    fs.writeFileSync(path.join(directory, 'receiver.ps1'), PS1_RECEIVER);
    const launch = launchFor(builtCommand(shimPath), directory);
    expect(launch.launcher?.contents).not.toContain('agent.cmd');
    expect(launch.environment).toEqual({ KANGENTIC_SHIM_VARIABLE: `${directory}${path.sep}carried` });

    const { output } = run(launch, resultFile);

    expect((await argvReceived(resultFile, output)).at(-1)).toBe(delivered);
    await waitFor(() => fs.existsSync(`${resultFile}.env`), () => 'the environment report');
    expect(JSON.parse(fs.readFileSync(`${resultFile}.env`, 'utf8'))).toEqual({ shimVariable: `${directory}${path.sep}carried` });
  }, 30_000);

  it('still types a line cmd can take, and that line reaches the shim', async () => {
    const { directory, resultFile } = folderNamed('short-shim');
    const shimPath = path.join(directory, 'agent.cmd');
    fs.writeFileSync(shimPath, NPM_STYLE_SHIM);
    const launch = launchFor(builtCommand(shimPath, { prompt: `${AWKWARD} ${'filler text '.repeat(500)}END` }), directory);
    expect(launch.launcher).toBeNull();

    const { output } = run(launch, resultFile);

    expect((await argvReceived(resultFile, output)).at(-1)).toContain(' END');
  }, 30_000);

  describe.each([
    { label: 'Windows PowerShell', shell: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] },
    ...(fs.existsSync(GIT_BASH) ? [{ label: 'Git Bash', shell: GIT_BASH, args: ['--noprofile', '--norc', '-i'] }] : []),
  ])('a shim that stayed under $label', ({ shell, args }) => {
    // ASCII on purpose: this reads the shim's line, and Windows PowerShell drops some
    // characters from a typed line. 8050 is the length that used to run nothing and
    // print nothing, and 9000 the one that used to be refused.
    it.each([8050, 9000])('delivers a prompt of %i characters past it, with a command in the tail', async (length) => {
      const { directory, resultFile } = folderNamed(`stayed-${path.basename(shell)}-${length}`);
      const shimPath = path.join(directory, 'agent.cmd');
      fs.writeFileSync(shimPath, NPM_STYLE_SHIM);
      const tail = `x ${INJECTION}END`;
      const prompt = `${'a'.repeat(length - tail.length)}${tail}`;
      const launch = buildTypedLaunch({
        command: builtCommand(shimPath, { prompt, shell }),
        shell,
        sessionDirectory: path.join(directory, 'session'),
        platform: 'win32',
        batchShimLaunch: directLaunchOfBatchShim,
      });
      expect(launch.typedLine).not.toContain('agent.cmd');

      const { output } = run(launch, resultFile, { program: shell, args, atPrompt: true });

      expect((await argvReceived(resultFile, output)).at(-1)).toBe(prompt);
      expect(fs.existsSync(path.join(directory, INJECTED_FILE))).toBe(false);
    }, 30_000);

    // Sentry DESKTOP-3Y on 0.75.0: a short line cmd would act on, whose shim hands node a script with no extension.
    it('delivers a bare operator to a node script with no extension', async () => {
      const { directory, receiver, resultFile } = folderNamed(`stayed-extensionless-${path.basename(shell)}`);
      fs.renameSync(receiver, path.join(directory, 'receiver'));
      const shimPath = path.join(directory, 'agent.cmd');
      fs.writeFileSync(shimPath, NPM_STYLE_SHIM.replace('receiver.js', 'receiver'));
      const prompt = 'a<b&c|d^e';
      const launch = buildTypedLaunch({
        command: builtCommand(shimPath, { prompt, shell }),
        shell,
        sessionDirectory: path.join(directory, 'session'),
        platform: 'win32',
        batchShimLaunch: directLaunchOfBatchShim,
      });
      expect(launch.route).toBe('shim_direct');

      const { output } = run(launch, resultFile, { program: shell, args, atPrompt: true });

      expect((await argvReceived(resultFile, output)).at(-1)).toBe(prompt);
    }, 30_000);

    // Sentry DESKTOP-3Y on 0.77.0: a launcher that names its target through a variable. The plain prompt
    // goes through the launcher, so real cmd says which path it starts, and the direct start has to agree.
    it.each([
      { prompt: 'plain', route: 'typed' },
      { prompt: 'a<b&c|d^e', route: 'shim_direct' },
    ])('delivers $prompt past a launcher whose target sits under a variable, as $route', async ({ prompt, route }) => {
      const { directory, resultFile } = folderNamed(`stayed variable-${path.basename(shell)}-${route}`);
      const shimPath = path.join(directory, 'agent.cmd');
      fs.writeFileSync(shimPath, [
        '@echo off',
        'set "RECEIVER_FOLDER=%~dp0"',
        // cmd expands a whole line before it runs any of it, so the start reads the folder set above.
        `set "RECEIVER_FOLDER=C:\\not-there" & "${process.execPath}" "%receiver_folder%receiver.js" %*`,
        '',
      ].join('\r\n'));
      const launch = buildTypedLaunch({
        command: builtCommand(shimPath, { prompt, shell }),
        shell,
        sessionDirectory: path.join(directory, 'session'),
        platform: 'win32',
        batchShimLaunch: directLaunchOfBatchShim,
      });
      expect(launch.route).toBe(route);

      const { output } = run(launch, resultFile, { program: shell, args, atPrompt: true });
      let exited = false;
      shells.at(-1)?.onExit(() => { exited = true; });

      expect((await argvReceived(resultFile, output)).at(-1)).toBe(prompt);
      // A shell killed while cmd still reads the launcher leaves that cmd holding the folder for a
      // while, and the folder's removal fails. The shell takes this line once the launcher is done.
      shells.at(-1)?.write('exit\r');
      await waitFor(() => exited, () => `the shell to exit, with output: ${JSON.stringify(output().slice(-400))}`);
      // Two waits of up to `DEADLINE_MS` each, and the prompt's, so each can say what it waited for.
    }, 50_000);

    it('delivers a prompt past a shim that runs a .ps1, with a command in the tail', async () => {
      const { directory, resultFile } = folderNamed(`stayed-ps1-${path.basename(shell)}`);
      const shimPath = path.join(directory, 'agent.cmd');
      fs.writeFileSync(shimPath, PS1_TRAMPOLINE);
      fs.writeFileSync(path.join(directory, 'receiver.ps1'), PS1_RECEIVER);
      const tail = `x ${INJECTION}END`;
      const prompt = `${'a'.repeat(9000 - tail.length)}${tail}`;
      const launch = buildTypedLaunch({
        command: builtCommand(shimPath, { prompt, shell }),
        shell,
        sessionDirectory: path.join(directory, 'session'),
        platform: 'win32',
        batchShimLaunch: directLaunchOfBatchShim,
      });
      expect(launch.typedLine).not.toContain('agent.cmd');
      expect(launch.typedLine).toContain('powershell -NoProfile -ExecutionPolicy Bypass -File ');

      const { output } = run(launch, resultFile, { program: shell, args, atPrompt: true });

      expect((await argvReceived(resultFile, output)).at(-1)).toBe(prompt);
      expect(fs.existsSync(path.join(directory, INJECTED_FILE))).toBe(false);
    }, 30_000);
  });

  describe.each([
    { label: 'cmd', shell: CMD, args: [] as string[], atPrompt: false },
    { label: 'Windows PowerShell', shell: 'powershell.exe', args: ['-NoLogo', '-NoProfile'], atPrompt: true },
    ...(fs.existsSync(GIT_BASH) ? [{ label: 'Git Bash', shell: GIT_BASH, args: ['--noprofile', '--norc', '-i'], atPrompt: true }] : []),
  ])('a shim that cannot be read past, under $label', ({ shell, args, atPrompt }) => {
    // Sentry DESKTOP-3Y on 0.74.0: past cmd's budget in bytes, within it in characters, through a shim
    // whose text cannot be read past. The short line says which of these characters this shell keeps at
    // all, so a character it drops at any length is not read as the length's doing.
    it.each([
      { length: 600, throughUnreadShim: false },
      { length: 6_400, throughUnreadShim: true },
    ])('delivers $length characters of Swedish and Japanese', async ({ length, throughUnreadShim }) => {
      const { directory, resultFile } = folderNamed(`unread-${path.basename(shell)}-${length}`);
      const shimPath = path.join(directory, 'agent.cmd');
      fs.writeFileSync(shimPath, PS1_TRAMPOLINE.replace('@echo off', '@echo off\r\nif defined KANGENTIC_NEVER_SET set "KANGENTIC_SHIM_MODE=ci"'));
      fs.writeFileSync(path.join(directory, 'receiver.ps1'), PS1_RECEIVER);
      const prompt = `${'Rätta <task> inloggningen & så att åäö ÅÄÖ fungerar 日本語の指示 '.repeat(200).slice(0, length - 4).trimEnd()} END`;
      const launch = buildTypedLaunch({
        command: builtCommand(shimPath, { prompt, shell }),
        shell,
        sessionDirectory: path.join(directory, 'session'),
        platform: 'win32',
        batchShimLaunch: directLaunchOfBatchShim,
      });
      expect(launch.typedLine).toContain('agent.cmd');
      expect(launch.throughUnreadShim).toBe(throughUnreadShim);

      const { output } = run(launch, resultFile, { program: shell, args, atPrompt });

      expect((await argvReceived(resultFile, output)).at(-1)).toBe(prompt);
    }, 30_000);
  });

  it('names a typed line past the limit, and starts nothing', async () => {
    const { receiver, resultFile } = folderNamed('refused');
    const launch = buildTypedLaunch({ command: exeCommand(receiver), shell: CMD, sessionDirectory: null, platform: 'win32', batchShimLaunch: directLaunchOfBatchShim });
    expect(launch.launcher).toBeNull();
    expect(launch.typedLineBytes).toBeGreaterThan(8191);

    const { output } = run(launch, resultFile);
    await waitFor(() => output().includes('too long'), () => 'the refusal');

    expect(classifyLaunchOutput(output())).toBe('line_too_long');
    expect(fs.existsSync(resultFile)).toBe(false);
  }, 30_000);

  it('names a shim it cannot get past, rather than failing with no error', async () => {
    const { directory, resultFile } = folderNamed('unreadable-shim');
    const shimPath = path.join(directory, 'agent.cmd');
    fs.writeFileSync(shimPath, '@echo off\r\nexit /b 1\r\n');
    const launch = launchFor(builtCommand(shimPath), directory);
    expect(launch.launcher).toBeNull();

    const { output } = run(launch, resultFile);
    await waitFor(() => classifyLaunchOutput(output()) === 'line_too_long', () => `the refusal, with output: ${JSON.stringify(output().slice(-400))}`);

    expect(fs.existsSync(resultFile)).toBe(false);
  }, 30_000);
});
