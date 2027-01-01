import fs from 'node:fs';
import path from 'node:path';
import { childProcessEnv } from '../../shared/child-env';

/**
 * Reads the target script out of an npm shim, so detection can tell a live
 * shim from a dead one before spending a version probe on it.
 *
 * npm's cmd-shim writes three files beside a global install: `<name>.cmd`,
 * `<name>.ps1`, and an extensionless sh script. Each hardcodes the launched
 * script relative to its own directory (`"%dp0%\node_modules\...\cli.js"`,
 * `"$basedir/node_modules/.../cli.js"`). When the package behind the shim is
 * removed, the shim files often stay behind, and `which` still returns them
 * because it checks the shim's own existence, never its target's. Running such
 * a shim costs a node spawn that exits 1 with "Cannot find module".
 *
 * Kept separate from shim-launch.ts on purpose: three suites replace that
 * module wholesale with `{ resolveShimLaunch }`, so a new export imported from
 * it would be `undefined` there. This module imports nothing from
 * shim-launch.ts and is not re-exported through the agent/shared barrel, which
 * many suites also replace.
 */

const NODE_LAUNCHER_NAMES = new Set(['node', 'node.exe', 'node$exe']);

/** A `.cmd` shim's own folder as the shim writes it, with the separator after it when it writes one. */
const SHIM_FOLDER_ROOT = String.raw`(?:%dp0%|%~dp0)[\\/]?`;

/** A quoted argument rooted at a `.cmd` shim's own folder. Group 1 is the path under that folder. */
const ROOTED_BATCH_ARGUMENT = new RegExp(`"${SHIM_FOLDER_ROOT}([^"]+)"`, 'gi');

/** A program path rooted the same way, with its quotes off. Group 1 is the path under that folder. */
const ROOTED_PROGRAM_PATH = new RegExp(`^${SHIM_FOLDER_ROOT}(.+)$`, 'i');

/** `.cmd` / `.bat` by extension, case-insensitive (`which` returns `.CMD`). */
export function isWindowsBatchShim(agentPath: string): boolean {
  return /\.(cmd|bat)$/i.test(agentPath);
}

/**
 * Largest file this module will read. A real shim is well under 2KB; the
 * ceiling stops a same-extension file that is not a shim at all (a generated
 * batch script, a binary someone named `.cmd`) from being pulled whole into
 * memory on the main thread. Anything larger is treated as unreadable, so the
 * caller falls through to the normal version probe.
 */
const MAX_SHIM_FILE_BYTES = 64 * 1024;

/**
 * `.cmd` / `.bat` / `.ps1` by extension, case-insensitive (`which` returns
 * `.CMD`).
 *
 * Deliberately Windows-shaped. npm writes a third, EXTENSIONLESS sh shim, and
 * that is the one `which` returns on macOS and Linux, where it filters by the
 * executable bit rather than expanding PATHEXT. Matching bare names here would
 * mean reading every extensionless binary on PATH to find out it is not a
 * shim. The skip is an optimization that avoids a doomed spawn; the fix for a
 * shadowing shim is the caller walking every match, and that works on all
 * three platforms. So on POSIX a dead shim still costs one probe, then the
 * search moves on.
 */
export function isNpmShimCandidate(candidatePath: string): boolean {
  return /\.(cmd|bat|ps1)$/i.test(candidatePath);
}

/**
 * The script an npm shim launches, relative to the shim's own directory, or
 * null when the content is not a recognizable npm shim.
 *
 * Every quoted argument rooted at `%dp0%`, `%~dp0`, or `$basedir` is
 * collected; the node launcher references (`IF EXIST "%dp0%\node.exe"`,
 * `Test-Path "$basedir/node$exe"`) are dropped; the last survivor is the
 * script. The separator after `%~dp0` is optional because the minimal
 * `node "%~dp0receiver.js" %*` form omits it.
 */
export function parseNpmShimTarget(content: string): string | null {
  const quotedArguments: string[] = [];
  for (const match of content.matchAll(ROOTED_BATCH_ARGUMENT)) {
    quotedArguments.push(match[1]);
  }
  for (const match of content.matchAll(/"\$basedir(?:_win)?\/([^"]+)"/g)) {
    quotedArguments.push(match[1]);
  }
  const scriptArguments = quotedArguments.filter(
    (quotedArgument) => !NODE_LAUNCHER_NAMES.has(lastPathSegment(quotedArgument).toLowerCase()),
  );
  return scriptArguments.length > 0 ? scriptArguments[scriptArguments.length - 1] : null;
}

/** Injection points for tests; production callers pass nothing. */
export interface NpmShimTargetDependencies {
  /** Whole-file read; throws when unreadable. Default: `fs.readFileSync(path, 'utf8')`. */
  readFile?: (candidatePath: string) => string;
  /** Default: `fs.existsSync`. */
  fileExists?: (candidatePath: string) => boolean;
  /** What a `%NAME%` in a shim's program or target path stands for. Default: `process.env`. */
  environment?: Record<string, string | undefined>;
}

/**
 * The absolute path of the script `shimPath` launches, resolved against the
 * shim's own directory, or null when the file cannot be read or does not
 * parse as an npm shim. The relative target is split on either separator
 * before joining, so a backslash target resolves on a posix host too.
 */
export function npmShimTargetPath(
  shimPath: string,
  dependencies: NpmShimTargetDependencies = {},
): string | null {
  let content: string;
  try {
    // The call itself sits inside the try: a suite that replaces `node:fs`
    // wholesale leaves `fs.readFileSync` undefined, and that must read as
    // "unknown", never throw out of detection.
    const readFile = dependencies.readFile ?? readShimFromDisk;
    content = readFile(shimPath);
  } catch {
    return null;
  }
  const relativeTarget = parseNpmShimTarget(content);
  return relativeTarget === null ? null : underShimFolder(shimPath, relativeTarget);
}

/** A path a shim roots at its own folder, made absolute, or null for one with no segments. */
function underShimFolder(shimPath: string, relativePath: string): string | null {
  const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  return path.join(path.dirname(shimPath), ...segments);
}

/**
 * The absolute target path when `shimPath` parses as an npm shim whose
 * target is missing on disk. Null when it is not a shim, cannot be read, or
 * the target exists, so the caller proceeds to the normal version probe.
 */
export function missingNpmShimTarget(
  shimPath: string,
  dependencies: NpmShimTargetDependencies = {},
): string | null {
  const targetPath = npmShimTargetPath(shimPath, dependencies);
  if (targetPath === null) return null;
  try {
    const fileExists = dependencies.fileExists ?? fs.existsSync;
    return fileExists(targetPath) ? null : targetPath;
  } catch {
    return null;
  }
}

/** The first two bytes of every Windows program. */
const WINDOWS_PROGRAM_MAGIC = 'MZ';

/**
 * Whether the program a Windows CLI path starts is whole on disk: the path itself, or
 * the target of an npm shim. False while an update replaces it. Measured on Claude Code
 * 2.1.347 to 2.1.349 under npm 11: the updater renames `claude.exe` aside (0.75 s with its
 * shim and folder still there), npm then removes the folder and the shims, and a 1 KB
 * shell-script placeholder named `claude.exe` stands in for 3.2 s until the package's
 * install script puts the program over it.
 *
 * Only what is plainly missing or plainly no program reads false. A file that is there
 * and cannot be opened (a Store alias, a scanner's hold) reads true, since that says
 * nothing about an update.
 */
export function isWindowsCliProgramWhole(cliPath: string): boolean {
  if (isMissing(cliPath)) return false;
  const programPath = isNpmShimCandidate(cliPath) ? npmShimTargetPath(cliPath) : cliPath;
  if (programPath === null) return true;
  const state = programFileStateOf(programPath);
  return state === 'whole' || state === 'unreadable';
}

/** What is at a program's path: a whole program, some other file in its place, nothing, or a file that cannot be opened. */
type ProgramFileState = 'whole' | 'not_a_program' | 'missing' | 'unreadable';

/**
 * Read what is at a program's path now. Only an `.exe` is opened: a shim's target can be a
 * script, which starts with no magic bytes, so any other file that is there reads `whole`.
 */
function programFileStateOf(programPath: string): ProgramFileState {
  if (isMissing(programPath)) return 'missing';
  if (!/\.exe$/i.test(programPath)) return 'whole';
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(programPath, 'r');
    const head = Buffer.alloc(WINDOWS_PROGRAM_MAGIC.length);
    const bytesRead = fs.readSync(descriptor, head, 0, head.length, 0);
    return head.toString('latin1', 0, bytesRead) === WINDOWS_PROGRAM_MAGIC ? 'whole' : 'not_a_program';
  } catch (error) {
    // report-ok: a file that cannot be opened is one of the answers, and a launch goes on from it.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

/**
 * The state of the program an npm shim starts, as a fixed word for a launch report.
 * `set_aside` is a program that is gone with the copy an updater renamed
 * (`claude.exe.old.<time>`) still beside it. An update leaves that for under a second,
 * so one read after the launch failed is an update that was cut short, which nothing
 * finishes. `unknown` for a shim that names no program of its own.
 */
export type ShimProgramState = ProgramFileState | 'set_aside' | 'unknown';

export function shimProgramStateOf(shimPath: string): ShimProgramState {
  const programPath = npmShimTargetPath(shimPath);
  if (programPath === null) return 'unknown';
  const state = programFileStateOf(programPath);
  return state === 'missing' && hasSetAsideCopy(programPath) ? 'set_aside' : state;
}

/** Whether the folder of a program that is gone holds the copy an updater renamed. */
function hasSetAsideCopy(programPath: string): boolean {
  const prefix = `${path.basename(programPath)}.old.`.toLowerCase();
  try {
    return fs.readdirSync(path.dirname(programPath)).some((name) => name.toLowerCase().startsWith(prefix));
  } catch {
    // report-ok: the folder is gone too, so there is no copy in it.
    return false;
  }
}

/** Whether a path names nothing. Any failure but "not there" reads false. */
function isMissing(candidatePath: string): boolean {
  try {
    fs.lstatSync(candidatePath);
    return false;
  } catch (error) {
    // report-ok: a path that names nothing is the answer asked for, and any other failure reads as there.
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/** The program a batch shim would start, and the script it would hand that program. */
export interface BatchShimLaunch {
  /**
   * An absolute path, or a bare name when no such file sits beside the shim:
   * `node`, or the `pwsh` or `powershell` a shim hands a `.ps1` to.
   */
  program: string;
  /**
   * What the shim writes between the program and the script, as the program's
   * own flags (`-NoProfile -File`). Plain words, which need no quoting under
   * any shell. Absent when the shim writes none, and for a `.js`, `.cjs` or
   * `.mjs`, whose shim is not read for them.
   */
  programArguments?: string[];
  /** The script the program runs, or null when the target is itself a program. */
  script: string | null;
  /**
   * The variables the shim chain sets for what it starts (`chainVariablesAfter`),
   * with their references expanded, which a direct start must set too. Absent
   * when the chain sets none of its own.
   */
  environment?: Record<string, string>;
  /**
   * The variables the shim chain unsets for what it starts (`SET NAME=`), which a
   * direct start must remove from its environment, matched without case. Never a
   * name in `environment`. Absent when the chain unsets none.
   */
  unset?: string[];
}

/**
 * Why `batchShimLaunchOutcome` could not say what a shim starts. A fixed word,
 * sent as the `batch_shim` tag of a start refused for it, so a report can say
 * which shim a user has without its text or its path.
 */
export type BatchShimGiveUp =
  /** The file could not be read, or was too large to be a shim. */
  | 'unreadable'
  /**
   * No quoted target rooted at the shim's own folder. `BatchShimShape` says
   * what it had instead. A wrapper that quotes its target in full, or under a
   * variable, also gives up this way for a `%` reference that cannot be known
   * (`expandedWrapperPath`), or a line this does not repeat exactly
   * (`wrapperOutcome`).
   */
  | 'unparsed'
  /** The target the shim names is not on disk. */
  | 'target_missing'
  /**
   * A chain of `.cmd` or `.bat` shims longer than `MAX_SHIM_HOPS`, or one that
   * loops, or a `.cmd` or `.bat` a wrapper hands to another program.
   */
  | 'target_batch'
  /**
   * The target is a `.ps1` script, and the shim does not hand it to one
   * PowerShell this can start in its place (`powerShellLaunchOf`), or a shim
   * of the chain sets a variable of its own that cannot be carried
   * (`chainVariablesAfter`). `BatchShimPs1Refusal` says which.
   */
  | 'target_ps1'
  /**
   * The target has no extension, and the shim's own line does not plainly hand
   * it to node: the sh script cmd-shim hands to `sh`, or a node line with
   * something this cannot repeat (`interpreterLaunchOf`, or `wrapperNodeOf` for
   * a wrapper that quotes its target in full or under a variable).
   */
  | 'target_extensionless'
  /** The target is some other file that is neither a program nor a Node script. */
  | 'target_other'
  /**
   * A Node script whose shim, or a shim before it in the chain, sets
   * `NODE_PATH`, which the script may read. A `.ps1` behind one too, since it
   * may start node.
   */
  | 'node_path'
  /**
   * A wrapper that quotes its program or script in full or under a variable,
   * and that sets a variable of its own that cannot be carried, or is reached
   * through a shim that sets one, or runs any other command beside its start (a
   * `call`, a `cd`, an `if`). A direct start would drop it. A `.ps1` target with
   * such a variable says `target_ps1` with `own_variable` instead.
   */
  | 'own_setup';

/**
 * What kind of file the target of an `absolute_path` or `env_var_path` wrapper
 * is, by its extension. Sent as the `shim_target_kind` tag, so a wrapper that is
 * still refused names what it starts: Sentry DESKTOP-3Y recurred on 0.65.0 as an
 * `absolute_path` Claude wrapper and said nothing of its target.
 */
export type BatchShimTargetKind =
  | 'exe'
  /** A `.js`, `.mjs` or `.cjs`. */
  | 'script_js'
  | 'ps1'
  /** A `.cmd` or `.bat`. */
  | 'batch'
  | 'extensionless'
  | 'other';

/**
 * What the program line of a shim that gave up `unparsed` looked like, as a
 * fixed word read from its text and never the text itself. Sent as the
 * `batch_shim_shape` tag, so a report says which shape to support next: Sentry
 * DESKTOP-3Y recurred on 0.63.0 as a Claude shim that was `unparsed` and
 * nothing more.
 */
export type BatchShimShape =
  /**
   * The target is quoted and names its drive or share, as scoop's and
   * hand-written wrappers do. Such a shim is read as `wrapperOutcome`
   * says, and keeps this shape on whatever give-up it ends in.
   */
  | 'absolute_path'
  /**
   * The target is quoted and rooted at a `%NAME%` other than the shim's own folder
   * (`%LOCALAPPDATA%`). Read as an `absolute_path` one once its variables are expanded
   * (`expandedWrapperPath`). With no target beside it, the give-up is that they could not
   * be: a name with no value, or a form this does not expand. Sentry DESKTOP-3Y recurred on
   * 0.77.0 as a Codex launcher of this shape, before any was expanded.
   */
  | 'env_var_path'
  /** The shim's own folder with no quotes around it (`node %~dp0cli.js %*`). */
  | 'unquoted_shim_folder'
  /** A program line with no quotes and no shim folder (`C:\tools\claude.exe %*`). */
  | 'unquoted_program'
  /**
   * A `call`, or a program that is itself a `.cmd` or `.bat`. One quoted under a
   * variable, with nothing else before `%*`, is `env_var_path` instead.
   */
  | 'calls_batch'
  /** No line passes the arguments on (`%*`), comments and `echo` aside. */
  | 'no_program_line'
  /** A program line none of the above fits, such as a quoted relative path. */
  | 'other';

/**
 * How a launcher that never writes `%*` hands its arguments on, as a fixed word
 * and never its text. Sent as the `batch_shim_arguments` tag, beside
 * `batch_shim_starts` and `batch_shim_lines`, so a report says which shape to
 * support next: Sentry DESKTOP-3Y recurred on 0.72.0 as a Codex launcher that was
 * `no_program_line` and nothing more.
 */
export type BatchShimArguments =
  /** A `SHIFT`, which walks the arguments one at a time. Wins over `numbered`, since a loop reads `%1` too. */
  | 'shift_loop'
  /** `%1` to `%9`, in any spelling (`%~1`). An `IF` that only tests one does not count, and nor does `%~dp0`. */
  | 'numbered'
  /** Neither, so the program it starts gets none of them. */
  | 'none';

/** What such a launcher starts: the first of these, in this order, that any of its commands does. */
export type BatchShimStarts =
  /** `powershell`, `pwsh`, or a `.ps1`. */
  | 'powershell'
  /** `node`, or a `.js`, `.mjs` or `.cjs`. */
  | 'node'
  /** A program named with its `.exe`. */
  | 'exe'
  /** Any other program: another batch file, a bare name, a `%NAME%`. */
  | 'other'
  /** No program: only cmd's own commands. */
  | 'none';

/** How many lines of such a launcher are not blank, as a bucket. */
export type BatchShimLineCount = '0' | '1-9' | '10-49' | '50+';

/**
 * Which of `powerShellLaunchOf`'s refusals a `target_ps1` was, as a fixed word
 * and never the shim's text. Sent as the `batch_shim_ps1` tag, so a report says
 * which shape to support next: Sentry DESKTOP-3Y recurred on 0.64.0 as
 * `target_ps1` and nothing more, after #1119 had started a `.ps1` through the
 * PowerShell its shim names. `interpreterLaunchOf` answers with the same words
 * for a node start, where they are not sent: that give-up is
 * `target_extensionless` alone.
 */
export type BatchShimPs1Refusal =
  /**
   * A shim of the chain sets a variable of its own that cannot be carried into
   * the direct start (`chainVariablesAfter`). `BatchShimVariableShape` says why.
   */
  | 'own_variable'
  /** No line hands the arguments on to the script. */
  | 'no_start_line'
  /** Something of the shim's own follows the script on its start line: an argument, a second command. */
  | 'after_script'
  /** The script sits inside a longer quoted string. */
  | 'inside_quotes'
  /** The script is called with no program, which cmd hands to the file association (npm's shim for a `.ps1` with no shebang). */
  | 'no_program'
  /** A flag between the program and the script would need quoting, or holds a `/`. */
  | 'unquotable_flag'
  /** The program is a `%NAME%` with no value when the start line begins. */
  | 'unset_variable'
  /** The script is handed to a program that is not `pwsh` or `powershell`. */
  | 'other_program'
  /** The program's path is relative, names no drive, or holds a `%NAME%` that cannot be expanded (`pathInFull`). */
  | 'program_not_full_path'
  /** The shim's lines name two different starts: other flags, another PowerShell, or another path. */
  | 'two_starts'
  /** The path the shim names is not on disk, and it names no bare program to fall back to. */
  | 'program_missing';

/**
 * Why the first `SET` of a shim's own could not be carried into a direct start
 * (`chainVariablesAfter`), as a fixed word and never the shim's text. Sent as
 * the `batch_shim_variable` tag: Sentry DESKTOP-3Y recurred on 0.66.0 as
 * `target_ps1` with `own_variable`, which could not say which `SET` blocked it,
 * and on 0.72.0 as `other`, which covered seven shapes, now one word each.
 */
export type BatchShimVariableShape =
  /** In a block, an `IF` or `FOR`, after `&&` or `||`, or after a jump (`GOTO`, `CALL :label`, a label, `EXIT`). */
  | 'conditional'
  /** A `SET /A` or `SET /P`. */
  | 'switch'
  /** A value with a `!`, which delayed expansion would replace. */
  | 'delayed_expansion'
  /** A value with a `%` reference this cannot know: `%1`, `%~f0`, `%NAME:a=b%`, a name set nowhere, or one the chain unset. */
  | 'unresolved_reference'
  /** A value with a `^` or an inner `"`, which cmd would rewrite. */
  | 'caret_or_quote'
  /** A `SET` on either side of a pipe, which runs it in a cmd of its own. */
  | 'pipe'
  /** A bare value cut short by a block's parenthesis. */
  | 'paren_cut'
  /** A bare value with a `<` or `>`, which cmd reads as a redirection. */
  | 'redirect'
  /** A name with a space, `%`, `!`, `^` or `"`, which cmd expands or escapes before it sets it. */
  | 'odd_name'
  /**
   * An empty value (an unset) of a variable the shell itself runs on (`SHELL_VARIABLES`). Through the
   * shim only its child loses it; a direct start would take it from the shell too. Any other unset is carried.
   */
  | 'empty_value'
  /** A `SET` another command runs (`CALL SET`), after a second expansion this does not repeat. */
  | 'embedded_set'
  /** A `dp0` set to anything but `%~dp0`, since `%dp0%` is read as the shim's folder. */
  | 'dp0_reassigned'
  /** A shape none of the words above names. */
  | 'other';

/** Whether the variable that could not be carried is `PATH`, the one thing a report says of its name. */
export type BatchShimVariableName = 'path' | 'other';

/**
 * Why a shim was not read past, with the shape of one that did not parse and
 * the refusal of a `.ps1`. An `absolute_path` or `env_var_path` wrapper adds
 * whether the target it quotes is on disk and what kind of file it is, when every
 * `%` reference in its path could be expanded.
 * A give-up for a `SET` that could not be carried adds its shape and whether
 * it sets `PATH`. A `no_program_line` launcher adds how it passes its arguments,
 * what it starts and how long it is.
 */
export interface BatchShimGiveUpDetail {
  gaveUp: BatchShimGiveUp;
  shape?: BatchShimShape;
  ps1?: BatchShimPs1Refusal;
  target?: 'present' | 'missing';
  targetKind?: BatchShimTargetKind;
  variable?: BatchShimVariableShape;
  variableName?: BatchShimVariableName;
  launcherArguments?: BatchShimArguments;
  launcherStarts?: BatchShimStarts;
  launcherLines?: BatchShimLineCount;
}

type BatchShimOutcome = { launch: BatchShimLaunch } | BatchShimGiveUpDetail;

/**
 * The most shims one launch reads through: the shim on the command line and
 * the shims it calls in turn. A global bin that calls the package's own
 * `node_modules\.bin\<name>.cmd` is two. The bound also ends a shim that names
 * itself, or two that name each other.
 */
export const MAX_SHIM_HOPS = 3;

/** The programs a shim may hand a `.ps1` to: PowerShell 7 and Windows PowerShell. */
const POWERSHELL_NAMES: ReadonlySet<string> = new Set(['pwsh', 'powershell']);

/** The program a shim must hand a script with no extension to, for this to start it. */
const NODE_NAMES: ReadonlySet<string> = new Set(['node']);

/**
 * A flag that reads the same under cmd, PowerShell and a POSIX shell, with no
 * quoting. No `/`: Git Bash rewrites a word that starts with one (`/NoProfile`)
 * into a Windows path before the program sees it, and quoting does not stop it.
 */
const PLAIN_FLAG = /^[\w.:-]+$/;

/**
 * The variables npm's and pnpm's shims set for themselves. `NODE_PATH` is here
 * because it has a give-up of its own. pnpm 12's shim, when its text is not
 * ASCII, saves the console's code page in `_PNPM_CODEPAGE` before the start and
 * the start's exit code in `_PNPM_EXIT_CODE` after it, to restore the console;
 * neither is meant for the program, and `launch.cmd` sets its own code page.
 */
const GENERATOR_VARIABLES = new Set(['dp0', '_prog', 'pathext', 'node_path', '_pnpm_codepage', '_pnpm_exit_code']);

/**
 * The variables the shell a direct start runs in reads for itself. A shim that
 * unsets one takes it only from its own child; a direct start would take it from
 * the shell too, so such an unset is refused (`empty_value`).
 */
const SHELL_VARIABLES = new Set(['path', 'systemroot', 'comspec', 'windir']);

/**
 * Where a batch `SET` starts, up to the name it sets: at the start of a line
 * or after a character that can end the command before it, then a `/A` or
 * `/P` switch and an opening quote when it has them.
 */
const BATCH_SET = String.raw`(?:^|[\s&|(@])SET\s+(?:\/[AP]\s+)?"?`;

/**
 * A `SET` inside another command's text (`if defined X set FOO=1`, `call set
 * FOO=1`). Group 1 is the name. Unlike `BATCH_SET` it never matches at the start,
 * since the command it reads is not itself a `SET`.
 */
const EMBEDDED_BATCH_SET = /\sSET\s+(?:\/[AP]\s*)?"?([^=\s"]+)=/gi;

/** Every `SET` of a whole shim, wherever it sits. Group 1 is the name. */
const ANY_BATCH_SET = new RegExp(`${BATCH_SET}([^=\\s"]+)=`, 'gim');

/** A Windows path that names its drive or its share, so it is the same file from any folder on any drive. */
const FULLY_QUALIFIED_WINDOWS_PATH = /^(?:[a-z]:[\\/]|[\\/]{2})/i;

/**
 * The variables a chain of shims has set for what it starts, so far, or the
 * first `SET` of its own that could not be carried. Each shim inherits the one
 * before it, so the state passes from hop to hop.
 */
type ChainVariables = CarriedVariables | RefusedVariable;

/** The first `SET` of a chain that could not be carried. */
interface RefusedVariable {
  refused: BatchShimVariableShape;
  name: BatchShimVariableName;
}

/**
 * What a chain has set and unset so far. `unset` is keyed by the lower-case name,
 * with the spelling the shim gave it; a name is in one of the two, never both.
 */
interface CarriedVariables {
  environment: Record<string, string>;
  unset: Record<string, string>;
}

/**
 * What a chain has set and unset once one shim of it has been read, with the
 * variables as they stood when that shim's start line began. cmd expands a line
 * before it runs any of it, so a `%NAME%` on that line reads these, never what a
 * `SET` earlier on the same line gave it.
 */
interface ShimVariables extends CarriedVariables {
  startEnvironment: Record<string, string | undefined>;
}

/** A chain that has set nothing yet. */
const NO_CHAIN_VARIABLES: ChainVariables = { environment: {}, unset: {} };

/** One command of a batch line, between the characters that end commands. */
interface BatchCommand {
  /** The command's text, the separators around it left out. Leading space is kept. */
  text: string;
  /** What ended the command before it: nothing at the start of the line, `&`, `&&`, `|`, `||`, `(` or `)`. */
  after: string;
  /** What ends this command, the same way, or nothing at the end of the line. */
  before: string;
  /** How many parenthesized blocks the command sits inside. */
  depth: number;
}

/**
 * The commands of a batch line, split where cmd ends one: an `&`, `&&`, `|` or
 * `||`, and a `(` or `)` that opens or closes a block. Nothing inside quotes
 * ends a command, and neither does a character a `^` escapes. `depth` is the
 * block depth the line starts at, carried from the line before it.
 */
function batchCommandsOf(line: string, depth: number): { commands: BatchCommand[]; depth: number } {
  const commands: BatchCommand[] = [];
  let currentDepth = depth;
  let commandStart = 0;
  let commandDepth = depth;
  let after = '';
  let quoted = false;
  const endCommand = (end: number, separator: string, nextStart: number): void => {
    commands.push({ text: line.slice(commandStart, end), after, before: separator, depth: commandDepth });
    after = separator;
    commandStart = nextStart;
  };
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (character === '^') {
      index += 1;
      continue;
    }
    if (character === '&' || character === '|') {
      const doubled = line[index + 1] === character;
      const separator = doubled ? `${character}${character}` : character;
      endCommand(index, separator, index + separator.length);
      commandDepth = currentDepth;
      if (doubled) index += 1;
    } else if (character === '(') {
      endCommand(index, '(', index + 1);
      currentDepth += 1;
      commandDepth = currentDepth;
    } else if (character === ')') {
      endCommand(index, ')', index + 1);
      currentDepth = Math.max(0, currentDepth - 1);
      commandDepth = currentDepth;
    }
  }
  commands.push({ text: line.slice(commandStart), after, before: '', depth: commandDepth });
  return { commands, depth: currentDepth };
}

/** An entry of `environment` whose name matches without case, as Windows matches names. */
function entryIgnoringCase(environment: Record<string, string | undefined>, name: string): [string, string] | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toLowerCase() === wanted && value !== undefined) return [key, value];
  }
  return null;
}

/**
 * The variables a shim's line is read against: the inherited ones, with what the
 * chain set over them and what it unset taken out. A generator's own variable is
 * left out of both, since what it holds is not known.
 */
function environmentUnder(
  inherited: Record<string, string | undefined>,
  carried: CarriedVariables,
  generatorVariables: ReadonlySet<string>,
): Record<string, string | undefined> {
  const replaced = new Set([...Object.keys(carried.unset), ...Object.keys(carried.environment)].map((name) => name.toLowerCase()));
  const kept = Object.entries(inherited).filter(([name]) => !replaced.has(name.toLowerCase()));
  return Object.fromEntries([...kept, ...Object.entries(carried.environment)].filter(([name]) => !generatorVariables.has(name.toLowerCase())));
}

/**
 * A `SET` value with its references replaced as cmd replaces them, or the
 * shape that stops it. `%~dp0` and `%dp0%` are the shim's folder with its
 * separator, `%%` is `%`, and a plain `%NAME%` is the value the chain set it to
 * or, failing that, the inherited one, both matched without case. Anything else
 * with a `%` (`%1`, `%~f0`, `%PATH:a=b%`, a name set nowhere) cannot be known.
 */
function expandedSetValue(
  value: string,
  shimFolder: string,
  lookup: (name: string) => string | null,
): { value: string } | { refused: BatchShimVariableShape } {
  if (value.includes('!')) return { refused: 'delayed_expansion' };
  if (value.includes('^') || value.includes('"')) return { refused: 'caret_or_quote' };
  let expanded = '';
  let index = 0;
  while (index < value.length) {
    const percent = value.indexOf('%', index);
    if (percent === -1) {
      expanded += value.slice(index);
      break;
    }
    expanded += value.slice(index, percent);
    if (value[percent + 1] === '%') {
      expanded += '%';
      index = percent + 2;
      continue;
    }
    if (value.slice(percent, percent + 5).toLowerCase() === '%~dp0') {
      expanded += shimFolder;
      index = percent + 5;
      continue;
    }
    const closing = value.indexOf('%', percent + 1);
    const name = closing === -1 ? '' : value.slice(percent + 1, closing);
    if (!/^[^\s%:~*\d][^%:]*$/.test(name)) return { refused: 'unresolved_reference' };
    const resolved = name.toLowerCase() === 'dp0' ? shimFolder : lookup(name);
    if (resolved === null) return { refused: 'unresolved_reference' };
    expanded += resolved;
    index = closing + 1;
  }
  return { value: expanded };
}

/** What a `SET` command assigns, as written. */
interface SetAssignment {
  name: string;
  value: string;
  /** It has a `/A` or `/P` switch. */
  switched: boolean;
  /** It is the `SET "NAME=value"` form, whose value runs to the last quote. */
  quotedValue: boolean;
}

/** What a `SET` command assigns, or null when it assigns nothing. */
function setCommandOf(command: string): SetAssignment | null {
  const rest = command.replace(/^set\s*/i, '');
  const switched = rest.startsWith('/');
  const assignment = switched ? rest.replace(/^\/\w*\s*/, '') : rest;
  if (assignment.startsWith('"')) {
    const inner = assignment.slice(1);
    const equals = inner.indexOf('=');
    if (equals <= 0) return null;
    const closing = assignment.lastIndexOf('"');
    // `equals` counts from after the opening quote, so the value starts past that quote and the `=`.
    const valueStart = equals + 2;
    // An opening quote with no closing one: cmd's value runs to the end, which this does not repeat.
    const value = closing === 0 ? '"' : assignment.slice(valueStart, closing);
    return { name: inner.slice(0, equals), value, switched, quotedValue: true };
  }
  const equals = assignment.indexOf('=');
  if (equals <= 0) return null;
  return { name: assignment.slice(0, equals), value: assignment.slice(equals + 1), switched, quotedValue: false };
}

/**
 * The variables a shim sets for what it starts, added to what the chain set
 * before it, or the shape of the first one that cannot be carried. A wrapper
 * that sets one (an endpoint, a config folder, a `PATH` prepend) means it for
 * what it starts, so a direct start carries it rather than run without it
 * (Sentry DESKTOP-3Y on 0.66.0, a Claude `.cmd` that sets one before its `.ps1`).
 *
 * Read in the shim's order, up to the command that starts its program; a `SET`
 * after it runs once the program has exited. A name on the generator's list is
 * skipped first, whatever its shape, since npm's and pnpm's own sit in blocks.
 * Carried only where the text says exactly what cmd would set:
 * - a `SET NAME=value` or `SET "NAME=value"` at the top level: not in a block,
 *   not in an `IF` or `FOR` (its command or one before it on the line), not
 *   after `&&` or `||`, and not after a `GOTO`, a `CALL :label`, a label or an
 *   `EXIT`, since a jump may skip it (`conditional`). npm's shim jumps before
 *   its own `SET`s, so one a user added there refuses. A text scan cannot
 *   follow the jump. For the same reason a jump before the start refuses any
 *   `SET` written after the start, which a `CALL :label` may run first;
 * - with no `/A` or `/P` (`switch`), not on either side of a pipe (`pipe`);
 * - a name with no space, `%`, `!`, `^` or `"` (`odd_name`);
 * - a value whose references are known (`expandedSetValue`): no `!`
 *   (`delayed_expansion`), no reference this cannot resolve, a generator's own
 *   variable or one the chain unset included (`unresolved_reference`), no `^`
 *   or inner `"`, which cmd would rewrite (`caret_or_quote`), and in a bare
 *   value no `<` or `>`, which cmd reads as a redirection (`redirect`), and no
 *   end at a block's parenthesis (`paren_cut`). References on one line are read
 *   as they stood when the line began, as cmd expands a line at once.
 *
 * An empty value (`SET NAME=`, `SET "NAME="`) unsets the variable for what the
 * shim starts, so it is carried as an unset (`CarriedVariables.unset`), which
 * a later `SET` of the name replaces. Sentry DESKTOP-3Y recurred on 0.72.0 as
 * one, and pnpm 12's shim writes `@SET "_PNPM_CODEPAGE="` and
 * `@SET "ERRORLEVEL="` when its text is not ASCII. An unset of a variable the
 * shell itself runs on refuses (`empty_value`): a direct start would take it
 * from the shell too, where the shim takes it only from its child.
 *
 * A `SET` run by another command (`CALL SET`) refuses as `embedded_set`, and a
 * `dp0` set to anything but `%~dp0` as `dp0_reassigned`, since `%dp0%` is read
 * as the shim's folder.
 *
 * An `ENDLOCAL` drops what was set and unset since its `SETLOCAL`, as cmd does.
 * The name takes the spelling the inherited environment gives it (`Path`), so it
 * replaces that variable rather than add a second one beside it.
 *
 * `startEnvironment` is what a reference on the start line itself reads.
 */
function chainVariablesAfter(
  shim: { path: string; content: string },
  before: ChainVariables,
  generatorVariables: ReadonlySet<string>,
  inherited: Record<string, string | undefined>,
): ShimVariables | RefusedVariable {
  if ('refused' in before) return before;
  const environment = { ...before.environment };
  const unset = { ...before.unset };
  const shimFolder = batchShimFolderOf(shim.path);
  const lines = batchLinesOf(shim.content).map((line) => line.trimStart());
  const programLineIndex = programLinesOf(lines).at(-1)?.index;
  const lastLine = programLineIndex ?? lines.length - 1;
  const setlocalStack: CarriedVariables[] = [];
  let startEnvironment: Record<string, string | undefined> | null = null;
  let depth = 0;
  let jumped = false;

  for (let lineIndex = 0; lineIndex <= lastLine && lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    if (COMMENT_LINE.test(line)) continue;
    if (/^@?\s*:[^\s:]/.test(line)) {
      jumped = true;
      continue;
    }
    const isProgramLine = lineIndex === programLineIndex;
    const lineText = isProgramLine ? line.slice(0, line.lastIndexOf('%*')) : line;
    const split = batchCommandsOf(lineText, depth);
    depth = split.depth;
    // The start itself is the program line's last command; only what runs before it counts.
    const commands = isProgramLine ? split.commands.slice(0, -1) : split.commands;
    const atLineStart: CarriedVariables = { environment: { ...environment }, unset: { ...unset } };
    if (isProgramLine) startEnvironment = environmentUnder(inherited, atLineStart, generatorVariables);
    const lookup = (name: string): string | null => entryIgnoringCase(environmentUnder(inherited, atLineStart, generatorVariables), name)?.[1] ?? null;
    let lineConditional = false;

    for (const command of commands) {
      const text = command.text.trimStart().replace(/^@+\s*/, '');
      const word = (/^[^\s]*/.exec(text)?.[0] ?? '').toLowerCase();
      if (word === 'rem' || text.startsWith('::')) break;
      if (word === 'if' || word === 'for' || word === 'else') {
        lineConditional = true;
        // `if not exist x exit /b 1` may end the shim before what follows.
        if (/\s(?:goto|exit|call\s+:)/i.test(text)) jumped = true;
        const embedded = ownEmbeddedSetOf(text, generatorVariables);
        if (embedded !== null) return { refused: 'conditional', name: variableNameOf(embedded) };
        continue;
      }
      if (word === 'setlocal') {
        setlocalStack.push({ environment: { ...environment }, unset: { ...unset } });
        continue;
      }
      if (word === 'endlocal') {
        const restored = setlocalStack.pop();
        if (restored) {
          for (const key of Object.keys(environment)) delete environment[key];
          Object.assign(environment, restored.environment);
          for (const key of Object.keys(unset)) delete unset[key];
          Object.assign(unset, restored.unset);
        }
        continue;
      }
      if (word === 'goto' || word === 'exit' || /^call\s+:/i.test(text)) {
        jumped = true;
        continue;
      }
      // `SET/A` and `SET"NAME=value"` need no space after the word.
      if (!/^set(?:\s|\/|")/i.test(text)) {
        // `CALL SET` sets a variable too, after a second expansion this does not repeat. A
        // `FOR`'s `DO SET` reaches here as the command after its parenthesis, and is conditional.
        const embedded = ownEmbeddedSetOf(text, generatorVariables);
        const runsConditionally = lineConditional || jumped || command.depth > 0;
        if (embedded !== null) return { refused: runsConditionally ? 'conditional' : 'embedded_set', name: variableNameOf(embedded) };
        continue;
      }
      const assignment = setCommandOf(text);
      if (assignment === null) continue;
      if (generatorVariables.has(assignment.name.toLowerCase())) {
        if (assignment.name.toLowerCase() === 'dp0' && assignment.value.toLowerCase() !== '%~dp0') return { refused: 'dp0_reassigned', name: 'other' };
        continue;
      }
      const name = variableNameOf(assignment.name);
      const refusal = refusalOfSet(assignment, command, lineConditional || jumped);
      if (refusal !== null) return { refused: refusal, name };
      const key = assignment.name.toLowerCase();
      const previous = entryIgnoringCase(environment, assignment.name);
      if (assignment.value === '') {
        // `SET NAME=` unsets the variable for what the shim starts, so a direct start removes it.
        if (previous) delete environment[previous[0]];
        unset[key] = entryIgnoringCase(inherited, assignment.name)?.[0] ?? assignment.name;
        continue;
      }
      const expanded = expandedSetValue(assignment.value, shimFolder, lookup);
      if ('refused' in expanded) return { refused: expanded.refused, name };
      const spelling = entryIgnoringCase(inherited, assignment.name)?.[0] ?? previous?.[0] ?? assignment.name;
      if (previous) delete environment[previous[0]];
      delete unset[key];
      environment[spelling] = expanded.value;
    }
  }

  if (jumped && programLineIndex !== undefined) {
    const afterStart = lines.slice(programLineIndex + 1).filter((line) => !COMMENT_LINE.test(line)).join('\n');
    for (const match of afterStart.matchAll(ANY_BATCH_SET)) {
      if (!generatorVariables.has(match[1].toLowerCase())) return { refused: 'conditional', name: variableNameOf(match[1]) };
    }
  }
  return { environment, unset, startEnvironment: startEnvironment ?? environmentUnder(inherited, { environment, unset }, generatorVariables) };
}

/** `%~dp0` as cmd expands it: the shim's folder, ending in exactly one separator (`C:\` at a drive's root). */
function batchShimFolderOf(shimPath: string): string {
  const folder = path.normalize(path.dirname(shimPath));
  return folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`;
}

/** The first `SET` of the shim's own inside another command's text, by name, or null. */
function ownEmbeddedSetOf(text: string, generatorVariables: ReadonlySet<string>): string | null {
  for (const match of text.matchAll(EMBEDDED_BATCH_SET)) {
    if (!generatorVariables.has(match[1].toLowerCase())) return match[1];
  }
  return null;
}

/**
 * Why a `SET` of the shim's own cannot be carried, from where it runs and how
 * it is written, before its value is read, or null when nothing here stops it.
 * `runsConditionally` says an `IF`, `FOR` or jump before it may skip it.
 */
function refusalOfSet(assignment: SetAssignment, command: BatchCommand, runsConditionally: boolean): BatchShimVariableShape | null {
  if (runsConditionally || command.depth > 0 || command.after === '&&' || command.after === '||') return 'conditional';
  if (assignment.switched) return 'switch';
  // A pipe runs each side in a cmd of its own, so the `SET` never reaches this one.
  if (command.after === '|' || command.before === '|' || command.before === '||') return 'pipe';
  // A name with a `%`, `!` or `^` in it is expanded or escaped by cmd before it is set, whatever its value.
  if (/[\s%!^"]/.test(assignment.name)) return 'odd_name';
  if (!assignment.quotedValue) {
    // A bare value cut short by a block's parenthesis is not the value cmd sets.
    if (command.before === '(' || command.before === ')') return 'paren_cut';
    // cmd reads a `<` or `>` in a bare value as a redirection and leaves it out of the value.
    if (/[<>]/.test(assignment.value)) return 'redirect';
  }
  // Through the shim an unset reaches only its child; a direct start would take it from the shell too.
  if (assignment.value === '' && SHELL_VARIABLES.has(assignment.name.toLowerCase())) return 'empty_value';
  return null;
}

/** The fixed word a report may carry about a variable's name: `path` for `PATH`, else `other`. */
function variableNameOf(name: string): BatchShimVariableName {
  return name.toUpperCase() === 'PATH' ? 'path' : 'other';
}

/** The `environment` and `unset` fields of a launch: each present only when the chain set or unset something to carry. */
function launchVariablesOf(variables: ChainVariables): Pick<BatchShimLaunch, 'environment' | 'unset'> {
  if ('refused' in variables) return {};
  const unset = Object.values(variables.unset);
  return {
    ...(Object.keys(variables.environment).length > 0 ? { environment: variables.environment } : {}),
    ...(unset.length > 0 ? { unset } : {}),
  };
}

/** The detail a give-up adds for a `SET` that could not be carried. */
function variableDetailOf(variables: RefusedVariable): Pick<BatchShimGiveUpDetail, 'variable' | 'variableName'> {
  return { variable: variables.refused, variableName: variables.name };
}

/**
 * The words of a batch command: a quoted run is one word, and so is each run
 * of the characters that end a command (`&`, `|`, `(`, `)`).
 */
function batchWords(text: string): string[] {
  return text.match(/"[^"]*"|[&|()]+|[^\s"&|()]+/g) ?? [];
}

/** A word with the quotes around it taken off. */
function unquoted(word: string): string {
  return word.replace(/^"|"$/g, '');
}

/**
 * The words of the command `text` ends in: those after its last `&`, `|`, `(`
 * or `)`. An echo-off `@` stands alone ahead of a quoted program and is taken
 * off; one that leads a bare program stays on its word.
 */
function lastCommandWords(text: string): string[] {
  const words = batchWords(text);
  const commandWords = words.slice(words.findLastIndex((word) => /^[&|()]+$/.test(word)) + 1);
  if (commandWords[0] === '@') commandWords.shift();
  return commandWords;
}

/** A line cmd reads no further: a comment, which an `&` after it does not end. */
const COMMENT_LINE = /^@?\s*(?:rem(?:\s|$)|::)/i;

/** A command that starts no program: an `echo` (`echo off`, `echo.`, `echo(`), or a comment after an `&`. */
const NON_PROGRAM_COMMAND = /^@?\s*(?:echo(?!\w)|rem(?:\s|$)|::)/i;

/** A word that is the shim's own folder. */
const SHIM_FOLDER_REFERENCE = new RegExp(SHIM_FOLDER_ROOT, 'i');

/**
 * A word rooted at a `%NAME%`. Group 1 is what sits between the signs: a name cmd allows
 * (`ProgramFiles(x86)`), with its substring or substitution when it has one (`NAME:~0,3`).
 */
const VARIABLE_ROOT = /^%([^\s%~*\d][^%]*)%/;

/**
 * The command a line hands its arguments to: the text before its last `%*`,
 * from the last `&` or `|` outside quotes. `@echo off & "C:\tools\claude.exe" %*`
 * hands them to the program, not to the `echo`.
 */
function commandBeforeArguments(line: string): string {
  return unquotedCommandsOf(line.slice(0, line.lastIndexOf('%*'))).at(-1) ?? '';
}

/**
 * The commands of a line, split at each `&` or `|` outside quotes, trimmed.
 * Narrower than `batchCommandsOf` on purpose: it only finds the program a line
 * hands `%*` to, and every shim shape `programLineOf` names is pinned against
 * this split. `chainVariablesAfter`, which must know what runs before the start
 * and in which block, uses `batchCommandsOf`.
 */
function unquotedCommandsOf(text: string): string[] {
  const commands: string[] = [];
  let commandStart = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') quoted = !quoted;
    else if (!quoted && (character === '&' || character === '|')) {
      commands.push(text.slice(commandStart, index).trim());
      commandStart = index + 1;
    }
  }
  commands.push(text.slice(commandStart).trim());
  return commands;
}

/** The lines of a batch file as cmd reads them: a `^` at a line's end joins it to the next. */
function batchLinesOf(content: string): string[] {
  return content.replace(/\^\r?\n/g, '').split(/\r?\n/);
}

/** Every line whose command passes the arguments on (`%*`), comments and `echo` aside, with that command. */
function programLinesOf(lines: string[]): Array<{ line: string; index: number; command: string }> {
  return lines
    .flatMap((line, index) => (line.includes('%*') && !COMMENT_LINE.test(line) ? [{ line, index, command: commandBeforeArguments(line) }] : []))
    .filter(({ command }) => !NON_PROGRAM_COMMAND.test(command));
}

/**
 * The shape of a shim's program line (`BatchShimShape`). A `^` at a line's end
 * joins it to the next, as cmd joins them. The program line is the last line
 * whose command passes the arguments on, as the script is the last argument
 * `parseNpmShimTarget` keeps. Only that command is read, from its last `&`, `|`
 * or `(`, and of it, the last quoted word before `%*`, which is the target.
 */
export function batchShimShapeOf(content: string): BatchShimShape {
  return programLineOf(content).shape;
}

/** A handle copied onto another (`2>&1`), whose `&` ends no command. */
const HANDLE_COPY = /\d?[<>]&\d/g;

/** One word an `IF` tests, with every quoted part of it: `""%1""` is three, two of them empty. */
const IF_OPERAND = '(?:"[^"]*"|[^\\s"])+';

/**
 * What can stand ahead of the program in a command: an echo-off `@`, a block's
 * `DO` or `ELSE`, an `IF` with its condition, a `CALL` of a program, a `START`
 * with its title and switches in either order, and a `cmd /c`.
 */
const COMMAND_LEAD = new RegExp([
  '^(?:(?:@\\s*)+',
  '(?:do|else)(?:\\s+|$)',
  `if\\s+(?:/i\\s+)?(?:not\\s+)?(?:(?:exist|defined|errorlevel|cmdextversion)\\s+${IF_OPERAND}`
    + `|(?:"[^"]*"|[^\\s"=])+\\s*(?:==|\\s(?:equ|neq|lss|leq|gtr|geq)\\s)\\s*${IF_OPERAND})\\s*`,
  'call\\s+(?!:)',
  'start\\s+(?:/\\S+\\s+)*(?:"[^"]*"\\s+)?(?:/\\S+\\s+)*',
  '(?:cmd(?:\\.exe)?|"?%comspec%"?)\\s+(?:/\\w+(?::\\w+)?\\s+)+"*)',
].join('|'), 'i');

/**
 * A command cmd runs itself, or one that only looks something up, so it starts no program worth
 * naming. A path that only begins with such a word (`path\to\codex.exe`) is a program.
 */
const STARTS_NO_PROGRAM = new RegExp(
  '^(?:assoc|break|call|cd|chcp|chdir|cls|color|copy|date|del|dir|endlocal|erase|exit|for|ftype|goto|if|md|mkdir'
  + '|mklink|move|path|pause|popd|prompt|pushd|rd|ren|rename|rmdir|set|setlocal|shift|start|time|title|type|ver'
  + '|verify|vol|where(?:\\.exe)?)(?![\\w-]|\\S*\\.(?:exe|cmd|bat|com|ps1|[cm]?js)(?:\\s|$))|^:',
  'i',
);

/** One of a batch file's nine numbered arguments: `%1`, `%~2`, `%~f3`. Never `%~dp0`, and never a `FOR`'s `%%1`. */
const NUMBERED_ARGUMENT = /(?<!%)%(?:~[a-z$:]*)?[1-9]/i;

/** A `%NAME%`, whose closing `%` is no argument's: `%VERSION%1` ends in a plain `1`. */
const VARIABLE_REFERENCE = /%[a-z_][^%\s]*%/gi;

/** A command with everything `COMMAND_LEAD` names taken off its front. */
function withoutCommandLead(command: string): string {
  let text = command.trim();
  for (;;) {
    const shorter = text.replace(COMMAND_LEAD, '').trimStart();
    if (shorter === text) return text;
    text = shorter;
  }
}

/**
 * The commands of a batch file that run, each with its lead taken off. Comments,
 * labels, an `echo` with the parentheses in its text, and the list of a `FOR`
 * are left out.
 */
function runningCommandsOf(lines: string[]): string[] {
  const commands: string[] = [];
  let depth = 0;
  for (const line of lines) {
    if (LINE_RUNS_NOTHING.test(line)) continue;
    const split = batchCommandsOf(line.replace(HANDLE_COPY, ''), depth);
    depth = split.depth;
    let echoDepth: number | null = null;
    let forListNext = false;
    for (const command of split.commands) {
      const isForList = forListNext;
      forListNext = false;
      if (isForList) continue;
      const isEchoText = echoDepth !== null && /^[()]$/.test(command.after) && command.depth >= echoDepth;
      if (isEchoText) continue;
      const text = withoutCommandLead(command.text);
      const startsNothing = text === '' || NON_PROGRAM_COMMAND.test(text);
      echoDepth = startsNothing && text !== '' ? command.depth : null;
      forListNext = command.before === '(' && /^for\s.*\sin$/i.test(text);
      if (!startsNothing) commands.push(text);
    }
  }
  return commands;
}

/** What one command starts, as `BatchShimStarts` says it. */
function programStartedBy(command: string): BatchShimStarts {
  if (STARTS_NO_PROGRAM.test(command)) return 'none';
  const words = batchWords(command).map(unquoted);
  const program = words[0] ?? '';
  // A program behind a variable is told by the script it is handed.
  const named = VARIABLE_ROOT.test(program) ? words : [program];
  if (/(?:^|[\\/]|%~dp0)(?:powershell|pwsh)(?:\.exe)?$/i.test(program) || named.some((word) => /\.ps1$/i.test(word))) return 'powershell';
  if (/(?:^|[\\/]|%~dp0)node(?:\.exe)?$/i.test(program) || named.some((word) => /\.[cm]?js$/i.test(word))) return 'node';
  return /\.exe$/i.test(program) ? 'exe' : 'other';
}

/** The order `BatchShimStarts` is read in: the first of these any command starts. */
const STARTS_BY_RANK: readonly BatchShimStarts[] = ['powershell', 'node', 'exe', 'other'];

function launcherLineCountOf(lineCount: number): BatchShimLineCount {
  if (lineCount === 0) return '0';
  if (lineCount < 10) return '1-9';
  return lineCount < 50 ? '10-49' : '50+';
}

/**
 * What a `no_program_line` launcher does in place of the line it lacks: how it
 * passes its arguments, what it starts, and how many lines it has. Fixed words
 * and a bucket, read from its text and never the text itself.
 */
function launcherDetailOf(content: string): Pick<BatchShimGiveUpDetail, 'launcherArguments' | 'launcherStarts' | 'launcherLines'> {
  const lines = batchLinesOf(content).map((line) => line.trim()).filter((line) => line !== '');
  const commands = runningCommandsOf(lines);
  const started = new Set(commands.map(programStartedBy));
  const shifts = commands.some((command) => /^shift(?:\s|$)/i.test(command));
  const numbered = commands.some((command) => NUMBERED_ARGUMENT.test(command.replace(VARIABLE_REFERENCE, '')));
  return {
    launcherArguments: shifts ? 'shift_loop' : numbered ? 'numbered' : 'none',
    launcherStarts: STARTS_BY_RANK.find((kind) => started.has(kind)) ?? 'none',
    launcherLines: launcherLineCountOf(lines.length),
  };
}

/** What an `absolute_path` or `env_var_path` program line says beyond its shape, for `wrapperOutcome`. */
interface WrapperProgramLine {
  shape: 'absolute_path' | 'env_var_path';
  /** The last quoted word before `%*`, with its quotes off, as the line writes it: its `%NAME%`s are not expanded. */
  writtenTarget: string;
  /** The words of the command that passes the arguments on, as `lastCommandWords` reads them. */
  commandWords: string[];
  /** Whether the line holds anything after its last `%*`: an argument, a redirect, a second command. */
  textAfterArguments: boolean;
  /** Whether every line that passes the arguments on is this one command, so the shim has one start. */
  singleStart: boolean;
  /**
   * Whether every other command of the wrapper starts nothing and changes
   * nothing its program inherits (`INERT_BEFORE_START`, `INERT_AFTER_START`),
   * the commands before the program on its own line included. A `set` counts
   * as inert here, since the variable check rules on it.
   */
  nothingElseRuns: boolean;
}

/**
 * The shape of a shim's program line, and for an `absolute_path` or
 * `env_var_path` one what `wrapperOutcome` reads of it. The one reading
 * of the line, so the shape and the wrapper's start cannot disagree.
 *
 * A `.cmd` or `.bat` the line runs with no `CALL`, quoted under a variable and
 * alone on its line, is an `env_var_path` too, since it can be read in turn. One
 * that is called, or written out in full, is `calls_batch`.
 */
function programLineOf(content: string): { shape: BatchShimShape; wrapper?: WrapperProgramLine } {
  const lines = batchLinesOf(content).map((line) => line.trim());
  const programLines = programLinesOf(lines);
  const programLine = programLines.at(-1);
  if (programLine === undefined) return { shape: 'no_program_line' };
  const programCommand = programLine.command;

  const commandWords = lastCommandWords(programCommand);
  const programWord = unquoted((commandWords[0] ?? '').replace(/^@/, ''));
  const runsVariableTarget = commandWords.length === 1 && commandWords[0].startsWith('"') && isUnderVariable(programWord);
  if (/^call$/i.test(programWord) || (isWindowsBatchShim(programWord) && !runsVariableTarget)) return { shape: 'calls_batch' };
  // A `set ARGS=%*` keeps the arguments for a later line that names no `%*`.
  if (/^set$/i.test(programWord)) return { shape: 'other' };

  const quotedWord = commandWords.filter((word) => word.startsWith('"')).at(-1);
  if (quotedWord === undefined) {
    return { shape: commandWords.some((word) => SHIM_FOLDER_REFERENCE.test(word)) ? 'unquoted_shim_folder' : 'unquoted_program' };
  }
  const writtenTarget = unquoted(quotedWord);
  const namesDrive = FULLY_QUALIFIED_WINDOWS_PATH.test(writtenTarget);
  if (!namesDrive && !isUnderVariable(writtenTarget)) return { shape: 'other' };
  const shape = namesDrive ? 'absolute_path' : 'env_var_path';
  const afterArguments = programLine.line.slice(programLine.line.lastIndexOf('%*') + 2);
  return {
    shape,
    wrapper: {
      shape,
      writtenTarget,
      commandWords,
      textAfterArguments: afterArguments.trim() !== '',
      singleStart: programLines.every(({ command }) => command === programCommand),
      nothingElseRuns: nothingElseRunsBeside(lines, programLine),
    },
  };
}

/** Whether a path is rooted at a `%NAME%` other than the shim's own folder. */
function isUnderVariable(writtenPath: string): boolean {
  const variable = VARIABLE_ROOT.exec(writtenPath);
  return variable !== null && variable[1].toLowerCase() !== 'dp0';
}

/**
 * A path a shim writes out in full, with each `%NAME%` replaced as cmd replaces
 * it, or null when what cmd would start cannot be known. A careful trampoline
 * names Windows PowerShell as
 * `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. Names are
 * matched without case, and the path is read as a Windows one on any host.
 *
 * With a `%` in the path, null for a name with no value, for `%NAME:~0,3%`,
 * `%NAME:a=b%` and a `!` or `^` anywhere in it (`expandedSetValue`), and for a
 * result still holding a `%` (cmd does not expand a value twice) or a `"`. Null
 * for any path that does not name its drive or share. That last one (`\tools\pwsh.exe`) is on whichever drive the
 * shell is on, which is not the drive an existence check here would read. Never
 * a guess: a null refuses the start.
 */
function pathInFull(writtenPath: string, shimPath: string, environment: Record<string, string | undefined>): string | null {
  let fullPath = writtenPath;
  if (writtenPath.includes('%')) {
    const expanded = expandedSetValue(writtenPath, batchShimFolderOf(shimPath), (name) => entryIgnoringCase(environment, name)?.[1] || null);
    if ('refused' in expanded || /[%"]/.test(expanded.value)) return null;
    fullPath = expanded.value;
  }
  return FULLY_QUALIFIED_WINDOWS_PATH.test(fullPath) ? fullPath : null;
}

/**
 * A path a wrapper quotes, in full (`pathInFull`). A name is read from the
 * variables as they stood when the start line began
 * (`ShimVariables.startEnvironment`), so the shim's own `SET` wins over the
 * inherited value. Null for a `%NAME%` when a `SET` of the chain could not be
 * carried, since it may be that one's.
 */
function expandedWrapperPath(writtenPath: string, shimPath: string, variables: ShimVariables | RefusedVariable): string | null {
  if ('refused' in variables) return writtenPath.includes('%') ? null : pathInFull(writtenPath, shimPath, {});
  return pathInFull(writtenPath, shimPath, variables.startEnvironment);
}

/**
 * A command a wrapper may run before its start that starts nothing and
 * changes nothing its program inherits: a blank, an `echo`, a comment, a
 * label, a `title`, a `setlocal` with no delayed expansion (which would eat a
 * `!` in the arguments), or a `set`, which the variable check rules on.
 * Anything else (a `call`, a `cd`, an `if`, another program) is something a
 * direct start would skip.
 */
const INERT_BEFORE_START =
  /^@?\s*(?:$|echo(?!\w)|rem(?:\s|$)|::|:[^\s:]|title(?:\s|$)|setlocal(?:\s+(?:enableextensions|disableextensions|disabledelayedexpansion))*\s*$|set\s)/i;

/** A command a wrapper may run after its start, once its program has exited: a blank, an `echo`, a comment, a label, an `endlocal`, an `exit` or a `goto :eof`. */
const INERT_AFTER_START = /^@?\s*(?:$|echo(?!\w)|rem(?:\s|$)|::|:[^\s:]|endlocal\s*$|exit(?:\s|$)|goto\s+:?eof\s*$)/i;

/** A line cmd runs none of: a comment or a label, which an `&` after it does not end. */
const LINE_RUNS_NOTHING = /^@?\s*(?:rem(?:\s|$)|::|:[^\s:])/i;

/** Whether text holds a `|` outside quotes: a pipe, or the `||` that runs what follows only on a failure. */
function hasUnquotedPipe(text: string): boolean {
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && character === '|') return true;
  }
  return false;
}

/**
 * Whether a wrapper runs nothing but its program line's command: every other
 * line, and every command before the program on that line, is inert. A line
 * is inert when every command on it is, so `@echo off & cd /d C:\work` is not.
 * A program fed by a pipe (`echo y | "C:\tools\claude.exe" %*`) reads what the
 * wrapper hands it, which a direct start would not, so that line is not either.
 */
function nothingElseRunsBeside(lines: string[], programLine: { line: string; index: number }): boolean {
  const beforeArguments = programLine.line.slice(0, programLine.line.lastIndexOf('%*'));
  if (hasUnquotedPipe(beforeArguments)) return false;
  const commandsBeforeProgram = unquotedCommandsOf(beforeArguments).slice(0, -1);
  if (!commandsBeforeProgram.every((command) => INERT_BEFORE_START.test(command))) return false;
  return lines.every((line, index) => {
    if (index === programLine.index || LINE_RUNS_NOTHING.test(line)) return true;
    const inert = index < programLine.index ? INERT_BEFORE_START : INERT_AFTER_START;
    return unquotedCommandsOf(line).every((command) => inert.test(command));
  });
}

/**
 * The variables a wrapper may set that do not count as its own: `dp0`, which
 * names its folder, and `NODE_PATH`, which has a give-up of its own. A
 * hand-written wrapper's `PATHEXT` or `_prog` is meant for what it starts,
 * unlike the ones npm's and pnpm's shims set (`GENERATOR_VARIABLES`).
 */
const WRAPPER_GENERATOR_VARIABLES = new Set(['dp0', 'node_path']);

/**
 * The kind of file a wrapper's target is, read as a Windows path on any host
 * (`BatchShimTargetKind`). The npm shim path decides the same kinds with its
 * own checks in `shimChainOutcome`, so a kind added here is added there too.
 */
function targetKindOf(target: string): BatchShimTargetKind {
  const extension = path.win32.extname(target).toLowerCase();
  if (extension === '.exe') return 'exe';
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') return 'script_js';
  if (extension === '.ps1') return 'ps1';
  if (extension === '.cmd' || extension === '.bat') return 'batch';
  return extension === '' ? 'extensionless' : 'other';
}

/**
 * The node a wrapper names in front of its script, or null when the word is
 * not one this can start in its place. A bare `node` or `node.exe` is `node`,
 * found on PATH as cmd finds it. A `node.exe` beside the shim, or written out
 * in full or under a variable, is that file when it is on disk, and null when it
 * is not: a bare `node` would be another node.
 */
function wrapperNodeOf(
  word: string,
  shimPath: string,
  variables: ShimVariables | RefusedVariable,
  fileExists: (candidatePath: string) => boolean,
): string | null {
  const spelling = unquoted(word.replace(/^@/, ''));
  if (/^node(?:\.exe)?$/i.test(spelling)) return 'node';
  // With no quotes around it, a value with a space in it would be two words to cmd.
  if (spelling.includes('%') && !ROOTED_PROGRAM_PATH.test(spelling) && !word.startsWith('"')) return null;
  const nodePath = namedNodePathOf(spelling, shimPath, variables);
  if (nodePath === null || path.win32.basename(nodePath).toLowerCase() !== 'node.exe') return null;
  return fileExists(nodePath) ? nodePath : null;
}

/** The path a program word names: beside the shim, or in full once its variables are expanded. Null for any other spelling. */
function namedNodePathOf(spelling: string, shimPath: string, variables: ShimVariables | RefusedVariable): string | null {
  const besideShim = ROOTED_PROGRAM_PATH.exec(spelling);
  if (besideShim) return underShimFolder(shimPath, besideShim[1]);
  return expandedWrapperPath(spelling, shimPath, variables);
}

/** A pattern for a quoted path as a shim writes it, matched without case, as Windows matches paths. */
function quotedPathPattern(target: string): RegExp {
  return new RegExp(`"${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'gi');
}

/**
 * What a wrapper whose program line quotes its target in full (`absolute_path`)
 * or under a variable (`env_var_path`) starts, or why that cannot be known. Scoop
 * and hand-written wrappers write these. Sentry DESKTOP-3Y recurred on 0.65.0 as
 * the first, every Claude launch past cmd's typed budget refused on each restart,
 * and on 0.77.0 as the second, a Codex one.
 *
 * Started only where the wrapper's own line says exactly what it starts:
 * - an `.exe` that is itself the program, with nothing between it and `%*`;
 * - a Node script behind a node (`wrapperNodeOf`), with nothing else on the
 *   line. A target with no extension is one when that is its line;
 * - a `.ps1`, through the PowerShell the wrapper hands it to (`powerShellLaunchOf`);
 * - a `.cmd` or `.bat` that is itself the program, read in turn as the next shim
 *   of the chain. Only a target under a variable gets here as one: `programLineOf`
 *   calls one written out in full `calls_batch`.
 *
 * Anything else gives up, and keeps its line's shape. A `%NAME%` in the target is
 * replaced as cmd would replace it (`expandedWrapperPath`). One that cannot be
 * gives up `unparsed`, or `own_setup` when a `SET` of the shim's own is why, and
 * names no target. Otherwise the give-up says whether the target is on disk and
 * what kind of file it is. A target that is none of the above gives up with its
 * kind's word. For those this could start:
 * - a variable the chain sets for what it starts is carried into the launch
 *   (`chainVariablesAfter`). One that cannot be carried gives up `own_setup`
 *   (a `.ps1` says `target_ps1` with `own_variable`), with its shape, since a
 *   direct start would drop it. The wrapper's own `PATHEXT` or `_prog` counts
 *   (`WRAPPER_GENERATOR_VARIABLES`); a shim before it is judged by npm's and
 *   pnpm's list (`GENERATOR_VARIABLES`), whose shims set those themselves;
 * - a line with anything after its `%*`, or a wrapper with two different
 *   starts, gives up `unparsed` (a `.ps1` says which `powerShellLaunchOf`
 *   refusal);
 * - a wrapper that runs any other command beside its start (a `call`, a `cd`,
 *   an `if`, a delayed-expansion `setlocal`) gives up `own_setup`
 *   (`nothingElseRuns`), since a direct start would skip it.
 */
function wrapperOutcome(
  shim: { path: string; content: string },
  wrapper: WrapperProgramLine,
  chain: ShimChainStep,
  dependencies: Required<NpmShimTargetDependencies>,
): BatchShimOutcome {
  const { shape, writtenTarget, commandWords } = wrapper;
  const { fileExists } = dependencies;
  const variables = chainVariablesAfter(shim, chain.variables, WRAPPER_GENERATOR_VARIABLES, dependencies.environment);
  const target = expandedWrapperPath(writtenTarget, shim.path, variables);
  if (target === null) {
    return 'refused' in variables ? { gaveUp: 'own_setup', shape, ...variableDetailOf(variables) } : { gaveUp: 'unparsed', shape };
  }
  const targetKind = targetKindOf(target);
  const present = fileExists(target);
  const targetDetail = { shape, target: present ? 'present' : 'missing', targetKind } as const;
  if (!present) return { gaveUp: 'target_missing', ...targetDetail };
  const carried = launchVariablesOf(variables);

  if (targetKind === 'ps1') {
    if ('refused' in variables) return { gaveUp: 'target_ps1', ps1: 'own_variable', ...targetDetail, ...variableDetailOf(variables) };
    const targetPattern = quotedPathPattern(writtenTarget);
    const powerShell = powerShellLaunchOf(
      { path: shim.path, content: shim.content, targetArgumentsIn: (line) => line.matchAll(targetPattern) },
      fileExists,
      variables,
    );
    if ('refused' in powerShell) return { gaveUp: 'target_ps1', ps1: powerShell.refused, ...targetDetail };
    if (chain.nodePathSet) return { gaveUp: 'node_path', ...targetDetail };
    if (!wrapper.nothingElseRuns) return { gaveUp: 'own_setup', ...targetDetail };
    return { launch: { ...powerShell.launch, script: target, ...carried } };
  }
  const quotedTarget = `"${writtenTarget}"`;
  const targetIsProgram = commandWords.length === 1 && commandWords[0] === quotedTarget;
  if (targetKind === 'batch' && (!targetIsProgram || chain.hop >= MAX_SHIM_HOPS)) return { gaveUp: 'target_batch', ...targetDetail };
  if (targetKind === 'other') return { gaveUp: 'target_other', ...targetDetail };
  const scriptBehindProgram = commandWords.length === 2 && commandWords[1] === quotedTarget;
  const node = scriptBehindProgram ? wrapperNodeOf(commandWords[0], shim.path, variables, fileExists) : null;
  if (targetKind === 'extensionless' && node === null) return { gaveUp: 'target_extensionless', ...targetDetail };

  if ('refused' in variables) return { gaveUp: 'own_setup', ...targetDetail, ...variableDetailOf(variables) };
  if (!wrapper.singleStart || wrapper.textAfterArguments) return { gaveUp: 'unparsed', ...targetDetail };
  if (!wrapper.nothingElseRuns) return { gaveUp: 'own_setup', ...targetDetail };
  if (targetKind === 'batch') return shimChainOutcome(target, dependencies, { hop: chain.hop + 1, nodePathSet: chain.nodePathSet, variables });
  if (targetKind === 'exe') {
    return targetIsProgram ? { launch: { program: target, script: null, ...carried } } : { gaveUp: 'unparsed', ...targetDetail };
  }
  if (node === null) return { gaveUp: 'unparsed', ...targetDetail };
  return chain.nodePathSet ? { gaveUp: 'node_path', ...targetDetail } : { launch: { program: node, script: target, ...carried } };
}

/** A program a shim's line may start. */
interface NamedProgram {
  /** Its file name in lower case, with no `.exe`. */
  name: string;
  /** The word as it is when it is a bare name, found on `PATH`, or null for a path. */
  bareName: string | null;
  /** Its path, or null for a bare name and for a path that cannot be known. */
  fullPath: string | null;
}

/** The program a word names once it stands for nothing else. `fullPathOf` reads one that is not beside the shim. */
function namedProgramOf(spelling: string, shimPath: string, fullPathOf: (spelling: string) => string | null): NamedProgram {
  // Read first, since `%~dp0pwsh.exe` has no separator for the name to follow.
  const besideShim = ROOTED_PROGRAM_PATH.exec(spelling);
  const name = lastPathSegment(besideShim ? besideShim[1] : spelling).toLowerCase().replace(/\.exe$/, '');
  if (/^[\w.-]+$/.test(spelling)) return { name, bareName: spelling, fullPath: null };
  return { name, bareName: null, fullPath: besideShim ? underShimFolder(shimPath, besideShim[1]) : fullPathOf(spelling) };
}

/**
 * The programs a program word may stand for, none when it is a `%NAME%` with no
 * value.
 *
 * A word that is one `%NAME%` is the value the variable holds when the start
 * line begins. That value is final: a `SET` expands its own line, and cmd does
 * not expand a value twice, so one that still holds a `%` is a path that cannot
 * be known. Neither is one with a space and no quotes around the word, which cmd
 * splits.
 *
 * Two kinds of name have no such value, and are read from the shim's text as
 * every value it sets them to. A generator's own (`"%_prog%"`) is set in an
 * `IF EXIST`, to the program beside the shim or the bare name. And no name is
 * known when a `SET` of the chain could not be carried (`variables` is then
 * refused).
 */
function programsNamedBy(
  word: string,
  shim: { path: string; content: string },
  variables: ShimVariables | RefusedVariable,
  inherited: Record<string, string | undefined>,
): NamedProgram[] {
  const spelling = unquoted(word);
  const environment = 'refused' in variables ? inherited : variables.startEnvironment;
  const asWritten = (written: string): NamedProgram => namedProgramOf(written, shim.path, (writtenPath) => pathInFull(writtenPath, shim.path, environment));
  const variable = /^%(\w+)%$/.exec(spelling)?.[1];
  if (variable === undefined) return [asWritten(spelling)];

  const value = 'refused' in variables ? null : entryIgnoringCase(environment, variable)?.[1];
  if (!value) {
    if (!('refused' in variables) && !GENERATOR_VARIABLES.has(variable.toLowerCase())) return [];
    const assignments = new RegExp(`${BATCH_SET}${variable}=([^"\\r\\n]*)`, 'gim');
    return Array.from(shim.content.matchAll(assignments), (match) => asWritten(match[1].trim()));
  }
  const isOneWord = word.startsWith('"') || !/\s/.test(value);
  const shimFolder = batchShimFolderOf(shim.path);
  return [namedProgramOf(value, shim.path, () => {
    if (!isOneWord || /[%"]/.test(value)) return null;
    // A `SET` from `%~dp0` holds the shim's folder as this host writes it.
    if (value.startsWith(shimFolder)) return underShimFolder(shim.path, value.slice(shimFolder.length));
    return FULLY_QUALIFIED_WINDOWS_PATH.test(value) ? value : null;
  })];
}

/** A shim's text, and where one of its lines names the script it starts. */
interface ShimStartLines {
  path: string;
  content: string;
  /** Where a line names the script, as quoted words: rooted at the shim's folder, or a wrapper's target as the line writes it. */
  targetArgumentsIn: (line: string) => Iterable<RegExpMatchArray>;
}

/**
 * The PowerShell a shim hands its `.ps1` target to, with the flags it gives it,
 * or why no such start can be repeated (`interpreterLaunchOf`). The caller
 * reports a refusal as `target_ps1` with the refusal as its second word
 * (`BatchShimPs1Refusal`).
 *
 * pnpm's shim for a `.ps1` and npm's for one with a `pwsh` shebang both write
 * `pwsh.exe` beside the shim under `IF EXIST`, else a bare `pwsh`. npm's for a
 * `.ps1` with no shebang calls the script with no program, which cmd hands to
 * the file association, so it is refused. So is a shim that picks `pwsh` or
 * `powershell` when it runs. A shim that sets a variable of its own that cannot
 * be carried never gets here: the caller refuses it first, for the whole chain
 * (`chainVariablesAfter`).
 */
function powerShellLaunchOf(
  shim: ShimStartLines,
  fileExists: (candidatePath: string) => boolean,
  variables: ShimVariables,
): InterpreterLaunch {
  return interpreterLaunchOf(shim, POWERSHELL_NAMES, fileExists, variables, {});
}

/** What `interpreterLaunchOf` read: the program with its flags, or the refusal. */
type InterpreterLaunch =
  | { launch: Pick<BatchShimLaunch, 'program' | 'programArguments'> }
  | { refused: BatchShimPs1Refusal };

/**
 * The program a shim hands its script to, with the flags it gives it, or why
 * the shim's text does not name one such start. `programNames` are the
 * programs the caller can start in the shim's place: PowerShell for a `.ps1`
 * (`powerShellLaunchOf`), node for a script with no extension.
 *
 * Read from the shim's own invocation lines, never assumed: the program and
 * every word between it and the script are the shim's, so an execution policy
 * is passed only where the shim passes one. The program is the path the shim
 * names when that file is on disk, else the bare name it names, which is what
 * the generators' `IF EXIST` does. The path may be beside the shim or written
 * out in full (`pathInFull`), and the program may sit in a variable
 * (`programsNamedBy`). A `%NAME%` reads the chain's own `SET`s over the
 * `inherited` value, or the `inherited` value alone when one could not be carried.
 *
 * Refused for any shim this cannot repeat exactly: one that calls the script
 * with no program, one that hands it to a program not in `programNames`, one
 * whose lines name two different starts, a program path that is relative, names
 * no drive or holds a name that cannot be expanded, a flag that is not a `PLAIN_FLAG`,
 * anything of the shim's own after the script on a line that passes the
 * arguments on (an argument, a second command), and a script inside a longer
 * quoted string.
 *
 * Reads only the lines that name the script. What else the shim sets or runs is
 * the caller's to judge.
 */
function interpreterLaunchOf(
  shim: ShimStartLines,
  programNames: ReadonlySet<string>,
  fileExists: (candidatePath: string) => boolean,
  variables: ShimVariables | RefusedVariable,
  inherited: Record<string, string | undefined>,
): InterpreterLaunch {
  let programName: string | null = null;
  let flags: string[] | null = null;
  let programPath: string | null = null;
  let bareName: string | null = null;

  for (const line of shim.content.split(/\r?\n/)) {
    for (const match of shim.targetArgumentsIn(line)) {
      const matchIndex = match.index ?? 0;
      const afterTarget = line.slice(matchIndex + match[0].length).trim();
      // A line that names the script without passing the arguments on starts nothing.
      if (!afterTarget.includes('%*')) continue;
      const beforeTarget = line.slice(0, matchIndex);
      const insideQuotes = (beforeTarget.match(/"/g)?.length ?? 0) % 2 !== 0;
      if (afterTarget !== '%*') return { refused: 'after_script' };
      if (insideQuotes) return { refused: 'inside_quotes' };

      const [programWord, ...lineFlags] = lastCommandWords(beforeTarget);
      if (programWord === undefined) return { refused: 'no_program' };
      if (!lineFlags.every((flag) => PLAIN_FLAG.test(flag))) return { refused: 'unquotable_flag' };
      if (flags !== null && flags.join(' ') !== lineFlags.join(' ')) return { refused: 'two_starts' };
      flags = lineFlags;

      const programs = programsNamedBy(programWord.replace(/^@/, ''), shim, variables, inherited);
      if (programs.length === 0) return { refused: 'unset_variable' };
      for (const named of programs) {
        if (!programNames.has(named.name)) return { refused: 'other_program' };
        if (programName !== null && programName !== named.name) return { refused: 'two_starts' };
        programName = named.name;
        if (named.bareName !== null) {
          bareName = named.bareName;
          continue;
        }
        if (named.fullPath === null) return { refused: 'program_not_full_path' };
        if (programPath !== null && programPath !== named.fullPath) return { refused: 'two_starts' };
        programPath = named.fullPath;
      }
    }
  }

  if (flags === null) return { refused: 'no_start_line' };
  const program = programPath !== null && fileExists(programPath) ? programPath : bareName;
  if (program === null) return { refused: 'program_missing' };
  return { launch: flags.length > 0 ? { program, programArguments: flags } : { program } };
}

/**
 * What a `.cmd` shim runs, so a launch too long for one can start it directly,
 * or why that cannot be known.
 *
 * A shim's `%*` line has its own cmd line limit and fails past it with no error
 * at all: through an npm-style shim, 8000 characters ran and 8388 never did. The
 * rules are the shim's own: `node.exe` beside the shim if there is one, else
 * `node`, and a binary target runs as it is.
 *
 * A shim that sets `NODE_PATH` (pnpm's, whenever its install has node paths to
 * add) gives up only for a Node script, which may resolve modules through it. A
 * native `.exe` target (Claude Code's npm bin is `bin/claude.exe`) never reads
 * it, and pnpm calls such a target directly, so it starts as an npm shim's does.
 *
 * A `.ps1` target starts the PowerShell the shim hands it to, with the flags
 * the shim gives it (`powerShellLaunchOf`). Sentry DESKTOP-3Y, on 0.60.0, was a
 * `claude.cmd` that runs a `.ps1`: every launch past cmd's typed budget was
 * refused, on each restart. A `NODE_PATH` set ahead of it gives up as for a
 * Node script, since the `.ps1` may start node.
 *
 * A target with no extension starts node only when the shim's own line hands
 * it to node, with the flags the shim gives it (`interpreterLaunchOf`), and
 * never for its name: npm, pnpm and Yarn take the program from the script's
 * first line. Sentry DESKTOP-3Y recurred on 0.75.0 as Kilo's `bin/kilo`, a node
 * script. `NODE_PATH` gives up as for a `.js`.
 *
 * A variable a shim of the chain sets for what it starts is carried into the
 * launch's `environment` (`chainVariablesAfter`), which the spawn puts on the
 * PTY. Sentry DESKTOP-3Y recurred on 0.66.0 as a Claude `.cmd` that sets one
 * before its `.ps1`, when any such variable gave up. One that cannot be carried
 * still gives up for a `.ps1` target, with its shape. Any other target starts
 * without the chain's variables then. A script with no extension follows the
 * `.js` rule there: npm's shim for a first line that sets a variable reads as
 * one that cannot be carried, and its `endLocal` drops that variable before
 * node starts anyway.
 *
 * A target that is itself a `.cmd` or `.bat` shim is read in turn, up to
 * `MAX_SHIM_HOPS` shims, and the launch is what the last one starts. A batch
 * target has no shebang, so npm's and pnpm's shims both call it directly with
 * nothing in front of it. The innermost shim is the one that runs node, so its
 * folder is where `node.exe` is looked for. `NODE_PATH` set by any shim of the
 * chain reaches the script, since each shim inherits the one before it.
 *
 * A shim with no target rooted at its own folder whose program line quotes its
 * target in full or under a variable (scoop's, a hand-written wrapper) is read by
 * `wrapperOutcome`, at any hop of the chain.
 */
function batchShimLaunchOutcome(
  shimPath: string,
  dependencies: NpmShimTargetDependencies = {},
): BatchShimOutcome {
  return shimChainOutcome(shimPath, dependencies, { hop: 1, nodePathSet: false, variables: NO_CHAIN_VARIABLES });
}

/** Where `shimChainOutcome` is in its walk down a chain of shims. */
interface ShimChainStep {
  /** This shim's place in the chain, the outermost being 1. */
  hop: number;
  /** A shim of the chain set `NODE_PATH`. */
  nodePathSet: boolean;
  /** What the shims before this one set for what they start, or the first that could not be carried. */
  variables: ChainVariables;
}

/** One step of `batchShimLaunchOutcome`'s walk down a chain of shims. */
function shimChainOutcome(shimPath: string, dependencies: NpmShimTargetDependencies, chain: ShimChainStep): BatchShimOutcome {
  const fileExists = dependencies.fileExists ?? fs.existsSync;
  const readFile = dependencies.readFile ?? readShimFromDisk;
  let content: string;
  try {
    content = readFile(shimPath);
  } catch {
    // report-ok: an unreadable shim is the answer, named by the outcome.
    return { gaveUp: 'unreadable' };
  }
  const setsNodePath = chain.nodePathSet || content.toUpperCase().includes('NODE_PATH');
  const environment = dependencies.environment ?? process.env;
  try {
    const relativeTarget = parseNpmShimTarget(content);
    const target = relativeTarget === null ? null : underShimFolder(shimPath, relativeTarget);
    if (relativeTarget === null || target === null) {
      // The shape of the shim that gave up, an inner one of a chain included.
      const programLine = programLineOf(content);
      if (programLine.wrapper === undefined) {
        const launcher = programLine.shape === 'no_program_line' ? launcherDetailOf(content) : {};
        return { gaveUp: 'unparsed', shape: programLine.shape, ...launcher };
      }
      return wrapperOutcome(
        { path: shimPath, content },
        programLine.wrapper,
        { ...chain, nodePathSet: setsNodePath },
        { readFile, fileExists, environment },
      );
    }
    const variables = chainVariablesAfter({ path: shimPath, content }, chain.variables, GENERATOR_VARIABLES, environment);
    const carried = launchVariablesOf(variables);
    if (!fileExists(target)) return { gaveUp: 'target_missing' };
    if (/\.exe$/i.test(target)) return { launch: { program: target, script: null, ...carried } };
    if (isWindowsBatchShim(target)) {
      if (chain.hop >= MAX_SHIM_HOPS) return { gaveUp: 'target_batch' };
      return shimChainOutcome(target, dependencies, { hop: chain.hop + 1, nodePathSet: setsNodePath, variables });
    }
    const targetArgumentsIn = (line: string): RegExpMatchArray[] =>
      Array.from(line.matchAll(ROOTED_BATCH_ARGUMENT)).filter((match) => match[1] === relativeTarget);
    const startLines: ShimStartLines = { path: shimPath, content, targetArgumentsIn };
    if (/\.ps1$/i.test(target)) {
      if ('refused' in variables) return { gaveUp: 'target_ps1', ps1: 'own_variable', ...variableDetailOf(variables) };
      const powerShell = powerShellLaunchOf(startLines, fileExists, variables);
      if ('refused' in powerShell) return { gaveUp: 'target_ps1', ps1: powerShell.refused };
      return setsNodePath ? { gaveUp: 'node_path' } : { launch: { ...powerShell.launch, script: target, ...carried } };
    }
    if (path.extname(target) === '') {
      // Its name says nothing of what runs it, so only the shim's own line can.
      const node = interpreterLaunchOf(startLines, NODE_NAMES, fileExists, variables, environment);
      if ('refused' in node) return { gaveUp: 'target_extensionless' };
      return setsNodePath ? { gaveUp: 'node_path' } : { launch: { ...node.launch, script: target, ...carried } };
    }
    if (!/\.[cm]?js$/i.test(target)) return { gaveUp: 'target_other' };
    if (setsNodePath) return { gaveUp: 'node_path' };
    const siblingNode = path.join(path.dirname(shimPath), 'node.exe');
    return { launch: { program: fileExists(siblingNode) ? siblingNode : 'node', script: target, ...carried } };
  } catch {
    // report-ok: an injected `fileExists` that throws reads as a target not found.
    return { gaveUp: 'target_missing' };
  }
}

/**
 * The environment a spawn's `.cmd` head is read against: main's with the
 * adapter's variables on top, as the PTY gets it. A `%NAME%` in a shim's own
 * `SET` is read against it (`chainVariablesAfter`), so an account or renderer
 * variable the shim refers to expands as it would through the shim. The launch,
 * its refusal and its launch report all read the shim through this one, so they
 * cannot disagree on what a shim sets.
 */
export function batchShimEnvironmentOf(adapterEnv: Readonly<Record<string, string>> | null | undefined): Record<string, string> {
  return childProcessEnv(adapterEnv ?? undefined);
}

/**
 * What a `.cmd` shim runs, or null when this cannot be sure it would start what
 * the shim starts (`batchShimLaunchOutcome` says why).
 */
export function directLaunchOfBatchShim(
  shimPath: string,
  dependencies: NpmShimTargetDependencies = {},
): BatchShimLaunch | null {
  const outcome = batchShimLaunchOutcome(shimPath, dependencies);
  return 'launch' in outcome ? outcome.launch : null;
}

/** Why `directLaunchOfBatchShim` gave up on a shim, or null when it did not: `batchShimGiveUpDetailOf`'s word alone. */
export function batchShimGiveUpOf(shimPath: string, dependencies: NpmShimTargetDependencies = {}): BatchShimGiveUp | null {
  return batchShimGiveUpDetailOf(shimPath, dependencies)?.gaveUp ?? null;
}

/**
 * Why `directLaunchOfBatchShim` gave up on a shim, with the shape of one that
 * did not parse, the refusal of a `.ps1` target, and for an `absolute_path` or
 * `env_var_path` wrapper its shape, whether its target is on disk and what kind
 * of file it is (`BatchShimGiveUpDetail`), or null when it did not.
 */
export function batchShimGiveUpDetailOf(
  shimPath: string,
  dependencies: NpmShimTargetDependencies = {},
): BatchShimGiveUpDetail | null {
  const outcome = batchShimLaunchOutcome(shimPath, dependencies);
  return 'gaveUp' in outcome ? outcome : null;
}

/**
 * The programs a `.cmd` or `.ps1` shim's chain names, on disk or not, outermost first: each
 * target rooted at a shim's folder or quoted by a wrapper, in full or under a
 * variable (expanded, as cmd prints it), then the program the last one runs
 * through (`node`, `pwsh`). A launch report compares cmd's "is not recognized"
 * term with them, since cmd names the shim's own program there and never the
 * shim (Sentry DESKTOP-76 and 3Q on 0.72.0). Empty for a shim that cannot be
 * read, or whose target holds a `%` that cannot be expanded.
 */
export function batchShimProgramsOf(shimPath: string, dependencies: NpmShimTargetDependencies = {}): string[] {
  const readFromDisk = dependencies.readFile ?? readShimFromDisk;
  // The chain is walked twice, here and for the program it runs through, and read once.
  const contents = new Map<string, string>();
  const readFile = (candidatePath: string): string => {
    const content = contents.get(candidatePath) ?? readFromDisk(candidatePath);
    contents.set(candidatePath, content);
    return content;
  };
  const environment = dependencies.environment ?? process.env;
  const programs: string[] = [];
  let variables: ChainVariables = NO_CHAIN_VARIABLES;
  let current = shimPath;
  for (let hop = 1; hop <= MAX_SHIM_HOPS; hop += 1) {
    let content: string;
    try {
      content = readFile(current);
    } catch {
      // report-ok: a target that is gone is the case this exists for, and it names no further program.
      break;
    }
    const relativeTarget = parseNpmShimTarget(content);
    const shim = { path: current, content };
    const generatorVariables = relativeTarget === null ? WRAPPER_GENERATOR_VARIABLES : GENERATOR_VARIABLES;
    const shimVariables: ShimVariables | RefusedVariable = chainVariablesAfter(shim, variables, generatorVariables, environment);
    variables = shimVariables;
    let target: string | null;
    if (relativeTarget === null) {
      const writtenTarget = programLineOf(content).wrapper?.writtenTarget;
      target = writtenTarget === undefined ? null : expandedWrapperPath(writtenTarget, current, shimVariables);
    } else {
      target = underShimFolder(current, relativeTarget);
    }
    if (target === null || target.includes('%') || programs.includes(target)) break;
    programs.push(target);
    if (!isWindowsBatchShim(target)) break;
    current = target;
  }
  const program = directLaunchOfBatchShim(shimPath, { ...dependencies, readFile })?.program;
  return program === undefined || programs.includes(program) ? programs : [...programs, program];
}

function readShimFromDisk(candidatePath: string): string {
  const { size } = fs.statSync(candidatePath);
  if (size > MAX_SHIM_FILE_BYTES) {
    throw new Error(`${candidatePath} is ${size} bytes, too large to be an npm shim`);
  }
  return fs.readFileSync(candidatePath, 'utf8');
}

function lastPathSegment(candidatePath: string): string {
  const segments = candidatePath.split(/[\\/]/);
  return segments[segments.length - 1];
}
