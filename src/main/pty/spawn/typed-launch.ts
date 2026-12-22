import path from 'node:path';
import {
  adaptCommandForShell,
  buildSpawnClearPrelude,
  isCmdShell,
  isFishShell,
  isNushellShell,
  isPowerShellShell,
  isUncPath,
  parseWslUncPath,
  quoteArg,
  toWslPath,
} from '../../shared/paths';
import { quoteCmdExecutable, shellProgramName } from '../../../shared/utils/shell-quote';
import { isWindowsBatchShim, type BatchShimGiveUpDetail, type BatchShimLaunch } from '../../agent/shared/npm-shim-target';
import {
  AgentBatchShimUnresolvedError,
  AgentCommandTooLongError,
  type AgentStartRefusedError,
  type BatchShimRefusedFor,
} from './agent-start-refused';
import { parseWslShellSpec, type WslShellSpec } from '../process-tag/task-process-tag';

/** CreateProcess's limit on a command line, in characters: 32,767 less its terminating NUL. */
export const WINDOWS_COMMAND_LINE_LIMIT = 32_766;

/** cmd.exe's limit on the line it reads, which a `.cmd` or `.bat` head runs through too. */
export const CMD_COMMAND_LINE_LIMIT = 8_191;

/** Linux's MAX_ARG_STRLEN: the most bytes one argument to `exec` can hold. */
export const LINUX_ARGUMENT_BYTE_LIMIT = 131_072;

/**
 * Whether a launch's arguments reach Linux's `exec`: on Linux, and from a WSL
 * shell, whose CLI runs in the distro. A description under
 * `TASK_DESCRIPTION_MAX_LENGTH` cannot reach this limit, but an imported one can.
 * macOS has no limit per argument, and its 1 MiB for a whole launch is out of
 * reach.
 */
export function launchRunsOnLinux(input: { shell: string; platform: NodeJS.Platform }): boolean {
  return input.platform === 'linux' || (input.platform === 'win32' && parseWslShellSpec(input.shell) !== null);
}

/**
 * The longest command line a Windows launch can have, in characters, or null off
 * Windows and under a WSL shell, where a launch has no such limit.
 */
export function commandLineLimit(input: {
  /** The program the command starts: an agent's path, or a built command's head. */
  program: string;
  shell: string;
  platform: NodeJS.Platform;
}): number | null {
  if (input.platform !== 'win32' || parseWslShellSpec(input.shell) !== null) return null;
  const throughCmd = isCmdShell(input.shell.toLowerCase()) || isWindowsBatchShim(input.program);
  return throughCmd ? CMD_COMMAND_LINE_LIMIT : WINDOWS_COMMAND_LINE_LIMIT;
}

/**
 * A built command's first token, without the quotes `quoteArg` gave it. A POSIX
 * shell's apostrophe is `'\''` inside single quotes, which does not end the token.
 */
function commandHead(command: string): string {
  const trimmed = command.trimStart();
  const quote = trimmed[0];
  if (quote === "'") {
    const quoted = /^'((?:[^']|'\\'')*)'/.exec(trimmed);
    return quoted ? quoted[1].replaceAll("'\\''", "'") : trimmed.slice(1);
  }
  if (quote === '"') {
    const closing = trimmed.indexOf(quote, 1);
    return closing === -1 ? trimmed.slice(1) : trimmed.slice(1, closing);
  }
  const space = trimmed.search(/\s/);
  return space === -1 ? trimmed : trimmed.slice(0, space);
}

/**
 * What a command takes up as a process's command line, as opposed to as typed.
 * PowerShell's backtick escapes are spent before the process starts, so they
 * count for nothing. A `"` a Git Bash keeps inside single quotes reaches the
 * Windows program as `\"`, so it counts for two.
 */
function processCommandLineLength(command: string, shellName: string): number {
  if (isPowerShellShell(shellName)) return command.replace(/`([\s\S])/g, '$1').length;
  if (isCmdShell(shellName)) return command.length;
  return command.length + (command.match(/"/g)?.length ?? 0);
}

/**
 * Whether a built command can start at all under `shell`. A launch past its
 * limit fails in the shell with the agent never started, and nothing reports it
 * for minutes, so the spawn refuses one before it has a PTY
 * (`AgentCommandTooLongError`). On Linux this measures the whole command, which
 * is never shorter than its longest argument.
 */
export function commandFitsShell(input: { command: string; shell: string; platform: NodeJS.Platform }): boolean {
  if (launchRunsOnLinux(input)) return Buffer.byteLength(input.command, 'utf8') <= LINUX_ARGUMENT_BYTE_LIMIT;
  const limit = commandLineLimit({ program: commandHead(input.command), shell: input.shell, platform: input.platform });
  if (limit === null) return true;
  return processCommandLineLength(input.command, input.shell.toLowerCase()) <= limit;
}

/**
 * The longest line, in bytes with its Enter, that a spawn types into a shell.
 *
 * A spawn types its command 100 ms after the shell starts, and a shell in its
 * startup files has not reached its line editor, so the tty is in canonical
 * mode. There the kernel keeps one line per its own limit and drops the rest,
 * the Enter included: 1024 bytes on macOS (`MAX_CANON`), about 4 KB on Linux.
 * The agent then never starts, and nothing reports an error. Whether a long
 * line survives depends on how far the shell got in those 100 ms.
 *
 * Under 1024 with room to spare, since a key the user pressed may already be
 * in the same queue.
 */
export const TYPED_LINE_BYTE_BUDGET = 900;

/**
 * The longest line, in bytes with its Enter, that a spawn types into cmd whole.
 * One exception is held to the same number in characters: an agent's line at a
 * `.cmd` shim that cannot be read past (`fitsUnreadShim`).
 *
 * cmd has a line limit of its own, reached through a real ConPTY at any point in
 * its startup: 8190 typed characters ran, and 8191 printed "The input line is too
 * long." and ran nothing, a `cls` ahead of it included. The limit counts UTF-16
 * characters and this counts UTF-8 bytes, which is never fewer, so it errs safe.
 *
 * Well under that limit, for two reasons. An npm `.cmd` shim's `%*` line has the
 * same limit with the shim's own text added (the node path, the script path,
 * PATHEXT), and past it the shim fails with no error at all. And a key the user
 * pressed may share the line. Nearly every launch stays typed: a 2E resume line
 * was 1575 bytes.
 */
export const CMD_TYPED_LINE_BYTE_BUDGET = 7000;

export interface TypedLaunchInput {
  /** The agent command, before any shell adaptation. */
  command: string;
  /** The session's shell spec, as `performSpawn` resolved it. */
  shell: string;
  /** The folder a launcher file may go in, or null to always type the command. */
  sessionDirectory: string | null;
  /** Injectable for tests (cross-platform parity); production passes the real one. */
  platform: NodeJS.Platform;
  /** What a `.cmd` head would start, or null when that cannot be known (`directLaunchOfBatchShim`). */
  batchShimLaunch: (shimPath: string) => BatchShimLaunch | null;
  /**
   * Variables set on the PTY that the shell's own startup files must not replace: an account's
   * home variable (`CLAUDE_CONFIG_DIR`). Set again on the typed line (`buildEnvReassertPrelude`).
   */
  reassertEnv?: Readonly<Record<string, string>>;
  /**
   * A command with no agent behind it (a raw `SESSION_SPAWN`). Its operators are
   * the user's own, meant for the shell it is typed into, so only cmd's length
   * limit moves it off a `.cmd` head (`typedPastBatchShim`).
   */
  rawCommand?: boolean;
}

/** A name a POSIX shell and fish both take as a variable. */
const SHELL_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The shells that take `export NAME=value;`. Any other (tcsh, xonsh, elvish) gets no line. */
const EXPORT_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh']);

/**
 * Sets `env` again on the typed line, after the shell's startup files have run. Measured on
 * Ubuntu 24.04 in WSL2: a login shell started with `CLAUDE_CONFIG_DIR` on its environment and a
 * `~/.bashrc`, `~/.zshrc` or `config.fish` that exports another value runs its command with the
 * file's value, in bash, zsh and fish alike, so an account session would run in that folder and
 * a `/login` there would reach it (Sentry DESKTOP-4R). Typed after the rc file, the value holds.
 *
 * bash, zsh, sh, dash and ksh take `export`, fish `set -gx`. Every other shell is left as it is,
 * Windows shells, nushell and PowerShell included: nothing was measured there. A name that is not
 * a plain variable name is skipped, and so is a value with a line break, which would end the
 * typed line. Every value goes through `quoteArg` with `multiline`, which keeps it exact: the
 * default form collapses a run of spaces, which a folder name may hold.
 */
export function buildEnvReassertPrelude(
  env: Readonly<Record<string, string>> | undefined,
  shellName: string,
  platform: NodeJS.Platform,
): string {
  if (!env || platform === 'win32') return '';
  const fish = isFishShell(shellName);
  if (!fish && !EXPORT_SHELLS.has(shellProgramName(shellName))) return '';
  return Object.entries(env)
    .filter(([name, value]) => SHELL_VARIABLE_NAME.test(name) && !/[\r\n]/.test(value))
    .map(([name, value]) => {
      const quoted = quoteArg(value, shellName, { multiline: true });
      return fish ? `set -gx ${name} ${quoted}; ` : `export ${name}=${quoted}; `;
    })
    .join('');
}

export interface TypedLaunch {
  /** What to type into the shell, without its Enter. */
  typedLine: string;
  /** Bytes the kernel sees for that line, its Enter included. */
  typedLineBytes: number;
  /** The file `typedLine` sources, which the caller writes before typing. */
  launcher: { filePath: string; contents: string } | null;
  /**
   * The `.cmd` head this launch could not get past, or null. Set with the named
   * refusal typed in its place, which only a raw command ever reaches: an
   * agent's start is refused before its PTY (`launchRefusal`).
   */
  refusedShimPath: string | null;
  /** Why the launch had to get past that head, set with `refusedShimPath`. */
  refusedFor: BatchShimRefusedFor | null;
  /**
   * How the command reaches its program, for the launch report (`typed_route`):
   * typed as built, through a launcher file, or typed as what a `.cmd` head
   * would have started (`typedPastBatchShim`).
   */
  route: TypedLaunchRoute;
  /**
   * The variables a `.cmd` head's chain sets for what it starts, when this launch
   * starts that target directly instead (`BatchShimLaunch.environment`). The
   * spawn puts them on the PTY, so the agent gets what the shim would have given
   * it. Null when the launch runs through the shim, which sets them itself, or
   * the chain sets none.
   */
  environment: Readonly<Record<string, string>> | null;
  /**
   * The variables that chain unsets for what it starts (`BatchShimLaunch.unset`), which the
   * spawn removes from the PTY's environment. Null as `environment` is, or when it unsets none.
   */
  unset: readonly string[] | null;
  /**
   * The line is past cmd's budget in bytes and goes through a `.cmd` head whose
   * text could not be read, because it is within that budget in characters
   * (`fitsUnreadShim`). A caller that can type the prompt in instead does.
   */
  throughUnreadShim: boolean;
}

export type TypedLaunchRoute = 'typed' | 'launcher' | 'shim_direct';

/**
 * What a spawn types in place of a command whose `.cmd` head it cannot get past,
 * by why it had to: a line past cmd's budget, or arguments cmd would act on.
 */
const SHIM_REFUSAL_TEXT: Readonly<Record<BatchShimRefusedFor, string>> = {
  too_long: 'The command line is too long.',
  cmd_operator: 'The agent launcher could not be read, so it was not started from this shell.',
};

/**
 * What cmd acts on in a line it reads: a redirect, a command separator or pipe,
 * its escape, and a variable. Under PowerShell and Git Bash an argument with no
 * space reaches a `.cmd` shim's cmd with no quotes around it, so cmd reads these
 * in it (Sentry DESKTOP-4Z). Limited to what was measured: `!` and parentheses
 * act only under delayed expansion or inside a block, and a shim's `%*` line is
 * neither.
 */
const CMD_OPERATOR_CHARACTERS = /[<>&|^%]/;

/** What cmd acts on inside a double-quoted argument: only a variable. */
const CMD_QUOTED_OPERATOR_CHARACTERS = /%/;

/** PowerShell's double-quote characters: `"` and the curly ones its parser also reads as delimiters. */
const POWERSHELL_DOUBLE_QUOTES = new Set(['"', '\u201C', '\u201D', '\u201E']);

/** The character a PowerShell backtick escape stands for. */
function powerShellEscaped(character: string): string {
  if (character === 'n') return '\n';
  if (character === 't') return '\t';
  if (character === 'r') return '\r';
  return character;
}

/**
 * The argument values a command's text holds once `shellName` has removed its quoting,
 * or null for text it cannot read (an unclosed quote). It reads the two forms `quoteArg`
 * writes: PowerShell's bare token and `"..."` with backtick escapes and doubled curly
 * quotes, and a POSIX shell's bare token, `'...'` (an apostrophe as `'\''`) and `"..."`.
 */
export function shellArgumentValues(text: string, shellName: string): string[] | null {
  const powerShell = isPowerShellShell(shellName);
  const values: string[] = [];
  let current = '';
  let inToken = false;
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (/\s/.test(character)) {
      if (inToken) values.push(current);
      current = '';
      inToken = false;
      index += 1;
      continue;
    }
    inToken = true;
    if (powerShell && POWERSHELL_DOUBLE_QUOTES.has(character)) {
      index += 1;
      let closed = false;
      while (index < text.length) {
        const inner = text[index];
        if (inner === '`' && index + 1 < text.length) {
          current += powerShellEscaped(text[index + 1]);
          index += 2;
          continue;
        }
        if (POWERSHELL_DOUBLE_QUOTES.has(inner)) {
          if (POWERSHELL_DOUBLE_QUOTES.has(text[index + 1] ?? '')) {
            current += inner;
            index += 2;
            continue;
          }
          closed = true;
          index += 1;
          break;
        }
        current += inner;
        index += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (character === "'") {
      const closing = text.indexOf("'", index + 1);
      if (closing === -1) return null;
      if (powerShell && text[closing + 1] === "'") {
        current += `${text.slice(index + 1, closing)}'`;
        index = closing + 1;
        continue;
      }
      current += text.slice(index + 1, closing);
      index = closing + 1;
      continue;
    }
    if (!powerShell && character === '"') {
      index += 1;
      let closed = false;
      while (index < text.length) {
        const inner = text[index];
        if (inner === '\\' && index + 1 < text.length && /["\\$`]/.test(text[index + 1])) {
          current += text[index + 1];
          index += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        current += inner;
        index += 1;
      }
      if (!closed) return null;
      continue;
    }
    const escape = powerShell ? '`' : '\\';
    if (character === escape && index + 1 < text.length) {
      current += powerShell ? powerShellEscaped(text[index + 1]) : text[index + 1];
      index += 2;
      continue;
    }
    current += character;
    index += 1;
  }
  if (inToken) values.push(current);
  return values;
}

/**
 * Whether the shim's cmd would act on a character in these arguments. PowerShell and
 * Git Bash hand a native program an argument with a space in double quotes and one
 * without bare, so cmd reads a `< > & | ^` only in a value with no space, and a `%` in
 * any value. Measured with an npm-style shim that prints its argv, under Windows
 * PowerShell 5.1, pwsh 7 and Git Bash: a value holding `<` and `>` and no space failed,
 * and the same value with a space arrived intact (`codex-hook-overrides.test.ts`). Every
 * prompt has one: `{{task_xml}}` wraps it in `<task>`.
 *
 * That holds only while no value holds a `"`. Git Bash passes one as `\"`, which cmd
 * does not read as an escape: each `"` flips its quote state, so the text after it is
 * bare, in that value and in every one after it. Measured under Git Bash, where `quoteArg`
 * keeps a prompt's `"`: `Fix "a <b> & c" now` through the shim printed "& was unexpected
 * at this time." and ran nothing. So a `"` in any value makes every value count as bare.
 * Only a space or a tab counts as quoted. JavaScript's `\s` also matches a no-break
 * space, which a shell may not quote an argument for, and reading such a value as bare
 * can only step around the shim more often. Text the reader cannot split counts as acted
 * on. Either way the launch steps around the shim.
 */
export function cmdWouldActOn(text: string, shellName: string): boolean {
  const values = shellArgumentValues(text, shellName);
  if (values === null) return CMD_OPERATOR_CHARACTERS.test(text);
  const quoteStateKnown = !values.some((value) => value.includes('"'));
  const reachesCmdQuoted = (value: string): boolean => quoteStateKnown && /[ \t]/.test(value);
  return values.some((value) => (reachesCmdQuoted(value) ? CMD_QUOTED_OPERATOR_CHARACTERS : CMD_OPERATOR_CHARACTERS).test(value));
}

/**
 * Why an agent's start is refused before it has a PTY, or null when it can
 * start. The one place both refusals are decided, so a launch that cannot run
 * never shows a working agent first:
 *
 * - a command past its shell's limit (`commandFitsShell`), and
 * - a launch whose `.cmd` head cannot be read past, for a line past the typed
 *   budget in characters or arguments cmd would act on (`TypedLaunch.refusedShimPath`,
 *   `refusedFor`), which would type a named refusal and sit there until the
 *   absence sweep found it (Sentry DESKTOP-3Q, DESKTOP-3R, DESKTOP-4Z).
 *
 * `typedLaunch` is null when the spawn has no command to type.
 */
export function launchRefusal(input: {
  command: string;
  shell: string;
  platform: NodeJS.Platform;
  typedLaunch: TypedLaunch | null;
  /** Why the shim gave up, with its shape or its `.ps1` refusal (`batchShimGiveUpDetailOf`). Production reads the file again; tests inject. */
  shimGiveUpDetailOf: (shimPath: string) => BatchShimGiveUpDetail | null;
}): AgentStartRefusedError | null {
  if (!commandFitsShell(input)) return new AgentCommandTooLongError();
  const shimPath = input.typedLaunch?.refusedShimPath;
  if (!shimPath) return null;
  // The shim was read moments ago and could not be resolved. Read again only to
  // name why; a file that changed in between names whatever it says now.
  return new AgentBatchShimUnresolvedError(
    input.shimGiveUpDetailOf(shimPath) ?? { gaveUp: 'unreadable' },
    input.typedLaunch?.refusedFor ?? 'too_long',
  );
}

/**
 * Canonical mode is a POSIX tty's. A native Windows shell reads a console, which
 * has no such line limit, and a sourced `.ps1` would meet the execution policy
 * there, so PowerShell and Git Bash on Windows type every line, measured whole at
 * 15769 bytes. cmd is the exception, for a limit of its own
 * (`CMD_TYPED_LINE_BYTE_BUDGET`). A WSL shell reads a Linux tty in the distro.
 */
function readsPosixTty(wslShell: WslShellSpec | null, platform: NodeJS.Platform): boolean {
  return platform !== 'win32' || wslShell !== null;
}

/**
 * The launcher's path as the shell reads it, or null when it has none: a WSL
 * shell cannot reach a Windows share, or another distro's files. A sourced path
 * that does not resolve fails every launch, where a typed line fails only while
 * the shell is slow, so those type the whole command.
 */
function launcherPathForShell(filePath: string, wslShell: WslShellSpec | null): string | null {
  if (wslShell === null) return filePath;
  const distroPath = parseWslUncPath(filePath);
  if (distroPath) {
    const sameDistro = wslShell.distro === null || wslShell.distro.toLowerCase() === distroPath.distro.toLowerCase();
    return sameDistro ? distroPath.linuxPath : null;
  }
  return isUncPath(filePath) ? null : toWslPath(filePath);
}

/**
 * The file name and the statement that runs it, given the file's quoted path.
 *
 * A POSIX shell evaluates the file's text (`eval "$(cat <path>)"`) instead of
 * sourcing it. Measured on bash, a SIGHUP to the shell leaves an agent started
 * from a sourced file running, where it ends an agent typed at the prompt, and a
 * suspend ends a Linux Claude by exactly that hangup. `eval` keeps the agent a
 * job of the interactive shell, so the hangup reaches it as it does a typed line,
 * and still runs in this shell. `cat` rather than `$(< file)`, which dash and sh
 * lack. The text is parsed as the typed line would have been.
 *
 * fish, nushell, PowerShell and csh source instead:
 * nushell's `source` is a parser keyword that reads its path while the line
 * parses, so a literal is the only form it takes, and the file has to exist
 * before the line is typed. PowerShell dot-sources only a `.ps1`.
 * `typed-launch-round-trip.test.ts` hangs each of them up, except csh: no csh
 * runs in CI. csh refuses a newline inside quotes, and `adaptCommandForShell`
 * quotes for it as for sh, so a multi-line prompt fails there sourced as it
 * does typed.
 */
function launcherFormFor(shellName: string): { fileName: string; run: (quotedPath: string) => string } {
  if (isNushellShell(shellName)) return { fileName: 'launch.nu', run: (quotedPath) => `source ${quotedPath}` };
  if (isFishShell(shellName)) return { fileName: 'launch.fish', run: (quotedPath) => `source ${quotedPath}` };
  if (isPowerShellShell(shellName)) return { fileName: 'launch.ps1', run: (quotedPath) => `. ${quotedPath}` };
  const program = shellProgramName(shellName);
  if (program === 'csh' || program === 'tcsh') return { fileName: 'launch.csh', run: (quotedPath) => `source ${quotedPath}` };
  return { fileName: 'launch.sh', run: (quotedPath) => `eval "$(cat ${quotedPath})"` };
}

/**
 * Where a shell's launcher file goes in a session folder. A Linux platform (an SSH host) joins with
 * POSIX separators whatever this computer is, so a Windows desktop names the host's file right.
 */
export function launcherFilePath(shellName: string, sessionDirectory: string, platform: NodeJS.Platform): string {
  const pathModule = platform === 'linux' ? path.posix : path;
  return pathModule.join(sessionDirectory, launcherFormFor(shellName.toLowerCase()).fileName);
}

/** What a launch adds beside its line and launcher file: each is the plain case when left out. */
interface TypedLaunchExtras {
  /** How the line starts the agent; `launcher` when there is a launcher file, else `typed`. */
  route?: TypedLaunchRoute;
  /** The shim this launch refuses to start, and why. */
  refusal?: { shimPath: string; refusedFor: BatchShimRefusedFor } | null;
  /** The variables a `.cmd` head's chain sets, for a launch that starts its target directly. */
  environment?: TypedLaunch['environment'];
  /** The variables that chain unsets, for the same launch. */
  unset?: TypedLaunch['unset'];
}

function typedLaunchOf(typedLine: string, launcher: TypedLaunch['launcher'], extras: TypedLaunchExtras = {}): TypedLaunch {
  return {
    typedLine,
    typedLineBytes: Buffer.byteLength(`${typedLine}\r`, 'utf8'),
    launcher,
    refusedShimPath: extras.refusal?.shimPath ?? null,
    refusedFor: extras.refusal?.refusedFor ?? null,
    route: extras.route ?? (launcher ? 'launcher' : 'typed'),
    environment: extras.environment ?? null,
    unset: extras.unset ?? null,
    throughUnreadShim: false,
  };
}

/**
 * Undo `escapePercentForCmd`, leaving each `%` plain. Its `"^%"` works only on a
 * typed line: in a batch file percent expansion runs first and eats it. The match
 * is exact because `quoteArg` never leaves a content `"` under cmd.
 */
function withPlainPercents(cmdLine: string): string {
  return cmdLine.replace(/(\\*)"\^%"/g, (_escape, backslashes: string) => `${backslashes.slice(backslashes.length / 2)}%`);
}

/** The first word of a command, quoted or bare, and what follows it. */
function splitHead(command: string): { head: string; rest: string } {
  const match = /^"([^"]+)"(.*)$/s.exec(command) ?? /^'([^']+)'(.*)$/s.exec(command) ?? /^(\S+)(.*)$/s.exec(command);
  return match ? { head: match[1], rest: match[2] } : { head: '', rest: command };
}

/**
 * The words a shim would have started, in the order a command names them: the
 * program, its own flags, then the script. `quote` is the shell's quoting for
 * the program and the script. The flags go in bare, which is how the shim wrote
 * them: `directLaunchOfBatchShim` keeps only flags that need no quoting anywhere.
 */
function shimTargetWords(direct: BatchShimLaunch, quote: (word: string) => string): string[] {
  const words = [quote(direct.program), ...(direct.programArguments ?? [])];
  if (direct.script !== null) words.push(quote(direct.script));
  return words;
}

/** Whether cmd finds a program by name, through the working folder and then PATH, rather than at a path. */
function isBareProgramName(program: string): boolean {
  return !/[\\/]/.test(program);
}

/** A quoted word on a batch line, where cmd's percent expansion runs first. */
function quotedForBatch(word: string): string {
  return `"${word.replaceAll('%', '%%')}"`;
}

/**
 * A command's arguments as a batch file line. Every `"` and metacharacter takes a
 * caret and every `%` is doubled, so cmd is never inside a quote.
 *
 * It has to be. Past 8191 characters cmd's parser goes on reading the line but no
 * longer knows it is inside a quote, so with the argument quoted as a prompt quotes
 * it, a `<` past that point stops the launch and a `&` ends the command, running
 * the rest of the prompt as a second one (measured on cmd 10.0.26200, where a filler
 * of one repeated letter ran 15769 characters clean). A prompt can come from an
 * imported issue, so that is an injection. With nothing quoted there is no state to
 * lose. Measured to 30000 characters, exact, with metacharacters on both sides of
 * the limit and an escape across it in every alignment. cmd removes the carets, so
 * the agent's C runtime reads the quotes as it would have.
 *
 * A `for /f` variable is the other way to keep text from the parser, and it does
 * not work: past 8191 characters once expanded, nothing runs and nothing is printed.
 */
function batchArguments(text: string): string {
  return text.replace(/[\^&|<>()"]/g, '^$&').replaceAll('%', '%%');
}

/**
 * The text of `launch.cmd`, or null when no file can run this command.
 *
 * UTF-8 with no BOM, CRLF as measured. `chcp` first: a batch file is read in the
 * console's code page, so without it `café` arrives as `caf├⌐`. The code page
 * outlives the file, and that is accepted. A restore has to read the old page first
 * from `chcp`'s output, which is worded per locale, and would be a line that runs
 * after the agent exits, when nothing reads this console. The console is this
 * session's alone and ends with it, and a Node CLI writes to it as UTF-16.
 *
 * A `.cmd` or `.bat` head never runs from here. Its `%*` line fails past cmd's
 * limit with no error at all, so the file starts what the shim would have: node
 * and a script, a binary, or the PowerShell a shim hands a `.ps1` to, with the
 * flags the shim gives it. A shim that cannot be read gets null. With a program
 * named bare (`node`, `pwsh`) the file takes `.JS` off PATHEXT as npm's and pnpm's
 * shims do, so a `node.js` or `pwsh.js` in the task's folder cannot run. A
 * hand-written shim with no such line gets it too. That line outlives the file as
 * the code page does, in the same console.
 *
 * A bare `cliPath` override has no extension to read, and cmd resolves it through
 * PATHEXT, so a shim found that way still runs its `%*` line. The launch then ends
 * as any other that never started.
 *
 * The variables the shim's chain sets for what it starts come back beside the
 * text (`TypedLaunch.environment`), for the PTY's environment rather than `set`
 * lines here: the other shells start a shim's target with no file, and one place
 * for them keeps every shell the same.
 */
function cmdLauncherContents(
  adapted: string,
  batchShimLaunch: TypedLaunchInput['batchShimLaunch'],
): { contents: string; environment: TypedLaunch['environment']; unset: TypedLaunch['unset'] } | null {
  const { head, rest } = splitHead(withPlainPercents(adapted));
  const statements = ['@chcp 65001 >nul'];
  let program = quotedForBatch(head);
  let environment: TypedLaunch['environment'] = null;
  let unset: TypedLaunch['unset'] = null;
  if (isWindowsBatchShim(head)) {
    const direct = batchShimLaunch(head);
    if (direct === null) return null;
    if (isBareProgramName(direct.program)) statements.push('@set "PATHEXT=%PATHEXT:;.JS;=;%"');
    program = shimTargetWords(direct, quotedForBatch).join(' ');
    environment = direct.environment ?? null;
    unset = direct.unset ?? null;
  }
  statements.push(`@${program}${batchArguments(rest)}`);
  return { contents: `${statements.join('\r\n')}\r\n`, environment, unset };
}

/**
 * Whether an agent's line past `CMD_TYPED_LINE_BYTE_BUDGET` may go through a
 * `.cmd` shim whose text could not be read: it is past the budget only in bytes.
 *
 * The budget is in bytes and cmd's own limit is in characters. Measured under
 * Windows PowerShell 5.1 and Git Bash, through an npm shim, a `.cmd` that starts a
 * `.ps1`, and one whose `.ps1` runs an npm shim: the longest prompt that arrived
 * was 8,013 to 8,046 characters whether it was ASCII or Swedish, and 8,003
 * characters of mostly Japanese text (20,003 bytes) arrived whole. So this line goes
 * through, as an ASCII line of the same length always has, under cmd as under the others
 * (`cmd-launcher-round-trip.test.ts` types one at all three). A line past the
 * budget in characters does not: what is left for the shim's own text, and for a
 * second shim behind its `.ps1`, cannot be known.
 */
function fitsUnreadShim(input: TypedLaunchInput, fullLaunch: TypedLaunch): boolean {
  return input.rawCommand !== true && fullLaunch.typedLine.length + 1 <= CMD_TYPED_LINE_BYTE_BUDGET;
}

/** The launch for a line past cmd's budget: a launcher, the shim itself where its line still fits, or a named refusal. */
function cmdLaunch(sessionDirectory: string, input: TypedLaunchInput, prelude: string, adapted: string, fullLaunch: TypedLaunch): TypedLaunch {
  const launcher = cmdLauncherContents(adapted, input.batchShimLaunch);
  // Named rather than typed whole: under 8190 a too-long shim fails with no error.
  if (launcher === null) {
    if (fitsUnreadShim(input, fullLaunch)) return { ...fullLaunch, throughUnreadShim: true };
    const shimPath = splitHead(withPlainPercents(adapted)).head;
    return typedLaunchOf(`${prelude}echo ${SHIM_REFUSAL_TEXT.too_long}`, null, { refusal: { shimPath, refusedFor: 'too_long' } });
  }
  const filePath = path.join(sessionDirectory, 'launch.cmd');
  // `call` parses its line twice and doubles each caret, so it cannot find a path
  // holding one (measured). A bare path at a prompt runs the same file in the same
  // cmd, and reached every folder, but `call` is the form the tree was measured on.
  const run = filePath.includes('^') ? '' : 'call ';
  return typedLaunchOf(`${prelude}${run}${quoteCmdExecutable(filePath)}`, { filePath, contents: launcher.contents }, { environment: launcher.environment, unset: launcher.unset });
}

/**
 * A Windows shell that types every line, with a `.cmd` head that cmd would read
 * wrong: past cmd's budget, or with an operator in its arguments.
 *
 * That head stays only where `resolveShimLaunch` found no sibling or a blocked
 * execution policy (Windows PowerShell 5.1's default Restricted policy), and
 * PowerShell or Git Bash then hands the line to cmd, which runs the shim's `%*`
 * line. cmd reads that line wrong in two ways, and in both the line starts what
 * the shim would have, which these shells can do with no launcher:
 *
 * - **Length.** Measured with a metacharacter in the prompt's tail: up to 8000
 *   characters ran exact, about 8050 ran nothing and printed nothing, and from 8100
 *   cmd printed "The command line is too long."
 * - **An operator cmd would act on** (`cmdWouldActOn`). PowerShell removes its own
 *   quotes and quotes a native argument again only when it holds whitespace, so a
 *   `hooks.state={...}` with no space reaches cmd bare, while a prompt with a space,
 *   `<task>` envelope and all, reaches it quoted and literal. Codex's trust keys spell
 *   `C:\<session-flags>\config.toml` on Windows, and cmd read `<session-flags...`
 *   as an input redirect, printed "The system cannot find the file specified." and
 *   never ran the shim (Sentry DESKTOP-4Z). Measured with an npm-style shim that
 *   prints its argv, under Windows PowerShell 5.1, pwsh 7 and Git Bash alike: such a
 *   value failed every time, and ran intact once it held a space, had no `<` or
 *   `>`, or had node at the head. A `%NAME%` in a prompt is expanded there too, quoted
 *   or not, since `quoteArg` leaves `%` alone for PowerShell.
 *
 * The head's words are quoted for the shell, and it adapts them as it did the shim.
 * A shim that runs a `.ps1` starts its PowerShell here too, with the shim's flags. A
 * bare `node` or `pwsh` needs no PATHEXT line here: neither shell looks in the
 * working folder.
 *
 * A shim that cannot be read is refused by name wherever cmd would read the line
 * wrong: past the budget, as under cmd (`too_long`; its text is unknown, so the
 * limit is too, and a line of 7000 to 8000 characters that might have run is
 * refused, which beats one that fails with no error), and under it when cmd would
 * act on an operator in the arguments (`cmd_operator`).
 *
 * An agent's line past the budget only in bytes goes through instead
 * (`fitsUnreadShim`), unless cmd would act on an operator in it (`too_long`).
 *
 * A `^` or `%` alone may start the agent with its argument changed, and Kangentic
 * cannot start it safely from this shell either way, so it is refused too (the
 * owner's decision on DESKTOP-4Z). A `<` or `&`
 * inside a quoted prompt is literal to cmd, so that launch is typed as before, unless
 * a `"` in the arguments leaves cmd outside the quotes (`cmdWouldActOn`).
 *
 * A raw command (`TypedLaunchInput.rawCommand`) is moved off its head only past
 * the budget, as before: its operators are the user's, for the shell it runs in.
 */
function typedPastBatchShim(input: TypedLaunchInput, shellName: string, prelude: string, fullLaunch: TypedLaunch): TypedLaunch {
  // The command as given, not the adapted line `cmdLauncherContents` splits: this
  // text goes back through `adaptCommandForShell` below.
  const { head, rest } = splitHead(input.command);
  if (!isWindowsBatchShim(head)) return fullLaunch;
  const pastBudget = fullLaunch.typedLineBytes > CMD_TYPED_LINE_BYTE_BUDGET;
  if (!pastBudget && (input.rawCommand === true || !cmdWouldActOn(rest, shellName))) return fullLaunch;
  const direct = input.batchShimLaunch(head);
  if (direct === null) {
    if (fitsUnreadShim(input, fullLaunch) && !cmdWouldActOn(rest, shellName)) return { ...fullLaunch, throughUnreadShim: true };
    const refusedFor: BatchShimRefusedFor = pastBudget ? 'too_long' : 'cmd_operator';
    return typedLaunchOf(`${prelude}echo ${quoteArg(SHIM_REFUSAL_TEXT[refusedFor], shellName)}`, null, { refusal: { shimPath: head, refusedFor } });
  }
  const words = shimTargetWords(direct, (word) => quoteArg(word, shellName, { multiline: true }));
  const typedLine = prelude + adaptCommandForShell(`${words.join(' ')}${rest}`, shellName, input.platform);
  return typedLaunchOf(typedLine, null, { route: 'shim_direct', environment: direct.environment, unset: direct.unset });
}

/**
 * The line a spawn types, keeping it short whatever the command's length.
 *
 * Within the budget the command is typed as it is. Past it, the command goes in a
 * file and the shell is typed a line that runs it in the same shell the typed
 * line would have (`launcherFormFor`). The clear prelude stays on the typed line, so it runs
 * first either way. The file holds `adaptCommandForShell`'s output, already quoted
 * for that shell. cmd has its own budget and its own file form (`cmdLauncherContents`),
 * since a batch file does not read a line the way a prompt does.
 */
export function buildTypedLaunch(input: TypedLaunchInput): TypedLaunch {
  const shellName = input.shell.toLowerCase();
  const prelude = buildSpawnClearPrelude(shellName) + buildEnvReassertPrelude(input.reassertEnv, shellName, input.platform);
  const adapted = adaptCommandForShell(input.command, shellName, input.platform);
  const fullLaunch = typedLaunchOf(prelude + adapted, null);
  if (input.platform === 'win32' && isCmdShell(shellName)) {
    if (fullLaunch.typedLineBytes <= CMD_TYPED_LINE_BYTE_BUDGET || input.sessionDirectory === null) return fullLaunch;
    return cmdLaunch(input.sessionDirectory, input, prelude, adapted, fullLaunch);
  }
  const wslShell = parseWslShellSpec(input.shell);
  // Before the tty budget, which is a POSIX limit: a `.cmd` head is read wrong
  // by cmd at any length when an argument holds an operator (DESKTOP-4Z).
  if (!readsPosixTty(wslShell, input.platform)) return typedPastBatchShim(input, shellName, prelude, fullLaunch);
  if (fullLaunch.typedLineBytes <= TYPED_LINE_BYTE_BUDGET) return fullLaunch;
  if (input.sessionDirectory === null) return fullLaunch;

  const { run } = launcherFormFor(shellName);
  const filePath = launcherFilePath(shellName, input.sessionDirectory, input.platform);
  const shellPath = launcherPathForShell(filePath, wslShell);
  if (shellPath === null) return fullLaunch;
  // `multiline` only to keep the path exact: the default form collapses a run of
  // spaces, which a folder name may hold.
  const typedLine = prelude + run(quoteArg(shellPath, shellName, { multiline: true }));
  return typedLaunchOf(typedLine, { filePath, contents: `${adapted}\n` });
}
