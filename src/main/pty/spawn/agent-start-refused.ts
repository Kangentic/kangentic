import fs from 'node:fs';
import type { StartBlockedReason } from '../../../shared/types';
import type {
  BatchShimGiveUp,
  BatchShimGiveUpDetail,
  BatchShimPs1Refusal,
  BatchShimShape,
  BatchShimTargetKind,
  BatchShimVariableName,
  BatchShimVariableShape,
} from '../../agent/shared/npm-shim-target';

// The refusals of an agent's start that come before it has a PTY. A module of
// its own, importing nothing that reports, so the launch report can read a
// refusal's `reason` without an import cycle through `pty-spawn.ts`.

/**
 * An agent's start refused before it had a PTY. `SessionManager` puts `reason`
 * on the task's card, for a start and for a queued promotion alike.
 */
export abstract class AgentStartRefusedError extends Error {
  abstract readonly reason: StartBlockedReason;
  /**
   * The adapter whose start was refused, set by `performSpawn`, which knows it. A
   * caller's report often does not: a task on the project's default agent has no
   * `agent` of its own, and Sentry DESKTOP-3Y on 0.72.0 read `agent=none`.
   */
  agentName: string | null = null;
}

/** Which folder a refused agent lost, for its card: Resume recreates a worktree and nothing else. */
export function startBlockedReasonForCwd(cwd: string): StartBlockedReason {
  return /[\\/]\.kangentic[\\/]worktrees[\\/]/.test(cwd) ? 'worktree-missing' : 'folder-missing';
}

/**
 * An agent session's folder is gone, so it was not started.
 *
 * A plain shell may land in the home directory, but an agent there is a run
 * nobody asked for: #1003 started `/merge-pull-request` in the home directory
 * with `--permission-mode auto`, with trust granted to the folder it asked for
 * and not the one it got, and only Claude's own trust dialog stopped it.
 */
export class AgentCwdMissingError extends AgentStartRefusedError {
  readonly reason: StartBlockedReason;

  constructor(readonly cwd: string) {
    super(`The folder this agent starts in no longer exists: ${cwd}`);
    this.name = 'AgentCwdMissingError';
    this.reason = startBlockedReasonForCwd(cwd);
  }
}

/** Refuse an agent's start whose folder is gone. Every agent spawn passes here (`performSpawn`). */
export function assertAgentCwdExists(cwd: string): void {
  if (!fs.existsSync(cwd)) throw new AgentCwdMissingError(cwd);
}

/** What both `prompt-too-long` refusals say, since the card reason is the same. */
const PROMPT_TOO_LONG_MESSAGE = 'This task\'s prompt is too long for this agent to start with.';

/**
 * An agent's command is too long for its shell, so it was not started.
 *
 * Measured on a 40,000 character task under PowerShell: the shell reports "The
 * filename or extension is too long" and the card shows a working agent for
 * about four minutes, through the absence sweep and a retry of the same command,
 * before it reads "The agent never reported that it started".
 */
export class AgentCommandTooLongError extends AgentStartRefusedError {
  readonly reason: StartBlockedReason = 'prompt-too-long';

  constructor() {
    super(PROMPT_TOO_LONG_MESSAGE);
    this.name = 'AgentCommandTooLongError';
  }
}

/**
 * Why a launch had to get past its `.cmd` head: a line past cmd's typed budget
 * (in characters for an agent's line cmd would not act on, `fitsUnreadShim`), or
 * arguments holding an operator cmd would act on (`cmdWouldActOn`: a `< > & | ^ %`
 * in a value that reaches cmd bare, or a `%` in a quoted one, with every value bare
 * once one holds a `"`).
 */
export type BatchShimRefusedFor = 'too_long' | 'cmd_operator';

/** The card reason and the message of a `.cmd` shim refusal, by why the launch had to get past it. */
const BATCH_SHIM_REFUSALS: Readonly<Record<BatchShimRefusedFor, { reason: StartBlockedReason; message: string }>> = {
  too_long: { reason: 'prompt-too-long', message: PROMPT_TOO_LONG_MESSAGE },
  cmd_operator: {
    reason: 'shim-unreadable',
    message: 'This agent\'s launcher could not be read, so Kangentic could not start it safely from this shell.',
  },
};

/**
 * A launch whose head is a `.cmd` shim this cannot read past, and that cannot go
 * through the shim, so it was not started. Any shell: PowerShell and Git Bash
 * hand a `.cmd` head to cmd too.
 *
 * Such a launch has to start what the shim starts (through `launch.cmd` under
 * cmd, directly under the other shells) in two cases, named by `refusedFor`:
 *
 * - `too_long`: past cmd's typed budget the shim's own `%*` line fails past its
 *   limit with no error. An agent's line past it only in bytes runs, unless cmd
 *   would act on it. Its card reason is the one a command too long for its shell
 *   has (Sentry DESKTOP-3Q, DESKTOP-3R).
 * - `cmd_operator`: under PowerShell or Git Bash an argument reaches the shim's
 *   cmd with no quotes when it holds no space, and cmd acts on a `< > & | ^ %` in
 *   it (in a quoted one, only on a `%`, unless a `"` in the arguments leaves cmd
 *   outside the quotes). Codex's hook trust keys hold `C:\<session-flags>\...`, which cmd read as
 *   a redirect: "The system cannot find the file specified." and no agent
 *   (Sentry DESKTOP-4Z). Its card reason is `shim-unreadable`: the launcher could
 *   not be read, so Kangentic could not start the agent safely from this shell.
 *
 * Refused here, before the PTY, so the card never shows a working agent.
 *
 * Reportable on purpose, unlike `AgentCommandTooLongError`: a shim this cannot
 * resolve is a gap in the launcher, not the user's prompt, and `shimGaveUp`
 * (the `batch_shim` tag) says which shape to support next. For a shim that did
 * not parse, `shimShape` (the `batch_shim_shape` tag) says what its program line
 * looked like, read from its text and never the text itself (Sentry DESKTOP-3Y).
 * For a `.ps1` target, `shimPs1` (the `batch_shim_ps1` tag) says which of its
 * refusals it was (DESKTOP-3Y again, on 0.64.0). For a wrapper that quotes its
 * target in full, or under a variable that could be expanded, `shimTarget` and
 * `shimTargetKind` (the `shim_target` and `shim_target_kind` tags) say whether
 * that target is on disk and what kind of file it is (DESKTOP-3Y again, on
 * 0.65.0). For a `SET` of the shim's own that
 * could not be carried into the direct start, `shimVariable` and
 * `shimVariableName` (the `batch_shim_variable` and `batch_shim_variable_name`
 * tags) say its shape and whether it sets `PATH`, never its name or value
 * (DESKTOP-3Y again, on 0.66.0). A launcher that never writes `%*` adds how it
 * passes its arguments, what it starts and how long it is, which `shimDetail()`
 * carries (DESKTOP-3Y again, on 0.72.0).
 */
export class AgentBatchShimUnresolvedError extends AgentStartRefusedError {
  readonly reason: StartBlockedReason;
  readonly refusedFor: BatchShimRefusedFor;
  readonly shimGaveUp: BatchShimGiveUp;
  readonly shimShape?: BatchShimShape;
  readonly shimPs1?: BatchShimPs1Refusal;
  readonly shimTarget?: 'present' | 'missing';
  readonly shimTargetKind?: BatchShimTargetKind;
  readonly shimVariable?: BatchShimVariableShape;
  readonly shimVariableName?: BatchShimVariableName;
  readonly #detail: BatchShimGiveUpDetail;

  constructor(detail: BatchShimGiveUpDetail, refusedFor: BatchShimRefusedFor = 'too_long') {
    super(BATCH_SHIM_REFUSALS[refusedFor].message);
    this.name = 'AgentBatchShimUnresolvedError';
    this.refusedFor = refusedFor;
    this.reason = BATCH_SHIM_REFUSALS[refusedFor].reason;
    this.#detail = { ...detail };
    this.shimGaveUp = detail.gaveUp;
    if (detail.shape) this.shimShape = detail.shape;
    if (detail.ps1) this.shimPs1 = detail.ps1;
    if (detail.target) this.shimTarget = detail.target;
    if (detail.targetKind) this.shimTargetKind = detail.targetKind;
    if (detail.variable) this.shimVariable = detail.variable;
    if (detail.variableName) this.shimVariableName = detail.variableName;
  }

  /** Why the shim gave up, as the detail it was built from. */
  shimDetail(): BatchShimGiveUpDetail {
    return { ...this.#detail };
  }
}
