/**
 * Tells Sentry, and the local log, about an agent launch that failed. Every
 * launch failure comes through `reportLaunchFailure`, whatever stage it died at.
 *
 * Most of these throw nothing: a typed command that never ran leaves a shell at
 * its prompt, and a person who gives up leaves no error at all. Every agent on
 * the board depends on this step, so a report has to carry enough to fix a
 * launch without asking anyone for logs.
 *
 * An event carries fixed values and never command text, scrollback or a path: a
 * command holds the task's prompt, and scrollback can hold secrets. The last
 * output is classified here into a fixed list and only the class leaves. A git
 * error holds a branch named after a task, so a preflight report sends a fixed
 * message and a cause rather than the error's text.
 *
 * Grouping: Sentry groups by error type and in-app frames, so each stage has its
 * own error name and a fingerprint of stage and cause, and each cause opens its
 * own issue whichever call path reported it. `pty_spawn` is the exception. Its
 * issues predate this file and are grouped on the lines in `recordSpawnFailure`,
 * which claim the report here and keep sending from those lines.
 *
 * Main-only: the pty host never imports Sentry (`pty-host-out-of-process.md`).
 */

import fs from 'node:fs';
import path from 'node:path';
import which from 'which';
import { trackEvent } from '../analytics/analytics';
import { reportHandledError, type HandledReportLevel } from '../analytics/error-reporting';
import { gitCauseOf, gitOsReasonOf, gitStderrKindOf, gitSubcommandOf, isReported, markReported, pathFreeCopy } from '../analytics/handled-report';
import { isShuttingDown } from '../shutdown-state';
import { isAbortError } from '../shared/abort-utils';
import { AgentUserSetupError, isUserConfigurationError, type UserSetupFailure } from '../../shared/error-reporting/user-configuration-error';
import { shellProgramName } from '../../shared/utils/shell-quote';
import { AGENT_STARTUP_SCREENS } from '../../shared/types';
import type { HookNodeState } from '../agent/shared/hook-node';
import type {
  AgentStartupScreen,
  LaunchStartPath,
  OpeningPromptDelivery,
  SessionIdCreationOutcome,
  SessionIdHookLoadEvidence,
  SessionIdHookLoadPhase,
  SessionIdLoginEvidence,
  SessionIdStoreEvidence,
  RendererChoiceSource,
  SpawnFolderTrust,
  SpawnHookTrust,
  SpawnPluginMajor,
} from '../../shared/types';
import {
  SESSION_ID_CAPTURE_SOURCES,
  SESSION_ID_CAPTURE_WINDOW_MS,
  type SessionIdCaptureOutcome,
  type SessionIdCaptureSource,
} from './lifecycle/session-id-manager';
import { cliIdentitySinceDetection, type CliIdentitySinceDetection } from '../agent/shared/cli-identity';
import { cliVersionTag } from '../agent/shared/cli-version-tag';
import { batchShimEnvironmentOf, batchShimGiveUpDetailOf, batchShimProgramsOf, isNpmShimCandidate, isWindowsBatchShim, shimProgramStateOf, type BatchShimGiveUpDetail } from '../agent/shared/npm-shim-target';
import { isXcodeLicenseRefusal, type WorktreeLeft } from '../git/git-command-error';
import { isPlainSetupScriptExit, WorktreeSetupScriptError } from '../git/worktree-errors';
import { isAgentAccountKind } from '../../shared/agent/agent-accounts';
import { isPermissionMode } from '../../shared/workflows/workflow-run-settings';
import type { AgentProcessPresence } from './host/agent-process-presence';
import { classifyLaunchOutput, isLaunchOutputClass, launchOutputDetailTags, type LaunchOutputClass, type TypedInput } from './launch-output-class';
import { networkStateIfKnown, networkStateNow, type NetworkState } from './launch-network-state';
import { AGENT_READY_CEILING_MS, AGENT_START_CEILING_MS } from './lifecycle/agent-output-tracker';
import { parseWslShellSpec } from './process-tag/task-process-tag';
import { AgentBatchShimUnresolvedError, AgentCommandTooLongError, AgentStartRefusedError } from './spawn/agent-start-refused';
import type { LauncherPresence, ManagedSession } from './session-registry';
import { HOST_UNREACHABLE_ERROR_NAME } from '../remote/link/host-unreachable-error';
import { hostRequestWaitOf, isHostLinkDownError, isHostLinkStoppedError } from '../remote/link/host-request-unanswered-error';
import { HOST_STDERR_SETTLE_MS, hostRequestCauseOf, ptyHostTimeoutFactsOf } from './host/pty-host-request-errors';
import { hostSchedulingGap, settledHostGapSince, type HostSchedulingGap, type HostSchedulingGapMark } from './host/host-scheduling-gap';
import { lateTimerBucket } from '../utility-process/late-timer';

// Re-exported for the callers that also read this file's report functions. A
// module that must not reach `electron` imports `launch-output-class.ts` itself.
export { classifyLaunchOutput, lineTooLongSentence, type LaunchOutputClass } from './launch-output-class';

/** Where a launch died. */
export type LaunchStage =
  /** A step before any PTY: a worktree, a checkout, a session folder, an adapter. */
  | 'preflight'
  /** The shell did not spawn. */
  | 'pty_spawn'
  /** The shell exited on its own with no sign the agent ran. */
  | 'shell_exit'
  /** The sweep or the timer found no agent and no sign it ever ran. */
  | 'never_started'
  /**
   * The CLI ran and named its own startup failure, or ran under a minute, exited
   * on its own and left no conversation (`no_conversation`, from the session-id
   * report: `exitedWithNoConversation`).
   */
  | 'agent_exited'
  /** A person stopped a launch that had shown nothing for `LAUNCH_ABANDON_MS`. */
  | 'abandoned'
  /**
   * A Design agent did not reach its input box in its start's wait, and its output named
   * no screen the user answers (`reportStalledStart`). Sent at the stall, not at a later kill.
   */
  | 'start_stalled'
  /** What became of a failed launch's one retry (`LaunchRetryOutcome`), after the launch's own report. */
  | 'retry_outcome'
  /** A renderer's terminal port was not delivered. */
  | 'pty_port';

/** Each stage's error name, which is what titles its Sentry issues. */
const LAUNCH_ERROR_NAMES: Readonly<Record<Exclude<LaunchStage, 'pty_spawn'>, string>> = {
  preflight: 'AgentLaunchPreflightError',
  shell_exit: 'AgentLaunchShellExitError',
  never_started: 'AgentLaunchNeverStartedError',
  agent_exited: 'AgentLaunchAgentExitedError',
  abandoned: 'AgentLaunchAbandonedError',
  start_stalled: 'AgentLaunchStartStalledError',
  retry_outcome: 'AgentLaunchRetryOutcomeError',
  pty_port: 'PtyPortDeliveryError',
};

/**
 * What became of the one retry a failed launch may get (`recoverFailedLaunch` in
 * `ipc/handlers/sessions.ts`), one word per way it can go.
 *
 * - `made`: the retry has a session. `AgentLaunchRecoveredError` or a report with `attempt=2` follows.
 * - `start_failed`: the retry was tried and failed: its worktree, checkout or agent start, or a step before them.
 * - `refused`: the retry was tried where no agent may start, such as a task moved to To Do.
 * - `overtaken`: the retry was tried and a newer action on the task took over.
 * - `pause_declined`: the failed launch was not parked, because the task had moved on.
 * - `pause_failed`: parking it, or a step before the retry was decided, threw.
 * - `resume_miss`: a resume whose CLI found no conversation, left unmarked, would get the same answer.
 * - `not_allowed`: `SessionManager.mayRetryLaunch` said no. `attempt` and `output_class` say why.
 * - `other_start`: another start owned the task by then, or the retry found its session running.
 * - `stopped`: a person's own action on the task ended the retry before it was made.
 */
export type LaunchRetryOutcome =
  | 'made' | 'start_failed' | 'refused' | 'overtaken'
  | 'pause_declined' | 'pause_failed' | 'resume_miss' | 'not_allowed' | 'other_start' | 'stopped';

/**
 * Every value of the `retry` tag. Two are no outcome of a decided retry:
 *
 * - `recovered`: the retry's agent started (`AgentLaunchRecoveredError`).
 * - `not_considered`: the CLI ran and named its own failure, so no retry was weighed.
 */
export type LaunchRetryTag = LaunchRetryOutcome | 'recovered' | 'not_considered';

/** How a session ended, for a launch a person gave up on. */
export type LaunchEndedBy = 'pause' | 'kill' | 'quit';

/**
 * How long a launch may show nothing before a person ending it counts as giving
 * up. The launch overlay's own ceiling: a cold Claude Code reaches its alt screen
 * in about 3 s, so sooner than this is a quick Stop, and a Stop after it comes
 * from someone watching a terminal that did nothing.
 */
export const LAUNCH_ABANDON_MS = AGENT_READY_CEILING_MS;

const REPORTED_SHELLS: ReadonlySet<string> = new Set(['bash', 'zsh', 'fish', 'nu', 'pwsh', 'powershell', 'sh', 'dash', 'ksh', 'cmd']);

/** The shell's name from a fixed list, so a configured path or a distro's name cannot reach an event. */
export function shellLabelOf(shell: string): string {
  const program = shellProgramName(shell);
  return REPORTED_SHELLS.has(program) ? program : 'other';
}

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function agentTag(agentName: string | null | undefined): string {
  if (!agentName) return 'none';
  return AGENT_ID.test(agentName) ? agentName : 'other';
}

const SECONDS_BUCKETS: ReadonlyArray<{ below: number; label: string }> = [
  { below: 1, label: '<1' },
  { below: 5, label: '1-5' },
  { below: 15, label: '5-15' },
  { below: 30, label: '15-30' },
  { below: 60, label: '30-60' },
  { below: 300, label: '60-300' },
];

/** How long a launch was waited on when it was judged never started. `SECONDS_BUCKETS` is too coarse: it reads 124 s and 240 s alike. */
const START_WAIT_BUCKETS: ReadonlyArray<{ belowMs: number; label: string }> = [
  { belowMs: 120_000, label: 'under_120' },
  { belowMs: 150_000, label: '120_150' },
  { belowMs: 180_000, label: '150_180' },
  { belowMs: 240_000, label: '180_240' },
];

/** How long a launch was waited on before it was judged, as the `start_wait_s` tag. */
function startWaitTag(session: Pick<ManagedSession, 'startedAt'>): string {
  const elapsedMs = Date.now() - Date.parse(session.startedAt);
  if (!Number.isFinite(elapsedMs)) return 'unknown';
  return START_WAIT_BUCKETS.find((bucket) => elapsedMs < bucket.belowMs)?.label ?? 'over_240';
}

function secondsBucket(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  return SECONDS_BUCKETS.find((bucket) => seconds < bucket.below)?.label ?? '>300';
}

/**
 * Whether the launch's launcher file is there now. A report sent after the kill reads the
 * value `SessionManager` stamped where it decided to end the launch (`launcherAtEnd`),
 * since the session's folder, which holds the file, may be gone by then (DESKTOP-2J read
 * `missing` that way).
 */
export function launcherTag(session: Pick<ManagedSession, 'launcherPath'>): LauncherPresence {
  if (!session.launcherPath) return 'none';
  try {
    return fs.existsSync(session.launcherPath) ? 'present' : 'missing';
  } catch {
    // report-ok: this only builds a tag for a launch report, and a path that cannot be
    // checked reads as missing.
    return 'missing';
  }
}

/**
 * Whether the command's head, the CLI path the builder was handed, exists now.
 * `no_such_file` names either that path or one the CLI runs, and this tells
 * them apart. `unknown` when there is no path to check: none was recorded, a
 * bare name the shell looks up on its PATH, or a WSL shell, whose paths live in
 * the distro.
 *
 * Off Windows the builder runs the very path detection probed:
 * `resolveShimLaunch` changes nothing there, and detection keeps `which`'s
 * answer without resolving links. What can differ is the moment. One shape this
 * tag would show: a head that links to a versioned install whose target was
 * removed after detection ran. `existsSync` follows the link, so a dangling one
 * reads `missing`. Sentry DESKTOP-2H (zsh, `no_such_file`, seconds after
 * detection) could not say which file was missing; this tag is what will.
 */
function commandHeadTag(session: ManagedSession): string {
  const cliPath = checkableCliPathOf(session);
  if (!cliPath) return 'unknown';
  try {
    return fs.existsSync(cliPath) ? 'present' : 'missing';
  } catch {
    // report-ok: this only builds a tag for a launch report, and a path that cannot be
    // checked reads as missing.
    return 'missing';
  }
}

/** The command head as a path this process can check, or null: none recorded, a bare name, or a WSL shell's. */
function checkableCliPathOf(session: ManagedSession): string | null {
  const cliPath = session.agentCliPath;
  if (!cliPath || !path.isAbsolute(cliPath) || parseWslShellSpec(session.shell) !== null) return null;
  return cliPath;
}

/**
 * What kind of file the command's head is, by its extension alone: an `exe`, a `batch`
 * shim cmd runs a program of its own from, the `ps1` one PowerShell runs in its place
 * (`resolveShimLaunch`), or `other`, which every POSIX CLI is.
 * Sentry DESKTOP-76 and 3Q on 0.72.0 could not say: with `unrecognized_term` `other`,
 * an `exe` head rules out a shim whose program is gone. `unknown` when no path was
 * recorded, or a bare name the shell looks up. Nothing is read from the file.
 */
function commandHeadKindTag(session: ManagedSession): string {
  const head = session.agentCliPath;
  if (!head || !/[\\/]/.test(head)) return 'unknown';
  if (isWindowsBatchShim(head)) return 'batch';
  if (/\.ps1$/i.test(head)) return 'ps1';
  return /\.exe$/i.test(head) ? 'exe' : 'other';
}

/**
 * Whether the command head still resolves to the file detection found
 * (`cli-identity.ts`): `changed` is a CLI replaced, repointed or removed under a
 * running app since detection, which the macOS install behind DESKTOP-2E and
 * DESKTOP-2H fits. `unknown` where detection recorded nothing for this path.
 */
function commandHeadSinceDetectionTag(session: ManagedSession): CliIdentitySinceDetection {
  const cliPath = checkableCliPathOf(session);
  return cliPath ? cliIdentitySinceDetection(cliPath) : 'unknown';
}

/**
 * Whether the shell printed, and on which side of the typed line. A plain yes
 * would nearly always read yes, since the shell echoes the line it is typed.
 */
function shellPrintedTag(session: ManagedSession): string {
  if (typeof session.agentOutputAt === 'number') return 'after_launch';
  return typeof session.firstOutputAt === 'number' ? 'before_launch' : 'none';
}

/** Whether anyone typed into the session or anything was pasted, by Kangentic too (`Session.hasUserInput`). */
function userInputTag(session: ManagedSession): string {
  return session.hasUserInput === true ? 'yes' : 'no';
}

/** The attempt a session is: a retry is the second, and there is no third. */
function attemptOf(startPath: LaunchStartPath | undefined): string {
  return startPath === 'retry' ? '2' : '1';
}

/** The fixed values a report carries, each a tag on the event. */
export type LaunchTags = Readonly<Record<string, string>>;

/**
 * What the resume check read before a resume, for a resume that fails anyway:
 * Sentry DESKTOP-2M was a `conversation_missing` after the check answered
 * `unknown`, and could not say why. Every value is a fixed word, never a path.
 */
function resumeEvidenceTagsOf(session: ManagedSession): Record<string, string> {
  const evidence = session.resuming === true ? session.resumeEvidence : null;
  if (!evidence) return {};
  return {
    resume_turns: evidence.turns,
    resume_agent_report: evidence.agentReport,
    resume_transcript: evidence.transcript,
    resume_cwd: evidence.cwd,
    ...(evidence.account ? { resume_account: evidence.account } : {}),
    ...(evidence.transcriptFolder ? { resume_transcript_folder: evidence.transcriptFolder } : {}),
    ...(evidence.transcriptMessages ? { resume_transcript_messages: evidence.transcriptMessages } : {}),
    // Which step of the proof that the conversation is gone refused (DESKTOP-7D).
    ...(evidence.goneCheck ? { resume_gone_check: evidence.goneCheck } : {}),
    ...(evidence.previousEnd ? { resume_previous_end: evidence.previousEnd } : {}),
  };
}

/** Where an agent ran, as a tag: this computer, a WSL distro on it, or an SSH host. */
export type LaunchPlace = 'local' | 'wsl' | 'ssh';

/**
 * Where a session runs. A host session's report otherwise shows only by what it lacks
 * (`typed_line_bytes=0`, no `agent_process`), which DESKTOP-2M and 5K could not be read by.
 */
export function placeTagOf(session: Pick<ManagedSession, 'hostId' | 'cliTarget' | 'shell'>): LaunchPlace {
  if (session.hostId || session.cliTarget?.kind === 'ssh') return 'ssh';
  if (session.cliTarget?.kind === 'wsl' || parseWslShellSpec(session.shell) !== null) return 'wsl';
  return 'local';
}

/** A session's facts at this moment. Synchronous, so they survive the kill that follows. */
export function launchTagsOf(session: ManagedSession, now: number = Date.now()): LaunchTags {
  const startedAtMs = Date.parse(session.startedAt);
  const firstOutputAt = session.firstOutputAt;
  return {
    ...resumeEvidenceTagsOf(session),
    agent: agentTag(session.agentName),
    agent_cli_version: cliVersionTag(session.agentCliVersion),
    place: placeTagOf(session),
    start_path: session.startPath ?? 'board',
    shell: shellLabelOf(session.shell),
    attempt: attemptOf(session.startPath),
    launcher: session.launcherAtEnd ?? launcherTag(session),
    // `shim_direct`: a `.cmd` head the line stepped around, so cmd never read it (DESKTOP-4Z).
    typed_route: session.typedRoute ?? 'none',
    command_head: commandHeadTag(session),
    command_head_kind: commandHeadKindTag(session),
    command_head_since_detection: commandHeadSinceDetectionTag(session),
    shell_printed: shellPrintedTag(session),
    first_output_s: typeof firstOutputAt === 'number' ? secondsBucket(firstOutputAt - startedAtMs) : 'none',
    session_age_s: secondsBucket(now - startedAtMs),
    typed_line_bytes: String(session.typedLineBytes ?? 0),
    // Someone typed into the session or something was pasted, by Kangentic too, so its last
    // output may answer that (DESKTOP-7Q).
    user_input: userInputTag(session),
    overlay_ceiling: typeof session.readyCeilingAt === 'number' ? 'tripped' : 'no',
    // The mode and the account kind: a Claude folder account whose settings lost its
    // bypass acceptance stops bypass launches at a warning (DESKTOP-2J). Both are checked
    // against their known words, since a stored mode or a renderer's spawn input is only
    // typed, never read back through a guard.
    permission_mode: knownWordTag(session.permissionMode, isPermissionMode),
    account_kind: knownWordTag(session.accountKind, isAgentAccountKind),
    // Where the hooks' bare `node` came from, at the spawn: with none, no hook of an agent
    // whose hooks are its only start sign ever runs (DESKTOP-76).
    ...(session.hooksRunNode === true ? { node_on_path: nodeOnPathAtSpawnTag(session) } : {}),
    ...hookTrustTagsOf(session),
    ...folderTrustTagsOf(session),
  };
}

// A Record over the union, so a word added to `SpawnHookTrust` fails typecheck until it is listed here.
const SPAWN_HOOK_TRUST_WORDS: ReadonlySet<string> = new Set(Object.keys({
  confirmed: true, not_confirmed: true, read_failed: true, unread: true, stale: true, setup_failed: true, no_hooks: true,
} satisfies Record<SpawnHookTrust, true>));

/**
 * Whether the spawn's command passed hooks its agent confirmed it trusts (`AgentParser.takeSpawnHookTrust`),
 * for an agent that says. A startup screen about hooks is then ours only when this is not `confirmed`
 * (DESKTOP-4C on Codex 0.175.0). No tag for an agent that does not say.
 */
export function hookTrustTagsOf(session: Pick<ManagedSession, 'hookTrust'>): Record<string, string> {
  const hookTrust = session.hookTrust;
  if (hookTrust === null || hookTrust === undefined) return {};
  return { hook_trust: SPAWN_HOOK_TRUST_WORDS.has(hookTrust) ? hookTrust : 'other' };
}

// A Record over the union, as above, so a new word fails typecheck until it is listed here.
const SPAWN_FOLDER_TRUST_WORDS: ReadonlySet<string> = new Set(Object.keys({
  written: true, already_trusted: true, already_untrusted: true, untrusted_root: true, quote_in_path: true, write_failed: true, unknown: true,
} satisfies Record<SpawnFolderTrust, true>));

/**
 * What came of recording trust for the session's folder before its spawn (`AgentParser.takeSpawnFolderTrust`),
 * for an agent that says, so a `startup_screen` of `trust_prompt` can be told from a write that failed or was
 * skipped (DESKTOP-4C). Never the folder itself. No tag for an agent that does not say.
 */
export function folderTrustTagsOf(session: Pick<ManagedSession, 'folderTrust'>): Record<string, string> {
  const folderTrust = session.folderTrust;
  if (folderTrust === null || folderTrust === undefined) return {};
  return { folder_trust: SPAWN_FOLDER_TRUST_WORDS.has(folderTrust) ? folderTrust : 'other' };
}

// A Record over the union, as above, so a new word fails typecheck until it is listed here.
const SPAWN_PLUGIN_MAJOR_WORDS: ReadonlySet<string> = new Set(Object.keys({
  1: true, 2: true, none: true,
} satisfies Record<SpawnPluginMajor, true>));

/**
 * Which major's activity plugin the session's command wired (`AgentParser.takeSpawnPluginMajor`), for an
 * agent that says, so a missing id under `agent_cli_version` of one major and `plugin_major` of the other
 * reads as the wiring, not the CLI (DESKTOP-3A). No tag for an agent that does not say.
 */
export function pluginMajorTagsOf(session: Pick<ManagedSession, 'pluginMajor'>): Record<string, string> {
  const pluginMajor = session.pluginMajor;
  if (pluginMajor === null || pluginMajor === undefined) return {};
  return { plugin_major: SPAWN_PLUGIN_MAJOR_WORDS.has(pluginMajor) ? pluginMajor : 'other' };
}

// A Record over the union, as above, so a new word fails typecheck until it is listed here.
const RENDERER_CHOICE_WORDS: ReadonlySet<string> = new Set(Object.keys({
  environment: true, settings: true, default: true,
} satisfies Record<RendererChoiceSource, true>));

/**
 * Where the launch's renderer choice came from (`SpawnSessionInput.rendererFrom`), for an agent that says.
 * A start that waited for an alternate screen its agent never drew then names where the choice was misread
 * (DESKTOP-93). No tag for an agent that does not say.
 */
function rendererTagsOf(session: Pick<ManagedSession, 'rendererFrom'>): Record<string, string> {
  const rendererFrom = session.rendererFrom;
  if (rendererFrom === null || rendererFrom === undefined) return {};
  return { renderer_from: RENDERER_CHOICE_WORDS.has(rendererFrom) ? rendererFrom : 'other' };
}

const HOOK_NODE_STATES: ReadonlySet<string> = new Set<HookNodeState>(['yes', 'login_shell', 'no', 'unknown']);

/** The spawn's hook-node answer as a tag, `unknown` for hooks that run off this computer or a value from anywhere else. */
function nodeOnPathAtSpawnTag(session: ManagedSession): HookNodeState {
  if (placeTagOf(session) !== 'local') return 'unknown';
  const stamped = session.nodeOnPathAtSpawn;
  return typeof stamped === 'string' && HOOK_NODE_STATES.has(stamped) ? stamped : 'unknown';
}

/** A value as its own word when it is one the guard knows, `none` when absent, else `other`. */
function knownWordTag(value: string | null | undefined, isKnown: (candidate: unknown) => boolean): string {
  if (value === null || value === undefined) return 'none';
  return isKnown(value) ? value : 'other';
}

/** The tags for a launch that failed before it had a session. */
export function preflightTagsOf(input: {
  agent?: string | null;
  agentCliVersion?: string | null;
  startPath: LaunchStartPath;
  /** Where the launch was to run, sent only by a caller that knows it (the spawn-failure handler). */
  place?: LaunchPlace;
}): LaunchTags {
  return {
    agent: agentTag(input.agent),
    agent_cli_version: cliVersionTag(input.agentCliVersion),
    start_path: input.startPath,
    attempt: attemptOf(input.startPath),
    ...(input.place ? { place: input.place } : {}),
  };
}

/**
 * True when anything shows the agent ran: its start hook, its first frame, an end
 * signal, a line its hooks wrote (a SessionEnd line among them), any other event,
 * or a session id it gave itself. Any event includes a stand-in Kangentic made with
 * no hook behind it (`isSyntheticSessionEvent`), such as the PTY tracker's Prompt for
 * a session's first frame or its idle after 3 s of silence, which shell output alone
 * also produces. The sweep does not count a stand-in (`hasAgentOwnRunEvidence`). The
 * retry counts one only once the shell ran the typed line (`launchOwesAgentSign`).
 */
export function hasAgentRunEvidence(session: ManagedSession): boolean {
  return hasAgentOwnRunEvidence(session) || typeof session.agentHookObservedAt === 'number';
}

/**
 * `hasAgentRunEvidence` without the stand-ins: only signs the agent itself makes
 * (its SessionStart, its alt screen, its end signal, a line its hooks wrote, an
 * event of its own such as a status line's, an id it gave). Shell output that never
 * ran the typed line can make a stand-in, so Sentry DESKTOP-36 on 0.69.0 read as
 * an agent that ran with none of these.
 */
export function hasAgentOwnRunEvidence(session: ManagedSession): boolean {
  return typeof session.agentStartObservedAt === 'number'
    || typeof session.altScreenEnteredAt === 'number'
    || typeof session.agentEndSignaledAt === 'number'
    || typeof session.agentHookLineAt === 'number'
    || typeof session.agentOwnEventAt === 'number'
    || typeof session.agentIdReportedAt === 'number';
}

/**
 * True for a session that never showed its agent started. Only an adapter that
 * reports a start can say so (`AgentParser.reportsAgentStart`): for any other,
 * silence proves nothing.
 */
export function launchNeverStarted(session: ManagedSession): boolean {
  return session.reportsAgentStart === true && !hasAgentRunEvidence(session);
}

/**
 * `launchNeverStarted` with the stand-ins set aside: the adapter reports its start,
 * and the agent made no sign of its own. The sweep's pause reads this, so a stand-in
 * the shell's output made does not cost a launch its Resume (Sentry DESKTOP-4Z). It
 * does not say the typed line never ran, which `launchOwesAgentSign` asks too.
 */
export function launchShowedNoAgent(session: ManagedSession): boolean {
  return session.reportsAgentStart === true && !hasAgentOwnRunEvidence(session);
}

/**
 * Whether a launch that reports its start still owes any sign its agent ran: it showed
 * none of its own, and it has no stand-in or its shell was not seen to run the typed
 * line. Before that line no agent had the prompt, so a stand-in says nothing. The one
 * retry, the hold on messages and typed keys, and `'agent-ran'` all read this, so a
 * launch the retry starts again never had its held messages counted as delivered.
 */
export function launchOwesAgentSign(session: ManagedSession): boolean {
  return launchShowedNoAgent(session)
    && (typeof session.agentOutputAt !== 'number' || typeof session.agentHookObservedAt !== 'number');
}

/**
 * True until the shell is seen to run the typed line or the agent makes a sign of its
 * own. A shell whose clear is not recognized never shows the line.
 */
export function typedLineUnseen(session: ManagedSession): boolean {
  return typeof session.agentOutputAt !== 'number' && !hasAgentOwnRunEvidence(session);
}

/**
 * True for a class that names a cause, which is evidence for any adapter. A
 * startup screen names a cause too but is not one: the agent is still running
 * and waits on it, and a person watching the terminal can answer it, so the
 * launch is judged by the sweep as before and only its report says which screen.
 */
export function isIdentifiedFailureClass(outputClass: LaunchOutputClass): boolean {
  return outputClass !== 'other' && outputClass !== 'not_read' && outputClass !== 'unreadable' && outputClass !== 'startup_screen';
}

/** True for a cause identified as the user's own setup, which gets no retry and no event. */
export function isUserSetupFailureClass(outputClass: LaunchOutputClass): outputClass is UserSetupFailure {
  return outputClass === 'login_required' || outputClass === 'bad_configuration';
}

/**
 * True for a cause a second launch of the same line cannot change. The shell's
 * own classes (`exec_format`, `file_in_use`, `killed`, `crashed`, `launcher_unreadable`) keep
 * their retry: the file under the command can change between two launches, as
 * a CLI update replaces it, and the CLI identity tag exists because it does.
 */
export function isLaunchRetryPointless(outputClass: LaunchOutputClass): boolean {
  return isUserSetupFailureClass(outputClass) || outputClass === 'line_too_long';
}

const reported = new Set<string>();

/** What `reportLaunchFailure` takes. */
export interface LaunchFailure {
  stage: LaunchStage;
  /** A fixed value naming the cause. It opens the issue, and is never text from outside. */
  cause: string;
  tags: LaunchTags;
  /** Short session id for the local line. Absent when the launch had no session. */
  sessionLabel?: string;
  /**
   * The error that failed the launch. Its name and frames are sent, never its
   * message: an error's text here held branch names, task titles and URLs, and
   * `redactPaths` removed only the paths. The message sent is the built one.
   */
  error?: Error;
  /** The error's message is the caller's own fixed sentence, so it may go as written. */
  messageIsFixed?: boolean;
  /**
   * Tags only the outcome can give. The report is claimed at once, so no other
   * stage sends in the gap, and sent once these settle (a pty host request's
   * late answer, `settledPtyHostTimeoutTags`).
   */
  outcomeTags?: Promise<Record<string, string>> | null;
  /** `warning` only for a launch the user saw work (`HandledReportLevel`). Defaults to `error`. */
  level?: HandledReportLevel;
  /**
   * A start nobody asked for and nobody saw fail. It goes as a `warning`, latched and
   * grouped apart, so it neither spends nor lowers the report of one somebody waited on.
   */
  unwatched?: boolean;
}

function builtError(stage: LaunchStage, cause: string): Error {
  const error = new Error(`Agent launch failed: ${stage} (${cause})`);
  if (stage !== 'pty_spawn') error.name = LAUNCH_ERROR_NAMES[stage];
  return error;
}

/**
 * The built error, fixed name and message, carrying the original's frames. The
 * original's class goes as the `error_type` tag (`errorShapeTags`), so the issue
 * title stays the stage's whatever threw.
 */
function fixedMessageCopyOf(error: Error, stage: LaunchStage, cause: string): Error {
  const copy = builtError(stage, cause);
  const original = pathFreeCopy('agent_launch', error);
  const newline = original.stack?.indexOf('\n') ?? -1;
  const frames = newline === -1 ? '' : original.stack?.slice(newline) ?? '';
  if (frames) copy.stack = `${copy.name}: ${copy.message}${frames}`;
  return copy;
}

/** A step of a launch that went as it should, in the trail a failure's event carries. */
export type LaunchStep = 'spawned' | 'first_output' | 'typed_line_ran' | 'agent_ran' | 'exited';

/**
 * One line of a launch's trail. `[AGENT-LAUNCH]` is a breadcrumb tag, so these
 * reach an event as the steps before it, and they hold fixed values only.
 */
export function logLaunchStep(session: ManagedSession, step: LaunchStep): void {
  // breadcrumb-ok: a session id, a fixed step, and an agent and shell from fixed lists.
  console.log(`[AGENT-LAUNCH] session=${session.id.slice(0, 8)} step=${step} agent=${agentTag(session.agentName)} shell=${shellLabelOf(session.shell)}`);
  if (step === 'spawned') stampNetworkAtSpawn(session);
}

/** What the network check at each launch's spawn found, once it answered. */
const networkAtSpawn = new WeakMap<ManagedSession, NetworkState>();

/**
 * Start the network check for a launch at its spawn. The answer is kept for the
 * report and never waited on: the retry waits on `launchOutputRead`, and a check
 * that had not answered by the report reads `unknown`.
 */
function stampNetworkAtSpawn(session: ManagedSession): void {
  void networkStateNow().then(
    (state) => { networkAtSpawn.set(session, state); },
    // report-ok: networkStateNow never rejects; a launch with no answer sends `unknown`.
    () => undefined,
  );
}

/** The `network` tag: this computer's network at the launch's spawn (`launch-network-state.ts`). */
function networkTagOf(session: ManagedSession): { network: NetworkState } {
  return { network: networkAtSpawn.get(session) ?? 'unknown' };
}

/**
 * The `network_at_judge` tag: the network when the launch was judged, checked
 * now. It rides as the report's outcome tags (`sendAtOutcome`), so only the
 * Sentry send waits for it, bounded by the lookup's 3 s: the latch, the local
 * line and `launchOutputRead`, which the retry waits on, keep their timing.
 * Only a report whose send already waits on the ring's read takes it: one sent
 * at once (no ring to read, a quit's `abandoned`) must not start waiting, or a
 * quit that begins meanwhile drops it. Those take `networkAtJudgeKnownTag`.
 */
function networkAtJudgeTags(): Promise<{ network_at_judge: NetworkState }> {
  return networkStateNow().then(
    (state) => ({ network_at_judge: state }),
    // report-ok: networkStateNow never rejects; the report still goes, with `unknown`.
    () => ({ network_at_judge: 'unknown' }),
  );
}

/** `network_at_judge` for a report sent at once: the last check's answer while it stands, else `unknown`. */
function networkAtJudgeKnownTag(): { network_at_judge: NetworkState } {
  return { network_at_judge: networkStateIfKnown() ?? 'unknown' };
}

function logLaunchFailure(failure: LaunchFailure): void {
  const { stage, cause, tags, sessionLabel } = failure;
  const facts = Object.entries(tags).map(([name, value]) => `${name}=${value}`).join(' ');
  // breadcrumb-ok: session ids and the fixed tag values above, no user content.
  console.warn(`[AGENT-LAUNCH] ${sessionLabel ? `session=${sessionLabel} ` : ''}stage=${stage} cause=${cause} ${facts}`);
}

/**
 * One local line, then the tags to send, or null when this class already
 * reported. One event per class per run, so one broken machine cannot use up the
 * org's event quota. A class is its stage, cause, attempt and agent: a retry that
 * also fails has to reach Sentry, or a retry that worked and one that did not
 * would read the same, and one agent's failure must not hide another's.
 *
 * An excluded failure latches apart: a missing CLI must not spend the one event
 * a real failure of the same cause would send.
 *
 * Every report passes here. `reportLaunchFailure` is the usual way in, and
 * `recordSpawnFailure` calls this itself because its issues are grouped on its
 * own lines of code.
 */
export function claimLaunchReport(failure: LaunchFailure): Record<string, string> | null {
  logLaunchFailure(failure);
  const { stage, cause, tags, error } = failure;
  const key = `${stage}:${cause}:${tags.attempt ?? '1'}:${tags.agent ?? 'none'}:${isUserConfigurationError(error) ? 'excluded' : 'reported'}${failure.unwatched ? ':unwatched' : ''}`;
  if (reported.has(key)) return null;
  reported.add(key);
  return {
    source: stage === 'pty_spawn' ? 'pty_spawn' : 'agent_launch',
    stage,
    cause,
    platform: process.platform,
    ...tags,
  };
}

/**
 * Report a launch failure. Whether it reaches Sentry is decided in one place,
 * `reportHandledError`, by the error's type. A user configuration error is passed
 * on as itself, since a copy would lose the type that decides.
 */
export function reportLaunchFailure(failure: LaunchFailure): void {
  const { stage, cause, error, messageIsFixed } = failure;
  // Marked whether or not this class already reported, so a chokepoint further up
  // (the IPC wrap, a caller's own catch) never sends the same failure again.
  if (error) markReported(error);
  const eventTags = claimLaunchReport(failure);
  if (!eventTags) return;
  const sent = !error
    ? builtError(stage, cause)
    : isUserConfigurationError(error) || messageIsFixed === true
      ? error
      : fixedMessageCopyOf(error, stage, cause);
  sendAtOutcome(failure.outcomeTags ?? null, (outcomeTags) => {
    reportHandledError(
      sent,
      { ...eventTags, ...outcomeTags },
      {},
      ['agent-launch', stage, cause, ...(failure.unwatched ? ['unwatched'] : [])],
      // report-warning: Kangentic started an unwatched agent ahead of any request, and the next message starts it again.
      failure.unwatched ? 'warning' : failure.level ?? 'error',
    );
  });
}

/**
 * Send now, or once the outcome's tags settle, unless the app is quitting by then.
 * The launch report and a spawn failure's own line (`recordSpawnFailure`) both send through it.
 */
export function sendAtOutcome(outcomeTags: Promise<Record<string, string>> | null, send: (tags: Record<string, string>) => void): void {
  if (!outcomeTags) {
    send({});
    return;
  }
  void outcomeTags
    .then((tags) => {
      if (!isShuttingDown()) send(tags);
    })
    .catch((reportError: unknown) => {
      // report-ok: the reporter itself threw, so there is nothing left to report
      // through. The failure it was reporting was already shown and counted.
      console.warn('[AGENT-LAUNCH] A launch report failed:', reportError);
    });
}

/**
 * For a launch that failed on a pty host request with no answer (Sentry
 * DESKTOP-69, DESKTOP-2P): which request, and how late main's own timer fired.
 * A late timer says main's loop did not run for most of the budget.
 */
export function ptyHostRequestTags(error: unknown): Record<string, string> {
  const facts = ptyHostTimeoutFactsOf(error);
  if (!facts) return {};
  return {
    ...(HOST_METHOD.test(facts.method) ? { host_method: facts.method } : {}),
    timer_late: lateTimerBucket(facts.timerLateMs),
    // An exec waits on the host's one spawn worker, behind every exec ahead of it.
    ...(facts.execQueue
      ? { exec_queue_at_send: countBucket(facts.execQueue.atSend), exec_queue_at_timeout: countBucket(facts.execQueue.atTimeout) }
      : {}),
  };
}

/** A count as a fixed word. */
function countBucket(count: number): string {
  if (count <= 0) return '0';
  if (count === 1) return '1';
  return count <= 4 ? '2-4' : '5+';
}

function yesNoUnknown(value: boolean | null): string {
  if (value === null) return 'unknown';
  return value ? 'yes' : 'no';
}

/**
 * What became of a pty host request main gave up on, read at its outcome: how
 * it ended and after how long, when its caller waited for the late answer, and
 * whether the host's watchdog wrote a held line since the send. The stderr is
 * read `HOST_STDERR_SETTLE_MS` after the outcome, so a line written during the
 * hold has landed. Null for any other error. Never rejects.
 */
export function settledPtyHostTimeoutTags(error: unknown): Promise<Record<string, string>> | null {
  const facts = ptyHostTimeoutFactsOf(error);
  if (!facts) return null;
  const answered = facts.lateAnswer ?? Promise.resolve(null);
  return answered.then((answer) => new Promise<Record<string, string>>((resolve) => {
    const settle = setTimeout(() => {
      resolve({
        ...(answer
          ? {
            host_answered: answer.outcome,
            host_answered_after: answer.answeredAfterMs === null ? 'none' : secondsBucket(answer.answeredAfterMs),
          }
          : {}),
        host_held: yesNoUnknown(facts.hostHeld()),
      });
    }, HOST_STDERR_SETTLE_MS);
    settle.unref();
  }));
}

/** A class name, so a value here cannot carry a message. */
const ERROR_TYPE = /^[A-Za-z_$][\w$]{0,63}$/;
/** An errno, or a number. A code shaped like a branch name is left out. */
const ERROR_CODE = /^(?:[A-Z][A-Z0-9_]{0,63}|-?\d{1,10})$/;

/** Every word `WorktreeLeft` can take, so no path can ride the tag. A new word fails typecheck until it is here. */
const WORKTREE_LEFT: Record<WorktreeLeft, true> = { none: true, partial: true, modified: true, unknown: true };

function errorShapeTags(error: unknown): Record<string, string> {
  if (!(error instanceof Error)) return {};
  const tags: Record<string, string> = {};
  if (ERROR_TYPE.test(error.name)) tags.error_type = error.name;
  const code = String((error as NodeJS.ErrnoException).code ?? '');
  if (ERROR_CODE.test(code)) tags.errno = code;
  // A fixed value: which folder a refused start lost (a worktree or the project
  // folder), which its redacted path cannot say. Sentry DESKTOP-2P could not.
  if (error instanceof AgentStartRefusedError) tags.start_refused_reason = error.reason;
  // A fixed word: why a `.cmd` shim could not be read past (Sentry DESKTOP-3R
  // could not say which shim its user had). With `unparsed`, `batch_shim_shape`
  // says what the shim's program line looked like (DESKTOP-3Y named none), and
  // with `target_ps1`, `batch_shim_ps1` says which refusal it was. An
  // `absolute_path` or `env_var_path` wrapper whose target is known adds
  // `shim_target` and `shim_target_kind` (DESKTOP-3Y again, on 0.65.0), and a
  // `SET` that could not be carried adds `batch_shim_variable` and
  // `batch_shim_variable_name` (again, on 0.66.0).
  if (error instanceof AgentBatchShimUnresolvedError) {
    Object.assign(tags, batchShimDetailTags(error.shimDetail()));
    // A fixed word: whether the shim had to be stepped around for length or for an
    // operator cmd would act on in its arguments (DESKTOP-4Z).
    tags.batch_shim_refused_for = error.refusedFor;
  }
  if (error instanceof WorktreeSetupScriptError) Object.assign(tags, setupScriptTags(error));
  Object.assign(tags, gitFactTags(error));
  return tags;
}

/**
 * What a failed git command refused on (`git_cause`), the OS's reason on its lines
 * (`git_os_reason`), what kind of text it wrote (`git_stderr`), which command it was
 * (`git_subcommand`), its exit code (`git_exit_code`, since `exit_code` is the agent's own exit
 * here) and what a failed `worktree add` left at the worktree's path (`worktree_left`), from a
 * `GitCommandError` or one level of `cause`, where a move's `wrapWorktreeSetupError` leaves it.
 * Matched by name. A preflight event is the stage's built error, so the shared send that adds
 * `git_cause` to every other report never saw it: Sentry DESKTOP-4N's `worktree_other`
 * on Windows could not say why git refused, nor, with `other` for a cause, whether git had
 * finished the worktree by then.
 */
function gitFactTags(error: unknown): Record<string, string> {
  const tags: Record<string, string> = {};
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  const gitError = [error, wrapped].find((candidate) => candidate instanceof Error && candidate.name === 'GitCommandError');
  const gitCause = gitCauseOf(gitError);
  const osReason = gitOsReasonOf(gitError);
  if (gitCause) tags.git_cause = gitCause;
  if (osReason) tags.git_os_reason = osReason;
  const stderrKind = gitStderrKindOf(gitError);
  if (stderrKind) tags.git_stderr = stderrKind;
  const subcommand = gitSubcommandOf(gitError);
  if (subcommand) tags.git_subcommand = subcommand;
  const { exitCode, worktreeLeft } = (gitError ?? {}) as { exitCode?: unknown; worktreeLeft?: unknown };
  if (Number.isSafeInteger(exitCode)) tags.git_exit_code = String(exitCode);
  if (typeof worktreeLeft === 'string' && Object.hasOwn(WORKTREE_LEFT, worktreeLeft)) tags.worktree_left = worktreeLeft;
  return tags;
}

/**
 * The `batch_shim` tag and, when the shim named them, `batch_shim_shape`,
 * `batch_shim_ps1`, for an `absolute_path` or `env_var_path` wrapper whose
 * target is known `shim_target` (whether the target it quotes is on disk) and
 * `shim_target_kind`, and for a `SET` of the shim's own that could not be
 * carried `batch_shim_variable` (its shape) and `batch_shim_variable_name` (`path` or `other`). A launcher with no
 * program line adds `batch_shim_arguments`, `batch_shim_starts` and
 * `batch_shim_lines`. Fixed words only, never a variable's name or value.
 */
function batchShimDetailTags(detail: BatchShimGiveUpDetail): Record<string, string> {
  const tags: Record<string, string> = { batch_shim: detail.gaveUp };
  if (detail.shape) tags.batch_shim_shape = detail.shape;
  if (detail.ps1) tags.batch_shim_ps1 = detail.ps1;
  if (detail.target) tags.shim_target = detail.target;
  if (detail.targetKind) tags.shim_target_kind = detail.targetKind;
  if (detail.variable) tags.batch_shim_variable = detail.variable;
  if (detail.variableName) tags.batch_shim_variable_name = detail.variableName;
  if (detail.launcherArguments) tags.batch_shim_arguments = detail.launcherArguments;
  if (detail.launcherStarts) tags.batch_shim_starts = detail.launcherStarts;
  if (detail.launcherLines) tags.batch_shim_lines = detail.launcherLines;
  return tags;
}

/** A signal's name. Anything else is left out. */
const SIGNAL_NAME = /^SIG[A-Z0-9]{1,10}$/;

/**
 * How a Post-Worktree Script ended, in fixed values: its exit code, the signal
 * that ended it, and whether the timeout stopped it. Sentry DESKTOP-3D had none
 * of these and could not tell an exit from a kill. A plain exit is never sent
 * (`isPlainSetupScriptExit`), so an exit code here is one the script did not choose.
 */
function setupScriptTags(error: WorktreeSetupScriptError): Record<string, string> {
  const tags: Record<string, string> = {};
  if (typeof error.exitCode === 'number' && Number.isInteger(error.exitCode)) tags.script_exit = String(error.exitCode);
  if (error.signal && SIGNAL_NAME.test(error.signal)) tags.script_signal = error.signal;
  if (typeof error.timedOut === 'boolean') tags.timed_out = error.timedOut ? 'yes' : 'no';
  return tags;
}

/**
 * The cause a preflight report goes under. A start refused for a shim this
 * cannot resolve opens an issue of its own whichever path started it, rather
 * than joining that path's generic one and spending its one event per run.
 */
function preflightCauseOf(cause: string, error: unknown): string {
  if (error instanceof AgentBatchShimUnresolvedError) return 'batch_shim_unresolved';
  // A pty host request with no answer, whichever step waited on it (DESKTOP-2P
  // read `agent_start`, with nothing to say a request was involved).
  return hostRequestCauseOf(error) ?? cause;
}

/**
 * The refusals of an SSH host's link, matched by name because they cross the pty host's transport.
 * `UnsupportedOnHostError` is a literal because its class lives in the link hub, which main never
 * bundles. Both are also in `EXPECTED_FAILURE_NAMES`.
 */
const REMOTE_LINK_REFUSALS: ReadonlySet<string> = new Set([HOST_UNREACHABLE_ERROR_NAME, 'UnsupportedOnHostError']);

function isRemoteLinkRefusalClass(error: unknown): boolean {
  return error instanceof Error
    && (REMOTE_LINK_REFUSALS.has(error.name) || isHostLinkStoppedError(error) || isHostLinkDownError(error));
}

/**
 * True for a remote start the host's link refused, or a wrapper of one (one level
 * of `cause`, as `wrapWorktreeSetupError` wraps): the host has no link here, the
 * request has no meaning on a host, the link was stopped with the request out
 * (a Remove, a quit, a reconnect), or the request's wait ran out while the link
 * was down (`HOST_LINK_DOWN`, Sentry DESKTOP-4N on 0.69.0). That is the host's
 * state, not a defect, and the refusal's text has named the host's id. Only
 * these: a pty host that timed out or exited during a start is still ours to
 * look at, and so is a host request whose wait ran out on a link that was up
 * (`HOST_NO_ANSWER`), which a host too slow for its wait sends, and one whose
 * answer a drop lost (`HOST_REPLY_LOST`).
 */
export function isRemoteLinkRefusal(error: unknown): boolean {
  if (isRemoteLinkRefusalClass(error)) return true;
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  return cause !== undefined && cause !== error && isRemoteLinkRefusalClass(cause);
}

/** A helper method's name as a tag. Anything else is left out. */
const HOST_METHOD = /^[A-Za-z]{1,40}$/;

/**
 * For a start that failed on a host request nobody answered: the helper call (a fixed word), how
 * long main waited for it (`ran_for`, a seconds bucket that reaches past five minutes, since a
 * worktree create waits four), and the link's state over the wait as main heard it (`link_state`).
 * Sentry DESKTOP-4N's 0.64.0 event had none of them, and its 0.69.0 event could not say the link was
 * down: `link_state` is main's own view, a check on the link's split of a drop from a slow host.
 * `host_gap` says whether a drop lost part of the host's stream during the wait, and `host_took_request`
 * whether the host had received the request. Sentry DESKTOP-7F read `link_state=connected` and neither, so
 * nothing showed that its answer had been sent and lost.
 * `recordSpawnFailure` sends the same tags for a host step's request at `pty_spawn` (Sentry DESKTOP-78).
 */
export function hostRequestWaitTags(error: unknown): Record<string, string> {
  const wait = hostRequestWaitOf(error);
  if (!wait) return {};
  return {
    ...(HOST_METHOD.test(wait.method) ? { host_method: wait.method } : {}),
    ran_for: secondsBucket(wait.waitedMs),
    ...(wait.linkState ? { link_state: wait.linkState } : {}),
    ...(wait.hostGap ? { host_gap: wait.hostGap } : {}),
    ...(wait.hostTookRequest ? { host_took_request: wait.hostTookRequest } : {}),
  };
}

/** What `reportPreflightFailure` takes. */
export interface PreflightFailure {
  /** A fixed value: the step that failed. */
  cause: string;
  /** Null for a step that failed with a return value rather than a throw. */
  error: unknown;
  agent?: string | null;
  agentCliVersion?: string | null;
  startPath: LaunchStartPath;
  /** The caller counted this `spawn_failed` itself, so an excluded failure is not counted twice. */
  alreadyCounted?: boolean;
}

/**
 * A launch that failed before it had a PTY. The start was taken over rather than
 * failed when the error is an abort, and a user configuration error is the
 * user's to resolve, so neither reaches Sentry. An error already reported (a
 * `spawnAgent` failure its caller catches again after the rethrow) is skipped, so
 * one failure is one event.
 *
 * A prompt too long for its shell (`AgentCommandTooLongError`) is refused by
 * design and its card says so, so it is counted and never sent, on every path
 * that reports here. It returns before `claimLaunchReport`, so it spends no key:
 * a real failure on the same path later in the run still reports (Sentry
 * DESKTOP-3Z spent the run's one OpenCode resume key on one).
 *
 * A remote start its host's link refused (`isRemoteLinkRefusal`, bare or as the
 * `cause` of a wrapper) goes the same way: a local line, a `spawn_failed` count,
 * no event and no key. Sentry DESKTOP-4N was a `HostUnreachableError` sent as
 * `AgentLaunchPreflightError (worktree_other)`, a name that hid what it was, and
 * on 0.69.0 a `pathPresence` whose wait ran out while the link was down. Not
 * every `isExpectedFailure` class: `AgentCwdMissingError` is one, and a start
 * whose folder is gone is reported here on purpose, since the folder can be our
 * own leak (DESKTOP-2P).
 *
 * A Post-Worktree Script that exited non-zero by itself (`isPlainSetupScriptExit`,
 * bare or wrapped) goes the same way: the script is the user's (Sentry DESKTOP-3D).
 * So does a git that runs nothing until the Xcode license is accepted
 * (`isXcodeLicenseRefusal`): the start's notice shows Apple's text, which names
 * the command.
 *
 * A start that fails once the quit has begun is the quit, not a failed start:
 * a local line, no event, no `spawn_failed` count and no key. The spawn refuses
 * itself then, and a quit takes a host's links down under starts still running
 * (Sentry DESKTOP-4V: a Command Terminal start an update's install overtook).
 *
 * The event carries the error's name, errno and frames under a fixed message,
 * never the error's text (`fixedMessageCopyOf`).
 *
 * Called from catch blocks that go on to rethrow or notify, so it never throws:
 * a report must not replace the failure it reports.
 */
export function reportPreflightFailure(failure: PreflightFailure): void {
  try {
    const { error, agentCliVersion, startPath, alreadyCounted } = failure;
    // A refusal names the agent the spawn was starting; a caller only guesses it
    // (Sentry DESKTOP-3Y on 0.72.0 read `agent=none` for a task on the default agent).
    const agent = (error instanceof AgentStartRefusedError ? error.agentName : null) ?? failure.agent;
    const cause = preflightCauseOf(failure.cause, error);
    if (isAbortError(error)) return;
    if (isReported(error)) return;
    if (isShuttingDown()) {
      if (error instanceof Error) markReported(error);
      // breadcrumb-ok: a fixed cause, an agent from a fixed list and a start path.
      console.warn(`[AGENT-LAUNCH] stage=preflight cause=${cause} agent=${agentTag(agent)} start_path=${startPath} shutdown=yes`);
      return;
    }
    if (error instanceof AgentCommandTooLongError) {
      markReported(error);
      if (alreadyCounted !== true) trackEvent('spawn_failed', { agent: agentTag(agent), reason: cause });
      return;
    }
    if (isRemoteLinkRefusal(error) || isPlainSetupScriptExit(error) || isXcodeLicenseRefusal(error)) {
      markReported(error);
      // breadcrumb-ok: a fixed cause, an agent from a fixed list and a start path.
      console.warn(`[AGENT-LAUNCH] stage=preflight cause=${cause} agent=${agentTag(agent)} start_path=${startPath} expected=yes`);
      if (alreadyCounted !== true) trackEvent('spawn_failed', { agent: agentTag(agent), reason: cause });
      return;
    }
    const tags = {
      ...preflightTagsOf({ agent, agentCliVersion, startPath }),
      ...errorShapeTags(error),
      ...hostRequestWaitTags(error),
      ...ptyHostRequestTags(error),
    };
    const excluded = isUserConfigurationError(error);
    if (excluded && alreadyCounted !== true) trackEvent('spawn_failed', { agent: tags.agent, reason: cause });
    reportLaunchFailure({
      stage: 'preflight',
      cause,
      tags,
      ...(error instanceof Error ? { error } : {}),
      outcomeTags: settledPtyHostTimeoutTags(error),
    });
  } catch (reportError) {
    // report-ok: the reporter itself threw, so there is nothing left to report through.
    // The caller still rethrows or shows the failure this was reporting.
    console.warn('[AGENT-LAUNCH] A preflight report failed:', reportError);
  }
}

/** A cause from a class: what stays unknown does not split an issue. */
function causeOf(outputClass: LaunchOutputClass): string {
  return outputClass === 'not_read' || outputClass === 'unreadable' ? 'unknown' : outputClass;
}

/** Posts the read of a session's own output, or null when its ring is gone. */
export type LaunchOutputReader = (() => Promise<string>) | null;

/**
 * Send a session's failure once its output has been classified. A cause
 * identified as the user's own setup goes the same way and stops at
 * `reportHandledError`, by its type; usage analytics counts it, for the volume.
 */
function sendClassifiedFailure(
  session: ManagedSession,
  stage: LaunchStage,
  cause: string,
  tags: LaunchTags,
  outputClass: LaunchOutputClass,
  options: Pick<LaunchFailure, 'outcomeTags' | 'unwatched'> = {},
): void {
  const shimTags = SHIM_READ_STAGES.has(stage) && mayNameShimsProgram(outputClass, tags) ? batchShimReportTagsOf(session) : {};
  sendClassOfFailure(stage, cause, { ...tags, ...shimTags }, outputClass, { ...options, sessionLabel: session.id.slice(0, 8) });
}

/** The send `sendClassifiedFailure` and a recorded abandoned launch share. */
function sendClassOfFailure(
  stage: LaunchStage,
  cause: string,
  tags: LaunchTags,
  outputClass: LaunchOutputClass,
  options: Pick<LaunchFailure, 'sessionLabel' | 'outcomeTags' | 'unwatched'> = {},
): void {
  const userSetupFailure = isUserSetupFailureClass(outputClass) ? outputClass : null;
  if (userSetupFailure) trackEvent('spawn_failed', { agent: tags.agent, reason: userSetupFailure });
  reportLaunchFailure({
    stage,
    cause,
    tags: { ...tags, output_class: outputClass },
    ...(userSetupFailure ? { error: new AgentUserSetupError(userSetupFailure) } : {}),
    ...options,
  });
}

/**
 * Report a launch the last run's quit recorded (`abandoned-launches.ts`). The
 * class it recorded decides the cause and whether it is the user's own setup,
 * as for a kill. A value that is not a class reads as `not_read`, since
 * anything can edit the file on disk.
 */
export function reportRecordedAbandonedLaunch(tags: LaunchTags): void {
  const recorded = tags.output_class;
  const outputClass: LaunchOutputClass = recorded !== undefined && isLaunchOutputClass(recorded) ? recorded : 'not_read';
  sendClassOfFailure('abandoned', causeOf(outputClass), tags, outputClass);
}

/**
 * The stages that read the head's shim: a launch that never ran, whose agent died
 * at start, or that a person gave up on.
 */
const SHIM_READ_STAGES: ReadonlySet<LaunchStage> = new Set<LaunchStage>(['agent_exited', 'never_started', 'abandoned', 'start_stalled']);

/**
 * Whether what a launch printed can be about a program the head's shim starts: cmd's
 * "cannot find the path", a program that is there and would not start, or a refused
 * term that is nowhere in the typed line.
 */
const SHIM_PROGRAM_CLASSES: ReadonlySet<LaunchOutputClass> = new Set<LaunchOutputClass>(['no_such_file', 'exec_format', 'file_in_use', 'permission_denied']);

function mayNameShimsProgram(outputClass: LaunchOutputClass, tags: LaunchTags): boolean {
  if (SHIM_PROGRAM_CLASSES.has(outputClass)) return true;
  return outputClass === 'command_not_found' && (tags.unrecognized_term === 'shim_program' || tags.unrecognized_term === 'other');
}

/**
 * The command head when it is a `.cmd`, `.bat` or `.ps1` shim on this computer's disk, or
 * null. Off Windows, for a WSL shell or a CLI on a host, it is no file this can read.
 */
function localShimHeadOf(session: ManagedSession): string | null {
  const head = session.agentCliPath;
  if (process.platform !== 'win32' || !head) return null;
  if (session.hostId || session.cliTarget || parseWslShellSpec(session.shell) !== null) return null;
  // A Windows path, read the same way on any host that runs this.
  return path.win32.isAbsolute(head) && isNpmShimCandidate(head) ? head : null;
}

/**
 * What the command head's `.cmd` shim says, for a launch on Windows whose output can
 * be about the shim's own program (`mayNameShimsProgram`). Read now, with one small
 * read of the shim, as `launchRefusal` reads one. Sentry DESKTOP-4Z printed cmd's
 * "cannot find the path" for a 4271-byte line typed whole, so nothing had read the
 * shim, and DESKTOP-76 and 3Q on 0.72.0 a term nowhere in the line.
 *
 * `batch_shim` is the give-up word, or `resolves` for a shim this would start
 * directly. `batch_shim_shape`, `batch_shim_ps1`, `shim_target` and
 * `shim_target_kind` follow it as for a refusal (`batchShimDetailTags`).
 * `shim_program_state` says what is at the program's path now (`shimProgramStateOf`):
 * `whole` after a launch that could not start it is an update that has since ended, and
 * `set_aside` one that was cut short. Fixed words only, never the shim's text or a path.
 * Empty for a head that is not a shim on this disk (`localShimHeadOf`). The shim is read against the
 * environment its launch read it against, main's with the adapter's variables on top.
 */
function batchShimReportTagsOf(session: ManagedSession): Record<string, string> {
  const head = localShimHeadOf(session);
  if (head === null) return {};
  const detail = batchShimGiveUpDetailOf(head, { environment: batchShimEnvironmentOf(session.adapterEnv) });
  const state = shimProgramStateOf(head);
  if (detail === null) return { batch_shim: 'resolves', shim_program_state: state };
  // Why the batch reader gave up says nothing true of a PowerShell script npm did not write.
  if (state === 'unknown' && !isWindowsBatchShim(head)) return { shim_program_state: state };
  return { ...batchShimDetailTags(detail), shim_program_state: state };
}

/**
 * The programs the command head's shim names (`batchShimProgramsOf`), read the first
 * time they are asked for and kept for this classification: `classifiedOutputOf` runs on
 * every check of a pending launch, and nearly all of those never ask.
 */
function shimProgramsReaderOf(session: ManagedSession): () => readonly string[] {
  let programs: readonly string[] | null = null;
  return () => {
    if (programs === null) {
      const head = localShimHeadOf(session);
      programs = head === null ? [] : batchShimProgramsOf(head, { environment: batchShimEnvironmentOf(session.adapterEnv) });
    }
    return programs;
  };
}

/**
 * The class of what a launch printed, with the tags it adds. Output that named
 * no cause says who wrote it, when it can: a shell's refusal of the typed line
 * and an agent that ran and left read the same.
 *
 * Every reader of a launch's output calls this one: the launch report, and
 * `SessionManager.checkPendingLaunchOutput`, which ends a launch early on it. The
 * class and its tags get the same typed line, whether a person typed and the programs
 * the head's shim names, so the tags describe the line that decided. A resuming launch
 * asks its adapter about the conversation it resumed.
 */
export function classifiedOutputOf(session: ManagedSession, rawScrollback: string): { outputClass: LaunchOutputClass; readTags: LaunchTags } {
  const { agentParser, typedLine } = session;
  const typed: TypedInput = {
    typedLine,
    typedLineEcho: session.typedLineEcho,
    commandHead: session.agentCliPath,
    userTyped: session.hasUserInput === true,
    onHost: Boolean(session.hostId),
    shimPrograms: shimProgramsReaderOf(session),
  };
  const outputClass = classifyLaunchOutput(rawScrollback, agentParser, session.resuming ? session.agentSessionId : null, typed);
  return { outputClass, readTags: launchOutputDetailTags(rawScrollback, outputClass, agentParser, typed) };
}

/** What `reportSessionLaunchFailure` takes. */
export interface SessionLaunchFailure {
  session: ManagedSession;
  stage: LaunchStage;
  readOutput: LaunchOutputReader;
  /** More fixed values, such as `ended_by` or the exit code. */
  extraTags?: LaunchTags;
  /** Report only when the output names a cause, for an adapter whose silence proves nothing. */
  onlyWhenIdentified?: boolean;
  /**
   * Whether the shell had an agent under it when the launch was ended, sent as
   * `agent_process`. The report waits for it as it waits for the ring's read.
   * Left out, the report has no such tag.
   */
  agentProcess?: Promise<AgentProcessPresence>;
  /** See `LaunchFailure.unwatched`. */
  unwatched?: boolean;
}

/**
 * Report a session's launch failure, once per session (`launchFailureNoted`). The
 * tags are read now and the ring's read is posted now, ahead of whatever kill
 * comes next, so a caller that ends the session right after loses nothing. An
 * `abandoned` report is the exception: it is sent at the exit, after the kill,
 * so its `readOutput` hands back the read posted at the decision to end. The
 * event goes when the read answers, and `launchOutputRead` holds what it found
 * for the retry to wait on. A read still out when the quit starts is dropped,
 * since nothing sent then would land. `reportStalledStart` reads and judges the same
 * way: a change to the output read or the judge tags here belongs there too.
 */
export function reportSessionLaunchFailure(failure: SessionLaunchFailure): void {
  const { session, stage, readOutput, extraTags, onlyWhenIdentified, agentProcess, unwatched } = failure;
  if (session.launchFailureNoted === true) return;
  session.launchFailureNoted = true;
  // `never_started` says when the shell ran the line and how long the launch was waited on,
  // since both move when it is judged (`launchStartBoundMs`, Sentry DESKTOP-2E).
  const neverStartedTags: LaunchTags = stage === 'never_started' ? { typed_line_s: typedLineTag(session), start_wait_s: startWaitTag(session) } : {};
  const tags = { ...launchTagsOf(session), ...neverStartedTags, ...extraTags };
  // Checked at the judgment, beside the ring's read. With no ring to read the
  // report goes at once, so it takes the last answer instead (`networkAtJudgeTags`).
  const networkAtJudge = readOutput ? networkAtJudgeTags() : null;
  const send = (outputClass: LaunchOutputClass, laterTags: LaunchTags = {}): LaunchOutputClass => {
    if (isShuttingDown()) return outputClass;
    if (onlyWhenIdentified === true && !isIdentifiedFailureClass(outputClass)) return outputClass;
    const judgeTag = networkAtJudge ? {} : networkAtJudgeKnownTag();
    sendClassifiedFailure(session, stage, causeOf(outputClass), { ...tags, ...laterTags, ...networkTagOf(session), ...judgeTag }, outputClass, { outcomeTags: networkAtJudge, unwatched });
    return outputClass;
  };
  const sendOnceRead = (outputClass: LaunchOutputClass, readTags: LaunchTags = {}): LaunchOutputClass | Promise<LaunchOutputClass> => {
    if (!agentProcess) return send(outputClass, readTags);
    return agentProcess.then(
      (presence) => send(outputClass, { ...readTags, agent_process: presence }),
      // report-ok: the host could not list processes (down or restarting). The launch
      // failure is still reported just below, with agent_process as the fixed `unknown`.
      () => send(outputClass, { ...readTags, agent_process: 'unknown' }),
    );
  };
  if (!readOutput) {
    session.launchOutputRead = Promise.resolve(sendOnceRead('not_read'));
    return;
  }
  session.launchOutputRead = readOutput().then(
    (rawScrollback) => {
      const { outputClass, readTags } = classifiedOutputOf(session, rawScrollback);
      return sendOnceRead(outputClass, readTags);
    },
    // report-ok: the host could not hand over the session's output (down or restarting).
    // The launch failure is still reported, with its output class as `unreadable`.
    () => sendOnceRead('unreadable'),
  );
}

/** Agent and screen pairs whose stalled start was counted this run (`countStallOnUserScreen`). */
const stallOnUserScreenCounted = new Set<string>();

/**
 * Count a stalled start whose output named a screen its user answers (a trust prompt, a
 * bypass warning), in place of a report. Logged each time, sent to usage analytics once
 * per agent and screen per run.
 */
function countStallOnUserScreen(agent: string, sessionId: string, screen: AgentStartupScreen): void {
  console.warn(`[AGENT-LAUNCH] ${agent} stopped at its ${screen} screen as session ${sessionId.slice(0, 8)} started, so nothing is reported.`);
  const key = `${agent}:${screen}`;
  if (stallOnUserScreenCounted.has(key)) return;
  stallOnUserScreenCounted.add(key);
  trackEvent('app_error', {
    source: 'agent_launch',
    message: 'An agent start stopped at a startup screen its user answers',
    reason: 'start_stalled_on_user_screen',
    agent,
    startup_screen: screen,
    platform: process.platform,
  });
}

/**
 * A start that did not reach the agent's input box in its wait, and stays up for the person
 * to answer whatever holds it (a Design agent's, `launchDesignAgent`). Judged here, at the
 * stall, once per session (`launchFailureNoted`): before this, nothing reported until a kill
 * minutes later, which sent `abandoned`, read the launcher after the session's folder was
 * gone and named no screen (Sentry DESKTOP-2J on 0.73.1).
 *
 * Output that names a screen its user answers is counted, not sent
 * (`countStallOnUserScreen`). Anything else goes as `start_stalled`, at `error`, since the
 * user was told the start is waiting on them, with `resumed` and what the output read.
 * `agent_started` says whether the agent reported its start. Claude does not while a screen
 * it draws first is up, so `yes` is an agent at its input box that Kangentic did not
 * recognize, or one that opened a prompt after its start. `renderer_from` says where its
 * renderer choice was read (Sentry DESKTOP-93).
 * The latch silences the `abandoned` and `agent_exited` reports the same session could
 * make later. The read and its judgment follow `reportSessionLaunchFailure`: a change to
 * one's output read or judge tags belongs in the other too.
 */
export function reportStalledStart(session: ManagedSession, readOutput: LaunchOutputReader, unwatched: boolean): void {
  if (session.launchFailureNoted === true) return;
  session.launchFailureNoted = true;
  const tags: LaunchTags = {
    ...launchTagsOf(session),
    resumed: session.resuming === true ? 'yes' : 'no',
    agent_started: observedTag(session.agentStartObservedAt),
    ...rendererTagsOf(session),
  };
  const networkAtJudge = readOutput ? networkAtJudgeTags() : null;
  const judge = (outputClass: LaunchOutputClass, readTags: LaunchTags = {}): LaunchOutputClass => {
    if (isShuttingDown()) return outputClass;
    const screen = outputClass === 'startup_screen' ? readTags.startup_screen : undefined;
    if (isAgentStartupScreen(screen)) {
      countStallOnUserScreen(tags.agent, session.id, screen);
      return outputClass;
    }
    const judgeTag = networkAtJudge ? {} : networkAtJudgeKnownTag();
    sendClassifiedFailure(session, 'start_stalled', causeOf(outputClass), { ...tags, ...readTags, ...networkTagOf(session), ...judgeTag }, outputClass, { outcomeTags: networkAtJudge, unwatched });
    return outputClass;
  };
  if (!readOutput) {
    session.launchOutputRead = Promise.resolve(judge('not_read'));
    return;
  }
  session.launchOutputRead = readOutput().then(
    (rawScrollback) => {
      const { outputClass, readTags } = classifiedOutputOf(session, rawScrollback);
      return judge(outputClass, readTags);
    },
    // report-ok: the host could not hand over the session's output (down or restarting).
    // The stall is still reported, with its output class as `unreadable`.
    () => judge('unreadable'),
  );
}

/** A retry worked. Sent once, so a recovered failure still shows in Sentry. */
export function reportLaunchRecovered(session: ManagedSession): void {
  if (session.retryRecoveryNoted === true) return;
  session.retryRecoveryNoted = true;
  const error = new Error('Agent launch recovered on retry');
  error.name = 'AgentLaunchRecoveredError';
  reportLaunchFailure({
    stage: 'never_started',
    cause: 'recovered',
    // Sent at once, as before: the retry's own spawn check usually still stands.
    tags: { ...launchTagsOf(session), ...networkTagOf(session), ...networkAtJudgeKnownTag(), typed_line_s: typedLineTag(session), retry: 'recovered' satisfies LaunchRetryTag },
    sessionLabel: session.id.slice(0, 8),
    error,
    messageIsFixed: true,
    // report-warning: the retry started the agent, so the user saw a working start.
    level: 'warning',
  });
}

/**
 * Says what became of a failed launch's retry (Sentry DESKTOP-7D, whose report could not tell a
 * retry that was skipped from one nobody saw). A second event, since the launch's own report is sent
 * before the retry is decided, and holding it would lose it to a quit.
 *
 * The launch's tags are taken here, before the pause: a retry's spawn drops the failed row. The word
 * waits for the launch's output read, so `output_class` is the one its own report sent. A cause that
 * is the user's own setup sends nothing, as its launch report does not.
 */
export function launchRetryReporterOf(session: ManagedSession): (outcome: LaunchRetryOutcome) => void {
  const tags: LaunchTags = { ...launchTagsOf(session), ...networkTagOf(session), typed_line_s: typedLineTag(session) };
  return (outcome) => {
    void (session.launchOutputRead ?? Promise.resolve<LaunchOutputClass>('not_read')).then((outputClass) => {
      if (isShuttingDown() || isUserSetupFailureClass(outputClass)) return;
      reportLaunchFailure({
        stage: 'retry_outcome',
        cause: outcome,
        tags: { ...tags, output_class: outputClass, retry: outcome satisfies LaunchRetryTag },
        sessionLabel: session.id.slice(0, 8),
        // report-warning: the failed launch already sent its own error, and this only says what followed.
        level: 'warning',
      });
    }).catch((reportError: unknown) => {
      // report-ok: the reporter itself threw, so there is nothing left to report through.
      // The launch failure this follows was already reported.
      console.warn('[AGENT-LAUNCH] A retry report failed:', reportError);
    });
  };
}

/**
 * A renderer that stays open never got its terminal port. Its terminals show
 * history and take no keystroke, and nothing else says so.
 */
export function reportPtyPortFailure(): void {
  reportLaunchFailure({ stage: 'pty_port', cause: 'not_delivered', tags: {} });
}

/** Agents whose session id was never captured this run, and those captured late. */
const neverCapturedSessionIdAgents = new Set<string>();
const lateSessionIdAgents = new Set<string>();
/** Agents whose late id this run was counted because the OS did not run the pty host (`countLateIdHostNotScheduled`). */
const lateIdHostNotScheduledAgents = new Set<string>();

/**
 * The pty host's scheduling mark taken at each session's spawn, where its capture
 * window opens. Keyed on the row, so a session that gives its id on time leaves
 * nothing behind.
 */
const captureWindowHostMarks = new WeakMap<ManagedSession, HostSchedulingGapMark>();

/**
 * Mark where a session's capture window opens, at its spawn, so a late id can ask
 * whether the OS stopped running the pty host inside it (`settledHostGapSince`). On a
 * Mac in the background the host and the shell it started go unscheduled for 4 to
 * 15 s at a time, App Nap's activity held or not (Sentry DESKTOP-4C on 0.69.0).
 *
 * No mark for a session on an SSH host, so its report says `unknown`. Its agent
 * runs on the host, which this computer's pty host does not stop, and a few
 * seconds of local gaps delay its id in transit by no more than that.
 */
export function noteSessionIdCaptureWindowOpened(session: ManagedSession): void {
  if (typeof session.hostId === 'string') return;
  captureWindowHostMarks.set(session, hostSchedulingGap.mark());
}

/**
 * Count a late id whose window held a host scheduling gap, in place of its report.
 * Logged each time, sent to usage analytics once per agent per run, and it spends
 * no late report, so a late id with no gap later in the run still reports. An
 * agent whose late report was already sent never gets here: the outcome returns
 * on its latch before the gap is read.
 *
 * Known cost: on a Mac hidden for hours, a window of one to five minutes almost
 * always holds one such line, so `yes` says the host was not run at some point in
 * the window, not that this is what held the id. A real capture defect on that
 * machine is counted here and not reported.
 */
function countLateIdHostNotScheduled(agent: string, sessionId: string): void {
  console.warn(`[session-manager] ${agent} gave its session ID late for session ${sessionId.slice(0, 8)}: the OS did not run the pty host in its window, so nothing is reported.`);
  if (lateIdHostNotScheduledAgents.has(agent)) return;
  lateIdHostNotScheduledAgents.add(agent);
  trackEvent('app_error', {
    source: 'agent_session_id',
    message: 'An agent session id came late while the OS did not run the pty host',
    reason: 'late_id_host_not_scheduled',
    agent,
    platform: process.platform,
  });
}

/** Agent and screen pairs whose session id waited behind a screen the user answers, counted this run (`countIdBehindUserScreen`). */
const idBehindUserScreenCounted = new Set<string>();

/**
 * Count a late or missing id that waited behind a startup screen the user answers
 * (`screenWaitingOnUser`), in place of its report. Logged each time, sent to usage
 * analytics once per agent and screen per run, so a screen that keeps holding starts
 * still shows up as a number with nothing filed as a defect (Sentry DESKTOP-4C on 0.73.1).
 */
function countIdBehindUserScreen(agent: string, sessionId: string, screen: AgentStartupScreen, outcomeKind: SessionIdCaptureOutcome['kind']): void {
  const gave = outcomeKind === 'late' ? 'gave its session ID late' : 'gave no session ID';
  console.warn(`[session-manager] ${agent} ${gave} for session ${sessionId.slice(0, 8)}: it waited on a ${screen} screen before its first turn, so nothing is reported.`);
  const key = `${agent}:${screen}`;
  if (idBehindUserScreenCounted.has(key)) return;
  idBehindUserScreenCounted.add(key);
  trackEvent('app_error', {
    source: 'agent_session_id',
    message: 'An agent session id waited behind a startup screen its user answers',
    reason: 'id_behind_user_screen',
    agent,
    startup_screen: screen,
    platform: process.platform,
  });
}

/** Agents whose late id landed with its first prompt, counted this run (`countIdWithFirstPrompt`). */
const idWithFirstPromptAgents = new Set<string>();

/**
 * Count a late id that landed with its session's first prompt (`landedWithFirstPrompt`), in
 * place of its report: the agent's start or first turn was slow and the capture was not
 * (Sentry DESKTOP-4J, and DESKTOP-4C on 0.73.1). Logged each time, sent to usage analytics
 * once per agent per run, with how slow the start was, so a machine or an agent version that
 * keeps starting slowly still shows up as a number.
 */
function countIdWithFirstPrompt(agent: string, sessionId: string, captureTags: Record<string, string>): void {
  console.warn(`[session-manager] ${agent} gave its session ID late for session ${sessionId.slice(0, 8)}, with its first prompt: its start was slow, so nothing is reported.`);
  if (idWithFirstPromptAgents.has(agent)) return;
  idWithFirstPromptAgents.add(agent);
  trackEvent('app_error', {
    source: 'agent_session_id',
    message: 'An agent session id came late, with the first prompt of its session',
    reason: 'id_with_first_prompt',
    agent,
    opening_prompt: captureTags.opening_prompt,
    typed_line_s: captureTags.typed_line_s,
    captured_after_s: captureTags.captured_after_s,
    platform: process.platform,
  });
}

/** What each kind of session-id outcome sends: the latch it spends, its error name, fingerprint head and level. */
const SESSION_ID_OUTCOME_REPORTS: Record<SessionIdCaptureOutcome['kind'], {
  latch: Set<string>;
  errorName: string;
  message: string;
  fingerprintHead: string;
  level: HandledReportLevel;
}> = {
  late: {
    latch: lateSessionIdAgents,
    errorName: 'AgentSessionIdCapturedLateError',
    message: 'Agent session id captured late',
    fingerprintHead: 'agent-session-id-captured-late',
    // report-warning: the id arrived and the session runs; only its timing was off.
    level: 'warning',
  },
  never: {
    latch: neverCapturedSessionIdAgents,
    errorName: 'AgentSessionIdNotCapturedError',
    message: 'Agent session id not captured',
    fingerprintHead: 'agent-session-id-not-captured',
    // A later resume of this session cannot find its conversation.
    level: 'error',
  },
};

/** The longest a session-id report waits on the agent's own store check. */
const STORE_EVIDENCE_WAIT_MS = 2_000;
/**
 * The longest it waits on the agent's login check, which can run the CLI
 * (`codex login status`, stopped by its adapter at 20 s). Counted from the
 * window, where the check starts, so an outcome minutes later waits on nothing.
 */
const LOGIN_EVIDENCE_WAIT_MS = 25_000;

/** The longest a session-id report waits on the agent's hook-load check, which reads one small file. */
const HOOK_LOAD_EVIDENCE_WAIT_MS = 2_000;

const STORE_EVIDENCE_ANSWERS: ReadonlySet<SessionIdStoreEvidence> = new Set<SessionIdStoreEvidence>(['present', 'absent']);
const LOGIN_EVIDENCE_ANSWERS: ReadonlySet<SessionIdLoginEvidence> = new Set<SessionIdLoginEvidence>(['signed_in', 'signed_out']);
const HOOK_LOAD_EVIDENCE_ANSWERS: ReadonlySet<SessionIdHookLoadEvidence> = new Set<SessionIdHookLoadEvidence>(['events', 'setup', 'none', 'replaced']);

/**
 * A session past the capture window: its facts at the window, the store and
 * login checks started then, and its row, for the facts read when the outcome
 * is known.
 */
interface PendingSessionIdReport {
  agent: string;
  tags: Record<string, string>;
  storeEvidence: Promise<SessionIdStoreEvidence>;
  /** Asked again when a never-captured session settles: a conversation made after the window is no miss of ours. */
  storeCheck: (() => Promise<SessionIdStoreEvidence>) | null;
  loginEvidence: Promise<SessionIdLoginEvidence>;
  nodeEvidence: Promise<NodeOnPathEvidence>;
  /**
   * Asked again at the outcome, whose answer wins: a hook layer that loaded after
   * the window still loaded.
   */
  hookLoadCheck: ((phase: SessionIdHookLoadPhase) => Promise<SessionIdHookLoadEvidence>) | null;
  /**
   * The same check at the window, while the session's folder surely exists. The
   * outcome falls back to it when its own read says `unknown`: a removal deletes
   * the folder in the same tick that settles the outcome, before that read runs.
   */
  hookLoadAtWindow: Promise<SessionIdHookLoadEvidence | 'unknown'>;
  /** The agent makes its conversation at the first prompt (`sessionId.conversationStartsAtFirstPrompt`). */
  conversationStartsAtFirstPrompt: boolean;
  /** Kept past a removal from the registry: the prompt, run and exit times are read off it at the outcome. */
  session: ManagedSession;
  /**
   * What the session had printed by the window, read and classified then. A late
   * id arrives minutes on, when the screen that held the agent is gone (Sentry
   * DESKTOP-4C). Only the class and its tags are kept, never the ring's text, which
   * is up to the scrollback cap for every session until its outcome. It is the
   * answer unless the shell ran the typed line after the window (`afterLine`).
   */
  printAtWindow: Promise<SessionIdPrint>;
  /** The shell had run the typed line by the window (`agentOutputAt`), so its read saw the agent. */
  lineRanByWindow: boolean;
  /** The session's output, for a read after the line ran. */
  readOutput: LaunchOutputReader;
  /**
   * The read a capture window after the typed line ran, for a shell that ran it
   * after the window (`noteTypedLineRan`). A zsh that took 58 s to run the line
   * was read at 30 s as a shell still loading, and the agent's screen was never
   * looked at (Sentry DESKTOP-4C on 0.67.0).
   */
  afterLine: Promise<SessionIdPrint> | null;
  afterLineTimer: ReturnType<typeof setTimeout> | null;
  /** The pty host's scheduling mark from the spawn (`noteSessionIdCaptureWindowOpened`), or null with none. */
  hostGapMark: HostSchedulingGapMark | null;
}

/** When the output a capture report carries was read (`output_read`). */
type OutputReadMoment = 'window' | 'after_line' | 'at_outcome';

/** A classified print, with when it was read and whether a prompt had reached the agent by then. */
interface SessionIdPrint extends ClassifiedPrint {
  outputRead: OutputReadMoment;
  /** A screen shown after a prompt held no opening (`screenWaitingOnUser`). */
  promptAtRead: boolean;
  /**
   * Kangentic had stopped the session before this read (`endedOnItsOwn` false). A stop types the
   * agent's exit sequence into a young session, so a shell prompt after it is the stop's doing,
   * not the agent's own end (`exitedAtPrintWithNoConversation`).
   */
  stoppedAtRead: boolean;
  /**
   * The window's class, kept beside a read at the outcome that replaced it for a
   * launch whose line never ran (`readsAtOutcome`), sent as `window_output_class`.
   */
  windowOutputClass?: LaunchOutputClass;
}

/** Read and classify the session's output now. Never rejects. */
function readSessionIdPrint(session: ManagedSession, readOutput: LaunchOutputReader, outputRead: OutputReadMoment): Promise<SessionIdPrint> {
  const promptAtRead = typeof session.promptObservedAt === 'number';
  const stoppedAtRead = !endedOnItsOwn(session);
  return readPrintedOutput(readOutput).then((output) => ({ ...classifiedPrintOf(session, output), outputRead, promptAtRead, stoppedAtRead }));
}

/**
 * For a session held past the window before its shell ran the typed line, read
 * its output a capture window after the line ran, when the agent has had as long
 * to draw as the window gives any launch. Once per held report. The timer is
 * unref'd and checks the report is still held, since the outcome may come first
 * (`settledSessionIdPrint` cancels it).
 */
function armAfterLineRead(session: ManagedSession, lineRanAt: number): void {
  const pending = pendingSessionIdReports.get(session.id);
  if (!pending || pending.lineRanByWindow || pending.afterLine || pending.afterLineTimer !== null) return;
  const timer = setTimeout(() => {
    pending.afterLineTimer = null;
    if (pendingSessionIdReports.get(session.id) !== pending || isShuttingDown()) return;
    pending.afterLine = readSessionIdPrint(session, pending.readOutput, 'after_line');
  }, Math.max(0, lineRanAt + SESSION_ID_CAPTURE_WINDOW_MS - Date.now()));
  timer.unref?.();
  pending.afterLineTimer = timer;
}

/** Stop a pending after-line read that has not started. */
function cancelAfterLineRead(pending: PendingSessionIdReport): void {
  if (pending.afterLineTimer === null) return;
  clearTimeout(pending.afterLineTimer);
  pending.afterLineTimer = null;
}

/**
 * The print a capture report carries, settled at the outcome. The read after the
 * line if it ran. For a line that ran after the window but whose read was still
 * waiting (`waitingForLineRead`), a read now (`at_outcome`): what the agent drew
 * since beats a shell still loading. A never-captured launch whose line never ran
 * and whose agent showed no sign of its own (`readsAtOutcome`) is read now too, so
 * the report says what the shell showed at the outcome. That print keeps the
 * window's class beside it, since Sentry DESKTOP-36 on 0.69.0 carried only the
 * window's. Every other session keeps the window's read. That includes a shell
 * whose handoff clear is never recognized and whose agent did show a sign: its
 * `agentOutputAt` is never set, and the window is the moment #1260 picked. A
 * later read that found no ring (the host restarted since) falls back to the
 * window's.
 */
function settledSessionIdPrint(pending: PendingSessionIdReport, waitingForLineRead: boolean, readAtOutcome: boolean): Promise<SessionIdPrint> {
  const readsNow = !pending.afterLine && (waitingForLineRead || readAtOutcome);
  const laterRead = pending.afterLine ?? (readsNow ? readSessionIdPrint(pending.session, pending.readOutput, 'at_outcome') : null);
  if (!laterRead) return pending.printAtWindow;
  const keepsWindowClass = readsNow && readAtOutcome;
  return laterRead.then((print) => {
    if (print.outputClass === 'not_read' || print.outputClass === 'unreadable') return pending.printAtWindow;
    if (!keepsWindowClass) return print;
    return pending.printAtWindow.then((printAtWindow) => ({ ...print, windowOutputClass: printAtWindow.outputClass }));
  });
}

/**
 * True for a never-captured launch whose shell never ran the typed line by
 * Kangentic's measure and whose agent showed no sign of its own
 * (`typedLineUnseen`): its print is read again at the outcome.
 * However it settled: a removed or paused row's report says what its shell
 * showed last too. `mayHaveNeverRanAtCeiling` narrows it to the ceiling.
 */
function readsAtOutcome(session: ManagedSession, outcome: SessionIdCaptureOutcome): boolean {
  return outcome.kind === 'never' && typedLineUnseen(session);
}

/** From the spawn to the shell running the typed line, as a bucket, or `not_run`. */
function typedLineTag(session: ManagedSession): string {
  const startedAtMs = Date.parse(session.startedAt);
  if (typeof session.agentOutputAt !== 'number' || !Number.isFinite(startedAtMs)) return 'not_run';
  return secondsBucket(Math.max(0, session.agentOutputAt - startedAtMs));
}

const pendingSessionIdReports = new Map<string, PendingSessionIdReport>();

/** Whether the moment was recorded, as `yes` or `no`. */
function observedTag(timestamp: number | null | undefined): string {
  return typeof timestamp === 'number' ? 'yes' : 'no';
}

const OPENING_PROMPT_TAGS: ReadonlySet<string> = new Set<OpeningPromptDelivery>(['command_line', 'typed', 'none']);

/** How the opening prompt was delivered, or `unknown`: a value from anywhere else never reaches a tag. */
function openingPromptTag(delivery: unknown): string {
  return typeof delivery === 'string' && OPENING_PROMPT_TAGS.has(delivery) ? delivery : 'unknown';
}

const SESSION_ID_CREATION_TAGS: ReadonlySet<string> = new Set<SessionIdCreationOutcome>(
  ['ok', 'failed', 'timeout', 'no_id', 'aborted', 'not_asked'],
);

/** How the launch got the conversation id before it ran, or `unknown`: a value from anywhere else never reaches a tag. */
function sessionIdCreationTag(outcome: unknown): string {
  return typeof outcome === 'string' && SESSION_ID_CREATION_TAGS.has(outcome) ? outcome : 'unknown';
}

const CAPTURE_SOURCE_TAGS: ReadonlySet<string> = new Set(SESSION_ID_CAPTURE_SOURCES);

/** The path that delivered a late id, or `unknown`: a value from anywhere else never reaches a tag. */
function captureSourceTag(source: unknown): string {
  return typeof source === 'string' && CAPTURE_SOURCE_TAGS.has(source) ? source : 'unknown';
}

/** Whether a bare `node` resolves where the session's hooks would look for it (`HookNodeState`). */
type NodeOnPathEvidence = HookNodeState;

/** The longest the `node` lookup may take before it reads `unknown`. */
const NODE_EVIDENCE_WAIT_MS = 2_000;

/**
 * Whether a bare `node` resolves on main's PATH, the one a local session's shell
 * starts from. The command hooks Kangentic installs start the event bridge as
 * `node <bridge>` (OpenCode's plugin runs inside OpenCode and needs none), and
 * agy runs a hook whose program is missing silently (measured on 1.5.13), so
 * with no node no hook reaches Kangentic and an agent that makes its id at
 * its first turn gives it only in its output (Sentry DESKTOP-4J: an agy id
 * minutes late, with no SessionStart seen, on an install whose Codex sessions
 * missed their ids too). `unknown` for a session whose hooks run somewhere
 * else, in a WSL distro or on a host, and for a lookup that fails or overruns.
 * A session stamped at its spawn (`nodeOnPathAtSpawn`) answers with that stamp, so
 * this report and the launch reports agree, `login_shell` included: the node a Git
 * Bash login profile added (`hook-node.ts`). One installed after Kangentic started
 * reads `no` there and may still run the hooks, so `no` is a hint rather than proof.
 * A node that only a PowerShell profile adds does not reach Claude's hooks, which run
 * in Git Bash (DESKTOP-76).
 */
function nodeOnPathEvidence(session: ManagedSession): Promise<NodeOnPathEvidence> {
  if (session.hostId || session.cliTarget || parseWslShellSpec(session.shell) !== null) return Promise.resolve('unknown');
  const stamped = session.nodeOnPathAtSpawn;
  // A spawn stamped `unknown` (its lookup still running) asks the live lookup below instead.
  if (stamped !== undefined && stamped !== 'unknown') return Promise.resolve(stamped);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), NODE_EVIDENCE_WAIT_MS);
    timer.unref?.();
  });
  const lookup = which('node', { nothrow: true }).then(
    (found): NodeOnPathEvidence => (found ? 'yes' : 'no'),
    // report-ok: a failed lookup is reported as the fixed value `unknown`.
    (): NodeOnPathEvidence => 'unknown',
  );
  return Promise.race([lookup, timeout]).finally(() => clearTimeout(timer));
}

/** One of the agent's own checks, bounded, and `unknown` for anything but an answer it may give. */
function boundedEvidence<Evidence extends string>(
  check: (() => Promise<Evidence>) | null,
  answers: ReadonlySet<Evidence>,
  waitMs: number,
): Promise<Evidence | 'unknown'> {
  if (!check) return Promise.resolve('unknown');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), waitMs);
    timer.unref?.();
  });
  const answer = Promise.resolve()
    .then(check)
    .then(
      (evidence): Evidence | 'unknown' => (answers.has(evidence) ? evidence : 'unknown'),
      // report-ok: a failed check is reported as the fixed value `unknown`.
      (): 'unknown' => 'unknown',
    );
  return Promise.race([answer, timeout]).finally(() => clearTimeout(timer));
}

/**
 * No capture path found the agent's own session id within the diagnostic window
 * (`SessionIdManager`). Nothing is reported yet: an id can still arrive, and a
 * report that cannot tell late from never (Sentry DESKTOP-36, DESKTOP-3A) says
 * nothing. Taken now, while the row exists, and sent by
 * `reportSessionIdCaptureOutcome` once the outcome is known. The agent's store
 * check (`sessionId.storeEvidence`) and login check (`sessionId.loginEvidence`)
 * start now too, as close to the miss as can be. Its hook-load check
 * (`sessionId.hookLoadEvidence`) runs now and again at the outcome, whose answer
 * wins unless it is `unknown`. Its output is read now too, and read again after
 * the typed line runs when the shell has not run it yet (`armAfterLineRead`). An
 * agent that already sent both kinds this run is not held, and no check runs:
 * neither outcome could send anything.
 */
export function noteSessionIdCaptureWindowPassed(
  session: ManagedSession,
  storeCheck: (() => Promise<SessionIdStoreEvidence>) | null,
  loginCheck: (() => Promise<SessionIdLoginEvidence>) | null = null,
  hookLoadCheck: ((phase: SessionIdHookLoadPhase) => Promise<SessionIdHookLoadEvidence>) | null = null,
  options: { conversationStartsAtFirstPrompt?: boolean; readOutput?: LaunchOutputReader } = {},
): void {
  const agent = agentTag(session.agentName);
  if (neverCapturedSessionIdAgents.has(agent) && lateSessionIdAgents.has(agent)) return;
  const readOutput = options.readOutput ?? null;
  // A report this one replaces never settles, so its after-line read never runs.
  const replaced = pendingSessionIdReports.get(session.id);
  if (replaced) cancelAfterLineRead(replaced);
  pendingSessionIdReports.set(session.id, {
    // Posted now: by a late id's outcome the agent has drawn over whatever held it.
    // A shell that has not run the typed line yet is read again after it does.
    printAtWindow: readSessionIdPrint(session, readOutput, 'window'),
    lineRanByWindow: typeof session.agentOutputAt === 'number',
    readOutput,
    afterLine: null,
    afterLineTimer: null,
    hostGapMark: captureWindowHostMarks.get(session) ?? null,
    agent,
    tags: {
      agent_cli_version: cliVersionTag(session.agentCliVersion),
      start_path: session.startPath ?? 'board',
      shell: shellLabelOf(session.shell),
      opening_prompt: openingPromptTag(session.openingPrompt),
      create_chat: sessionIdCreationTag(session.sessionIdCreation),
      // A line the agent's hooks wrote, never a stand-in the PTY or the engine pushed.
      hook_seen: observedTag(session.agentHookLineAt),
      agent_started: observedTag(session.agentStartObservedAt),
      first_output: observedTag(session.firstOutputAt),
      ...hookTrustTagsOf(session),
      ...folderTrustTagsOf(session),
      ...pluginMajorTagsOf(session),
    },
    storeEvidence: boundedEvidence(storeCheck, STORE_EVIDENCE_ANSWERS, STORE_EVIDENCE_WAIT_MS),
    storeCheck,
    loginEvidence: boundedEvidence(loginCheck, LOGIN_EVIDENCE_ANSWERS, LOGIN_EVIDENCE_WAIT_MS),
    nodeEvidence: nodeOnPathEvidence(session),
    hookLoadCheck,
    hookLoadAtWindow: boundedEvidence(hookLoadCheck ? () => hookLoadCheck('window') : null, HOOK_LOAD_EVIDENCE_ANSWERS, HOOK_LOAD_EVIDENCE_WAIT_MS),
    conversationStartsAtFirstPrompt: options.conversationStartsAtFirstPrompt === true,
    session,
  });
}

/**
 * True when a session's missing or late id is the user's own setup and
 * nothing a capture path could fix: its CLI holds no login and no one's prompt
 * reached it. A signed-out CLI can open on its sign-in screen, which draws a
 * frame (so the agent reads as having run) and never makes a conversation.
 * Measured on Codex 0.163.0, and the shape of Sentry DESKTOP-36's recurrence.
 *
 * A never-captured session also needs a store that is not `present`, because
 * a CLI can answer "not logged in" and still work, on a key in its environment
 * or a model provider of its own. That one takes prompts and writes its store,
 * and its miss still reports, with `login` saying what the CLI answered.
 *
 * A late id needs no store fact. The id itself proves the conversation came
 * after the window, where the login check found the CLI signed out, so the
 * delay is the sign-in. And the store is no evidence there: Codex answers
 * `present` whenever a rollout folder for today or yesterday exists, so any
 * earlier run that day says so (Sentry DESKTOP-4C on 0.62.0: a Codex with its
 * prompt on the command line, signed out at the window, whose id came by the
 * hook one to five minutes later). That has a known cost. A CLI that works
 * signed out, sees no prompt and captures its id late goes unreported, since
 * nothing on record tells it apart from a sign-in.
 */
function explainedBySignedOutCli(
  session: ManagedSession,
  outcomeKind: SessionIdCaptureOutcome['kind'],
  login: SessionIdLoginEvidence,
  idStore: SessionIdStoreEvidence,
): boolean {
  if (login !== 'signed_out' || typeof session.promptObservedAt === 'number') return false;
  return outcomeKind === 'late' || idStore !== 'present';
}

function isAgentStartupScreen(value: string | undefined): value is AgentStartupScreen {
  return (AGENT_STARTUP_SCREENS as readonly string[]).includes(value ?? '');
}

/**
 * The screen a late or missing id waited behind, when it explains the wait: the
 * output the report carries names a startup screen, no prompt had reached the
 * agent by that read (`promptAtRead`),
 * and the adapter says the screen waits on the user and is none Kangentic tries to
 * stop (`startupScreenWaitsOnUser`), given the spawn's own hook trust. Codex's model
 * migration notice is one (Sentry DESKTOP-4C late, DESKTOP-36 never on 0.66.0), and
 * its hooks review once Codex confirmed it trusts Kangentic's hooks (DESKTOP-4C on
 * 0.73.1). Null for anything else, which still reports.
 */
function screenWaitingOnUser(session: ManagedSession, print: ClassifiedPrint, promptAtRead: boolean): AgentStartupScreen | null {
  if (promptAtRead || print.outputClass !== 'startup_screen') return null;
  const screen = print.readTags.startup_screen;
  if (!isAgentStartupScreen(screen)) return null;
  const waits = session.agentParser?.startupScreenWaitsOnUser?.(screen, { hookTrust: session.hookTrust ?? null });
  return waits === true ? screen : null;
}

/**
 * The store answer a never-captured session is judged on. The window's read is
 * five minutes old by the ceiling, and an agent that makes its conversation at
 * its first turn may have made it since, so the check is asked again. A read
 * that gives no answer falls back to the window's only when that one said
 * `present`: a stale `absent` is never carried over a read that failed, since
 * `absent` is what drops a report.
 */
async function settleTimeStoreEvidence(pending: PendingSessionIdReport): Promise<SessionIdStoreEvidence> {
  if (!pending.storeCheck) return pending.storeEvidence;
  const [atWindow, now] = await Promise.all([
    pending.storeEvidence,
    boundedEvidence(pending.storeCheck, STORE_EVIDENCE_ANSWERS, STORE_EVIDENCE_WAIT_MS),
  ]);
  if (now !== 'unknown') return now;
  return atWindow === 'present' ? 'present' : 'unknown';
}

/**
 * True for a never-captured session that was never used: no opening prompt, none
 * seen, and either of two facts.
 *
 * - **The store holds no conversation made since its spawn.** An agent that
 *   makes its conversation at its first turn has none and so no id until someone
 *   types, which no capture path could fix (Sentry DESKTOP-36 on 0.62.0: a
 *   Command Terminal Codex, signed in, that no one typed into for five minutes).
 *   A session where someone typed and the hook was lost has a conversation on
 *   disk and reads `present`, so it still reports.
 * - **A session nobody typed into, for such an agent.** The store can read
 *   `present` for someone else's conversation: Codex counts any rollout in the
 *   same folder made since the spawn that no session of this run claimed, so a
 *   Codex outside Kangentic in that folder, or a sibling that missed its id too,
 *   makes an untouched session look used (DESKTOP-36 on 0.65.0: a Command
 *   Terminal Codex 0.169.0 closed 100 s in with no keystroke on its trail, and a
 *   board task Codex 0.172.0 that startup recovery started with no prompt, among
 *   five Codex launches in one burst, both `id_store=present`). `hasUserInput` is
 *   the direct fact: any key or paste sets it, and a resumed terminal starts with
 *   it. A board session also needs `hasSystemSubmit` unset, because a column's
 *   command typed as keystrokes is the system's and never sets `hasUserInput`. A
 *   Command Terminal (`transient`) is judged on `hasUserInput` alone.
 *   Only for an agent that declares `conversationStartsAtFirstPrompt`: one that
 *   makes its conversation at launch (Claude) has a real miss when its store
 *   reads `present`.
 *
 * The caller has already sent a death at start to the launch report, which asks
 * the same question of the same facts.
 */
function explainedByUnusedSession(
  pending: Pick<PendingSessionIdReport, 'session' | 'conversationStartsAtFirstPrompt'>,
  outcomeKind: SessionIdCaptureOutcome['kind'],
  idStore: SessionIdStoreEvidence | 'unknown',
): boolean {
  const session = pending.session;
  if (outcomeKind !== 'never' || session.openingPrompt !== 'none' || typeof session.promptObservedAt === 'number') return false;
  if (idStore === 'absent') return true;
  if (session.hasUserInput === true || !pending.conversationStartsAtFirstPrompt) return false;
  // A Command Terminal is judged on `hasUserInput` alone.
  if (session.transient === true) return true;
  // A board session also needs no system submit, because a column's auto_command typed as
  // keystrokes is the system's and never sets `hasUserInput`.
  return session.hasSystemSubmit !== true;
}

/**
 * How long a late capture waits for the prompt that started it, or for the
 * first output that carried it. An agent that makes its conversation at the
 * first prompt gives the id in its SessionStart hook, and main reads a batch's
 * ids ahead of its events (`onEventsParsed`), so at the capture the prompt of
 * the same turn is not on the row yet, and may sit in the next batch. An id
 * read from the output and the host's `agentOutput` event come from the same
 * chunk, and either can reach main first.
 */
const LATE_EVIDENCE_SETTLE_MS = 2_000;

/**
 * Resolves once what can still land for a late capture has had its chance: the
 * first prompt of a session, and the first output of a session whose id the
 * output gave. A session with no word on its opening prompt is not waited for,
 * and neither is a prompt that could change nothing, for an id already on time
 * by the output.
 */
function lateEvidenceSettled(session: ManagedSession, capturedBy: SessionIdCaptureSource, capturedAt: number): Promise<void> {
  const promptPending = session.openingPrompt !== undefined
    && typeof session.promptObservedAt !== 'number'
    && !(session.openingPrompt !== 'none' && capturedOnTimeByOutput(session, capturedAt));
  const outputPending = capturedBy === 'output' && typeof session.agentOutputAt !== 'number';
  if (!promptPending && !outputPending) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, LATE_EVIDENCE_SETTLE_MS);
    timer.unref?.();
  });
}

/**
 * True for a late capture that is on time once it is counted from the prompt:
 * a session started with no opening prompt, whose first real prompt came no
 * more than the capture window before the id, or with it. Such an agent may
 * have no conversation, and so no id, until someone types (Sentry DESKTOP-4C: a
 * Codex terminal whose first prompt came minutes in was counted late against
 * its spawn). An agent with no prompt event of its own never has one on the
 * row, so it is never on time here.
 */
function capturedOnTime(session: ManagedSession, capturedAt: number): boolean {
  if (session.openingPrompt !== 'none' || typeof session.promptObservedAt !== 'number') return false;
  return capturedAt - session.promptObservedAt <= SESSION_ID_CAPTURE_WINDOW_MS;
}

/** An id this close after its session's first prompt came with that prompt's turn: `after_prompt_s` `<1`. */
const ID_WITH_FIRST_PROMPT_MS = 1_000;

/**
 * True for a late id that landed with its session's first prompt, however that
 * prompt was delivered. An agent that makes its conversation at its first turn
 * has no id before it, so no capture path could have been faster, and what was
 * slow is the agent's start or first turn. The prompt may reach the row up to
 * the settle after the id (`LATE_EVIDENCE_SETTLE_MS`).
 */
function landedWithFirstPrompt(session: ManagedSession, capturedAt: number): boolean {
  if (typeof session.promptObservedAt !== 'number') return false;
  const afterPromptMs = capturedAt - session.promptObservedAt;
  return afterPromptMs >= -LATE_EVIDENCE_SETTLE_MS && afterPromptMs < ID_WITH_FIRST_PROMPT_MS;
}

/**
 * True when the read found a startup screen and no prompt had gone through by
 * then. `screenWaitingOnUser` has already said the screen is not the user's, so
 * it is one Kangentic tries to stop (folder trust, or a hooks review whose hooks
 * are not confirmed) or one it cannot name. Answering such a screen lets the
 * prompt and the id through together, so `landedWithFirstPrompt` would count what
 * may be our own trust write failing.
 */
function heldByOwnStartupScreen(print: SessionIdPrint): boolean {
  return print.outputClass === 'startup_screen' && !print.promptAtRead;
}

/**
 * `hook_finding`, for a session that had a conversation while hooks its agent
 * confirmed it trusts wrote nothing by the outcome. Its activity then rests on
 * the silence timer, which is a finding apart from a late capture (Sentry
 * DESKTOP-4C on 0.73.1). Not for a hook line in the events file that main never
 * read (`hook_load` `events`): that hook did speak.
 */
function hookFindingTags(captureTags: Record<string, string>, outcomeKind: SessionIdCaptureOutcome['kind']): Record<string, string> {
  const hadConversation = outcomeKind === 'late' || captureTags.id_store === 'present';
  const trustedAndSilent = captureTags.hook_trust === 'confirmed' && captureTags.hook_seen === 'no' && captureTags.hook_load !== 'events';
  return hadConversation && trustedAndSilent ? { hook_finding: 'trusted_never_spoke' } : {};
}

/** From `startedAt` to the capture, as a bucket, or `none` when there is no start. */
function bucketSince(startedAt: number | null | undefined, capturedAt: number): string {
  return typeof startedAt === 'number' ? secondsBucket(Math.max(0, capturedAt - startedAt)) : 'none';
}

/** From the first prompt to the capture, as a bucket, or `none` when no prompt was seen. */
function afterPromptTag(session: ManagedSession, capturedAt: number): string {
  return bucketSince(session.promptObservedAt, capturedAt);
}

/**
 * True for a late capture that is on time once it is counted from the agent's
 * first visible output (`agentOutputAt`, the first text after the shell's
 * handoff): the id came no more than the capture window after that output, or
 * with it. An agent that prints nothing has no id to give, and no capture path
 * is faster than its first line (Sentry DESKTOP-4W: a Cursor print run that was
 * silent for a minute and gave its id with its first stream line). An agent
 * that drew early and gave its id late, output at 4 s and the id at 64 s, is
 * still late. Output that lands more than the settle after the id is not the
 * output that carried it. `AgentOutputTracker` scans to `UNRUN_LINE_CEILING_MS`
 * (four minutes), past the overlay's ready ceiling, so output a minute in is
 * still noted; an agent silent past four minutes has no `agentOutputAt` and
 * reports.
 */
function capturedOnTimeByOutput(session: ManagedSession, capturedAt: number): boolean {
  const outputAt = session.agentOutputAt;
  if (typeof outputAt !== 'number') return false;
  const afterOutputMs = capturedAt - outputAt;
  return afterOutputMs >= -LATE_EVIDENCE_SETTLE_MS && afterOutputMs <= SESSION_ID_CAPTURE_WINDOW_MS;
}

/** From the agent's first visible output to the capture, as a bucket, or `none` when no output was seen. */
function afterOutputTag(session: ManagedSession, capturedAt: number): string {
  return bucketSince(session.agentOutputAt, capturedAt);
}

/**
 * How long the agent ran before its session ended, for a session that never gave
 * an id: an agent that exited seconds after it started had no conversation to
 * capture, and one still running had one the capture missed (Sentry DESKTOP-36
 * could not tell them apart). Counted to the session's end, so it is an upper
 * bound on the agent's own life: a shell outlives the CLI it ran. The end is the
 * PTY's exit, or the removal when that came first. A removal settles the report
 * and then ends the session, and that exit lands before or after this is read,
 * so a removal never counts an exit later than itself. An agent that exited on
 * its own this soon, with nothing to show for it, goes to the launch report
 * instead (`exitedWithNoConversation`).
 */
function agentRanForTag(session: ManagedSession, outcome: Extract<SessionIdCaptureOutcome, { kind: 'never' }>): string {
  if (typeof session.agentRanAt !== 'number') return 'not_run';
  const exitedAt = typeof session.exitedAt === 'number' ? session.exitedAt : null;
  const endedAt = outcome.settledBy === 'removed' ? Math.min(exitedAt ?? outcome.settledAt, outcome.settledAt) : exitedAt;
  if (endedAt !== null) return secondsBucket(Math.max(0, endedAt - session.agentRanAt));
  return session.status === 'running' ? 'running' : 'unknown';
}

/** How soon after it ran an agent that exits on its own counts as having died at start. */
const AGENT_EXITED_AT_START_MS = 60_000;

/**
 * Whether the agent-absence sweep ended this session's shell. It kills through
 * `kill()`, and only a shell whose agent had already exited, and
 * `retireAgentlessSession` is the one writer of `overrideExitCode`, always 0.
 */
function retiredBySweep(session: ManagedSession): boolean {
  return session.intentionalExit === true && session.overrideExitCode === 0;
}

/**
 * Whether the PTY ended without a person or Kangentic stopping the agent. A
 * `kill()` that keeps the row (the `cleanup_worktree` action, a user's stop)
 * leaves it `exited` with `intentionalExit` set. The sweep's retirement is the
 * CLI's own end, seen late, so it still counts.
 */
export function endedOnItsOwn(session: ManagedSession): boolean {
  return session.intentionalExit !== true || retiredBySweep(session);
}

/**
 * How a session that ended on its own ended. `exitCode` is masked to 0 for a
 * shell the sweep retired, so `exit_by` says which one the code belongs to.
 */
export function exitFactTags(session: ManagedSession): LaunchTags {
  return {
    exit_code: session.exitCode === null ? 'unknown' : String(session.exitCode),
    exit_by: retiredBySweep(session) ? 'sweep' : 'pty',
  };
}

/**
 * When the agent ended. A PTY that exited on its own ended with it. A shell the
 * agent-absence sweep retired outlived it, and the sweep judges a launch with no
 * sign it ran only at its start bound, 2 minutes or more in: Codex 0.171.0 dead 6 s in under
 * PowerShell was killed 116 s after it ran (task #1182). The shell printed its
 * prompt as the agent ended, so its last output is that moment. A last output
 * from before the agent ran tells nothing about its end, so the exit stands.
 */
function agentEndedAt(session: ManagedSession, agentRanAt: number, exitedAt: number): number {
  const lastOutputAt = session.lastOutputAt;
  if (!retiredBySweep(session) || typeof lastOutputAt !== 'number' || lastOutputAt < agentRanAt) return exitedAt;
  return Math.min(lastOutputAt, exitedAt);
}

/**
 * True for a never-captured session whose agent ran, ended on its own under a
 * minute later, took no prompt and left no store: settled at the ceiling with
 * its PTY exited, not by a removal or a deliberate kill (`endedOnItsOwn`), since a
 * person who moved the task away 20 s in did not watch it die. Read only from what
 * is known at the outcome, so the latch check ahead of the wait can ask it too.
 * Such a run had no conversation to capture (Sentry DESKTOP-36: a Codex 0.163.0
 * with its prompt on the command line that exited seconds in, on three days), and
 * calling it a missed id buried it beside the real misses. The store is the
 * caller's to check.
 */
function mayHaveExitedWithNoConversation(
  session: ManagedSession,
  outcome: SessionIdCaptureOutcome,
  sessionStatus: string | null,
): boolean {
  if (!mayHaveDiedAtStart(session, outcome, sessionStatus)) return false;
  if (typeof session.agentRanAt !== 'number' || typeof session.exitedAt !== 'number') return false;
  return agentEndedAt(session, session.agentRanAt, session.exitedAt) - session.agentRanAt < AGENT_EXITED_AT_START_MS;
}

/**
 * `mayHaveExitedWithNoConversation` without its minute: a never-captured session whose PTY ended on its
 * own at the ceiling with no prompt seen, however long its agent seemed to run. The sweep retires a
 * shell only after two looks a minute apart, and a shell's repaints keep its last output moving, so a
 * Codex dead 5 s in can measure past the minute (Sentry DESKTOP-36: three reports for one failure in one
 * run). Its output is read whatever the clock says, and output that names a failure sends it to the
 * launch report (`exitedWithNamedFailure`).
 */
function mayHaveDiedAtStart(
  session: ManagedSession,
  outcome: SessionIdCaptureOutcome,
  sessionStatus: string | null,
): boolean {
  if (outcome.kind !== 'never' || outcome.settledBy !== 'ceiling' || sessionStatus !== 'exited') return false;
  return endedOnItsOwn(session) && typeof session.promptObservedAt !== 'number';
}

/** Whether the agent's own status record ever read `working`: a turn ran, so there was a conversation to capture. */
function ranATurn(session: ManagedSession): boolean {
  return session.programStatus?.working === 'yes';
}

/**
 * Whether the agent's own status records prove no turn ran: some were read and none said `working`,
 * or none came from a CLI version known to write one for every turn (`recordsEveryTurn`). A Codex
 * quit while it still loads writes none. `unknown` proves nothing.
 */
function recordsProveNoTurn(session: ManagedSession): boolean {
  const working = session.programStatus?.working;
  if (working === 'no') return true;
  return working === 'no_records'
    && session.agentParser?.runtime?.streamOutput?.recordsEveryTurn?.(session.agentCliVersion) === true;
}

/**
 * Positive evidence that there was no conversation: the agent's store holds none for this session
 * (`absent`), the scan of its files found none (`empty`), no prompt was seen, and its own status
 * records prove no turn ran (`recordsProveNoTurn`). It stands whoever typed into the session and
 * however long it ran (Sentry DESKTOP-36 on 0.74.0: a Codex 0.179.0 typed into, up for minutes, that
 * exited 0 by itself). Any other answer leaves the missed id reported. A session started with no
 * opening prompt is left to `explainedByUnusedSession`: someone opened it, asked nothing and left,
 * which is no failed launch. The caller checks that the agent ended by itself. Read off the tags the
 * report carries, so the route and the report agree.
 */
function neverHadConversation(session: ManagedSession, captureTags: Record<string, string>): boolean {
  return recordsProveNoTurn(session)
    && captureTags.opening_prompt !== 'none'
    && captureTags.id_store === 'absent'
    && captureTags.fs_scan === 'empty'
    && captureTags.prompt_seen === 'no';
}

/**
 * `mayHaveExitedWithNoConversation`, with the store read: one that is `present` had a conversation,
 * and so did one whose status record says a turn ran.
 */
function exitedWithNoConversation(
  session: ManagedSession,
  outcome: SessionIdCaptureOutcome,
  sessionStatus: string | null,
  idStore: SessionIdStoreEvidence | 'unknown',
): boolean {
  return idStore !== 'present' && !ranATurn(session) && mayHaveExitedWithNoConversation(session, outcome, sessionStatus);
}

/**
 * A never-captured session whose settled print shows the shell's prompt back after the typed line
 * (`other_from` `agent_exited`), read before Kangentic stopped it, with a store not `present`: its
 * agent exited before that read with no conversation, however the outcome settled (Sentry
 * DESKTOP-36 on 0.69.0: a Codex gone before the 30 s window read, its row removed minutes later).
 * It also needs no prompt seen and nothing typed into it by anyone, unless the agent's own records
 * prove there was no conversation (`neverHadConversation`). One whose status record says a turn ran
 * had a conversation, so its id was missed. Those facts come off the tags the report carries, so the
 * route and the report agree.
 */
function exitedAtPrintWithNoConversation(
  session: ManagedSession,
  outcome: SessionIdCaptureOutcome,
  print: SessionIdPrint,
  idStore: SessionIdStoreEvidence | 'unknown',
  captureTags: Record<string, string>,
): boolean {
  const untouched = captureTags.prompt_seen === 'no' && captureTags.user_input === 'no' && captureTags.system_submit === 'no';
  return outcome.kind === 'never'
    && (neverHadConversation(session, captureTags) || (untouched && idStore !== 'present' && !ranATurn(session)))
    && !print.stoppedAtRead
    && print.outputClass === 'other'
    && print.readTags.other_from === 'agent_exited';
}

/**
 * A never-captured session still running at the ceiling whose shell never ran the
 * typed line (`agentOutputAt` unset) and whose agent showed no sign of its own
 * (`hasAgentOwnRunEvidence`), with a store not `present`. Its settled print reads
 * `other` with no handoff clear, since a shell that drew a clear Kangentic does not
 * recognize did run a line. There was never an agent to give an id, so this is a
 * launch that never started (Sentry DESKTOP-36 on 0.69.0: a Codex under zsh whose
 * only sign was the PTY tracker's stand-in for shell output).
 *
 * No handoff clear is `clear_shape` `none`, or a print with no handoff whose newest
 * line is a question. A shell stopped at one in its startup files ran nothing, and
 * the rows it erased around the question read as `row_erases` (DESKTOP-36 on 0.75.0,
 * zsh). A question alone is not enough. A print that did hand off, such as a `clear`
 * and then an agent that drew nothing (`ed2` with `other_from` `agent_running`),
 * keeps its capture report.
 * A print read after Kangentic or a person stopped it (`stoppedAtRead`) shows the
 * stop, so it does not count.
 *
 * Not a launch that reports its start and showed no sign at all (`launchNeverStarted`),
 * and not one whose output named a cause (`launchFailureIdentifiedAt`). The timer and
 * the sweep judge those, and the sweep's pause reads `launchFailureNoted`, so this
 * route must not take the launch report first. The sweep also judges a launch with only
 * a stand-in, at its start bound, before this ceiling. The timer does not, so
 * where no sweep runs this route is that launch's only report.
 */
function neverRanAtCeiling(
  session: ManagedSession,
  outcome: SessionIdCaptureOutcome,
  sessionStatus: string | null,
  print: SessionIdPrint,
  idStore: SessionIdStoreEvidence | 'unknown',
): boolean {
  return mayHaveNeverRanAtCeiling(session, outcome, sessionStatus)
    && !print.stoppedAtRead
    && idStore !== 'present'
    && print.outputClass === 'other'
    && (print.readTags.clear_shape === 'none'
      || (print.readTags.other_unknown_by === 'no_handoff' && print.readTags.newest_line === 'question'));
}

/**
 * `neverRanAtCeiling` without the store and the print: what is known at the
 * outcome. `reportSessionIdCaptureOutcome` asks it before the latch check, so
 * such a session has its print read even after the agent spent its capture
 * report this run. A launch that never started is not a missed id, which is
 * all the latch counts.
 */
function mayHaveNeverRanAtCeiling(
  session: ManagedSession,
  outcome: SessionIdCaptureOutcome,
  sessionStatus: string | null,
): boolean {
  return readsAtOutcome(session, outcome)
    && outcome.kind === 'never'
    && outcome.settledBy === 'ceiling'
    && sessionStatus === 'running'
    && !launchNeverStarted(session)
    && typeof session.launchFailureIdentifiedAt !== 'number';
}

/**
 * Send a launch `neverRanAtCeiling` found as the session's one launch report, stage
 * `never_started` with `judge` `id_ceiling`, carrying the capture report's tags and
 * its `host_gap`: on a Mac in the background the OS can stop running the pty host
 * and the shell, which this report must not read as a shell that refused the line.
 * It spends no capture report. A session that already made a launch report sends
 * nothing more.
 */
function reportNeverStartedAtCeiling(
  session: ManagedSession,
  captureTags: Record<string, string>,
  print: SessionIdPrint,
  hostGap: HostSchedulingGap,
): void {
  if (session.launchFailureNoted === true) {
    // breadcrumb-ok: a session id, a fixed stage and an agent from a fixed list.
    console.warn(`[AGENT-LAUNCH] session=${session.id.slice(0, 8)} stage=never_started judge=id_ceiling agent=${captureTags.agent} already_reported=yes`);
    return;
  }
  session.launchFailureNoted = true;
  const tags = {
    ...launchTagsOf(session),
    ...captureTags,
    ...print.readTags,
    ...windowOutputClassTag(print),
    output_read: print.outputRead,
    host_gap: hostGap,
    judge: 'id_ceiling',
  };
  sendClassifiedFailure(session, 'never_started', causeOf(print.outputClass), tags, print.outputClass);
}

/** The window's class as `window_output_class`, when a read at the outcome replaced it. */
function windowOutputClassTag(print: SessionIdPrint): Record<string, string> {
  return print.windowOutputClass ? { window_output_class: print.windowOutputClass } : {};
}

/**
 * How long the agent lived by the same measure the death-at-start route uses (`agentEndedAt`), beside
 * `agent_ran_for_s`, which counts to the PTY's end. A shell the sweep retired can outlive its agent
 * by minutes, so the two differ exactly where DESKTOP-36 could not tell a death at start from a miss.
 */
function agentLifeTag(session: ManagedSession): string {
  if (typeof session.agentRanAt !== 'number') return 'not_run';
  if (typeof session.exitedAt !== 'number') return session.status === 'running' ? 'running' : 'unknown';
  return secondsBucket(Math.max(0, agentEndedAt(session, session.agentRanAt, session.exitedAt) - session.agentRanAt));
}

/** What a dead launch printed, classified once for whichever report it goes to. */
interface ClassifiedPrint {
  outputClass: LaunchOutputClass;
  readTags: Record<string, string>;
}

function classifiedPrintOf(session: ManagedSession, output: PrintedOutput): ClassifiedPrint {
  return 'text' in output ? classifiedOutputOf(session, output.text) : { outputClass: output.unread, readTags: {} };
}

/**
 * Report how a session past the capture window ended, once per agent per run
 * for each kind: never captured, which leaves `--resume` starting a fresh
 * conversation without a word, or captured late, which a report at the window
 * would have counted as never. Two issues, so one cannot hide the other. Fixed
 * words only.
 *
 * A late capture that is on time by its first prompt (`capturedOnTime`) or by
 * the agent's first output (`capturedOnTimeByOutput`) sends nothing, and
 * neither does a session a signed-out CLI explains
 * (`explainedBySignedOutCli`, which for a late id ignores the store). The
 * agent's one report of a kind is spent only when one is sent, so either of
 * those, or a quit during the wait, leaves it for a real one.
 *
 * A session whose agent died at start with no conversation
 * (`exitedWithNoConversation`) goes to the launch report as `agent_exited`,
 * cause `no_conversation`, with the same tags, and spends no capture report. It
 * is the session's one launch report (`launchFailureNoted`), so a CLI that
 * already named its startup failure sends nothing here, and the launch report's
 * own key keeps it to one per agent per run. That report also says what the
 * launch printed: the host keeps an exited session's output until its row goes,
 * so it is read here, minutes after the exit. `readOutputOf` gives the read, or
 * null for a row that is gone.
 *
 * A death at start the minute missed (`mayHaveDiedAtStart`, DESKTOP-36) has its
 * output read too, and its report waits for that read: output that names a
 * failure (`isIdentifiedFailureClass`) with a store not `present` sends it to the
 * launch report the same way, and so does one whose own records prove it had no
 * conversation, typed into or not (`neverHadConversation`). Anything else files
 * the capture report with `output_class` and the exit facts. A session whose
 * status record says a turn ran (`ranATurn`) had a conversation, so no route sends
 * it to the launch report.
 *
 * Every other session, late or never captured, files with what it had printed as
 * `output_class`, and when that was read as `output_read`: at the window
 * (`printAtWindow`), or, for a shell that ran the typed line after the window, a
 * capture window after the line ran or at the outcome if that came first
 * (`settledSessionIdPrint`). It sends nothing when that was
 * a screen waiting on its user (`screenWaitingOnUser`) that, for a never-captured
 * one, no key and no command of Kangentic's reached. A never-captured one whose
 * read saw its agent exit before Kangentic stopped it, with no prompt, a store
 * not `present`, and nothing typed or that same proof
 * (`exitedAtPrintWithNoConversation`), goes to the launch report as a death at
 * start, whatever settled it. A never-captured
 * one whose shell never ran the typed line and whose agent showed no sign of its
 * own is read again at the outcome, and one still running at the ceiling whose
 * print shows the line never ran (`neverRanAtCeiling`) goes to the launch report as
 * `never_started`, `judge` `id_ceiling`: there was never an agent to give an id.
 *
 * A late id whose window held a pty host scheduling gap (`settledHostGapSince`) is
 * counted and not reported (`countLateIdHostNotScheduled`). Every capture report
 * it sends says `host_gap`. A death at start goes to the launch report, which
 * does not.
 *
 * A late id that landed under a second after the session's first prompt
 * (`landedWithFirstPrompt`) is counted and not reported
 * (`countIdWithFirstPrompt`), unless a startup screen Kangentic tries to stop
 * held the session first (`heldByOwnStartupScreen`).
 */
export function reportSessionIdCaptureOutcome(
  sessionId: string,
  outcome: SessionIdCaptureOutcome,
  sessionStatus: string | null,
  readOutputOf: (session: ManagedSession) => LaunchOutputReader = () => null,
): void {
  const pending = pendingSessionIdReports.get(sessionId);
  pendingSessionIdReports.delete(sessionId);
  if (!pending) return;
  // The report is settled now on every path below, so a read still waiting on its
  // timer is stopped here once, and read now instead where the report needs it.
  const waitingForLineRead = pending.afterLineTimer !== null;
  cancelAfterLineRead(pending);
  if (isShuttingDown()) return;
  const outcomeReport = SESSION_ID_OUTCOME_REPORTS[outcome.kind];
  const session = pending.session;
  const untouchedFacts = { session, conversationStartsAtFirstPrompt: pending.conversationStartsAtFirstPrompt };
  // Asked here too, so an agent that already sent this kind waits on nothing,
  // unless the session may still be a death at start, which is not that kind.
  const mayBeDeathAtStart = mayHaveDiedAtStart(session, outcome, sessionStatus);
  // Nor one that may be a launch that never started, which is not that kind either.
  const mayHaveNeverRan = mayHaveNeverRanAtCeiling(session, outcome, sessionStatus);
  if (outcomeReport.latch.has(pending.agent) && !mayBeDeathAtStart && !mayHaveNeverRan) return;
  // Posted now, so a row removed during the waits below cannot lose it. Read for
  // every death at start, however long the clock says it ran (DESKTOP-36). Any
  // other session settles its print now too: the read after its line, a read now
  // for a line whose read is still waiting or a line that never ran, or the window's.
  const printed = mayBeDeathAtStart ? readPrintedOutput(readOutputOf(session)) : Promise.resolve(null);
  const settledPrint = mayBeDeathAtStart ? null : settledSessionIdPrint(pending, waitingForLineRead, readsAtOutcome(session, outcome));

  function sendCaptureReport(captureTags: Record<string, string>, idStore: SessionIdStoreEvidence | 'unknown', hostGap: HostSchedulingGap): void {
    const agent = captureTags.agent;
    if (outcome.kind === 'never' && session.launchFailureNoted === true && idStore !== 'present') {
      // Its launch report already said why it never started (a failure its CLI
      // named, or a shell that never ran it), so there was no id to capture. The
      // sweep can end such a shell long after its agent died: Codex 0.171.0 dead
      // 6 s in under PowerShell was retired at the 120 s start ceiling.
      // breadcrumb-ok: a session id and an agent from a fixed list.
      console.warn(`[AGENT-LAUNCH] session=${sessionId.slice(0, 8)} stage=agent_exited cause=no_conversation agent=${agent} already_reported=yes`);
      return;
    }
    if (explainedByUnusedSession(untouchedFacts, outcome.kind, idStore)) {
      // The local log still says so: nobody used it, and no event will.
      console.warn(`[session-manager] ${agent} gave no session ID for session ${sessionId.slice(0, 8)}: no prompt reached it and nobody used it, so nothing is reported.`);
      return;
    }
    // A late id whose window the OS did not run the pty host in is counted, not
    // reported (DESKTOP-4C on 0.69.0, a Mac in the background). A missing one still
    // reports: a host that runs again reads the hook's line late, it does not lose it.
    if (outcome.kind === 'late' && hostGap === 'yes') {
      countLateIdHostNotScheduled(agent, sessionId);
      return;
    }
    if (outcomeReport.latch.has(agent)) return;
    outcomeReport.latch.add(agent);
    const error = new Error(`${outcomeReport.message} (${agent})`);
    error.name = outcomeReport.errorName;
    reportHandledError(
      error,
      // Whether the pty host's watchdog said the OS did not run it between the spawn and the outcome.
      { source: 'agent_session_id', ...captureTags, host_gap: hostGap },
      {},
      [outcomeReport.fingerprintHead, agent],
      outcomeReport.level,
    );
  }

  // Asked from the outcome, so the window is the spawn to the outcome plus the
  // settle, never stretched to whenever a later read finishes.
  const hostGapEvidence = settledHostGapSince(pending.hostGapMark);
  const lateEvidence = outcome.kind === 'late' ? lateEvidenceSettled(session, outcome.capturedBy, outcome.capturedAt) : Promise.resolve();
  const storeEvidence = outcome.kind === 'never' ? settleTimeStoreEvidence(pending) : pending.storeEvidence;
  // The outcome's answer counts a hook layer that loaded after the window. A removal deletes the
  // session's folder before this read runs, so its `unknown` falls back to the window's answer.
  // What that misses is a hook layer that loaded after the window in a session then removed.
  const outcomeHookLoadCheck = pending.hookLoadCheck;
  const hookLoadEvidence = Promise.all([
    boundedEvidence(outcomeHookLoadCheck ? () => outcomeHookLoadCheck('outcome') : null, HOOK_LOAD_EVIDENCE_ANSWERS, HOOK_LOAD_EVIDENCE_WAIT_MS),
    pending.hookLoadAtWindow,
  ]).then(([atOutcome, atWindow]) => (atOutcome === 'unknown' ? atWindow : atOutcome));
  void Promise.all([storeEvidence, pending.loginEvidence, pending.nodeEvidence, hookLoadEvidence, hostGapEvidence, lateEvidence]).then(([idStore, login, nodeOnPath, hookLoad, hostGap]) => {
    if (isShuttingDown()) return;
    if (outcome.kind === 'late' && capturedOnTime(session, outcome.capturedAt)) return;
    if (outcome.kind === 'late' && capturedOnTimeByOutput(session, outcome.capturedAt)) {
      // The local log still says so: the agent printed nothing until it gave its id, and no event will.
      const capturedAfterSeconds = Math.round(outcome.capturedAfterMs / 1000);
      console.warn(`[session-manager] ${pending.agent} gave its session ID with its first output for session ${sessionId.slice(0, 8)}, ${capturedAfterSeconds}s after spawn: on time by that output, so nothing is reported.`);
      return;
    }
    if (explainedBySignedOutCli(session, outcome.kind, login, idStore)) {
      // The local log still says so: the user's CLI needs a sign-in, and no event will.
      // A late id is one a sign-in after the window let through (task #1182).
      const gave = outcome.kind === 'late' ? 'gave its session ID late' : 'gave no session ID';
      console.warn(`[session-manager] ${pending.agent} ${gave} for session ${sessionId.slice(0, 8)}: its CLI held no login at launch, so nothing is reported.`);
      return;
    }
    const outcomeTags: Record<string, string> = outcome.kind === 'late'
      ? {
        captured_after_s: secondsBucket(outcome.capturedAfterMs),
        after_prompt_s: afterPromptTag(session, outcome.capturedAt),
        after_output_s: afterOutputTag(session, outcome.capturedAt),
        captured_by: captureSourceTag(outcome.capturedBy),
      }
      : {
        settled_by: outcome.settledBy,
        session_status: sessionStatus ?? 'removed',
        agent_ran_for_s: agentRanForTag(session, outcome),
        agent_life_s: agentLifeTag(session),
        // What the agent's own status records said, which tells an exit with no conversation from a
        // missed id, and which screen was up before it (DESKTOP-36 on 0.74.0 could say neither).
        status_working: session.programStatus?.working ?? 'unknown',
        screen_before_exit: session.programStatus?.lastScreen ?? 'unknown',
      };
    const captureTags: Record<string, string> = {
      agent: pending.agent,
      ...pending.tags,
      // Read now, not at the window: a prompt typed after it is the case that
      // tells a conversation that never existed from one the capture missed.
      // And after the wait above, so the prompt of the id's own turn counts.
      prompt_seen: observedTag(session.promptObservedAt),
      // Read now too, over the window's answer: a hook that spoke between the two is a late
      // hook, and one that never did is `hook_finding` (DESKTOP-4C on 0.73.1).
      hook_seen: observedTag(session.agentHookLineAt),
      // Whether anyone typed into it or anything was pasted, Kangentic's own paste included, the fact
      // an untouched session is judged on (DESKTOP-36). So `yes` does not mean a person typed.
      user_input: userInputTag(session),
      // Whether Kangentic typed a command into it as keystrokes (a short one-line auto_command or
      // opening, or any slash command), the fact an untouched board session is judged on beside
      // `user_input` (DESKTOP-36). Text `shouldPaste` picks is pasted and sets only `user_input`,
      // so `no` does not mean no prompt went in (DESKTOP-6Z).
      system_submit: session.hasSystemSubmit === true ? 'yes' : 'no',
      // Which sign said the agent ran: `synthetic_event` is a stand-in for any shell output,
      // which a cmd error line that ran nothing also feeds (DESKTOP-4Z).
      agent_ran_by: session.agentRanBy ?? (typeof session.agentRanAt === 'number' ? 'unknown' : 'not_run'),
      // How long the shell took to run the typed line: two zsh launches took 58 s and
      // 103 s for a line the same machine ran in 2 s minutes before (DESKTOP-4C).
      typed_line_s: typedLineTag(session),
      ...outcomeTags,
      fs_scan: outcome.filesystemScan,
      id_store: idStore,
      login,
      node_on_path: nodeOnPath,
      // Whether the agent's hook layer loaded at all: with hook_seen=no, `none` is
      // a hook that never ran, `setup` one that ran and heard nothing (DESKTOP-3A).
      hook_load: hookLoad,
    };
    const classified = printed.then((output) => (output ? classifiedPrintOf(session, output) : null));
    // An agent that ended under a minute in claims its launch report now, before
    // the read answers, so no other stage can send beside it.
    if (mayBeDeathAtStart && exitedWithNoConversation(session, outcome, sessionStatus, idStore)) {
      reportExitedWithNoConversation(session, captureTags, classified);
      return;
    }
    if (settledPrint) {
      // What was on screen once the agent had it, which tells a screen that waited
      // on the user from a hook that ran late (Sentry DESKTOP-4C could not say),
      // and a session that never got past one from a missed capture (DESKTOP-36 on
      // 0.66.0 sent neither). Settled at the top, since a removed row has no ring.
      void settledPrint.then((print) => {
        if (isShuttingDown()) return;
        // An agent the read saw exit on its own had no conversation when no prompt was seen, its
        // store holds none, and either nothing was typed or its own records prove no turn ran. That
        // is a death at start, not a missed id, whatever settled it (DESKTOP-36 on 0.69.0).
        if (exitedAtPrintWithNoConversation(session, outcome, print, idStore, captureTags)) {
          reportExitedWithNoConversation(session, { ...captureTags, output_read: print.outputRead }, Promise.resolve(print));
          return;
        }
        // A launch whose shell never ran the typed line had no agent to give an id, so it
        // is a launch that never started, not a missed capture (DESKTOP-36 on 0.69.0).
        if (neverRanAtCeiling(session, outcome, sessionStatus, print, idStore)) {
          reportNeverStartedAtCeiling(session, captureTags, print, hostGap);
          return;
        }
        // A never-captured session someone typed into, or Kangentic typed a command
        // into (a typed opening, a column's command), had its screen answered or its
        // prompt lost into it, so its missing id is a real miss. A late id behind an
        // answered screen is the usual shape of the wait. Read off the tags the
        // report would carry, so the drop and the report agree on what was typed.
        const typedPastScreen = outcome.kind === 'never' && (captureTags.user_input === 'yes' || captureTags.system_submit === 'yes');
        const waitingScreen = typedPastScreen ? null : screenWaitingOnUser(session, print, print.promptAtRead);
        if (waitingScreen) {
          // The agent waited on its user at a screen: counted, not reported.
          countIdBehindUserScreen(pending.agent, sessionId, waitingScreen, outcome.kind);
          return;
        }
        if (outcome.kind === 'late' && landedWithFirstPrompt(session, outcome.capturedAt) && !heldByOwnStartupScreen(print)) {
          countIdWithFirstPrompt(pending.agent, sessionId, captureTags);
          return;
        }
        sendCaptureReport({ ...captureTags, ...hookFindingTags(captureTags, outcome.kind), output_class: print.outputClass, output_read: print.outputRead, ...print.readTags, ...windowOutputClassTag(print) }, idStore, hostGap);
      });
      return;
    }
    // One the minute missed waits for what it printed: output that names a
    // failure is a death at start whatever the clock said (DESKTOP-36), and so is an agent
    // whose own records prove there was no conversation, whoever typed into it.
    void classified.then((print) => {
      if (isShuttingDown() || !print) return;
      const namedFailure = idStore !== 'present' && !ranATurn(session) && isIdentifiedFailureClass(print.outputClass);
      if (namedFailure || neverHadConversation(session, captureTags)) {
        reportExitedWithNoConversation(session, captureTags, Promise.resolve(print));
        return;
      }
      // What still files here says what it printed and how it ended (DESKTOP-36 sent neither).
      sendCaptureReport({ ...captureTags, ...hookFindingTags(captureTags, outcome.kind), output_class: print.outputClass, output_read: 'at_outcome', ...print.readTags, ...exitFactTags(session) }, idStore, hostGap);
    });
  });
}

/** What a dead launch printed, or why it could not be read. */
type PrintedOutput = { text: string } | { unread: Extract<LaunchOutputClass, 'not_read' | 'unreadable'> };

/**
 * Read what a dead launch printed. Never rejects. An empty answer is a ring the
 * host no longer holds (it restarted since the exit), so it is not output that
 * named no cause.
 */
function readPrintedOutput(readOutput: LaunchOutputReader): Promise<PrintedOutput> {
  if (!readOutput) return Promise.resolve({ unread: 'not_read' });
  return readOutput().then(
    (text): PrintedOutput => (text === '' ? { unread: 'not_read' } : { text }),
    // report-ok: the host could not hand over the output (down or restarting). The caller
    // sends the launch report either way, with its output class as `unreadable`.
    (): PrintedOutput => ({ unread: 'unreadable' }),
  );
}

/**
 * Send a death at start as the session's one launch report, with the class of
 * what it printed and how its PTY ended (Sentry DESKTOP-4Z had neither). A
 * session that already made one (a CLI that named its startup failure) sends
 * nothing more. The output was read and classified by the caller, which needs
 * the class to route a death the minute missed (DESKTOP-36). The cause stays
 * `no_conversation` whatever the output says, since the issue is grouped on it.
 * `claimLaunchReport` keys on the agent and attempt, so both go in the tags: the
 * agent from the capture window, the attempt from `launchTagsOf`.
 *
 * It carries the launch tags every other launch report sends (`launchTagsOf`),
 * read now, beneath the capture window's tags, which win where both name a fact.
 * Sentry DESKTOP-4Z printed cmd's "cannot find the path" with no `command_head`,
 * so it could not say whether the missing path was the CLI's own or one the CLI
 * runs.
 */
function reportExitedWithNoConversation(
  session: ManagedSession,
  captureTags: Record<string, string>,
  classified: Promise<ClassifiedPrint | null>,
): void {
  const sessionLabel = session.id.slice(0, 8);
  if (session.launchFailureNoted === true) {
    // breadcrumb-ok: a session id, a fixed stage and an agent from a fixed list.
    console.warn(`[AGENT-LAUNCH] session=${sessionLabel} stage=agent_exited cause=no_conversation agent=${captureTags.agent} already_reported=yes`);
    return;
  }
  session.launchFailureNoted = true;
  const tags = { ...launchTagsOf(session), ...captureTags, ...exitFactTags(session) };
  void classified.then((print) => {
    if (isShuttingDown()) return;
    const { outputClass, readTags } = print ?? { outputClass: 'not_read' as const, readTags: {} };
    sendClassifiedFailure(session, 'agent_exited', 'no_conversation', { ...tags, ...readTags }, outputClass);
  });
}

/**
 * The slowest time from spawn to the typed line running, per shell, in this run.
 * A zsh whose instant prompt draws at once can run the line 19 s after the spawn
 * while the rest of its profile loads (Sentry DESKTOP-2J on 0.67.0). Kept in
 * memory only and never sent: the key holds the shell's configured path. A time
 * at or past `AGENT_START_CEILING_MS` is not kept. A line that late came from a
 * very slow shell or a machine that slept after the spawn, and the time cannot
 * say which. As the slowest it would keep later stops of that shell from
 * reporting for the rest of the run.
 */
const slowestTypedLineMs = new Map<string, number>();

/** One shell on one machine: its configured spec, where it runs, and its host. */
function typedLineShellKey(session: ManagedSession): string {
  return `${placeTagOf(session)}\u0000${session.hostId ?? ''}\u0000${session.shell}`;
}

/**
 * The shell ran this launch's typed line: keep the time if it is this shell's
 * slowest, and read again, a capture window on, a session-id report whose window
 * read came before the line ran.
 */
export function noteTypedLineRan(session: ManagedSession): void {
  if (typeof session.agentOutputAt !== 'number') return;
  armAfterLineRead(session, session.agentOutputAt);
  const elapsedMs = session.agentOutputAt - Date.parse(session.startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= AGENT_START_CEILING_MS) return;
  const key = typedLineShellKey(session);
  const slowest = slowestTypedLineMs.get(key);
  if (slowest === undefined || elapsedMs > slowest) slowestTypedLineMs.set(key, elapsedMs);
}

/**
 * True for a launch stopped before its typed line ran, sooner than this shell
 * has taken to run one in this run. Its shell was still loading, so nobody gave
 * up on a launch that did nothing. False with no earlier launch of this shell to
 * compare against, which keeps reporting. Only a pause or a kill asks: a launch
 * nobody stops still reaches `never_started` at its start bound
 * (`launchStartBoundMs` in `session-manager.ts`).
 */
export function stoppedBeforeShellsUsualLine(session: ManagedSession, now: number = Date.now()): boolean {
  if (typeof session.agentOutputAt === 'number') return false;
  const slowest = slowestTypedLineMs.get(typedLineShellKey(session));
  if (slowest === undefined) return false;
  return now - Date.parse(session.startedAt) < slowest;
}

/**
 * Count, not report, a launch `stoppedBeforeShellsUsualLine` says was stopped
 * while its shell still loaded. Fixed words only.
 */
export function countStopBeforeShellsUsualLine(session: ManagedSession, endedBy: LaunchEndedBy): void {
  const agent = agentTag(session.agentName);
  const shell = shellLabelOf(session.shell);
  // breadcrumb-ok: a session id, fixed words, an agent and a shell from fixed lists.
  console.log(`[AGENT-LAUNCH] session=${session.id.slice(0, 8)} stage=abandoned counted=stopped_before_shells_usual_line ended_by=${endedBy} agent=${agent} shell=${shell}`);
  trackEvent('app_error', {
    source: 'agent_launch',
    message: 'A launch was stopped before its shell had run the typed line, sooner than that shell takes',
    reason: 'stopped_before_shells_usual_line',
    agent,
    shell,
    ended_by: endedBy,
    platform: process.platform,
  });
}

/** Forget what this run reported. Tests only. */
export function resetLaunchReports(): void {
  reported.clear();
  slowestTypedLineMs.clear();
  neverCapturedSessionIdAgents.clear();
  lateSessionIdAgents.clear();
  lateIdHostNotScheduledAgents.clear();
  idBehindUserScreenCounted.clear();
  idWithFirstPromptAgents.clear();
  stallOnUserScreenCounted.clear();
  pendingSessionIdReports.clear();
}
