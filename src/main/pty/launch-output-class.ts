/**
 * What a failed launch's last output said, as a fixed value. Only the class
 * leaves the machine: scrollback can hold secrets, and a typed line holds the
 * task's prompt.
 *
 * Kept apart from `agent-launch-report.ts`, which reaches `electron` through the
 * analytics modules, so the real-shell round trip can classify what a real
 * shell printed (`typed-launch-round-trip.test.ts`) on a job with no Electron.
 */

import type { UserSetupFailure } from '../../shared/error-reporting/user-configuration-error';
import type { AgentParser } from '../../shared/types';
import { readableTerminalText } from '../../shared/terminal/ansi-strip';
import { buildSpawnClearPrelude } from '../shared/paths';
import { FINAL_LINES, FINAL_OUTPUT_TAIL_CHARACTERS, finalLinesOf } from '../agent/shared/user-setup-failure';
import { DESIGNATION_ESCAPE, findSpawnHandoffClear, spawnClearShapeOf } from './buffer/spawn-handoff';

/** What the last output said, as a fixed value. */
export type LaunchOutputClass =
  | 'command_not_found'
  | 'permission_denied'
  /**
   * The command's own path does not exist, or on Windows a cmd redirect named a
   * file that is not there: cmd prints the same "cannot find the file" for both,
   * which is how a `<` in a `.cmd` shim's bare argument read (Sentry DESKTOP-4Z).
   */
  | 'no_such_file'
  /** The command exists, and the interpreter its shebang names does not. */
  | 'bad_interpreter'
  /** The shell could not read the launcher file its typed line names. */
  | 'launcher_unreadable'
  /** The command's file is not a program this machine can run. */
  | 'exec_format'
  /** Windows could not start the command's file, or a program its shim starts, while another process holds it. */
  | 'file_in_use'
  /** macOS refused the command's binary for its CPU type. */
  | 'bad_cpu_type'
  /** The shell says the command was killed (SIGKILL). */
  | 'killed'
  /** The shell says the command died of a crash signal: a segmentation fault, bus error, abort or illegal instruction. */
  | 'crashed'
  | 'unknown_option'
  /** cmd refused a line past its limit. The same line gets the same answer, so it is never retried. */
  | 'line_too_long'
  /** The CLI said the conversation this launch resumes does not exist. */
  | 'conversation_missing'
  /**
   * The CLI drew a screen before it started and waited on it, which its adapter
   * named (`AgentParser.namesStartupScreen`). The screen is the `startup_screen` tag.
   */
  | 'startup_screen'
  /** The adapter identified the user's own setup. These two never reach Sentry. */
  | UserSetupFailure
  | 'other'
  /** The session's ring is gone, or nothing asked for it. */
  | 'not_read'
  /** The read failed. */
  | 'unreadable';

/** Every class, keyed so a class added above fails `tsc` until it is added here too. */
const LAUNCH_OUTPUT_CLASSES: Readonly<Record<LaunchOutputClass, true>> = {
  command_not_found: true,
  permission_denied: true,
  no_such_file: true,
  bad_interpreter: true,
  launcher_unreadable: true,
  exec_format: true,
  file_in_use: true,
  bad_cpu_type: true,
  killed: true,
  crashed: true,
  unknown_option: true,
  line_too_long: true,
  conversation_missing: true,
  startup_screen: true,
  login_required: true,
  bad_configuration: true,
  other: true,
  not_read: true,
  unreadable: true,
};

/** Whether a value read back from disk is a class, so a record edited on disk cannot name a cause. */
export function isLaunchOutputClass(value: string): value is LaunchOutputClass {
  return Object.hasOwn(LAUNCH_OUTPUT_CLASSES, value);
}

/**
 * The `command_not_found` lines that quote the term the shell could not run, the
 * term as their first group. cmd: `'claude' is not recognized as an internal or
 * external command,`. PowerShell 7: `&: The term 'C:\...\claude.exe' is not
 * recognized as a name of a cmdlet, ...`; Windows PowerShell 5.1 puts a space
 * before the colon. Each one shared with `OUTPUT_SHAPES`, so the class and the
 * term are read off the same line (`tests/fixtures/launch-output-captures.json`).
 */
const CMD_UNRECOGNIZED_TERM = /^'([^']+)' is not recognized as an internal or external command/;
const POWERSHELL_UNRECOGNIZED_TERM = /^[^:]+\s?: The term '([^']+)' is not recognized/;
const QUOTED_TERM_SHAPES: readonly RegExp[] = [CMD_UNRECOGNIZED_TERM, POWERSHELL_UNRECOGNIZED_TERM];

/** cmd's line for a quoted head whose folder is gone, or a redirect's missing file. It names no term. Shared with `OUTPUT_SHAPES`. */
const CMD_PATH_NOT_FOUND = /^The system cannot find the (?:path|file) specified/;

/**
 * How PowerShell opens its report of a program that is there and would not start, with the
 * reason after it: `Program 'claude.exe' failed to run: ...`, and in PowerShell 7 the error's
 * name ahead of that (`ResourceUnavailable: `).
 */
const POWERSHELL_FAILED_TO_RUN = String.raw`^(?:[^\s:]+: )?Program '[^']*' failed to run: `;

/**
 * cmd's lines for a program that is there and would not start: the 1 KB placeholder an npm
 * package ships in its program's place until its install script runs, a file another process
 * holds, and one it may not open. Whole lines, so the words inside another sentence do not count.
 */
const CMD_NOT_A_PROGRAM = /^This version of .+ is not compatible with the version of Windows you're running\./;
const CMD_FILE_IN_USE = /^The process cannot access the file because it is being used by another process\.$/;
const CMD_ACCESS_DENIED = /^Access is denied\.$/;

/** Every line cmd refuses a command with. Only cmd words them so, and only Windows runs it. */
const CMD_REFUSALS: readonly RegExp[] = [CMD_UNRECOGNIZED_TERM, CMD_PATH_NOT_FOUND, CMD_NOT_A_PROGRAM, CMD_FILE_IN_USE, CMD_ACCESS_DENIED];

/** PowerShell's two reports of such a program, as `CMD_NOT_A_PROGRAM` and `CMD_FILE_IN_USE` are cmd's. */
const POWERSHELL_NOT_A_PROGRAM = new RegExp(`${POWERSHELL_FAILED_TO_RUN}.*The specified executable is not a valid application for this OS platform`);
const POWERSHELL_FILE_IN_USE = new RegExp(`${POWERSHELL_FAILED_TO_RUN}.*The process cannot access the file because it is being used by another process`);

/**
 * The `command_not_found` lines of a POSIX shell, the term as their first group.
 * zsh: `zsh: command not found: claude`. bash and dash: `bash: claude: command not
 * found`, `sh: 1: claude: not found`. Git Bash running a Claude hook (`bash -c`):
 * `/usr/bin/bash: line 1: node: command not found`, measured under Claude Code
 * 2.1.340 by `scripts/probe-claude-hook-node.js`. Shared with `OUTPUT_SHAPES`.
 * zsh's term is optional: its line can name none, and still decides the class.
 */
const ZSH_COMMAND_NOT_FOUND = /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:\d+:\s)?command not found:(?:\s*(\S.*))?/;
const SH_COMMAND_NOT_FOUND = /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:line \d+:\s)?(?:\d+:\s)?([^:]+):\s(?:command )?not found$/;
const POSIX_NOT_FOUND_SHAPES: readonly RegExp[] = [ZSH_COMMAND_NOT_FOUND, SH_COMMAND_NOT_FOUND];

const LINE_TOO_LONG_SENTENCES: readonly RegExp[] = [
  /^The input line is too long\.$/,
  /^The command line is too long\.$/,
];

/**
 * The shapes each class takes, anchored on how a shell words the failure so text
 * the shell merely echoed cannot match: a task titled "fix permission denied"
 * sits in the typed line when no launcher was used. Each pattern needs the
 * shell's own framing, not just the phrase.
 *
 * Every line below was printed by a real shell on a real pty, never written from
 * memory: bash 5.2, dash, zsh 5.9, fish 3.7.0 and nushell 0.116.0 on Ubuntu
 * 24.04, zsh 5.9 and BSD cat on a macOS runner, PowerShell 7 on Windows.
 * `typed-launch-round-trip.test.ts` pins the line each shell CI runs printed.
 */
const OUTPUT_SHAPES: ReadonlyArray<{ outputClass: LaunchOutputClass; shapes: readonly RegExp[] }> = [
  {
    // First: the launcher's own failure names a path a later shape would read
    // as the command's. Each needs the launcher's fixed file name, or, for
    // nushell, a `source` failure, which only the launcher's line can make.
    outputClass: 'launcher_unreadable',
    shapes: [
      // `eval "$(cat <dir>/launch.sh)"` (`typed-launch.ts`). GNU cat quotes a
      // path holding a space: `cat: '/p/project  one/.../launch.sh': No such
      // file or directory`.
      /^cat: '?.*\/launch\.sh'?: (?:No such file or directory|Permission denied)$/,
      // fish: `source: Error encountered while sourcing file ''/p/launch.fish'':`,
      // with its own doubled quotes, under `source: No such file or directory`.
      /^source: Error encountered while sourcing file '+.*\/launch\.fish'+:$/,
      // nushell, whose `source` reads its file while the line parses. The
      // header names no path, and `source` of a file is a line only the
      // launcher types.
      /^Error: nu::parser::sourced_file_not_found$/,
      // PowerShell's dot-source of a missing `launch.ps1`: `.: The term
      // '/p/launch.ps1' is not recognized as a name of a cmdlet, ...`. Ahead of
      // `command_not_found`, whose PowerShell shape matches it too. Measured on
      // PowerShell 7 on Windows, which types every line and never uses the
      // launcher. Only POSIX pwsh does, and no CI job runs its round trip yet.
      /^\.\s?: The term '[^']*[\\/]launch\.ps1' is not recognized/,
    ],
  },
  {
    outputClass: 'command_not_found',
    shapes: [
      // zsh, bash, dash
      ZSH_COMMAND_NOT_FOUND,
      SH_COMMAND_NOT_FOUND,
      // cmd
      CMD_UNRECOGNIZED_TERM,
      // PowerShell
      POWERSHELL_UNRECOGNIZED_TERM,
      // fish
      /^fish: Unknown command/,
      // nushell
      /^Error: nu::shell::external_command/,
    ],
  },
  {
    // Ahead of `permission_denied`, whose `cannot execute` matches bash's line.
    // bash: `bash: /opt/claude: cannot execute binary file: Exec format error`;
    // dash: `dash: 1: /opt/claude: Exec format error`. nushell names none: it
    // hands such a file to /bin/sh, which reads its first bytes as a command.
    outputClass: 'exec_format',
    shapes: [
      /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:line \d+:\s)?(?:\d+:\s)?[^:]+:\s(?:cannot execute binary file:\s)?Exec format error$/,
      // zsh: `zsh: exec format error: /opt/claude`
      /^(?:[\w./-]*\/)?zsh:\s(?:\d+:\s)?exec format error:\s/,
      // fish: `exec: Failed to execute process: '/opt/claude' the file could not be run by the operating system.`
      /^exec: Failed to execute process: '.*' the file could not be run by the operating system\.$/,
      CMD_NOT_A_PROGRAM,
      POWERSHELL_NOT_A_PROGRAM,
    ],
  },
  {
    outputClass: 'file_in_use',
    shapes: [
      CMD_FILE_IN_USE,
      POWERSHELL_FILE_IN_USE,
    ],
  },
  {
    // macOS refused the command's binary for its CPU type, as it does an
    // Intel-only CLI on an Apple silicon Mac with no Rosetta. zsh:
    // `zsh: bad CPU type in executable: /opt/claude`, measured on a macOS runner.
    outputClass: 'bad_cpu_type',
    shapes: [
      /^(?:[\w./-]*\/)?zsh:\s(?:\d+:\s)?bad CPU type in executable:\s/,
    ],
  },
  {
    outputClass: 'permission_denied',
    shapes: [
      /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:\d+:\s)?permission denied:/,
      /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:line \d+:\s)?(?:\d+:\s)?[^:]+:\s(?:Permission denied|cannot execute)/,
      /^fish: The file .* is not executable/,
      CMD_ACCESS_DENIED,
    ],
  },
  {
    // Ahead of `no_such_file`: the line holds that phrase too, after the
    // interpreter's path. bash: `bash: /opt/claude: /usr/bin/node: bad
    // interpreter: No such file or directory`; zsh: `zsh: /opt/claude: bad
    // interpreter: /usr/bin/node: no such file or directory`.
    outputClass: 'bad_interpreter',
    shapes: [
      /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:line \d+:\s)?(?:\d+:\s)?[^:]+:\s(?:[^:]+:\s)?bad interpreter\b/,
    ],
  },
  {
    outputClass: 'no_such_file',
    shapes: [
      /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:\d+:\s)?no such file or directory:/,
      /^(?:[\w./-]*\/)?[a-z]*sh:\s(?:line \d+:\s)?(?:\d+:\s)?[^:]+:\s(?:[^:]+:\s)?No such file or directory/,
      CMD_PATH_NOT_FOUND,
    ],
  },
  {
    outputClass: 'killed',
    shapes: [
      // An interactive bash or dash reports a foreground job a signal ended on
      // a line of its own, so the whole line is the shape.
      /^Killed$/,
      // zsh: `zsh: killed     '/opt/claude'`. On macOS the long temp path wraps
      // the line, and zsh's redraw leaves just `zsh: killed` once the cursor moves
      // are read out, so the command text is optional.
      /^(?:[\w./-]*\/)?zsh:\s(?:\d+:\s)?killed(?:\s|$)/,
      // fish: `fish: Job 1, ''/opt/cl…' terminated by signal SIGKILL (Forced quit)`
      /^fish: Job \d+, '.*' terminated by signal SIGKILL\b/,
      // nushell, inside its error box under `Error: nu::shell::terminated_by_signal`:
      // `·   ╰── terminated by SIGKILL (9)`
      /(?:^|\s)╰── terminated by SIGKILL \(\d+\)$/,
    ],
  },
  {
    outputClass: 'crashed',
    shapes: [
      /^(?:Segmentation fault|Bus error|Aborted|Illegal instruction)(?: \(core dumped\))?$/,
      // zsh: `zsh: segmentation fault (core dumped)  '/opt/claude'`. macOS prints
      // no `(core dumped)`, and the wrapped line ends after `segmentation fault`.
      /^(?:[\w./-]*\/)?zsh:\s(?:\d+:\s)?segmentation fault(?: \(core dumped\))?(?:\s|$)/,
      // fish: `fish: Job 1, ''/opt/cl…' terminated by signal SIGSEGV (Address boundary error)`
      /^fish: Job \d+, '.*' terminated by signal SIG(?:SEGV|BUS|ABRT|ILL)\b/,
      // nushell: `Error: nu::shell::core_dumped`, or a crash signal in the box
      // of `nu::shell::terminated_by_signal`.
      /^Error: nu::shell::core_dumped$/,
      /(?:^|\s)╰── (?:terminated by|core dumped with) SIG(?:SEGV|BUS|ABRT|ILL) \(\d+\)$/,
    ],
  },
  {
    outputClass: 'unknown_option',
    shapes: [
      /^error: unknown (?:option|command)\b/i,
      /^error: unexpected argument\b/i,
      /^(?:[\w.-]+:\s)?(?:unknown|unrecognized|invalid) (?:option|argument|flag)\b/i,
    ],
  },
  {
    outputClass: 'line_too_long',
    // cmd's two words for it: a typed line past 8190 characters, and a command
    // line a `.cmd` runs through cmd.exe under PowerShell or Git Bash. The second
    // is also what a spawn types for a shim it cannot get past (`typed-launch.ts`).
    // English only, like every shape here: cmd words its own refusal in the
    // system's language, and on another one that reads as `other` and retries.
    shapes: LINE_TOO_LONG_SENTENCES,
  },
];

/**
 * The shell's own refusal of a line as too long, as it printed it, for the
 * notice. Null when the last output holds none.
 */
export function lineTooLongSentence(rawScrollback: string): string | null {
  return finalLinesOf(rawScrollback).find((line) => LINE_TOO_LONG_SENTENCES.some((sentence) => sentence.test(line))) ?? null;
}

/**
 * Who wrote the output a launch ended on when its class is `other`.
 *
 * - `shell`: the shell refused the typed line, by a PowerShell error record or
 *   error position line, or by a POSIX shell's own `bash:` line or one of cmd's
 *   refusals (`CMD_REFUSALS`) followed by its prompt.
 * - `agent_exited`: the typed line's command printed and ended, and the shell's
 *   prompt came back.
 * - `agent_running`: the prompt did not come back, so the command still holds
 *   the terminal.
 * - `unknown`: nothing says (no handoff clear, or no prompt to compare against).
 *
 * These answers compare the prompt as drawn before the line with the newest line
 * after it. A prompt that changes between draws (an exit status, a clock) reads
 * `agent_running` for a command that ended, and a prompt of one character (`$`,
 * `❯`) is not compared at all, since an agent's own lines can start with it. cmd's
 * is read only when it is a folder and `>`, its default (`CMD_FOLDER_PROMPT`).
 */
export type OtherFrom = 'shell' | 'agent_exited' | 'agent_running' | 'unknown';

/**
 * Why `other_from` read `unknown`, sent beside it as `other_unknown_by`. Sentry
 * DESKTOP-4Z on 0.69.0, a zsh launch on macOS, read `unknown` with its handoff
 * clear found, and could not say which of the last two it was.
 *
 * - `no_handoff`: the output holds no handoff clear to read the typed line before.
 *   `newest_line` (`NewestLine`) says what it holds instead.
 * - `no_echo`: no row before the clear echoes the typed line after a prompt this can
 *   read, as once the ring has trimmed the start of the session away, or on a cmd
 *   whose prompt is not its folder.
 * - `echo_cleared`: cmd, whose `cls` took its echo before ConPTY drew it, with no
 *   prompt drawn before or after. A running agent reads this way, and so does one
 *   that left a cmd whose prompt is not its folder (`cmdPromptWithoutEcho`).
 * - `short_prompt`: a row echoes it, after a prompt of one character (`$`, `❯`).
 *   Never compared, even for equality with the newest line: an idle agent's own
 *   input row reads as a lone `❯` or `›` too, and `agent_exited` decides whether
 *   an SSH host launch is judged dead (`shellAtBarePrompt`).
 * - `user_typed`: a shell's refusal is there, and one of the lines it refused is a
 *   word a person typed after the launch (`refusesUserInput`), so it does not say
 *   the shell refused the launch.
 */
export type OtherUnknownBy = 'no_handoff' | 'no_echo' | 'echo_cleared' | 'short_prompt' | 'user_typed';

/**
 * The shape of the last thing a shell showed when it never ran the typed line, sent
 * as `newest_line` beside `other_unknown_by=no_handoff`. Sentry DESKTOP-5P and 2E, a
 * zsh on Arch on 0.72.0, read `no_handoff` and nothing about what the person saw.
 *
 * - `question`: it ends in `?`, a choice such as `[Y/n]`, or a `:` with the cursor
 *   still after it. What a startup file that waits for an answer prints.
 * - `typed_line`: Kangentic's line is there, and nothing came after it.
 * - `bare_prompt`: it ends on a prompt mark, with no typed line.
 * - `text`: anything else, a percentage (`50%`) and a prompt with text drawn at its
 *   right edge among them.
 * - `none`: no readable line.
 */
export type NewestLine = 'question' | 'typed_line' | 'bare_prompt' | 'text' | 'none';

/**
 * The two field names a PowerShell error record prints on a line of its own,
 * `+ CategoryInfo          : ObjectNotFound: ...` and `+ FullyQualifiedErrorId : ...`.
 * Only the record's own framing counts, never the words an error holds: a
 * line that merely names one of them in prose does not start with it.
 */
const POWERSHELL_ERROR_RECORD_FIELD = /^\+?\s*(?:CategoryInfo|FullyQualifiedErrorId)\s*:/;

/**
 * A POSIX shell's own diagnostic, in the shell's own framing. By the shell's name
 * at its start, as the shapes above read it: bash's `bash: unexpected EOF while
 * looking for matching`, dash's `sh: 1: eval: Syntax error: ...`, fish's `fish: `.
 * zsh names an error inside the launcher's `eval` by that context instead:
 * `(eval):1: unmatched '`. Measured on bash 5.2, dash and zsh 5.9 on Ubuntu 24.04.
 * nushell opens its error report with `Error: nu::<kind>`, as its documentation
 * shows it. The names are listed, so an agent's own `refresh: ` or `push: ` line
 * is not read as the shell's.
 */
const POSIX_SHELL_DIAGNOSTICS: readonly RegExp[] = [
  /^-?(?:[\w./-]*\/)?(?:ba|z|da|k|mk|a|fi|c|tc)?sh:\s/,
  /^\(eval\):\d+:\s/,
  /^Error:\s+nu::/,
];

/**
 * What a POSIX shell's typed line puts in front of the command (`buildSpawnClearPrelude`).
 * The prompt is what the shell drew before it, on the row that echoed the line. A
 * literal, not a call, so a suite that stubs `buildSpawnClearPrelude` still reads the
 * text a shell echoed. `agent-launch-report.test.ts` pins it against the builder.
 */
const POSIX_TYPED_LINE_START = 'clear; ';

/** What a PowerShell typed line puts in front of the command, a literal for the same reason. */
const POWERSHELL_TYPED_LINE_START = 'Clear-Host; ';

/** What a cmd typed line puts in front of the command, a literal for the same reason. */
const CMD_TYPED_LINE_START = 'cls & ';

/**
 * cmd's default prompt (`$P$G`) at the start of a row: the folder it is in, by drive
 * or share, then `>`. No Windows path holds one of the characters left out, so
 * nothing but a prompt ends a folder that way.
 */
const CMD_FOLDER_PROMPT = /^(?:[A-Za-z]:\\|\\\\)[^<>|"*?:/]*>/;

/** The first line cmd prints, whose word for "Version" is in the system's language. */
const CMD_BANNER = /^Microsoft Windows \[\S+ [\d.]+\]/;

/**
 * The line PowerShell prints under the echo of a line it could not run, marking
 * where in it the error is: `+             ~~~~~~~~~`. PowerShell 7 ends it with a
 * period and prints no error record under it, so the record fields alone miss its
 * refusal. Measured under ConPTY on PowerShell 7.7 and 5.1, running a file that is
 * no program (`launch-output-captures.json`, `pwsh7NotAProgram`).
 */
const POWERSHELL_ERROR_POSITION = /^\+\s+~+\.?$/;

/** The same line in the report PowerShell 7 prints for an error inside a script, as a `.ps1` shim's is. */
const POWERSHELL_CONCISE_ERROR_POSITION = /^\|\s+~+$/;

/**
 * The first row of an error record Windows PowerShell 5.1 prints, for the two refusals read
 * off one, and its last row. 5.1 wraps the record to the terminal itself, so in a narrow one
 * its sentence is cut over several rows, and the path in it in the middle of a name.
 */
const POWERSHELL_RECORD_START = new RegExp(`^[^:]+\\s?: The term '|${POWERSHELL_FAILED_TO_RUN}`);
const POWERSHELL_RECORD_END = /^\+\s*FullyQualifiedErrorId\s*:/;

/** More rows than such a record takes in a terminal 40 columns wide. */
const POWERSHELL_RECORD_ROWS = 60;

/**
 * The rows PowerShell 7 prints over the message of an error inside a script: where it is
 * (`&: C:\npm\claude.ps1:12`, group 1 the error's name), `Line |`, then the line itself. The
 * message follows behind a gutter (`| The term '...`), wrapped at spaces.
 */
const POWERSHELL_CONCISE_HEADER = /^([^\s:]+): .+:\d+$/;
const POWERSHELL_CONCISE_TITLE = /^Line \|$/;
const POWERSHELL_CONCISE_SOURCE = /^\d+ \|/;
const POWERSHELL_CONCISE_ROW = /^\|\s*/;

/**
 * The header PowerShell 7 prints over a line it could not parse, with no error
 * record. A parse refusal runs nothing on the line, `Clear-Host` included, so it
 * leaves no handoff clear to read a prompt against. Measured under ConPTY on
 * PowerShell 7.7 with a stray `)` (`launch-output-captures.json`, `pwsh7ParseRefused`).
 */
const POWERSHELL_PARSE_ERROR_HEADER = /^ParserError:$/;

/** Which shell a typed launch was read from. */
type TypedLaunchFamily = 'posix' | 'powershell' | 'cmd';

/** The prompt a shell drew before the typed line, and which shell drew it. */
interface ShellPrompt {
  family: TypedLaunchFamily;
  prompt: string;
}

/** The prompt a shell drew before the typed line, and the lines printed after the shell ran it. */
interface TypedLaunch extends ShellPrompt {
  printed: string[];
}

/** A prompt of at least two characters, else null: an agent's own lines can start with `$` or `❯`. */
function shellPromptOrNull(family: TypedLaunchFamily, prompt: string): ShellPrompt | null {
  return prompt.length < 2 ? null : { family, prompt };
}

/** The mark a prompt ends on: `$`, `%`, `#`, `>`, or a theme's `❯` or `»`. */
const PROMPT_END_MARK = /[$%#>❯»]$/;

/** Non-blank lines of terminal text, trimmed, oldest first. */
function readableLines(text: string): string[] {
  return readableTerminalText(text.replace(DESIGNATION_ESCAPE, ''))
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * Text with each typed key a shell stepped back over removed. zsh echoes the first
 * typed key, steps back over it and draws the line from it (`c\bclear; ...`), which
 * stripped would read `cclear; `. Repeated until none is left, so a run of steps
 * back (`ab\b\b`) removes every key it covers.
 */
function withoutSteppedBackKeys(text: string): string {
  let remaining = text;
  for (;;) {
    const next = remaining.replace(/[^\x08]\x08/g, '');
    if (next === remaining) return next;
    remaining = next;
  }
}

/**
 * The text in front of a row's typed line, or '' for a row that echoes none. The
 * first occurrence: the clear prelude opens the line, and an exported account
 * variable after it (`buildEnvReassertPrelude`) may hold the same text.
 */
function textBeforeTypedLine(row: string, typedLineStart: string): string {
  const typedAt = row.indexOf(typedLineStart);
  return typedAt <= 0 ? '' : row.slice(0, typedAt).trim();
}

/**
 * The prompt on a row that echoes a PowerShell typed line, or '' for a row that
 * echoes none. The text before `Clear-Host; ` ends in `>`, and the prompt is that
 * text up to its first `>`. PSReadLine draws the first typed keys, then draws the
 * prompt's last `>` again ahead of the rest of the line, so the row reads
 * `PS C:\project> C> Clear-Host; ...` (measured under ConPTY on PowerShell 7.7 and
 * 5.1). The default prompt is `PS <path>> `, and a Windows path holds no `>`.
 */
function powershellPromptOnRow(row: string): string {
  const before = textBeforeTypedLine(row, POWERSHELL_TYPED_LINE_START);
  if (!before.endsWith('>')) return '';
  return before.slice(0, before.indexOf('>') + 1);
}

/** Where the spawn's handoff clear sits in the output (`findSpawnHandoffClear`). */
type SpawnHandoff = NonNullable<ReturnType<typeof findSpawnHandoffClear>>;

/**
 * The prompt a shell drew before the typed line, and the lines printed after the
 * shell ran it. Null when no row before the handoff clear echoes a typed line, as
 * once the ring has trimmed the start of the session away, or when the prompt is
 * one character. cmd's echo can be missing and its prompt still read
 * (`cmdPromptWithoutEcho`). cmd's row is read first: it names the shell by its
 * prompt and its line, and the task prompt on it can hold the other two's starts.
 */
function typedLaunchOf(rawScrollback: string, handoff: SpawnHandoff, shellRows: readonly string[]): TypedLaunch | null {
  // Only the tail after the clear, as `finalLinesOf` reads: the newest line decides,
  // and a long session's ring holds hundreds of kilobytes of repaint before it.
  const printedFrom = Math.max(handoff.index + handoff.length, rawScrollback.length - FINAL_OUTPUT_TAIL_CHARACTERS);
  const printed = readableLines(rawScrollback.slice(printedFrom));
  const found = cmdPromptOf(shellRows) ?? posixPromptOf(shellRows) ?? powershellPromptOf(shellRows) ?? cmdPromptWithoutEcho(shellRows, printed);
  return found ? { ...found, printed } : null;
}

/** cmd's prompt, from the newest row that echoes its typed line after one. */
function cmdPromptOf(shellRows: readonly string[]): ShellPrompt | null {
  for (let rowIndex = shellRows.length - 1; rowIndex >= 0; rowIndex--) {
    const row = shellRows[rowIndex];
    const prompt = CMD_FOLDER_PROMPT.exec(row)?.[0];
    if (prompt !== undefined && row.slice(prompt.length).trimStart().startsWith(CMD_TYPED_LINE_START)) return shellPromptOrNull('cmd', prompt);
  }
  return null;
}

/**
 * cmd's prompt when no row echoes the typed line. ConPTY draws a frame at a time, so
 * what `cls` clears before the next frame never reaches the output. Measured on
 * Windows 11 build 26300 with a 1.6 KB line: typed 600 ms after the spawn the echo was
 * drawn every time, typed at once it never was, and in between some runs drew the
 * prompt alone (`launch-output-captures.json`, `cmdLaunchSource`).
 *
 * So the prompt drawn alone in front of the clear is taken, and failing that a newest
 * line that is a prompt and nothing else: cmd prints one only once it has the terminal
 * back. cmd is known by its banner, since its line is not there to name it.
 */
function cmdPromptWithoutEcho(shellRows: readonly string[], printed: readonly string[]): ShellPrompt | null {
  if (!isCmdSession(shellRows)) return null;
  for (const row of [shellRows.at(-1), printed.at(-1)]) {
    if (row !== undefined && CMD_FOLDER_PROMPT.exec(row)?.[0] === row) return shellPromptOrNull('cmd', row);
  }
  return null;
}

/** Whether the rows a shell drew before the clear open with cmd's banner. */
function isCmdSession(shellRows: readonly string[]): boolean {
  return shellRows.some((row) => CMD_BANNER.test(row));
}

/**
 * A POSIX shell's prompt, from the newest row that echoes its typed line: a line
 * wider than the terminal wraps, and a shell that redraws it (zsh) leaves its tail
 * on rows of their own after the one that starts with the prompt. A row whose text
 * before the typed line ends on a prompt mark wins over one that does not, since a
 * task prompt typed on the line can itself hold `clear; ` on a wrapped row. A row
 * that echoes PowerShell's typed line is PowerShell's, though its task prompt holds
 * `clear; ` too.
 */
function posixPromptOf(shellRows: readonly string[]): ShellPrompt | null {
  const prompt = posixEchoedPrompt(shellRows);
  return prompt === null ? null : shellPromptOrNull('posix', prompt);
}

/** The text in front of the typed line on the row `posixPromptOf` reads, whatever its length, or null with none. */
function posixEchoedPrompt(shellRows: readonly string[]): string | null {
  const echoes = shellRows.filter((row) => (
    textBeforeTypedLine(row, POSIX_TYPED_LINE_START) !== '' && powershellPromptOnRow(row) === ''
  ));
  const echo = echoes.findLast((row) => PROMPT_END_MARK.test(textBeforeTypedLine(row, POSIX_TYPED_LINE_START))) ?? echoes.at(-1);
  return echo === undefined ? null : textBeforeTypedLine(echo, POSIX_TYPED_LINE_START);
}

/** PowerShell's prompt, from the newest row that echoes its typed line (`powershellPromptOnRow`). */
function powershellPromptOf(shellRows: readonly string[]): ShellPrompt | null {
  const prompt = powershellEchoedPrompt(shellRows);
  return prompt === null ? null : shellPromptOrNull('powershell', prompt);
}

/** The prompt `powershellPromptOf` reads, whatever its length, or null with none. */
function powershellEchoedPrompt(shellRows: readonly string[]): string | null {
  for (let rowIndex = shellRows.length - 1; rowIndex >= 0; rowIndex--) {
    const prompt = powershellPromptOnRow(shellRows[rowIndex]);
    if (prompt !== '') return prompt;
  }
  return null;
}

/** The readable rows a shell drew before the spawn's handoff clear, typed keys it stepped back over removed. */
function shellRowsBeforeHandoff(rawScrollback: string, handoff: SpawnHandoff): string[] {
  return readableLines(withoutSteppedBackKeys(rawScrollback.slice(0, handoff.index)));
}

/**
 * Why `typedLaunchOf` found no prompt in the same rows: a row echoes the typed
 * line after a prompt `shellPromptOrNull` turns down as too short
 * (`short_prompt`), cmd's clear took the echo (`echo_cleared`), or none does
 * (`no_echo`). Read only for a launch already headed for `unknown`.
 */
function missingPromptOf(shellRows: readonly string[]): OtherUnknownBy {
  const tooShort = (family: TypedLaunchFamily, prompt: string | null): boolean => prompt !== null && shellPromptOrNull(family, prompt) === null;
  if (tooShort('posix', posixEchoedPrompt(shellRows)) || tooShort('powershell', powershellEchoedPrompt(shellRows))) return 'short_prompt';
  const echoed = shellRows.some((row) => row.includes(CMD_TYPED_LINE_START));
  return isCmdSession(shellRows) && !echoed ? 'echo_cleared' : 'no_echo';
}

/** Any of the starts a typed line can have, by the shell it is typed into. */
const TYPED_LINE_STARTS: readonly string[] = [POSIX_TYPED_LINE_START, POWERSHELL_TYPED_LINE_START, CMD_TYPED_LINE_START];

/** The reverse-video `%` (`#` for root) zsh draws where output ended with no newline, ahead of its prompt. */
const ZSH_MISSING_NEWLINE_MARK = /\x1b\[7m[%#]\x1b\[(?:27|0)?m/g;

/** A choice a question ends on, its answers between slashes: `[Y/n]`, `(yes/no)`. */
const CHOICE_END = /[[(]\w{1,6}(?:\/\w{1,6})+[\])]$/;

/** A number and `%`, which is progress and no csh or zsh prompt. */
const PERCENTAGE_END = /\d\s*%$/;

/** Text with its whitespace out, so a line reads the same however a terminal wrapped it. */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

/** The shortest piece of the typed line, whitespace out, that says a row is part of it once its start is gone. */
const TYPED_LINE_PIECE_CHARACTERS = 12;

/**
 * How much output to read for the echoed typed line: the usual tail, and room for the line
 * with the escapes a terminal draws it with. A long line pushes its own start out of the
 * tail alone.
 */
function typedLineTailCharacters(typedLineEcho: string | null | undefined): number {
  return FINAL_OUTPUT_TAIL_CHARACTERS + 4 * (typedLineEcho?.length ?? 0);
}

/** Where the first of `TYPED_LINE_STARTS` is on a row, or -1. */
function typedLineStartOn(row: string): number {
  const found = TYPED_LINE_STARTS.map((start) => row.indexOf(start)).filter((index) => index !== -1);
  return found.length === 0 ? -1 : Math.min(...found);
}

/**
 * The text in front of the typed line when the newest row is part of it, or null when it is
 * not. A line wider than the terminal wraps, so its last row holds none of `TYPED_LINE_STARTS`
 * and can end in anything the task's prompt does, a `?` included. So the rows from its start
 * on are joined and compared with what was typed, whitespace out. With nothing to compare
 * (`typedLineEcho`), only a newest row that holds the start counts.
 */
function textBeforeNewestTypedLine(rows: readonly string[], typedLineEcho: string | null | undefined): string | null {
  const newest = rows.at(-1);
  if (newest === undefined) return null;
  const typed = withoutWhitespace(typedLineEcho ?? '');
  let after = '';
  for (let rowIndex = rows.length - 1; rowIndex >= 0 && after.length <= typed.length; rowIndex--) {
    const row = rows[rowIndex];
    // zsh wraps by drawing the next row's first key alone, then the row over it.
    if (row.length === 1 && rows[rowIndex + 1]?.startsWith(row)) continue;
    const startAt = typedLineStartOn(row);
    if (startAt !== -1 && typed.startsWith(withoutWhitespace(row.slice(startAt)) + after)) return row.slice(0, startAt).trim();
    after = withoutWhitespace(row) + after;
  }
  const startOnNewest = typedLineStartOn(newest);
  if (startOnNewest !== -1) return newest.slice(0, startOnNewest).trim();
  // The ring trimmed the line's start away: the newest row is still a piece of it.
  const piece = withoutWhitespace(newest);
  return piece.length >= TYPED_LINE_PIECE_CHARACTERS && typed.includes(piece) ? '' : null;
}

/**
 * The shape of the newest line of output that holds no handoff clear (`NewestLine`).
 * A typed line is cut off its rows first, since the terminal echoes it after a
 * question that does not read yet: what stands in front of it is the question. Every
 * shape was read off a real zsh 5.9 stopped in its startup files
 * (`launch-output-captures.json`, `zshStartupSource`).
 */
function newestLineOf(rawScrollback: string, typedLineEcho?: string | null): NewestLine {
  const tail = withoutSteppedBackKeys(rawScrollback.slice(-typedLineTailCharacters(typedLineEcho)).replace(ZSH_MISSING_NEWLINE_MARK, ''));
  const rows = readableLines(tail);
  const newest = rows.at(-1);
  if (newest === undefined) return 'none';
  const beforeTypedLine = textBeforeNewestTypedLine(rows, typedLineEcho);
  const holdsTypedLine = beforeTypedLine !== null;
  const shown = beforeTypedLine ?? newest;
  const cursorAfterIt = holdsTypedLine || !/[\r\n]\s*$/.test(readableTerminalText(tail));
  if (shown.endsWith('?') || CHOICE_END.test(shown) || (shown.endsWith(':') && cursorAfterIt)) return 'question';
  if (holdsTypedLine) return 'typed_line';
  return PROMPT_END_MARK.test(shown) && !PERCENTAGE_END.test(shown) ? 'bare_prompt' : 'text';
}

/** A row PowerShell quotes a line on: `+ ...` in an error record, `1 | ...` in PowerShell 7's short report. */
const POWERSHELL_QUOTED_ROW = /^(?:\+|\d+ \|)\s+(.*)$/;

/** The marks PowerShell puts where it cut a quoted line, at either end. */
const POWERSHELL_QUOTE_CUTS = /^\s*(?:\.\.\.|…)|(?:\.\.\.|…)\s*$/g;

/**
 * Whether a row is PowerShell quoting our own typed line, which it does when it could not run it.
 * It quotes the part around the error, so a line refused near its end shows no `Clear-Host`, and
 * the piece shown is compared with what was typed. A quote of anything else is a profile's own
 * error, and a slow profile can print one after our line was echoed.
 */
function quotesTypedLine(row: string, typedLineEcho: string | null | undefined): boolean {
  const quoted = POWERSHELL_QUOTED_ROW.exec(row)?.[1];
  if (quoted === undefined) return false;
  if (quoted.includes(POWERSHELL_TYPED_LINE_START)) return true;
  const piece = withoutWhitespace(quoted.replace(POWERSHELL_QUOTE_CUTS, ''));
  return piece.length >= TYPED_LINE_PIECE_CHARACTERS && withoutWhitespace(typedLineEcho ?? '').includes(piece);
}

/**
 * Whether a shell that was not seen to run the typed line may still run it.
 *
 * - `stopped`: it sits at a question or at its bare prompt with our line gone, or it refused
 *   the line. It will not run it now.
 * - `waiting`: anything else, no output included. A shell busy in its profile can show our
 *   line, a banner or nothing (Sentry DESKTOP-2E on 0.77.0). Output that holds the handoff
 *   clear is `waiting` too: the line ran, and a question after it is the agent's.
 */
export type ShellLineState = 'waiting' | 'stopped';

/** See `ShellLineState`. `typedLineEcho` is what the spawn typed, compared here and never sent. */
export function shellLineStateOf(rawScrollback: string, typedLineEcho?: string | null): ShellLineState {
  if (findSpawnHandoffClear(rawScrollback, false)) return 'waiting';
  const newestLine = newestLineOf(rawScrollback, typedLineEcho);
  if (newestLine === 'question' || newestLine === 'bare_prompt') return 'stopped';
  const tailRows = readableLines(rawScrollback.slice(-FINAL_OUTPUT_TAIL_CHARACTERS));
  return tailRows.some((row) => quotesTypedLine(row, typedLineEcho)) ? 'stopped' : 'waiting';
}

/**
 * For output that matched no class (`other`): who wrote what the launch ended on.
 * A shell refusing the line, the agent starting then exiting, and the agent
 * waiting at a screen need different fixes, and every bash launch of Sentry
 * DESKTOP-2J read `unknown` here. Only the word leaves.
 *
 * The answer is whether the prompt the typed line was echoed after is the newest
 * line again: a command that ended gives the terminal back to the shell, which
 * draws it. Every shape here was printed by a real bash, zsh, or a PowerShell or cmd
 * under ConPTY (`tests/fixtures/launch-output-captures.json`). Every PowerShell launch
 * of Sentry DESKTOP-4Z read `unknown` here before PowerShell's line was read, and
 * every cmd launch of DESKTOP-2J and 2E on 0.72.0 before cmd's was.
 *
 * The answer alone, for tests: the report reads it through
 * `launchOutputDetailTags`, which adds `other_unknown_by` beside it.
 */
export function otherFromOf(rawScrollback: string): OtherFrom {
  return otherFromOfLaunch(rawScrollback).otherFrom;
}

/**
 * Is a POSIX shell sitting at its bare prompt after the typed line? The newest
 * line is the prompt drawn before the line and nothing else, where `agent_exited`
 * asks only that it start with it. What ends a live agent on an SSH host needs this:
 * an agent's own line that opens with the prompt's text (a transcript it prints)
 * would pass the prefix test. A prompt with text drawn to its right (zsh's
 * `RPROMPT`) reads false and keeps waiting. A PowerShell or cmd launch reads false:
 * its prompt is read for the report only, and this answer judges a launch.
 */
export function shellAtBarePrompt(rawScrollback: string): boolean {
  const { otherFrom, launch } = otherFromOfLaunch(rawScrollback);
  return otherFrom === 'agent_exited' && launch !== null && launch.family === 'posix' && launch.printed.at(-1) === launch.prompt;
}

/** The lines that say the shell refused the typed line, by the shell it was typed into. */
const SHELL_REFUSAL_SHAPES: Readonly<Record<TypedLaunchFamily, readonly RegExp[]>> = {
  posix: POSIX_SHELL_DIAGNOSTICS,
  powershell: [POWERSHELL_ERROR_POSITION, POWERSHELL_CONCISE_ERROR_POSITION],
  cmd: CMD_REFUSALS,
};

/**
 * `otherFromOf`'s answer, with the prompt and lines it was read from, and for
 * `unknown` why (`unknownBy`).
 */
function otherFromOfLaunch(rawScrollback: string): { otherFrom: OtherFrom; launch: TypedLaunch | null; unknownBy?: OtherUnknownBy } {
  const handoff = findSpawnHandoffClear(rawScrollback, false);
  // An error record ahead of the clear is a profile's, and says nothing of the typed line.
  const finalLines = finalLinesOf(handoff ? rawScrollback.slice(handoff.index + handoff.length) : rawScrollback);
  if (finalLines.some((line) => POWERSHELL_ERROR_RECORD_FIELD.test(line))) return { otherFrom: 'shell', launch: null };
  const shellRows = handoff ? shellRowsBeforeHandoff(rawScrollback, handoff) : [];
  const launch = handoff ? typedLaunchOf(rawScrollback, handoff, shellRows) : null;
  if (!launch) {
    if (handoff) return { otherFrom: 'unknown', launch: null, unknownBy: missingPromptOf(shellRows) };
    const parseRefused = finalLines.some((line) => POWERSHELL_PARSE_ERROR_HEADER.test(line));
    return parseRefused ? { otherFrom: 'shell', launch: null } : { otherFrom: 'unknown', launch: null, unknownBy: 'no_handoff' };
  }
  const newest = launch.printed.at(-1);
  if (newest === undefined || !newest.startsWith(launch.prompt)) return { otherFrom: 'agent_running', launch };
  const refusalShapes = SHELL_REFUSAL_SHAPES[launch.family];
  const shellRefused = launch.printed.slice(0, -1).some((line) => refusalShapes.some((shape) => shape.test(line)));
  return { otherFrom: shellRefused ? 'shell' : 'agent_exited', launch };
}

/**
 * Where in the typed line the term a shell could not run came from, for a
 * `command_not_found` from PowerShell or cmd, which quote it. Sentry DESKTOP-3Q
 * could not say, with the head present on disk.
 *
 * - `head`: the term is the command the line runs, whole.
 * - `head_tail`: the head with characters lost from its front.
 * - `line_piece`: a piece of the line after the head, as when the line reached
 *   the shell split in two.
 * - `prelude`: a piece of the clear prelude ahead of the head, as when the line
 *   lost its front inside `Clear-Host`.
 * - `shim_program`: none of the line's text, and a program the head's `.cmd` or `.ps1`
 *   shim starts (`TypedInput.shimPrograms`). The shell names the shim's own program when
 *   that file is gone from a folder that is still there, never the shim it ran.
 * - `other`: none of them.
 *
 * Measured on PowerShell 7.7 and 5.1: the line quotes every head, and a front
 * loss that cuts into the quote leaves one open, so PowerShell waits at `>>` or
 * prints a ParserError and names no term. A loss inside `Clear-Host` names that
 * word and then runs the head anyway. So `head_tail` takes an unquoted head, and
 * `prelude` names the loss that leaves the head to run (DESKTOP-3Q on 0.69.0 read
 * `other` with the head present, which this word can now tell apart).
 */
export type UnrecognizedTerm = 'head' | 'head_tail' | 'line_piece' | 'prelude' | 'shim_program' | 'other';

/** The clear preludes a PowerShell or cmd line opens with (`buildSpawnClearPrelude`). */
const WINDOWS_CLEAR_PRELUDES: readonly string[] = [buildSpawnClearPrelude('powershell'), buildSpawnClearPrelude('cmd.exe')];

/**
 * The term the newest line that decides the class quotes, or null when that line
 * quotes none (a POSIX shell's, fish's, nushell's) or no line decides it.
 */
function quotedTermOf(rawScrollback: string, typed?: TypedInput): string | null {
  const term = termOfDecidingLine(rawScrollback, QUOTED_TERM_SHAPES, typed);
  return term === null ? null : withoutCmdQuotes(term);
}

/**
 * A term without the double quotes cmd can keep around it
 * (`'"C:\...\claude.exe"' is not recognized`), which the head's text has not.
 */
function withoutCmdQuotes(term: string): string {
  return term.replace(/^"+|"+$/g, '');
}

/**
 * Text with its whitespace out, to compare a term with. Windows PowerShell 5.1 cuts a path
 * wider than the terminal over two rows, so a term read off them holds a space it never had.
 */
function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * Whether a term is one of the programs the head's shim names. Without case, as
 * Windows matches a path, and with a run of separators read as one: `%dp0%` ends in a
 * backslash and the shim writes another after it, so cmd prints `npm\\node_modules`.
 */
function namesShimProgram(term: string, { shimPrograms }: TypedInput): boolean {
  const comparable = (program: string): string => withoutSpaces(program).replace(/[\\/]+/g, '\\').toLowerCase();
  const wanted = comparable(term);
  return shimPrograms?.().some((program) => comparable(program) === wanted) ?? false;
}

/**
 * Group 1 of the first of `termShapes` that matches the newest line deciding the
 * class, as the line has it, or null when that line matches none of them (or
 * names no term) or no line decides it.
 */
function termOfDecidingLine(rawScrollback: string, termShapes: readonly RegExp[], typed?: TypedInput): string | null {
  for (const line of decidingLinesOf(rawScrollback, typed)) {
    for (const shape of termShapes) {
      const named = shape.exec(line);
      if (named) return named[1] ?? null;
    }
    if (classOfLine(line, typed) !== null) return null;
  }
  return null;
}

/**
 * The program a PowerShell or cmd typed line runs, unquoted, and where it ends in
 * the line. After the clear prelude and PowerShell's `&`. A Windows path holds no
 * `"`, so a double-quoted head ends at the next one. A single-quoted head is
 * PowerShell's, whose apostrophe is `''`.
 */
function typedLineHeadOf(typedLine: string): { text: string; end: number } | null {
  const prelude = WINDOWS_CLEAR_PRELUDES.find((candidate) => typedLine.startsWith(candidate)) ?? '';
  let start = prelude.length;
  const callOperator = /^&\s+/.exec(typedLine.slice(start));
  if (callOperator) start += callOperator[0].length;
  return headAt(typedLine, start);
}

/**
 * What a POSIX typed line puts ahead of its command: the clear prelude, then an
 * `export NAME=<value>; ` for each account variable it reasserts
 * (`buildEnvReassertPrelude`), each value bare, single-quoted with `'\''` for an
 * apostrophe, or double-quoted.
 */
const POSIX_LINE_PRELUDE = /^clear; (?:export [A-Za-z_][A-Za-z0-9_]*=(?:'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*"|[^\s;]*); )*/;

/** The program a POSIX typed line runs, unquoted, or null when the line has no clear prelude. */
function posixTypedLineHeadOf(typedLine: string): string | null {
  const prelude = POSIX_LINE_PRELUDE.exec(typedLine);
  return prelude ? headAt(typedLine, prelude[0].length)?.text ?? null : null;
}

/** The command word that starts at `start`, unquoted, and where it ends in the line. */
function headAt(typedLine: string, start: number): { text: string; end: number } | null {
  const quote = typedLine[start];
  if (quote === '"') {
    const closing = typedLine.indexOf('"', start + 1);
    return closing === -1 ? null : { text: typedLine.slice(start + 1, closing), end: closing + 1 };
  }
  if (quote === "'") {
    const quoted = /^'((?:[^']|'')*)'/.exec(typedLine.slice(start));
    return quoted ? { text: quoted[1].replaceAll("''", "'"), end: start + quoted[0].length } : null;
  }
  const bare = /^\S+/.exec(typedLine.slice(start));
  return bare ? { text: bare[0], end: start + bare[0].length } : null;
}

/**
 * Compare the term a shell could not run with the line that was typed, here on
 * the machine. Only the word leaves: the line holds the task's prompt. Null when
 * the output quotes no term or there is no typed line to compare with.
 */
export function unrecognizedTermOf(rawScrollback: string, typedLine: string | null | undefined, typed: Omit<TypedInput, 'typedLine'> = {}): UnrecognizedTerm | null {
  if (!typedLine) return null;
  const quotedTerm = quotedTermOf(rawScrollback, { ...typed, typedLine });
  if (!quotedTerm) return null;
  const term = withoutSpaces(quotedTerm);
  // Every text holds the empty one, so a term of spaces alone would read as a piece of the line.
  if (!term) return null;
  const head = typedLineHeadOf(typedLine);
  const headText = head === null ? null : withoutSpaces(head.text);
  if (headText !== null && term === headText) return 'head';
  const prelude = WINDOWS_CLEAR_PRELUDES.find((candidate) => typedLine.startsWith(candidate)) ?? '';
  // Found after the head before read as its tail or the prelude: a split can
  // start a piece at any byte, so a short piece (`e` of `--permission-mode`) may
  // also end the head, and the prelude holds `e` as well.
  if (withoutSpaces(typedLine.slice(head?.end ?? prelude.length)).includes(term)) return 'line_piece';
  if (prelude.includes(term)) return 'prelude';
  if (headText !== null && headText.endsWith(term)) return 'head_tail';
  return namesShimProgram(term, typed) ? 'shim_program' : 'other';
}

/**
 * What a POSIX shell's `command_not_found` named, for a launch whose deciding line
 * quotes no term. Sentry DESKTOP-76 on 0.71.0 read `command_not_found` with no
 * `unrecognized_term` for a Claude started from Windows PowerShell 5.1: Claude
 * runs its hooks in Git Bash, which could not find `node`.
 *
 * - `node`: the hooks' runtime, `node` or `node.exe` by its file name.
 * - `head`: the command the launch runs, whole or by its file name.
 * - `other`: compared, and neither.
 */
export type MissingProgram = 'node' | 'head' | 'other';

/** The term the newest line that decides the class names, when that line is a POSIX shell's `command_not_found`. */
function posixMissingTermOf(rawScrollback: string, typed?: TypedInput): string | null {
  return termOfDecidingLine(rawScrollback, POSIX_NOT_FOUND_SHAPES, typed)?.trim() || null;
}

/** A path's last part, by either separator. */
function fileNameOf(pathText: string): string {
  return pathText.slice(Math.max(pathText.lastIndexOf('/'), pathText.lastIndexOf('\\')) + 1);
}

/** Whether a term is the hooks' runtime, by its file name. */
function namesNode(term: string): boolean {
  return /^node(?:\.exe)?$/i.test(fileNameOf(term));
}

/** Whether a term is the command a launch runs, whole or by its file name. */
function namesHead(term: string, head: string): boolean {
  return term === head || fileNameOf(term) === fileNameOf(head);
}

/** What the spawn typed at the shell, and whether a person typed there too. */
export interface TypedInput {
  /** Main's copy of the spawn's line (`ManagedSession.typedLine`). Null for a launcher file or an SSH host. */
  typedLine?: string | null;
  /** The line as the terminal echoes it, for every launch (`ManagedSession.typedLineEcho`). */
  typedLineEcho?: string | null;
  /**
   * The command the launch runs (`ManagedSession.agentCliPath`), compared with a refused term
   * where there is no typed line. On an SSH host it is the CLI's path there.
   */
  commandHead?: string | null;
  /** `Session.hasUserInput`. */
  userTyped?: boolean;
  /**
   * Whether the shell runs on an SSH host, which is always Linux. cmd's lines
   * (`CMD_REFUSALS`) name no cause there: no shell on it prints them, so they are text the
   * agent showed, and a host launch is ended on its output with no process check behind it.
   */
  onHost?: boolean;
  /**
   * The programs the command head's `.cmd` or `.ps1` shim names (`batchShimProgramsOf`), for a
   * head that is one. A function, since it reads the shim: asked only for a refused
   * term that is nowhere in the typed line.
   */
  shimPrograms?: () => readonly string[];
}

/**
 * Whether a line is a shell refusing a word a person typed, not the launch. Sentry
 * DESKTOP-7Q: an agent left early, the person typed at the bare PowerShell prompt,
 * and the newest refusal hid how the agent ended.
 *
 * Only when a person typed into the session and the refused term is nowhere in the
 * line the spawn typed. With no typed line there is no telling, and the refusal decides:
 * a launcher file's own words (a piece of the prompt, the `cat` that reads the file) read
 * as a person's would, and the command head alone does not hold them. A missing `node` is
 * an agent's hooks (`MissingProgram`), which no typed line names (DESKTOP-76), so it always
 * decides. So does a program the head's shim starts, which the line names no more than it
 * does `node`.
 */
function refusesUserInput(line: string, typed: TypedInput): boolean {
  return typed.userTyped === true && Boolean(typed.typedLine) && refusesForeignTerm(line, typed);
}

/** Whether the launch itself holds a term: anywhere in the typed line, or as the command head where there is none. */
function launchNames(term: string, { typedLine, commandHead }: TypedInput): boolean {
  if (typedLine) return withoutSpaces(typedLine).includes(withoutSpaces(term));
  return commandHead ? namesHead(term, commandHead) : false;
}

/**
 * Whether a line is a shell refusing a term that neither the typed line nor the head's shim
 * names. With no typed line the command head stands in for it, and with neither there is
 * nothing to compare, so no term is foreign.
 */
function refusesForeignTerm(line: string, typed: TypedInput): boolean {
  if (!typed.typedLine && !typed.commandHead) return false;
  for (const shape of [...QUOTED_TERM_SHAPES, ...POSIX_NOT_FOUND_SHAPES]) {
    const named = shape.exec(line);
    if (!named) continue;
    const term = withoutCmdQuotes((named[1] ?? '').trim());
    return term !== '' && !namesNode(term) && !launchNames(term, typed) && !namesShimProgram(term, typed);
  }
  return false;
}

/** A `finalLinesOf` count that keeps every line of the tail it reads (`FINAL_OUTPUT_TAIL_CHARACTERS`). */
const EVERY_TAIL_LINE = Number.POSITIVE_INFINITY;

/** A PowerShell error printed over several rows, as one line, and the row after it. */
interface WholeError {
  line: string;
  nextRow: number;
}

/** The 5.1 error record that starts at `row`, its rows joined, or null. */
function errorRecordAt(rows: readonly string[], row: number): WholeError | null {
  if (!POWERSHELL_RECORD_START.test(rows[row])) return null;
  const recordRows = rows.slice(row, row + POWERSHELL_RECORD_ROWS);
  const lastRow = recordRows.findIndex((recordRow) => POWERSHELL_RECORD_END.test(recordRow));
  return lastRow === -1 ? null : { line: recordRows.slice(0, lastRow + 1).join(' '), nextRow: row + lastRow + 1 };
}

/**
 * The PowerShell 7 report of an error inside a script that starts at `row`, as the one line
 * PowerShell 7 prints for the same error in a typed line (`&: The term '...' is not
 * recognized`), or null.
 */
function scriptErrorAt(rows: readonly string[], row: number): WholeError | null {
  const header = POWERSHELL_CONCISE_HEADER.exec(rows[row]);
  if (!header || !POWERSHELL_CONCISE_TITLE.test(rows[row + 1] ?? '') || !POWERSHELL_CONCISE_SOURCE.test(rows[row + 2] ?? '')) return null;
  const message: string[] = [];
  let nextRow = row + 3;
  for (; nextRow < rows.length && POWERSHELL_CONCISE_ROW.test(rows[nextRow]); nextRow++) {
    if (!POWERSHELL_CONCISE_ERROR_POSITION.test(rows[nextRow])) message.push(rows[nextRow].replace(POWERSHELL_CONCISE_ROW, ''));
  }
  return message.length === 0 ? null : { line: `${header[1]}: ${message.join(' ')}`, nextRow };
}

/** Every line of the tail, newest first, each PowerShell error put back on one line. */
function wholeTailLinesOf(rawScrollback: string): string[] {
  const rows = finalLinesOf(rawScrollback, EVERY_TAIL_LINE).reverse();
  const lines: string[] = [];
  for (let row = 0; row < rows.length;) {
    const error = errorRecordAt(rows, row) ?? scriptErrorAt(rows, row);
    lines.push(error ? error.line : rows[row]);
    row = error ? error.nextRow : row + 1;
  }
  return lines.reverse();
}

/**
 * The final lines a class is read off, newest first, without a person's own refused
 * words. Each such word starts the count of final lines again: what follows it is the
 * shell answering the person, and PowerShell 5.1's error record is about six lines, so
 * two words alone would push the agent's own ending out of reach.
 *
 * Without the shell's refusals from before it ran the typed line either
 * (`startupRefusalsOf`), which say nothing of the launch.
 */
function decidingLinesOf(rawScrollback: string, typed: TypedInput = {}): string[] {
  const deciding: string[] = [];
  let linesLeft = FINAL_LINES;
  const lines = wholeTailLinesOf(rawScrollback);
  const startupRefusals = startupRefusalsOf(rawScrollback, lines, typed);
  for (const [index, line] of lines.entries()) {
    if (linesLeft === 0) break;
    if (refusesUserInput(line, typed)) {
      linesLeft = FINAL_LINES;
      continue;
    }
    if (startupRefusals.has(index)) continue;
    deciding.push(line);
    linesLeft -= 1;
  }
  return deciding;
}

/** The shells' lines for a program of their own startup that would not start, which quote no term to compare. */
const STARTUP_PROGRAM_REFUSALS: readonly RegExp[] = [
  CMD_PATH_NOT_FOUND, CMD_NOT_A_PROGRAM, CMD_FILE_IN_USE, CMD_ACCESS_DENIED, POWERSHELL_NOT_A_PROGRAM, POWERSHELL_FILE_IN_USE,
];

/**
 * Which of the tail's lines, by their place in it, are the shell refusing a command of its own
 * startup: a cmd `AutoRun` or a profile that names a command this computer lacks, or one it
 * may not run. Such a line is ahead of the clear the typed line starts with, and says nothing
 * of what the launch runs.
 * On 0.72.0 it decided the class, so every cmd launch on such a computer read
 * `command_not_found` with the term `other`, as a shim whose program is gone did
 * (Sentry DESKTOP-76 and 3Q). A launcher file's start has no typed line, and is compared with
 * the command head: nothing the file runs prints ahead of that clear.
 */
function startupRefusalsOf(rawScrollback: string, lines: readonly string[], typed: TypedInput): ReadonlySet<number> {
  const refusesCommand = (line: string): boolean => refusesForeignTerm(line, typed) || STARTUP_PROGRAM_REFUSALS.some((shape) => shape.test(line));
  const refusals = new Set(lines.flatMap((line, index) => (refusesCommand(line) ? [index] : [])));
  if (refusals.size === 0) return refusals;
  const handoff = findSpawnHandoffClear(rawScrollback, false);
  if (!handoff) return new Set();
  // Newest first, so the lines after the clear are the first of the tail's.
  const linesAfterClear = wholeTailLinesOf(rawScrollback.slice(handoff.index + handoff.length)).length;
  return new Set([...refusals].filter((index) => index >= linesAfterClear));
}

/**
 * Whether the output's tail holds a shell's refusal of a word a person typed. Every line of
 * it, since `otherFromOfLaunch` reads a refusal that far back too: a command the person ran
 * after the word can print more than the final lines.
 */
function holdsRefusedUserInput(rawScrollback: string, typed: TypedInput): boolean {
  return wholeTailLinesOf(rawScrollback).some((line) => refusesUserInput(line, typed));
}

/**
 * Compare the program a POSIX shell could not find with the hooks' runtime and the
 * line that was typed, here on the machine. Only the word leaves: the term can be
 * a path, and the line holds the task's prompt. With no typed line, as a launcher file
 * and an SSH host have none, the term is compared with the command head (Sentry
 * DESKTOP-3Q on 0.73.1 named nothing for a launcher start). Null when the deciding line is
 * not a POSIX shell's, or when there is neither to compare with and the term is not `node`.
 */
export function missingProgramOf(rawScrollback: string, typedLine: string | null | undefined, typed: Omit<TypedInput, 'typedLine'> = {}): MissingProgram | null {
  const term = posixMissingTermOf(rawScrollback, { ...typed, typedLine });
  if (!term) return null;
  if (namesNode(term)) return 'node';
  if (!typedLine && !typed.commandHead) return null;
  const head = typedLine ? posixTypedLineHeadOf(typedLine) ?? typedLineHeadOf(typedLine)?.text : typed.commandHead;
  return head && namesHead(term, head) ? 'head' : 'other';
}

/**
 * The tags a launch's class adds, read from the same output: `other_from` and
 * `clear_shape` (`spawnClearShapeOf`) for output that named no cause, with
 * `other_unknown_by` (`OtherUnknownBy`) when `other_from` reads `unknown` and
 * `newest_line` (`NewestLine`) when the shell never ran the line, and
 * `startup_refused` when the shell refused a command of its own startup,
 * `startup_screen` for the screen a launch stopped at, `unrecognized_term`
 * for a term PowerShell or cmd could not run, against the typed line (main's copy of
 * what the spawn typed, never sent), and `missing_program` for a program a POSIX shell
 * could not find, against that line or, with none, the command the launch runs. `typed` is the one `classifyLaunchOutput` was given,
 * so the term is read off the line that decided. Fixed words only.
 */
export function launchOutputDetailTags(
  rawScrollback: string,
  outputClass: LaunchOutputClass,
  agentParser?: AgentParser,
  typed: TypedInput = {},
): Record<string, string> {
  if (outputClass === 'other') {
    const read = otherFromOfLaunch(rawScrollback);
    const { otherFrom, unknownBy }: { otherFrom: OtherFrom; unknownBy?: OtherUnknownBy } = read.otherFrom === 'shell' && holdsRefusedUserInput(rawScrollback, typed)
      ? { otherFrom: 'unknown', unknownBy: 'user_typed' }
      : read;
    const otherTags: Record<string, string> = { other_from: otherFrom, clear_shape: spawnClearShapeOf(rawScrollback) };
    if (unknownBy) otherTags.other_unknown_by = unknownBy;
    if (unknownBy === 'no_handoff') otherTags.newest_line = newestLineOf(rawScrollback, typed.typedLineEcho);
    if (startupRefusalsOf(rawScrollback, wholeTailLinesOf(rawScrollback), typed).size > 0) otherTags.startup_refused = 'yes';
    return otherTags;
  }
  if (outputClass === 'command_not_found') {
    const unrecognizedTerm = unrecognizedTermOf(rawScrollback, typed.typedLine, typed);
    if (unrecognizedTerm) return { unrecognized_term: unrecognizedTerm };
    const missingProgram = missingProgramOf(rawScrollback, typed.typedLine, typed);
    return missingProgram ? { missing_program: missingProgram } : {};
  }
  if (outputClass === 'startup_screen') {
    const screen = agentParser?.namesStartupScreen?.(rawScrollback);
    return screen ? { startup_screen: screen } : {};
  }
  return {};
}

/** The class one line names, or null. */
function classOfLine(line: string, typed: TypedInput = {}): LaunchOutputClass | null {
  if (typed.onHost === true && CMD_REFUSALS.some((shape) => shape.test(line))) return null;
  return OUTPUT_SHAPES.find(({ shapes }) => shapes.some((shape) => shape.test(line)))?.outputClass ?? null;
}

/**
 * Classify the last output into a fixed value. Only the class leaves this
 * process. The adapter speaks first, since only it knows its own CLI's words.
 * Then the shell's shapes, newest line first, so the failure that ended the
 * launch wins over an older line of the same session. A refusal of a word a person
 * typed is passed over, and the older lines are read on (`refusesUserInput`).
 *
 * `resumedAgentSessionId` is the conversation a resuming launch asked for, and
 * null for a fresh one, which has no conversation to miss.
 */
export function classifyLaunchOutput(
  rawScrollback: string,
  agentParser?: AgentParser,
  resumedAgentSessionId?: string | null,
  typed?: TypedInput,
): LaunchOutputClass {
  const userSetupFailure = agentParser?.identifyUserSetupFailure?.(rawScrollback);
  if (userSetupFailure) return userSetupFailure.failure;
  if (resumedAgentSessionId && agentParser?.namesMissingConversation?.(rawScrollback, resumedAgentSessionId)) {
    return 'conversation_missing';
  }
  if (agentParser?.namesStartupScreen?.(rawScrollback)) return 'startup_screen';
  for (const line of decidingLinesOf(rawScrollback, typed)) {
    const outputClass = classOfLine(line, typed);
    if (outputClass !== null) return outputClass;
  }
  return 'other';
}
