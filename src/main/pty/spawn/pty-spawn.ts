import fs from 'node:fs';
import os from 'node:os';
import { isUncPath, isCmdShell, isFishShell, isNushellShell, isPowerShellShell } from '../../shared/paths';
import { escapeForPowerShellSingleQuoted, escapePercentForCmd } from '../../../shared/utils/shell-quote';
import { trackEvent, sanitizeErrorMessage } from '../../analytics/analytics';
import { reportHandledError } from '../../analytics/error-reporting';
import { redactPaths } from '../../../shared/error-reporting/sentry-breadcrumbs';
import { parseWslShellSpec } from '../process-tag/task-process-tag';
import { FISH_START_ARGS } from './fish-start-args';
import { childProcessEnv } from '../../shared/child-env';
import { KANGENTIC_MCP_TOKEN_ENV, KANGENTIC_MCP_URL_ENV } from '../../agent/shared/mcp-relay-env';
import { PTY_OUTPUT_NOT_CONNECTED_CODE } from '../host/root-pid-gate';
import { claimLaunchReport, hostRequestWaitTags, ptyHostRequestTags, sendAtOutcome, settledPtyHostTimeoutTags, shellLabelOf, type LaunchTags } from '../agent-launch-report';
import { hostRequestCauseOf } from '../host/pty-host-request-errors';
import { HOST_NO_ANSWER_CODE, HOST_REPLY_LOST_CODE, isHostNoAnswerError, isHostReplyLostError } from '../../remote/link/host-request-unanswered-error';
import { SPAWN_REFUSED_LIVE_CODE, SPAWN_REFUSED_RETIRING_CODE } from '../../remote/protocol/messages';
import { liveRefusalOf } from '../../remote/live-spawn-refusal';
import { ranForBucket } from '../../analytics/handled-report';

/** Shell executable + args, split from a user-facing shell spec. */
export interface ShellInvocation {
  exe: string;
  args: string[];
}

/**
 * Resolve a shell spec (e.g. "wsl -d Ubuntu", "powershell", "/bin/bash")
 * into the executable path plus the argv prefix we want to use.
 *
 * WSL specs are `wsl -d <distro>` style - we split into exe + args so
 * node-pty sees them correctly. `parseWslShellSpec` decides what is WSL, the
 * same detector the tag, the absence sweep, the end settle and the reap use,
 * so a bare `wsl` spawns `wsl.exe` with no args (the default distro).
 * cmd takes no args and PowerShell takes `-NoLogo`. Fish and Nushell skip
 * `--login` because they handle init differently. Fish is started with its
 * terminal query off, or it runs nothing for 10 s when no terminal on screen
 * answers (`FISH_START_ARGS`). A WSL distro whose login shell is fish needs no
 * flag, because ConPTY answers the query itself. Everything else (bash, zsh)
 * gets `--login` so user rc files load.
 */
export function resolveShellArgs(shell: string): ShellInvocation {
  const shellName = shell.toLowerCase();
  if (parseWslShellSpec(shell) !== null) {
    const parts = shell.trim().split(/\s+/);
    // node-pty's ConPTY resolver needs the extension: a bare `wsl` fails its
    // executable search ("File not found", session exits -1 with no output)
    // while `wsl.exe` resolves. Every other picker entry stores a full path;
    // the WSL spec is the only bare name that reaches pty.spawn. The picker
    // emits `wsl -d <distro>`, but a hand-edited config may already carry
    // the `.exe` suffix, so accept both and append only when missing.
    const executable = parts[0].toLowerCase().endsWith('.exe') ? parts[0] : `${parts[0]}.exe`;
    return { exe: executable, args: parts.slice(1) };
  }
  // By program name, and ahead of the substring gates below:
  // `includes('nu')` also matched a bash under /opt/menu/, which then started
  // without --login and skipped its rc files.
  if (isFishShell(shellName)) return { exe: shell, args: [...FISH_START_ARGS] };
  if (isNushellShell(shellName)) return { exe: shell, args: [] };
  if (shellName.includes('cmd')) return { exe: shell, args: [] };
  if (isPowerShellShell(shellName)) {
    return { exe: shell, args: ['-NoLogo'] };
  }
  return { exe: shell, args: ['--login'] };
}

/**
 * Build the environment block for `pty.spawn`.
 *
 * Strips the parent Claude Code session's detection/identity markers. When
 * Kangentic is launched from inside a Claude Code session (the team dogfoods
 * this way, and `/preview` is often started from an agent), Claude Code exports
 * these into the environment and they would otherwise leak into every spawned
 * agent PTY:
 *   - `CLAUDECODE`               - "you are inside Claude Code" (made the child refuse to start)
 *   - `CLAUDE_CODE_ENTRYPOINT`   - the parent's entry point (e.g. `cli`)
 *   - `CLAUDE_CODE_CHILD_SESSION`- "you are a nested session" (Claude Code v2.1.172+)
 *   - `CLAUDE_CODE_SESSION_ID`   - the PARENT's session UUID
 *   - `CLAUDE_CODE_EXECPATH`     - the parent's claude binary
 *
 * A child that inherits the parent's session identity does not persist its own
 * transcript under the `--session-id <uuid>` Kangentic assigns it, so a later
 * `claude --resume <uuid>` reports "No conversation found" and the conversation
 * is lost on a Done -> back round-trip. (Clearing `CLAUDECODE` alone, the prior
 * behavior, only stopped the child from refusing to start.) A Kangentic-spawned
 * agent must always be a clean top-level session, so drop every `CLAUDE_CODE_*`
 * marker except the keeplisted tuning flag below. This is the documented
 * practice for tools that spawn the Claude CLI as a subprocess; it is harmless
 * for non-Claude agents, which ignore these vars, and it deliberately leaves
 * `ANTHROPIC_*` keys (BYOK / API auth) untouched.
 *
 * Also strips `NO_COLOR`, but ONLY when the merged environment carries
 * `CLAUDECODE`, the same parentage marker stripped above. Claude Code exports
 * `NO_COLOR=1` into its tool shells alongside `CLAUDECODE`, so a dev/preview
 * Kangentic launched from inside a Claude Code session would otherwise
 * force-dim every color-capable CLI in every agent PTY (agy honors NO_COLOR
 * and drops to monochrome). A `NO_COLOR` present WITHOUT `CLAUDECODE` is a
 * deliberate user preference and passes through untouched, and an explicit
 * `inputEnv.NO_COLOR` (a caller opting one spawn out of color) always
 * survives. The strip must live here rather than in an adapter buildEnv:
 * adapter env merges over `process.env` and can only add or overwrite, never
 * delete, and overriding with an empty string is unreliable (no-color.org
 * says empty means off, but many implementations check mere presence).
 *
 * Also defaults `TERM=xterm-256color` when the merged environment has no TERM
 * (empty counts as absent: capability detectors treat `TERM=""` as unset).
 * node-pty turns the `name` spawn option into the child's TERM only on POSIX
 * (unixTerminal.js assigns `env.TERM = name`; the Windows agent computes the
 * name and never touches the env), so a child of a PowerShell-launched
 * Kangentic sees no TERM at all and capability-detecting TUIs (agy) render
 * monochrome. The default makes the child env match what POSIX children
 * already get; an explicit TERM in the environment always wins. A TERM-set
 * child env can reopen Claude Code's DECSTBM capability gate, which was
 * measured shut while TERM was unset - see `scrollRegionSuffix()` in
 * `src/main/pty/buffer/headless-frame.ts` for the guard and the measurement.
 *
 * Two host-advertising keys are deliberately NOT defaulted, unlike VS Code's
 * integrated terminal (which exports `COLORTERM=truecolor` and
 * `TERM_PROGRAM=vscode` unconditionally):
 * - `COLORTERM`: Claude Code already selects truecolor from
 *   `TERM=xterm-256color` alone. Measured 2026-08-28 (claude 2.1.250,
 *   `claude --debug` under an env mirroring this function, COLORTERM absent):
 *   222 truecolor `38;2` / `48;2` SGR sequences, zero indexed `38;5`. A
 *   default would change nothing; re-measure only if a CLI upgrade visibly
 *   drops to indexed color.
 * - `TERM_PROGRAM`: host identity, so a fake host name would misreport, and
 *   the same debug log enumerates it among the inputs of the DECSTBM
 *   capability gate (`TERM_PROGRAM=unset` in the gate line quoted in
 *   headless-frame.ts). Setting it risks reopening that gate, not just
 *   cosmetics.
 */

/**
 * The two `CLAUDE_CODE_*` keys that survive the strip (the keeplist is
 * KEEPLISTED_CLAUDE_CODE_KEYS below). Unlike the identity markers above, these
 * are renderer tuning flags: neither can re-parent a child session, and
 * non-Claude agents ignore them, the same argument the strip itself relies on.
 * Kangentic sets neither. They are keeplisted so a value the user exported
 * reaches their agents.
 *
 * Until 2026-12-01 full repaint was defaulted on win32, and the scroll speed
 * was left at the CLI's 1 on purpose, both because Claude Code's fullscreen
 * renderer dropped or blanked rows on fast or deep wheel scrolling
 * (anthropics/claude-code#83714). A re-verify on Claude Code 2.1.334 found
 * no bad rows with full repaint off or at scroll speed 3
 * (scripts/probe-claude-wheel-omission/), so the default went. The scroll
 * speed stays the CLI's own by the owner's choice.
 */
export const FULL_REPAINT_ENV_KEY = 'CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT';

/** The second keeplisted renderer tuning flag. See FULL_REPAINT_ENV_KEY. */
export const SCROLL_SPEED_ENV_KEY = 'CLAUDE_CODE_SCROLL_SPEED';

const KEEPLISTED_CLAUDE_CODE_KEYS: ReadonlySet<string> = new Set([
  FULL_REPAINT_ENV_KEY,
  SCROLL_SPEED_ENV_KEY,
]);

/**
 * `CLAUDE_CODE_*` keys an adapter may set for its own spawn through
 * `buildEnv`: Claude's renderer variables, `CLAUDE_CODE_NO_FLICKER` (which
 * turns the fullscreen renderer on without arming its boot health check) and
 * `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` (a user's own opt-out, passed on),
 * and `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`, which keeps a resume on another
 * account from stopping at a prompt. See `rendererEnvironment` and
 * `accountDialogEnvironment` in the Claude command builder. Kept only when the
 * caller passed one for this spawn, the same split `NO_COLOR` gets. Inherited
 * from main's environment it is stripped like any other marker: every
 * Kangentic Claude session carries `CLAUDE_CODE_NO_FLICKER=1`, so a Kangentic
 * started from one's tool shell would otherwise hand it to every spawn, a
 * classic-renderer user's included. A WSL shell's spawn also lists the ones it
 * sets in `WSLENV` (`performSpawn`), or they never reach the distro.
 */
export const SPAWN_SETTABLE_CLAUDE_CODE_KEYS: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_NO_FLICKER',
  'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN',
  'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG',
]);

/**
 * Which MCP server a session's relay speaks to. A Kangentic started from an
 * agent's terminal has that session's in its own environment. Passed on, every
 * session and shell here would reach that Kangentic's server as that session,
 * one with the MCP server turned off included. So a spawn carries only its own.
 */
const MCP_RELAY_KEYS: ReadonlySet<string> = new Set([KANGENTIC_MCP_URL_ENV, KANGENTIC_MCP_TOKEN_ENV]);

/**
 * A local PTY's environment: main's with `inputEnv` on top, without Crashpad's
 * pipe name, a `CLAUDE_CODE_*` or `CLAUDECODE` marker inherited from main, an
 * inherited `NO_COLOR` under a parent Claude, or another session's MCP server.
 *
 * @param shimSetKeys The variables a `.cmd` shim's chain sets for what it
 * starts, carried here because the launch starts that target directly
 * (`TypedLaunch.environment`). They are the user's own settings, not a leak from
 * main's environment, so neither strip touches them. A wrapper's
 * `CLAUDE_CODE_USE_BEDROCK=1` reaches the agent as it would through the shim.
 */
export function buildSpawnEnv(
  inputEnv: Record<string, string> | undefined,
  shimSetKeys: ReadonlySet<string> = new Set(),
): Record<string, string> {
  // Without Crashpad's pipe name, which a program the terminal starts would
  // otherwise use to write its crash into our database (child-env.ts).
  const merged = childProcessEnv(inputEnv);
  // Read the parentage signal before the loop strips CLAUDECODE itself. An
  // explicit caller-supplied NO_COLOR survives: the heuristic targets only
  // the inherited leak, never a deliberate per-spawn choice.
  const stripNoColor = merged.CLAUDECODE !== undefined && inputEnv?.NO_COLOR === undefined && !shimSetKeys.has('NO_COLOR');
  const setForThisSpawn = (key: string): boolean =>
    (SPAWN_SETTABLE_CLAUDE_CODE_KEYS.has(key) && inputEnv?.[key] !== undefined) || shimSetKeys.has(key);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    if (key === 'CLAUDECODE' || (key.startsWith('CLAUDE_CODE_') && !KEEPLISTED_CLAUDE_CODE_KEYS.has(key) && !setForThisSpawn(key))) continue;
    if (key === 'NO_COLOR' && stripNoColor) continue;
    if (MCP_RELAY_KEYS.has(key) && inputEnv?.[key] === undefined) continue;
    result[key] = value;
  }
  if (result.TERM === undefined || result.TERM === '') {
    result.TERM = 'xterm-256color';
  }
  return result;
}

/**
 * Resolution of the spawn working directory.
 *
 * - `effectiveCwd` is what should be passed to node-pty.
 * - `cwdFixupCommand`, when non-null, is a shell command the caller must
 *   write into the PTY before the user command so the session lands in the
 *   real project directory. Two mutually-exclusive Windows quirks produce it:
 *     1. cmd.exe + UNC cwd: cmd cannot use a UNC path as its cwd, so
 *        `effectiveCwd` is REPLACED with home and the fixup is
 *        `pushd "<unc>"` (maps the UNC path to a temporary drive letter).
 *     2. PowerShell + bracketed cwd: `effectiveCwd` is LEFT UNCHANGED (the
 *        Win32 process cwd is valid) and the fixup is
 *        `Set-Location -LiteralPath '<cwd>'` to correct PowerShell's
 *        provider location. See `resolveSpawnCwd` for the quirk details.
 */
export interface SpawnCwdResolution {
  effectiveCwd: string;
  cwdFixupCommand: string | null;
}

// Defined in their own module, so the launch report reads a refusal's reason
// with no cycle. Re-exported for the importers that predate the move. New code
// imports from `agent-start-refused.ts`.
export {
  AgentStartRefusedError,
  AgentCwdMissingError,
  AgentCommandTooLongError,
  AgentBatchShimUnresolvedError,
  assertAgentCwdExists,
  startBlockedReasonForCwd,
} from './agent-start-refused';

/**
 * Validate the requested cwd and handle Windows-specific quirks:
 *
 *  - Fall back to the user's home directory if the requested cwd does
 *    not exist. For a plain shell, a live session in `~` is strictly better
 *    than a dead session with exit code -1. An agent session never gets here
 *    with a missing cwd (`AgentCwdMissingError`). Emits a diagnostic analytics
 *    event.
 *  - cmd.exe cannot use a UNC path as its cwd (it prints
 *    "UNC paths are not supported" and defaults to C:\Windows). When
 *    we detect this, REPLACE the cwd with home and return a `pushd "<unc>"`
 *    fixup that the caller must write before the user command.
 *    PowerShell and Git Bash handle UNC cwds natively, so no fixup.
 *  - Windows PowerShell 5.1 (`powershell.exe`, the default Windows shell)
 *    treats `[` / `]` in its startup path as wildcard characters: launched
 *    with a valid Win32 cwd like `D:\[foo]\bar` its path provider fails to
 *    resolve the location and silently falls back to `$PSHOME`
 *    (`C:\Windows\System32\WindowsPowerShell\v1.0`), so the agent CLI it
 *    spawns runs against the wrong workspace. node-pty's `cwd` is still a
 *    valid Win32 directory, so we LEAVE `effectiveCwd` unchanged and return
 *    a `Set-Location -LiteralPath '<cwd>'` fixup that corrects the provider
 *    location. Applied to the whole PowerShell family (powershell + pwsh):
 *    the fixup is harmless in pwsh 7, and full shell paths make edition
 *    detection by name unreliable.
 */
export function resolveSpawnCwd(input: {
  requestedCwd: string;
  shellName: string;
  platform: NodeJS.Platform;
}): SpawnCwdResolution {
  let effectiveCwd = input.requestedCwd;
  if (!fs.existsSync(input.requestedCwd)) {
    effectiveCwd = os.homedir();
    trackEvent('app_error', {
      source: 'pty_spawn_cwd_missing',
      message: 'CWD does not exist, falling back to home directory',
      platform: input.platform,
    });
  }

  let cwdFixupCommand: string | null = null;
  if (input.platform === 'win32') {
    if (isUncPath(effectiveCwd) && isCmdShell(input.shellName)) {
      // cmd expands a %NAME% in the path before pushd sees it, and the raw form
      // failed with "The system cannot find the path specified" (measured).
      cwdFixupCommand = `pushd "${escapePercentForCmd(effectiveCwd)}"`;
      effectiveCwd = os.homedir();
    } else if (isPowerShellShell(input.shellName) && /[[\]]/.test(effectiveCwd)) {
      const escapedCwd = escapeForPowerShellSingleQuoted(effectiveCwd);
      cwdFixupCommand = `Set-Location -LiteralPath '${escapedCwd}'`;
    }
  }

  return { effectiveCwd, cwdFixupCommand };
}

/**
 * The spawn failures with a known shape: node-pty's spawn-helper missing its
 * execute bit (`posix_spawnp`), a ConPTY whose output never connected, so its
 * process never started (`root-pid-gate.ts`), and two refusals by an SSH host.
 * `remote-refused-live`: the host refused the start because the task's earlier
 * PTY is alive there (DESKTOP-6M). `remote-refused-retiring`: the host refused it
 * because its program is exiting for the app's own version.
 */
export type SpawnFailureKind = 'posix-spawnp' | 'output-not-connected' | 'remote-refused-live' | 'remote-refused-retiring' | 'other';

/**
 * Diagnostic payload for a PTY spawn failure. Callers print the scrollback
 * suffix in the terminal panel instead of a blank screen, and fire the
 * analytics event via `recordSpawnFailure`.
 */
export interface SpawnFailureDiagnostic {
  kind: SpawnFailureKind;
  /** Human-readable error message from the thrown error. */
  errorMessage: string;
  /** The raw error as ANSI-formatted text to append to scrollback. No diagnosis, no advice. */
  scrollbackSuffix: string;
  /** Best-effort errno/code for analytics. */
  errno: string;
  /**
   * Whether the originally-requested cwd exists (not the resolved effective cwd). Null for a spawn on an SSH
   * host: the folder is there, and this computer's empty stand-in says nothing about it (DESKTOP-5T).
   */
  cwdExists: boolean | null;
  /** Whether the shell executable path exists on disk. Null for a host spawn, whose file is a placeholder. */
  shellExists: boolean | null;
}

/**
 * The call a spawn on an SSH host failed in: the session's registration with the host (its hook and
 * status folders, made there) or the host's PTY spawn itself.
 */
export type RemoteSpawnStep = 'register' | 'spawn';

/** How a fact the report could not check reads in a tag. */
function existsTag(exists: boolean | null): string {
  return exists === null ? 'unknown' : String(exists);
}

/**
 * Inspect a thrown error from `pty.spawn` and build a diagnostic
 * payload. Handles the common `posix_spawnp` failure caused by
 * node-pty's spawn-helper binary missing the executable bit, and a ConPTY
 * whose output never connected on a machine too busy to answer node-pty in
 * time (the pty host spawns that one once more first, when main's budget
 * leaves room).
 *
 * Pure (no logging or side effects) so callers can test and also so
 * they can sequence the logging themselves (session-manager wants to
 * include the session ID in its log line).
 *
 * What the terminal shows is the error as it was thrown, for every kind. We
 * cannot know the cause from here, and a guess reads as a diagnosis. The
 * person reporting it copies this line, so it stays the real one.
 */
export function diagnoseSpawnFailure(params: {
  err: unknown;
  shellExe: string;
  effectiveCwd: string;
  originalCwd: string;
  /**
   * The spawn ran on an SSH host. Its shell is the host-login placeholder and its cwd here is the empty
   * stand-in, so this computer's disk is not asked about either (only the host proves a path absent).
   */
  remote?: boolean;
}): SpawnFailureDiagnostic {
  const errorMessage = params.err instanceof Error ? params.err.message : String(params.err);
  const errnoCode = (params.err as NodeJS.ErrnoException).code || '';
  const errnoNumber = (params.err as NodeJS.ErrnoException).errno ?? '';
  const errno = errnoCode || String(errnoNumber);

  const cwdExists = params.remote === true ? null : fs.existsSync(params.originalCwd);
  const shellExists = params.remote === true ? null : fs.existsSync(params.shellExe);
  let kind: SpawnFailureKind = 'other';
  if (errnoCode === PTY_OUTPUT_NOT_CONNECTED_CODE) kind = 'output-not-connected';
  else if (errnoCode === SPAWN_REFUSED_LIVE_CODE) kind = 'remote-refused-live';
  else if (errnoCode === SPAWN_REFUSED_RETIRING_CODE) kind = 'remote-refused-retiring';
  else if (errorMessage.includes('posix_spawnp')) kind = 'posix-spawnp';

  const scrollbackSuffix = `\r\n\x1b[1;31mError: ${errorMessage.replace(/\r?\n/g, '\r\n')}\x1b[0m\r\n`;

  return { kind, errorMessage, scrollbackSuffix, errno, cwdExists, shellExists };
}

/** The `pty_spawn` count's message for a spawn an SSH host's link refused. */
export const REMOTE_LINK_REFUSAL_MESSAGE = 'A remote host link refused the spawn';

/**
 * The fixed message of a spawn an SSH host refused. The host's own sentence names the task's id and a pid on
 * the host, so neither the count nor the report carries it (DESKTOP-6M). The terminal still shows it.
 */
const HOST_REFUSAL_MESSAGES: Partial<Record<SpawnFailureKind, { message: string; errorName: string }>> = {
  'remote-refused-live': { message: 'The host refused the start: the task already has a terminal alive there', errorName: 'RemoteSpawnRefusedLiveError' },
  'remote-refused-retiring': { message: 'The host refused the start: its program is exiting for the app\'s own version', errorName: 'RemoteSpawnRefusedRetiringError' },
};

/**
 * The fixed message and name of a host step whose request got no answer on a link that was up
 * (`HOST_NO_ANSWER`). Its own name, because `HostRequestUnansweredError` is an expected class and
 * would be skipped.
 */
const REMOTE_HOST_NO_ANSWER = { message: 'A host request got no answer within its wait', errorName: 'RemoteHostNoAnswerError' };

/** The same for a host step whose answer a drop of the link lost (`HOST_REPLY_LOST`). */
const REMOTE_HOST_REPLY_LOST = { message: 'A host request lost its answer to a drop of the link', errorName: 'RemoteHostReplyLostError' };

/**
 * Emit the spawn-failure analytics event. Split from diagnose so tests
 * of diagnose don't need to mock analytics.
 */
export function recordSpawnFailure(params: {
  diagnostic: SpawnFailureDiagnostic;
  shellExe: string;
  /** The launch's fixed values (`preflightTagsOf`): the agent, its version, the start path. */
  launchTags: LaunchTags;
  /** The link refused a remote spawn (`isRemoteLinkRefusal`): counted, never filed, and it spends no key. */
  remoteLinkRefusal?: boolean;
  /** Set for a spawn on an SSH host: the call that failed there. */
  remoteStep?: RemoteSpawnStep;
  /**
   * The thrown error, read for a pty host request that got no answer (`hostRequestCauseOf`), and at
   * a host step for a host request that got none on a link that was up (`isHostNoAnswerError`).
   */
  error?: unknown;
}): void {
  // A host spawn's file is the host-login placeholder, which the shell list would read as `other`.
  const shell = params.remoteStep ? 'host_login' : shellLabelOf(params.shellExe);
  const hostRefusal = HOST_REFUSAL_MESSAGES[params.diagnostic.kind];
  trackEvent('app_error', {
    source: 'pty_spawn',
    // A link refusal's text names the host and can carry ssh's own words (a user, an address), which
    // the path scrub does not touch, so it is sent as a fixed sentence. So is a host's refusal.
    message: params.remoteLinkRefusal === true
      ? REMOTE_LINK_REFUSAL_MESSAGE
      : hostRefusal?.message ?? sanitizeErrorMessage(params.diagnostic.errorMessage),
    // The label, never the setting: a configured shell's path names a home folder.
    shell,
    cwdExists: existsTag(params.diagnostic.cwdExists),
    shellExists: existsTag(params.diagnostic.shellExists),
    errno: params.diagnostic.errno,
    platform: process.platform,
    arch: process.arch,
  });
  if (params.remoteLinkRefusal === true) return;
  // Handled failure: forward to Sentry with the diagnostic as tags, so spawn
  // failures can be searched by errno and shell. The message is the sanitized
  // form (paths already stripped upstream of Sentry's own normalization, since
  // this string is hand-assembled, not a stack).
  //
  // Sentry groups these reports by the error's type and each in-app frame's
  // line of code, never by the message (DESKTOP-23's grouping info). So a
  // ConPTY whose output never connected is reported from its own line, under
  // its own type, to open its own issue rather than share one with a real
  // CreateProcessW failure.
  // A pty host that did not answer the spawn, or exited first, is not a spawn
  // node-pty refused, so it gets its own cause (Sentry DESKTOP-69 read `other`).
  const hostCause = hostRequestCauseOf(params.error);
  // A host step (the relay's registration, the spawn) whose request waited out its wait on a link
  // that was up. It gets its own cause and the wait's facts, as at `preflight` (Sentry DESKTOP-78
  // read `other` with neither). So does one whose answer a drop lost. A link that was down or stopped never
  // reaches here: it is a refusal. A pty host timeout or exit keeps its own cause and its report at the outcome.
  const atHostStep = hostCause === null && params.remoteStep !== undefined;
  const hostNoAnswer = atHostStep && isHostNoAnswerError(params.error);
  const hostReplyLost = atHostStep && isHostReplyLostError(params.error);
  // What became of a refusal beside a live PTY: whether a wait or a hangup cleared it, and for how long it was
  // settled. Only a refusal that still stood reaches here.
  const liveRefusal = params.diagnostic.kind === 'remote-refused-live' ? liveRefusalOf(params.error) : null;
  const tags = claimLaunchReport({
    stage: 'pty_spawn',
    cause: hostCause ?? (hostNoAnswer ? 'host_no_answer' : hostReplyLost ? 'host_reply_lost' : params.diagnostic.kind),
    tags: {
      ...params.launchTags,
      shell,
      errno: params.diagnostic.errno || 'none',
      shellExists: existsTag(params.diagnostic.shellExists),
      cwdExists: existsTag(params.diagnostic.cwdExists),
      ...(params.remoteStep ? { remote_step: params.remoteStep } : {}),
      ...ptyHostRequestTags(params.error),
      // The code, even when a wrapper carries it as its `cause` and the diagnostic read none.
      ...(hostNoAnswer ? { ...hostRequestWaitTags(params.error), errno: HOST_NO_ANSWER_CODE } : {}),
      ...(hostReplyLost ? { ...hostRequestWaitTags(params.error), errno: HOST_REPLY_LOST_CODE } : {}),
      ...(params.diagnostic.kind === 'remote-refused-live' ? { live_refusal: liveRefusal?.outcome ?? 'not_settled' } : {}),
      ...(liveRefusal ? { ran_for: ranForBucket(liveRefusal.ranForMs) } : {}),
      // What had been sent to a terminal this app had let go of, and how long before the refusal.
      ...(liveRefusal?.oldKill ? { old_kill: liveRefusal.oldKill } : {}),
    },
  });
  if (!tags) return;
  if (hostRefusal) {
    // Its own type and line, so it opens its own issue, with a fixed message (see HOST_REFUSAL_MESSAGES).
    const refused = new Error(hostRefusal.message);
    refused.name = hostRefusal.errorName;
    reportHandledError(refused, tags);
    return;
  }
  if (hostNoAnswer) {
    // Its own type and line, so it opens its own issue, with a fixed message.
    const noAnswer = new Error(REMOTE_HOST_NO_ANSWER.message);
    noAnswer.name = REMOTE_HOST_NO_ANSWER.errorName;
    reportHandledError(noAnswer, tags);
    return;
  }
  if (hostReplyLost) {
    const replyLost = new Error(REMOTE_HOST_REPLY_LOST.message);
    replyLost.name = REMOTE_HOST_REPLY_LOST.errorName;
    reportHandledError(replyLost, tags);
    return;
  }
  // `redactPaths` runs first: `sanitizeErrorMessage` stops a Windows path at its
  // first space (`C:\Users\First Last\...` left `Last\...`) and knows only a few
  // POSIX roots, and once a path's prefix is cut `beforeSend` cannot match the rest.
  const message = sanitizeErrorMessage(redactPaths(params.diagnostic.errorMessage));
  if (hostCause) {
    // Its own type and line, so it opens its own issue. Claimed above and sent at
    // the outcome: once the host answered late, died, or said nothing within the
    // bound, and its watchdog's stderr has landed (`settledPtyHostTimeoutTags`).
    const hostError = new Error(message);
    hostError.name = hostCause === 'host_timeout' ? 'PtyHostTimeoutError' : 'PtyHostExitedError';
    sendAtOutcome(settledPtyHostTimeoutTags(params.error), (settled) => reportHandledError(hostError, { ...tags, ...settled }));
    return;
  }
  if (params.diagnostic.kind === 'output-not-connected') {
    const notConnected = new Error(message);
    notConnected.name = 'PtyOutputNotConnectedError';
    reportHandledError(notConnected, tags);
    return;
  }
  // The text of the next line is hashed into the grouping of every other
  // spawn-failure issue: rewording it opens a new issue for each of them.
  reportHandledError(new Error(message), {
    ...tags,
  });
}
