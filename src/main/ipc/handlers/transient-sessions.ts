import fs from 'node:fs';
import path from 'node:path';
import { ipcMain } from 'electron';
import { v4 as uuidv4 } from 'uuid';
import { IPC } from '../../../shared/ipc-channels';
import { resolveSpawnAccount } from '../../accounts/account-service';
import { buildSessionEnv } from '../../accounts/account-env';
import type { RestartOutcome } from '../../accounts/account-session-move';
import { resolveProjectRoot } from '../../../shared/git/git-utils';
import { isCommandTerminalSession } from '../../../shared/sessions/session-owner';
import {
  MAX_COMMAND_TERMINALS,
  commandTerminalSlotId,
  commandTerminalTitle,
  isCommandTerminalSlotId,
} from '../../../shared/command-terminal/command-terminal-name';
import { fetchIfStale } from '../../git/fetch-throttle';
import { gitAt, type GitClient } from '../../git/git-client';
import { checkOutRef } from '../../git/worktree-add';
import { resolveProjectDefaultBaseBranch } from '../helpers/default-base-branch';
import { trackFeatureUsed } from '../../analytics/usage';
import { agentRegistry } from '../../agent/agent-registry';
import { AgentCliNotFoundError } from '../../agent/shared/agent-cli-not-found';
import { resolveShimLaunch } from '../../agent/shared/shim-launch';
import { isSameCliPlace, shellForTarget, toStoredCliTarget } from '../../agent/shared/cli-target';
import { resolveBrowserAutomationConfig } from '../../browser/browser-automation-config';
import { canResumeConversationById } from '../../agent/shared/workflow-agent-capability';
import { resolveFreshAgentSessionId } from '../../agent/shared/fresh-agent-session-id';
import { resolveSavedPromptMessage, sendBoardPromptToCommandTerminal } from '../../board-prompts/send-board-prompt';
import { interpolatePromptWithoutTask } from '../../board-prompts/prompt-template';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { isUnixLikeShell, quoteArgKeepsNewlines } from '../../shared/paths';
import { resolveSpawnCli } from '../../remote/remote-launch';
import { pullHostFilesFor, pushHostFilesForSpawn, type HostFileSync } from '../../remote/host-file-sync';
import { awaitQueuedSessionStart, deliverOpeningPromptAndWait } from '../../automations/turn-end/agent-message-delivery';
import { promptMayBeTypedInstead, promptRidesCommandLine } from '../../transition-engine/resume-prompt-delivery';
import { unreadShimStartOf } from '../../pty/spawn/typed-launch-input';
import { recordRemoteCommandTerminal, remoteCommandTerminalSlots, settleFailedRemoteCommandTerminal } from '../helpers/remote-command-terminals';
import { heldByLiveSession, settleCommandTerminalResume } from '../helpers/command-terminal-background-session';
import { DEFAULT_AGENT, type LaunchStartPath, type Session } from '../../../shared/types';
import { appendCallerSession } from '../../agent/mcp-http/caller-url';
import { markCommandTerminalRespawn, forgetCommandTerminalRespawn } from '../helpers/command-terminal-browser';
import type {
  CommandTerminalHistorySearchResult,
  SpawnTransientSessionInput,
  SpawnTransientSessionResult,
  PermissionMode,
  SpawnSessionInput,
  SessionInjectSettingsInput,
  SessionInjectSettingsResult,
} from '../../../shared/types';
import type { SettingsChangeSpec, SpawnCommandOptions } from '../../agent/agent-adapter';
import { releaseCommandHold } from '../../pty/lifecycle/adapter-lifecycle';
import { reportPreflightFailure } from '../../pty/agent-launch-report';
import { AgentBatchShimUnresolvedError, AgentStartRefusedError } from '../../pty/spawn/agent-start-refused';
import type { IpcContext } from '../ipc-context';

/**
 * How long a phone's fetch may take. The phone gives every verb 10 s, and the
 * start answers only once the session exists, so the fetch cannot take the
 * 15 s `fetchIfStale` allows a desk user.
 */
const UNATTENDED_FETCH_TIMEOUT_MS = 5_000;

/**
 * The whole git phase of a phone's start (fetch, the dirty-tree probe, the
 * checkout and the fast-forward) gets this much. A step that has not begun by
 * then is skipped and the terminal starts on whatever HEAD is checked out, the
 * same fallback a git failure takes, so a large repo can delay a phone's start
 * but never fail it. A step already running is never cut short: abandoning a
 * checkout halfway would leave the working tree half switched.
 */
const UNATTENDED_GIT_BUDGET_MS = 6_000;

/**
 * Why a Command Terminal start was refused. The codes the mobile bridge reports
 * to a phone come from here, mapped in its `START_REFUSAL_CODES`. `slot-taken`
 * is internal (a desktop window asked for a slot a phone's terminal holds): it
 * carries a name of its own, which the window reads to start in the next free
 * slot. `spawn-failed` (the shell did not start) reaches a phone only as the generic start failure. `conversation-gone`
 * refuses a resume of a conversation with no record, or whose agent cannot
 * resume it; `conversation-open` one that a live terminal already holds, or
 * that another resume is starting.
 */
export type CommandTerminalStartErrorCode =
  | 'unknown-project'
  | 'command-terminal-limit'
  | 'slot-taken'
  | 'spawn-failed'
  | 'conversation-gone'
  | 'conversation-open';

export class CommandTerminalStartError extends Error {
  readonly code: CommandTerminalStartErrorCode;

  constructor(code: CommandTerminalStartErrorCode, message: string) {
    super(message);
    this.name = 'CommandTerminalStartError';
    this.code = code;
  }
}

/** The `slot-taken` refusal. Its name (`COMMAND_TERMINAL_SLOT_TAKEN_ERROR_NAME`) is all that
 *  tells the window which refusal it got: a rejection crosses IPC without its `code`. */
class CommandTerminalSlotTakenError extends CommandTerminalStartError {
  constructor(slot: string) {
    super('slot-taken', `${commandTerminalTitle(slot)} is already running.`);
    this.name = 'CommandTerminalSlotTakenError';
  }
}

export interface StartCommandTerminalInput extends SpawnTransientSessionInput {
  /**
   * Nobody is at the desk (a phone started it). The start runs the same steps
   * as the desktop's Add terminal, made unable to block: the fetch is
   * non-interactive and short, the git phase has one deadline, and it never
   * checks out under another agent that is live in the project folder.
   */
  unattended?: boolean;
}

/**
 * What main hands a start it makes on its own: a restart restoring a terminal
 * (command-terminal-restore.ts), or a move to another account starting one again
 * in its slot (`restartCommandTerminalOn`), which alone sets `accountId`. A third
 * argument rather than part of the input because the input arrives over IPC and
 * from a phone: only main restores or moves.
 *
 * The caller holds the conversation's claim already, so the start does not take
 * it (it would refuse its own claim with `conversation-open`), and it still
 * settles it once it has read the conversation. A start that throws before then
 * leaves the claim to its caller. Every other refusal stays what it is for any
 * resume.
 */
export interface CommandTerminalRestoreStart {
  /** The tag the terminal ran with, so its Stop still reaches what it left running. */
  processTag: string | null;
  /** The grid it last had, so an agent restored with the panel closed composes at it. */
  grid: { cols: number; rows: number } | null;
  /** The account to start on, for a terminal moved to another account (task #1200). */
  accountId?: string;
  /** What the resumed agent is told, for a terminal moved mid-turn: it picks the turn up. */
  prompt?: string;
  /** What the agent is told as it starts, with no turn: the account it was moved to (task #1248). */
  sessionStartContext?: string;
  /**
   * The slot the caller already holds: a move holds it across the old agent's exit, so no other
   * start takes it meanwhile. The start uses it and releases it, whichever way it ends.
   */
  reservation?: { slot: string; release: () => void };
}

/**
 * Slots a start in flight has claimed but not yet spawned into, per project.
 * Filled synchronously on entry, before the first await, so two starts racing
 * through detect, fetch and checkout cannot both take the same slot or both
 * pass the cap.
 */
const reservedSlotsByProject = new Map<string, Set<string>>();

/** Forget every in-flight reservation (for tests). */
export function clearCommandTerminalReservations(): void {
  reservedSlotsByProject.clear();
}

/** Whether a start in flight holds `slot` of `projectId`. */
export function isCommandTerminalSlotStarting(projectId: string, slot: string): boolean {
  return reservedSlotsByProject.get(projectId)?.has(slot) === true;
}

/**
 * A path as `projectRootIsShared` compares it. Not run through
 * `resolveProjectRoot`: that maps a task's worktree to the project root, and a
 * worktree has its own HEAD, so its agent never shares the root's checkout.
 */
function normalizeComparablePath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function commandTerminalLimitError(): CommandTerminalStartError {
  return new CommandTerminalStartError(
    'command-terminal-limit',
    `This project already has ${MAX_COMMAND_TERMINALS} Command Terminals running.`,
  );
}

function gitTookTooLong(currentBranch: string, targetBranch: string): { branch: string; checkoutError: string } {
  return {
    branch: currentBranch,
    checkoutError: `Staying on "${currentBranch}": git took too long, so this terminal did not switch to "${targetBranch}".`,
  };
}

/**
 * Claim a slot for a new Command Terminal in `projectId`, or throw the refusal.
 *
 * Occupied means a live transient row of the project (main removes a terminal's
 * row when it ends, so every row is live) or another start's reservation. The
 * cap counts the same set, so a crashed terminal never holds a phone at the cap,
 * and a start whose row has registered but whose reservation is not yet
 * released counts once. Returns the claimed slot and the function that releases
 * the reservation. It releases once: a start frees the slot as soon as its row
 * holds it and again as it settles, and by then the slot may be another start's.
 */
function reserveCommandTerminalSlot(
  context: IpcContext,
  projectId: string,
  requestedSlot: string | undefined,
  { onHost }: { onHost: boolean },
): { slot: string; release: () => void } {
  if (requestedSlot && !isCommandTerminalSlotId(requestedSlot)) {
    throw new Error(`Not a Command Terminal slot: ${requestedSlot}`);
  }
  const reserved = reservedSlotsByProject.get(projectId) ?? new Set<string>();
  const occupied = new Set<string>(reserved);
  if (onHost) {
    for (const slot of remoteCommandTerminalSlots(projectId)) occupied.add(slot);
  }
  let unslottedLiveCount = 0;
  for (const session of context.sessionManager.listSessions()) {
    // A workflow's own agent is transient too, but holds no terminal slot and
    // never counts against the terminal cap.
    if (!isCommandTerminalSession(session) || session.projectId !== projectId || session.status === 'exited') continue;
    if (session.commandTerminalSlot) occupied.add(session.commandTerminalSlot);
    else unslottedLiveCount += 1;
  }

  if (occupied.size + unslottedLiveCount >= MAX_COMMAND_TERMINALS) throw commandTerminalLimitError();

  let slot: string | null = null;
  if (requestedSlot) {
    if (occupied.has(requestedSlot)) {
      throw new CommandTerminalSlotTakenError(requestedSlot);
    }
    slot = requestedSlot;
  } else {
    for (let slotNumber = 1; slotNumber <= MAX_COMMAND_TERMINALS; slotNumber += 1) {
      const candidate = commandTerminalSlotId(slotNumber);
      if (!occupied.has(candidate)) {
        slot = candidate;
        break;
      }
    }
  }
  if (!slot) throw commandTerminalLimitError();

  reserved.add(slot);
  reservedSlotsByProject.set(projectId, reserved);
  const claimedSlot = slot;
  let released = false;
  return {
    slot: claimedSlot,
    release: () => {
      if (released) return;
      released = true;
      const current = reservedSlotsByProject.get(projectId);
      if (!current) return;
      current.delete(claimedSlot);
      if (current.size === 0) reservedSlotsByProject.delete(projectId);
    },
  };
}

/**
 * Whether another live session already runs in this project folder: a sibling
 * Command Terminal, or a task agent with no worktree. An unattended start must
 * not move HEAD under it.
 */
function projectRootIsShared(context: IpcContext, projectRoot: string): boolean {
  const comparableRoot = normalizeComparablePath(projectRoot);
  return context.sessionManager.listSessions().some((session) =>
    (session.status === 'running' || session.status === 'queued')
    && normalizeComparablePath(session.cwd) === comparableRoot);
}

/**
 * What started this terminal: a phone's start is unattended, a restart restores, and a move to
 * another account resumes it in place.
 */
function commandTerminalStartPath(input: StartCommandTerminalInput, restore: CommandTerminalRestoreStart | undefined): LaunchStartPath {
  if (restore?.accountId) return 'resume';
  if (restore) return 'startup_recovery';
  return input.unattended ? 'phone' : 'command_terminal';
}

/**
 * Start a Command Terminal: the project's default agent at the project root,
 * with no task and no database row. The desktop's Ctrl+Shift+P layer and a
 * phone's `command-terminal` start both come through here, so the cap, the slot
 * allocation, the checkout, and the spawn are the same for both.
 *
 * Works for any known project, open on the desktop or not: every input is read
 * from the named project (its path, config, agent, MCP URL), never from the
 * desktop's current one.
 */
export async function startCommandTerminal(
  context: IpcContext,
  input: StartCommandTerminalInput,
  restore?: CommandTerminalRestoreStart,
): Promise<SpawnTransientSessionResult> {
  const project = context.projectRepo.getById(input.projectId);
  if (!project) throw new CommandTerminalStartError('unknown-project', 'Cannot spawn transient session: project not found');

  const reservation = restore?.reservation ?? reserveCommandTerminalSlot(context, input.projectId, input.slot, { onHost: Boolean(project.remote) });
  // The conversation this start claimed for a resume, and the terminal that
  // took it; settled in the `finally`, whichever way the start ends.
  let claimedConversation: string | null = null;
  // The conversation the claimed one continued, when that is the id that
  // resumes it (settleCommandTerminalResume): claimed too, and settled with it.
  let claimedPredecessor: string | null = null;
  let resumedSessionId: string | null = null;
  let hostFiles: HostFileSync | null = null;
  let releaseRemoteStart: (() => void) | undefined;
  let registeredRemoteSessionId: string | undefined;
  try {
    const projectRoot = resolveProjectRoot(project.path);
    const config = context.configManager.getEffectiveConfig(projectRoot);
    let boardPrompt: string | undefined;
    if (input.boardPromptId !== undefined) {
      if (restore || input.resumeAgentSessionId || typeof input.boardPromptId !== 'string') {
        throw new RefusalError('A saved prompt can only start a fresh Command Terminal.');
      }
      // A Command Terminal has no task, so the prompt's task variables are dropped.
      boardPrompt = interpolatePromptWithoutTask(resolveSavedPromptMessage(context, project.path, input.boardPromptId));
    }

    // A resume runs on the agent that held the conversation, which may not be
    // the project's default any more.
    const resume = input.resumeAgentSessionId
      ? await resolveResumedConversation(context, input.projectId, input.resumeAgentSessionId)
      : null;
    if (resume) {
      if (!restore && !context.commandTerminalHistory?.claimResume(input.projectId, resume.agentSessionId)) {
        throw new CommandTerminalStartError('conversation-open', 'That conversation is already open in another terminal.');
      }
      claimedConversation = resume.agentSessionId;
    }
    const agentName = resume?.agentName ?? (project.default_agent || DEFAULT_AGENT);
    const adapter = agentRegistry.getOrThrow(agentName);
    const cliPathOverride = config.agent.cliPaths[agentName] ?? null;

    const spawnCli = await resolveSpawnCli({
      projectPath: project.path,
      cwd: projectRoot,
      adapter,
      cliPathOverride,
      requireRemote: Boolean(project.remote),
    });
    if (!spawnCli) throw new AgentCliNotFoundError(agentName, adapter.displayName);
    const { cliPath, cliTarget, remoteLaunch } = spawnCli;
    // The conversation is in the home of the place its CLI ran in. A CLI path
    // moved into, out of, or between WSL distros since then would hand the CLI
    // a `--resume` it cannot find.
    if (resume && !isSameCliPlace(resume.cliTarget, cliTarget)) {
      throw new CommandTerminalStartError('conversation-gone', 'That conversation ran where the agent\'s CLI path no longer points.');
    }
    // A conversation moved into the agent CLI's own background session (Claude
    // Code's `/bg`) can still be running there: a quit stops none, and a resume
    // beside it would put a second process on it. It is stopped first, unless a
    // live terminal still holds it, and the resume names the id a `--resume`
    // reaches. Both run only when the agent's own files show the move, so an
    // ordinary resume runs no CLI here. The stop comes before the resolve, so
    // the background session cannot take a turn between the two, and a start
    // refused below because another terminal holds the resolved id has stopped
    // it already. The CLI's stop keeps its conversation.
    let resumeAgentSessionId: string | null = null;
    if (resume) {
      resumeAgentSessionId = await settleCommandTerminalResume({
        adapter,
        agentSessionId: resume.agentSessionId,
        cwd: resume.cwd,
        place: cliTarget,
        resolveCliPath: async () => cliPath,
        isHeldLive: (backgroundId) => heldByLiveSession(context, backgroundId),
      });
      if (resumeAgentSessionId !== resume.agentSessionId) {
        if (!context.commandTerminalHistory?.claimResume(input.projectId, resumeAgentSessionId)) {
          throw new CommandTerminalStartError('conversation-open', 'That conversation is already open in another terminal.');
        }
        claimedPredecessor = resumeAgentSessionId;
      }
    }
    // The shell the PTY types the command into: it decides the quoting style
    // and which shim variant a `.cmd` head is swapped for (shim-launch.ts). A
    // distro CLI runs in that distro's shell, whatever the Terminal setting says.
    const shell = shellForTarget(cliTarget) ?? await context.sessionManager.getShell();
    const permissionMode = config.agent.permissionMode as PermissionMode;
    // The tag a terminal's processes carry. A restored terminal keeps its own: a
    // quit reaps nothing, so what it started before the restart still carries it.
    const transientTaskId = restore?.processTag ?? uuidv4();
    const sessionId = uuidv4();

    // A resume never fetches or checks out: it picks a conversation up where
    // the project is, and moving HEAD could move it under a sibling terminal.
    const { branch, checkoutError } = resume
      ? { branch: await readCheckedOutBranch(gitAt(projectRoot)), checkoutError: undefined }
      : await checkOutStartBranch(context, projectRoot, input);
    if (checkoutError && input.unattended) {
      console.log(`[COMMAND_TERMINAL] phone start in ${input.projectId.slice(0, 8)}: ${checkoutError}`);
    }

    // Create session directory for status/events bridge files so the
    // shimmer overlay can detect when Claude Code is ready. Named by the session,
    // never the tag: a restored terminal's tag names last run's directory, which
    // holds that run's status and which the project-open sweep is about to delete.
    const sessionDirectory = path.join(projectRoot, '.kangentic', 'sessions', sessionId);
    // sync-write-ok: this must throw, not degrade, for the same reason as
    // prepare-spawn.ts's session directory - a Command Terminal with no
    // session directory has nowhere to write status/events. This function
    // already throws plain Errors above for earlier preconditions (unknown
    // project, the cap, CLI not found), and both callers catch the rejection:
    // the desktop's spawnTransientSession callers (CommandTerminalWindow.tsx)
    // toast it, and the mobile bridge's command-terminal handler answers the
    // phone with `command-terminal-start-failed`.
    fs.mkdirSync(sessionDirectory, { recursive: true });
    const statusOutputPath = path.join(sessionDirectory, 'status.json');
    const eventsOutputPath = path.join(sessionDirectory, 'activity.json');

    // The same pre-spawn global-config step the task chokepoints run: trust
    // for the project root, kangentic pre-enabled in the agent's MCP list, and
    // Claude's diff panel closed. A Command Terminal is the likeliest maximized
    // pane, so it needs the diff-panel write most of all. Pinned by
    // tests/unit/spawn-entry-point-parity.test.ts (line order) and
    // tests/unit/transient-session-spawn-ensure-trust.test.ts (the runtime
    // guarantee: awaited, called once, with projectRoot, before buildCommand).
    hostFiles = await pullHostFilesFor(adapter, projectRoot, cliTarget);
    await adapter.ensureTrust(projectRoot, cliTarget);
    // A `.cmd` head under a PowerShell or Git Bash host launches through
    // cmd.exe; hand the builder the sibling shim the shell can run instead
    // (shim-launch.ts). No prompt here but a moved terminal's short `Continue.`,
    // and the head must match what task spawns use. A saved prompt uses the
    // strategy below to decide whether it can keep its original text.
    const launch = await resolveShimLaunch({ agentPath: cliPath, shell, prompt: restore?.prompt });
    const commandOptions: SpawnCommandOptions = {
      agentPath: launch.agentPath,
      prompt: boardPrompt ?? launch.prompt,
      taskId: transientTaskId,
      cwd: projectRoot,
      permissionMode,
      projectRoot,
      statusOutputPath,
      eventsOutputPath,
      // The namer (command-terminal-namer.ts) names the terminal from its
      // first prompt's text, which a prompt hook reports only when asked.
      capturePromptText: true,
      // The terminal's own KANGENTIC_TASK_ID, for an agent CLI that strips
      // inherited variables from its tool shells (Codex). The PTY carries it
      // from performSpawn; its leftovers are reaped when the terminal ends.
      taskProcessTag: transientTaskId,
      // The session's own id, minted here so the spawn below uses it too: a
      // folder-shared adapter file is held under it until the session ends.
      ptySessionId: sessionId,
      shell,
      mcpServerEnabled: config.mcpServer.enabled,
      browserAutomationEnabled: resolveBrowserAutomationConfig(config.browserAutomation).enabled,
      // Names the caller, as a task's spawn does (`prepare-spawn.ts`), so the
      // MCP server can tell this terminal's agent from a human client: it
      // resolves to the terminal's slot (`resolveMcpCaller`), which keys its
      // own Browser pane, and never to its synthetic task id. Each respawn of
      // the slot mints its own session id and so its own URL.
      mcpServerUrl: appendCallerSession(context.mcpServerHandle?.urlForProject(input.projectId), sessionId),
      mcpServerToken: context.mcpServerHandle?.token,
      // Project default model/effort, same tier board-task spawns apply. A
      // fresh Command Terminal starts on the project's preferred combo
      // instead of the CLI's own default. A resume starts on what the
      // conversation's context bar last set.
      model: resume?.model ?? project.default_model ?? undefined,
      effort: resume?.effort ?? project.default_effort ?? undefined,
      ...(resumeAgentSessionId ? { sessionId: resumeAgentSessionId, resume: true } : {}),
      cliTarget,
      // A Command Terminal starts on the agent's top account with room, like any session
      // (task #1057), or on the account a move names (task #1200). A WSL CLI keeps its single login.
      // A resumed conversation is handed over too, so its plan file reaches the account it lands on.
      account: cliTarget ? null : await resolveSpawnAccount(
        agentName,
        restore?.accountId,
        undefined,
        resumeAgentSessionId ? { agentSessionId: resumeAgentSessionId, cwd: projectRoot } : undefined,
      ),
      // A terminal moved to another account is told so as it starts, with no turn (task #1248).
      ...(restore?.sessionStartContext ? { sessionStartContext: restore.sessionStartContext } : {}),
    };
    const inputInAlternateScreen = adapter.firstPromptMayBeTyped?.(commandOptions) === true;
    let typedOpening: string | undefined;
    if (boardPrompt !== undefined) {
      // A fresh opening must arrive verbatim. Some Windows builders replace
      // double quotes, and a retained batch shim cannot carry line breaks.
      const needsLiteralPaste = ((launch.strategy === 'flattened-prompt' || !quoteArgKeepsNewlines(shell))
        && /[\n\t]/.test(boardPrompt))
        || (!isUnixLikeShell(shell) && boardPrompt.includes('"'))
        || boardPrompt.startsWith('-');
      if (needsLiteralPaste || !promptRidesCommandLine({
        prompt: boardPrompt,
        resuming: false,
        adapter,
        launchStrategy: launch.strategy,
        agentPath: launch.agentPath,
        shell,
        mayBeTyped: inputInAlternateScreen,
        onHost: remoteLaunch !== null,
      })) {
        if (adapter.firstPromptMayBeTyped && !inputInAlternateScreen) {
          throw new RefusalError('This agent cannot receive the prompt safely with its current terminal settings.');
        }
        typedOpening = boardPrompt;
        commandOptions.prompt = undefined;
      }
    }
    // A fresh session screen that prints no id (Cursor's) gets a chat created
    // first. A host terminal keeps the caller's id when its CLI accepts one so
    // it can adopt that conversation after a reconnect. Local terminals let
    // those CLIs report their own.
    const freshId = resume || (adapter.supportsCallerSessionId && !remoteLaunch)
      ? null
      : await resolveFreshAgentSessionId(adapter, {
          cliPath,
          workingDirectory: projectRoot,
          permissionMode,
          prompt: commandOptions.prompt,
          place: cliTarget,
        });
    const createdAgentSessionId = freshId?.agentSessionId ?? null;
    if (createdAgentSessionId) {
      commandOptions.sessionId = createdAgentSessionId;
      commandOptions.resume = false;
    }
    const buildCommandLine = (): string => adapter.buildCommand(commandOptions);
    let command = buildCommandLine();

    let extraEnv: Record<string, string> | null;
    try {
      extraEnv = buildSessionEnv(adapter, commandOptions);
      // A `.cmd` shim that cannot be read past limits the whole line, which is
      // known only now that it is built. The prompt is typed in where it may be.
      if (boardPrompt !== undefined && typedOpening === undefined
        && promptMayBeTypedInstead({ prompt: boardPrompt, resuming: false, mayBeTyped: inputInAlternateScreen })
        && unreadShimStartOf({
          command,
          shell,
          env: extraEnv ?? undefined,
          statusOutputPath,
          eventsOutputPath,
          agentParser: adapter,
          onHost: remoteLaunch !== null,
        }) !== null) {
        typedOpening = boardPrompt;
        commandOptions.prompt = undefined;
        command = buildCommandLine();
      }
    } catch (error) {
      // The built command never reached spawn(), so release its hold. From the
      // spawn() call on, spawn() releases a spawn that never runs.
      releaseCommandHold(adapter, projectRoot, sessionId);
      throw error;
    }
    await pushHostFilesForSpawn(hostFiles, sessionId, () => releaseCommandHold(adapter, projectRoot, sessionId));
    const spawnInput: SpawnSessionInput = {
      id: sessionId,
      taskId: transientTaskId,
      projectId: input.projectId,
      command,
      cwd: projectRoot,
      ...(remoteLaunch ? { remote: remoteLaunch.remote } : {}),
      startPath: commandTerminalStartPath(input, restore),
      openingPrompt: typedOpening !== undefined ? 'typed' : commandOptions.prompt ? 'command_line' : 'none',
      sessionIdCreation: freshId?.sessionIdCreation ?? 'not_asked',
      agentCliVersion: spawnCli.version,
      agentCliPath: launch.agentPath,
      env: extraEnv ?? undefined,
      statusOutputPath,
      eventsOutputPath,
      transient: true,
      commandTerminalSlot: reservation.slot,
      // The RESOLVED branch, not `input.branch`: the checkout above falls back to
      // whatever is actually checked out when the requested branch cannot be
      // switched to, and the monitor must report where the terminal really is.
      commandTerminalBranch: branch,
      agentParser: adapter,
      agentName: adapter.name,
      accountId: commandOptions.account?.id ?? null,
      accountKind: commandOptions.account?.kind ?? null,
      permissionMode,
      inputInAlternateScreen,
      exitSequence: adapter.getExitSequence?.() ?? ['\x03'],
      cols: input.cols,
      rows: input.rows,
      // No window fits a terminal restored with the panel closed, and its agent
      // composes at the grid it starts on.
      ...(restore?.grid ? { restoredGrid: restore.grid } : {}),
      agentSessionId: resumeAgentSessionId ?? createdAgentSessionId ?? undefined,
      ...(resumeAgentSessionId ? { resuming: true } : {}),
      ...(resumeAgentSessionId || boardPrompt !== undefined ? { hasUserInput: true } : {}),
      // The shell the command was built for, and where its CLI runs.
      shell,
      cliTarget: toStoredCliTarget(cliTarget),
    };
    if (remoteLaunch) {
      try {
        releaseRemoteStart = recordRemoteCommandTerminal(spawnInput);
        registeredRemoteSessionId = sessionId;
      } catch (error) {
        releaseCommandHold(adapter, projectRoot, sessionId);
        throw error;
      }
    }
    const session = await context.sessionManager.spawn(spawnInput);

    // A shell that could not start (a configured shell not on PATH) comes back
    // as an exited row with no PTY, and its exit was announced before this
    // returned, so neither caller would ever see it: the desktop window waited
    // on its launch shimmer for good. End the row here, as a PTY that exits on
    // its own ends, and fail the start so both callers report it.
    if (session.status === 'exited') {
      context.sessionManager.endCommandTerminal(session.id);
      throw new CommandTerminalStartError(
        'spawn-failed',
        remoteLaunch
          ? 'The project host could not start the Command Terminal. Check the host connection and shell.'
          : `The terminal's shell "${shell}" did not start; check it in Settings > Terminal.`,
      );
    }

    // The row in the registry holds the slot now. A prompt that has to be typed in keeps this
    // start open long after that, and a Stop or a branch switch meanwhile frees the slot for
    // the next start.
    reservation.release();

    resumedSessionId = session.id;
    // A resumed terminal keeps the name it had. Seeded before any prompt, so
    // the namer (first write wins) leaves it alone. A name a user chose or
    // cleared goes back in as a user's name, which keeps the namer off even
    // when the row holds no name.
    if (resume?.namedByUser) context.sessionManager.renameCommandTerminal(session.id, resume.label);
    else if (resume?.label) context.sessionManager.setCommandTerminalLabel(session.id, resume.label);
    // Earlier conversations are recorded when a session reports its id. A chat
    // created before launch already has one, and the print stream will not
    // report it again, so say so now. The session row is in the registry.
    if (createdAgentSessionId) {
      context.sessionManager.emit('agent-session-id', session.id, transientTaskId, input.projectId, createdAgentSessionId);
    }
    // So a `/clear` in the resumed terminal keeps them on its next row.
    if (resume) context.commandTerminalHistory?.recordRuntimeSettings(session.id, { model: resume.model, effort: resume.effort });

    // Volume for these sessions comes from session_spawn (isTransient: true),
    // adoption from this feature; the old transient_session_spawn event was a
    // third answer to the same question and was removed rather than renamed.
    // A restored terminal is nobody using the feature: the app brought it back.
    if (!restore) trackFeatureUsed('command_terminal');
    const result: SpawnTransientSessionResult = {
      session,
      slot: reservation.slot,
      branch,
      ...(checkoutError ? { checkoutError } : {}),
    };
    if (typedOpening !== undefined) {
      if (session.status === 'queued' && !await awaitQueuedSessionStart(context, session.id)) {
        result.promptDeliveryError = true;
      } else if (await deliverOpeningPromptAndWait(context, {
        taskId: transientTaskId,
        sessionId: session.id,
        prompt: typedOpening,
        verifier: null,
        singleSubmit: true,
      })) {
        result.promptDeliveryError = true;
      }
      const current = context.sessionManager.getSession(session.id);
      if (!current || current.status === 'exited') {
        throw new RefusalError('The Command Terminal closed before its prompt could be confirmed.');
      }
      result.session = current;
    }
    return result;
  } catch (error) {
    hostFiles?.abandon();
    if (registeredRemoteSessionId) void settleFailedRemoteCommandTerminal(context, project, registeredRemoteSessionId);
    // A typed refusal is an answer, a start the spawn refused is another, and a
    // shell that did not start reported from its own spawn, so only what nothing
    // expected reports here. A shim the launcher cannot resolve is a refusal that
    // still reports: it is a gap in the launcher, not the user's input.
    const refusedAsExpected = error instanceof AgentStartRefusedError && !(error instanceof AgentBatchShimUnresolvedError);
    if (!(error instanceof CommandTerminalStartError) && !(error instanceof RefusalError) && !refusedAsExpected) {
      reportPreflightFailure({
        cause: 'command_terminal',
        error,
        agent: project.default_agent,
        startPath: commandTerminalStartPath(input, restore),
      });
    }
    throw error;
  } finally {
    // A start that failed before its row held the slot must free it. After that this is a no-op.
    reservation.release();
    releaseRemoteStart?.();
    if (claimedConversation) context.commandTerminalHistory?.settleResume(input.projectId, claimedConversation, resumedSessionId);
    if (claimedPredecessor) context.commandTerminalHistory?.settleResume(input.projectId, claimedPredecessor, resumedSessionId);
  }
}

/**
 * Restart a running Command Terminal in its own slot on `accountId`, resuming
 * its conversation (task #1200): the account order moved, or Switch to named the
 * account. `prompt` is what a terminal caught mid-turn is told; an idle one
 * resumes with none. `stillSafe` is asked once more just before the stop. The
 * end, and everything that refuses it, is `endCommandTerminalForRestart`.
 */
export async function restartCommandTerminalOn(
  context: IpcContext,
  sessionId: string,
  accountId: string,
  prompt: string | undefined,
  stillSafe: () => boolean,
  sessionStartContext?: string,
): Promise<RestartOutcome> {
  const ended = endCommandTerminalForRestart(context, sessionId, stillSafe);
  if (typeof ended === 'string') return ended;
  const started = await ended.startAgain({ accountId, prompt, sessionStartContext });
  return started !== null && started.accountId === accountId ? 'moved' : 'failed';
}

/**
 * A Command Terminal a restart ended, holding its slot and its conversation until it starts again. A move to
 * another account starts it at once; an update of a host's program (`program-update.ts`) starts it once the
 * host runs the new program. `giveUp` hands the slot and the conversation back for a restart that will not
 * come, and is a no-op once `startAgain` took them.
 */
export interface EndedCommandTerminalRestart {
  /** The account it ran on, for a restart that keeps it. */
  readonly accountId: string | null;
  /** Wait for the old agent, then start in the same slot, resuming the conversation. Null when it did not come back. */
  startAgain(options: { accountId?: string; prompt?: string; sessionStartContext?: string }): Promise<{ sessionId: string; accountId: string | null } | null>;
  giveUp(): void;
}

/**
 * Whether a running Command Terminal can end and start again in its slot with its conversation, asked without
 * ending anything. `restart`: it can. `unused`: nobody has typed into it, so it has no conversation to bring
 * back, and its end loses nothing. `unresumable`: it was used, but its agent's conversation id is not captured
 * yet, its agent cannot resume a conversation by id, or the conversation has no history row, so an end would
 * lose it. A session that is not a running Command Terminal is `unresumable` too: nothing may end it here.
 */
export function commandTerminalRestartability(context: IpcContext, sessionId: string): 'restart' | 'unused' | 'unresumable' {
  const session = context.sessionManager.getSession(sessionId);
  if (!session || !isCommandTerminalSession(session) || session.status !== 'running') return 'unresumable';
  if (session.hasUserInput !== true) return 'unused';
  // Typed into, with the agent's id still to come (an adapter that reports it late): a conversation exists.
  if (!session.agentSessionId) return 'unresumable';
  if (!canRestartInSlot(context, session)) return 'unresumable';
  return context.commandTerminalHistory?.find(session.projectId, session.agentSessionId) ? 'restart' : 'unresumable';
}

/** It has a slot to come back to and an agent that resumes a conversation by id. */
function canRestartInSlot(context: IpcContext, session: Session): boolean {
  const agentName = context.sessionManager.getSessionAgentName(session.id);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  return Boolean(session.commandTerminalSlot && adapter && canResumeConversationById(adapter));
}

/**
 * The end half of a restart in a slot (a move to another account, or an update of a host's program), returning
 * the ended terminal to start again. The terminal keeps its slot, name, grid, process tag and Browser pane: the
 * end is marked a respawn, so the window stays and pairs with the slot's next terminal, and the leftover reaper
 * and the background-session stop leave what its agent left running alone once the new terminal runs under the
 * same tag (a restart that gives up is reaped as any end is). The start waits for the old agent to exit, so two
 * agents never hold one conversation, and the slot is held meanwhile, so a phone's start cannot take it.
 *
 * Everything that can refuse is checked before the end: `failed` for a terminal whose agent cannot resume a
 * conversation by id, or whose conversation has no history row, and `deferred` for one nobody has used yet
 * (its row is deleted when it ends, and its first turn gives it one), one whose conversation id is still to
 * come, or one that `stillSafe` no longer passes. Synchronous, so the end, the claim and the reservation land
 * in one tick.
 */
export function endCommandTerminalForRestart(
  context: IpcContext,
  sessionId: string,
  stillSafe: () => boolean,
): EndedCommandTerminalRestart | 'failed' | 'deferred' {
  const session = context.sessionManager.getSession(sessionId);
  if (!session || !isCommandTerminalSession(session) || session.status !== 'running') return 'failed';
  if (!canRestartInSlot(context, session)) return 'failed';
  // Nothing has reached it yet, or its conversation's id is still to come: wait for its first turn.
  if (session.hasUserInput !== true || !session.agentSessionId) return 'deferred';
  const slot = session.commandTerminalSlot;
  const agentSessionId = session.agentSessionId;
  const history = context.commandTerminalHistory;
  if (commandTerminalRestartability(context, sessionId) !== 'restart' || !slot || !history) return 'failed';
  if (!stillSafe()) return 'deferred';
  // The grid the desktop last gave it, so the new agent composes at the window's size.
  const grid = context.sessionManager.getLastDesktopDimensions(sessionId) ?? context.sessionManager.getDimensions(sessionId);
  const exited = context.sessionManager.awaitExit(sessionId);
  markCommandTerminalRespawn(sessionId);
  try {
    context.sessionManager.endCommandTerminal(sessionId, { respawn: true });
  } finally {
    forgetCommandTerminalRespawn(sessionId);
  }
  // Taken in the same tick as the end: the end recorded the conversation as ended, and an Earlier
  // click or a phone's resume must not take it while the old agent exits.
  if (!history.claimResume(session.projectId, agentSessionId)) {
    console.warn(`[COMMAND_TERMINAL] ${agentSessionId.slice(0, 8)} could not be claimed to restart it in its slot; it stays in Earlier`);
    return 'failed';
  }
  // Held from the end to the start, so no other start takes the slot while the old agent exits.
  let reservation: { slot: string; release: () => void };
  try {
    const onHost = Boolean(context.projectRepo.getById(session.projectId)?.remote);
    reservation = reserveCommandTerminalSlot(context, session.projectId, slot, { onHost });
  } catch (error) {
    // report-ok: the end freed this slot in the same tick, so only the cap can refuse it (a start
    // already in flight holds the last place); the conversation goes back to Earlier.
    history.settleResume(session.projectId, agentSessionId, null);
    const reason = error instanceof CommandTerminalStartError ? error.code : 'unknown';
    console.warn(`[COMMAND_TERMINAL] ${agentSessionId.slice(0, 8)} lost its slot while restarting: ${reason}`);
    return 'failed';
  }
  // Every way the restart gives up after the end: the slot and the conversation go back. Both are
  // no-ops once a start took them over.
  let settled = false;
  const giveUp = (): void => {
    if (settled) return;
    settled = true;
    movingCommandTerminals.delete(sessionId);
    reservation.release();
    history.settleResume(session.projectId, agentSessionId, null);
  };
  const move = { stopped: false };
  movingCommandTerminals.set(sessionId, move);
  const startAgain = async (options: { accountId?: string; prompt?: string; sessionStartContext?: string }): Promise<{ sessionId: string; accountId: string | null } | null> => {
    if (settled) return null;
    try {
      await exited;
      // Given up while the old agent exited: the slot and the conversation are already back.
      if (settled) return null;
      // The user pressed Stop on the window while the old agent exited: no terminal comes back.
      if (move.stopped) {
        giveUp();
        return null;
      }
      settled = true;
      const result = await startCommandTerminal(
        context,
        { projectId: session.projectId, slot, resumeAgentSessionId: agentSessionId },
        {
          processTag: session.taskId,
          grid,
          reservation,
          ...(options.accountId ? { accountId: options.accountId } : {}),
          ...(options.prompt ? { prompt: options.prompt } : {}),
          ...(options.sessionStartContext ? { sessionStartContext: options.sessionStartContext } : {}),
        },
      );
      if (move.stopped) {
        context.sessionManager.endCommandTerminal(result.session.id);
        return null;
      }
      return { sessionId: result.session.id, accountId: result.session.accountId ?? null };
    } catch (error) {
      // report-ok: startCommandTerminal reported anything unexpected before it threw; a refusal is an
      // answer. The conversation stays in Earlier.
      const reason = error instanceof CommandTerminalStartError ? error.code : (error instanceof Error ? error.name : 'unknown');
      console.warn(`[COMMAND_TERMINAL] ${agentSessionId.slice(0, 8)} did not start again: ${reason}`);
      // A start that ran released the reservation and settled the claim itself, and a second release or
      // settle is a no-op; a throw before it leaves both held, so give them back either way.
      settled = false;
      giveUp();
      return null;
    } finally {
      movingCommandTerminals.delete(sessionId);
    }
  };
  return {
    accountId: session.accountId ?? null,
    startAgain,
    giveUp,
  };
}

/**
 * Command Terminals a restart in their slot (a move to another account, an update of a host's program)
 * has ended and is to start again, by the ended session's id. A Stop the window sends in that gap names
 * the ended id, which `endCommandTerminal` no longer finds, so it lands here instead and the restart
 * starts nothing.
 */
const movingCommandTerminals = new Map<string, { stopped: boolean }>();

/** A Stop for a terminal a move ended: the move gives up. False when no move holds that id. */
export function stopCommandTerminalMove(sessionId: string): boolean {
  const move = movingCommandTerminals.get(sessionId);
  if (!move) return false;
  move.stopped = true;
  return true;
}

/**
 * The earlier conversation a resume picks up, or the refusal. Read from the
 * project's own history (command-terminal-history.ts), never from the renderer.
 */
async function resolveResumedConversation(
  context: IpcContext,
  projectId: string,
  agentSessionId: string,
): Promise<{
    agentSessionId: string;
    agentName: string;
    label: string | null;
    namedByUser: boolean;
    cliTarget: string | null;
    cwd: string;
    model: string | null;
    effort: string | null;
  }> {
  const history = context.commandTerminalHistory;
  const row = history?.find(projectId, agentSessionId) ?? null;
  const adapter = row ? agentRegistry.get(row.agent_name) : undefined;
  // The transcript too: an agent purges old ones, and one gone since the list
  // was read would start a resume the CLI cannot find.
  const resumable = history && row && adapter && canResumeConversationById(adapter)
    ? await history.conversationAvailable(row)
    : false;
  if (!row || !resumable) {
    throw new CommandTerminalStartError('conversation-gone', 'That conversation can no longer be resumed.');
  }
  return {
    agentSessionId: row.agent_session_id,
    agentName: row.agent_name,
    label: row.label,
    namedByUser: row.named_by_user === 1,
    cliTarget: row.cli_target ?? null,
    cwd: row.cwd,
    model: row.model ?? null,
    effort: row.effort ?? null,
  };
}

/** The branch the checkout is on, or "unknown" when git cannot say. */
async function readCheckedOutBranch(git: GitClient): Promise<string> {
  try {
    return (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
  } catch {
    // report-ok: git cannot name a branch in a folder that is no repository or has no commit
    // yet, and "unknown" is the answer the terminal's branch pill shows.
    return 'unknown';
  }
}

/**
 * Fetch and check out the branch a COLD start runs on, and report where it
 * actually landed. Reattaching to a live PTY never comes through here, so a
 * reattach can never move HEAD out from under a running agent.
 *
 * Never throws: every failure falls back to whatever is checked out, with the
 * reason in `checkoutError`, because a terminal that will not launch over a git
 * problem is worse than one on the wrong branch.
 *
 * The checkout and merge run repository hooks, so git starts through `gitAt`
 * (`execFileAsync`), whose env never carries Crashpad's pipe name
 * (child-env.ts). simple-git can only be given an env through `.env()`, which
 * refuses one carrying `EDITOR`, `VISUAL`, `PAGER` or any `GIT_*` key.
 */
async function checkOutStartBranch(
  context: IpcContext,
  projectRoot: string,
  input: StartCommandTerminalInput,
): Promise<{ branch: string; checkoutError?: string }> {
  const git = gitAt(projectRoot);
  // The board-overlaid default, the same chain every task spawn and the
  // renderer's branch pill resolve, so main's checkout target and the pill's
  // default cannot disagree when kangentic.json sets the base.
  const targetBranch = input.branch || resolveProjectDefaultBaseBranch(context, projectRoot);
  const unattended = input.unattended === true;
  const gitDeadline = Date.now() + UNATTENDED_GIT_BUDGET_MS;
  const pastDeadline = (): boolean => unattended && Date.now() > gitDeadline;

  const readCurrentBranch = (): Promise<string> => readCheckedOutBranch(git);

  // A phone start never moves HEAD under another live agent in this folder.
  // Nobody is at the desk to see the branch change under it, so it starts
  // where that agent is working instead.
  if (unattended && projectRootIsShared(context, projectRoot)) {
    const currentBranch = await readCurrentBranch();
    if (currentBranch === targetBranch) return { branch: currentBranch };
    return {
      branch: currentBranch,
      checkoutError: `Staying on "${currentBranch}": another agent is running in the project folder, so this terminal did not switch to "${targetBranch}".`,
    };
  }

  // Fetch latest from origin and checkout the requested branch before spawning.
  // This ensures Claude Code loads up-to-date commands/skills from the remote.
  // Best-effort and throttled; an unattended fetch can neither prompt nor run
  // past the phone's budget.
  const startPoint = unattended
    ? await fetchIfStale(git, projectRoot, targetBranch, {
      nonInteractive: true,
      signal: AbortSignal.timeout(UNATTENDED_FETCH_TIMEOUT_MS),
    })
    : await fetchIfStale(git, projectRoot, targetBranch);

  try {
    const currentBranch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
    if (currentBranch !== targetBranch && pastDeadline()) return gitTookTooLong(currentBranch, targetBranch);
    // An AUTO checkout (no branch picked) has no user gesture behind it beyond
    // opening a terminal, and a plain `git checkout` carries non-conflicting
    // uncommitted changes onto the base branch silently, so someone with work
    // in progress on a feature branch would find it sitting on the base. Stay
    // put when tracked files are modified. An explicit picker choice keeps
    // git's own behavior (and the failure toast below). Probed only when a
    // switch is actually due; untracked files do not count, matching
    // WorktreeManager.checkoutBranch.
    const stayPut = currentBranch !== targetBranch && !input.branch && (await hasTrackedChanges(git));
    if (stayPut) {
      return {
        branch: currentBranch,
        checkoutError: `Staying on "${currentBranch}": the working tree has uncommitted changes, so this terminal did not switch to "${targetBranch}".`,
      };
    }
    if (currentBranch !== targetBranch) {
      if (pastDeadline()) return gitTookTooLong(currentBranch, targetBranch);
      await checkOutRef(git, { directory: projectRoot, ref: targetBranch });
    }

    // Fast-forward merge to incorporate fetched remote changes. Skipped on
    // the stay-put paths above: it would fast-forward the WRONG branch.
    if (startPoint.startsWith('origin/') && !pastDeadline()) {
      try {
        await git.merge([startPoint, '--ff-only']);
      } catch {
        // report-ok: git refuses a fast-forward over a dirty tree or a diverged history, and
        // the terminal starts on the local state.
      }
    }
    return { branch: targetBranch };
  } catch (error) {
    // report-ok: git refuses a checkout over a dirty working tree or of a branch that does
    // not exist locally. The terminal starts on whatever is checked out, and checkoutError
    // below tells the user so in a toast.
    const branch = await readCurrentBranch();
    // Git's own text is multi-line and names paths, so it goes to the log and
    // the toast body stays one sentence, shaped like the refusals above.
    console.warn(`[COMMAND_TERMINAL] checkout of "${targetBranch}" failed:`, error);
    return {
      branch,
      checkoutError: `Staying on "${branch}": git could not switch this terminal to "${targetBranch}".`,
    };
  }
}

/**
 * Transient sessions are the agent terminals spawned from the command bar
 * (Ctrl+Shift+P) or a paired phone. They run at the project root with no task
 * association and no `sessions` row; the conversations they held are recorded
 * apart (command-terminal-history.ts) so an ended one can be resumed.
 */
export function registerTransientSessionHandlers(context: IpcContext): void {
  // The panel's Earlier list. A read: it changes nothing, and a project the
  // desktop does not have open answers too.
  // A project id that names no project gets an empty list, never a database
  // file opened (and created) for it.
  ipcMain.handle(IPC.COMMAND_TERMINAL_HISTORY_LIST, (_, projectId: unknown) => {
    if (typeof projectId !== 'string' || !context.projectRepo.getById(projectId)) return [];
    return context.commandTerminalHistory?.list(projectId) ?? [];
  });

  // An Earlier row's Rename and Remove. By conversation, within the project the
  // row was shown for; a project that names no project changes nothing, and a
  // conversation a live terminal holds is refused (false). Null is a clear.
  ipcMain.handle(IPC.COMMAND_TERMINAL_HISTORY_RENAME, (_, projectId: unknown, agentSessionId: unknown, name: unknown) => {
    if (typeof projectId !== 'string' || typeof agentSessionId !== 'string' || (name !== null && typeof name !== 'string')) return false;
    if (!context.projectRepo.getById(projectId)) return false;
    return context.commandTerminalHistory?.rename(projectId, agentSessionId, name) ?? false;
  });

  ipcMain.handle(IPC.COMMAND_TERMINAL_HISTORY_REMOVE, (_, projectId: unknown, agentSessionId: unknown) => {
    if (typeof projectId !== 'string' || typeof agentSessionId !== 'string') return false;
    if (!context.projectRepo.getById(projectId)) return false;
    return context.commandTerminalHistory?.remove(projectId, agentSessionId) ?? false;
  });

  // The Earlier search's text half. Names and first prompts match in the
  // renderer from the list it already has; only the transcripts need this.
  ipcMain.handle(IPC.COMMAND_TERMINAL_HISTORY_SEARCH, (_, projectId: unknown, query: unknown) => {
    const nothing: CommandTerminalHistorySearchResult = { indexingOff: false, hits: [] };
    if (typeof projectId !== 'string' || typeof query !== 'string' || !context.projectRepo.getById(projectId)) return nothing;
    return context.commandTerminalHistory?.searchText(projectId, query) ?? nothing;
  });

  // Routed by the input's project, never the one the main window shows: a
  // detached Command Terminal window starts terminals for its own project
  // whatever the board is on, the welcome screen included. An unknown project
  // is refused inside, as a phone's start is.
  ipcMain.handle(IPC.SESSION_SPAWN_TRANSIENT, async (_, input: SpawnTransientSessionInput) =>
    startCommandTerminal(context, input));

  // The branch the terminal's checkout is actually on, re-derived from live
  // HEAD by the renderer. A passive holder, last write wins: the Monitor row
  // and a post-reload adopt read it back.
  ipcMain.handle(IPC.SESSION_SET_TRANSIENT_BRANCH, (_, sessionId: string, branch: string) => {
    context.sessionManager.setCommandTerminalBranch(sessionId, branch);
  });

  // The user renames a terminal, from its header, its ... menu or its rail row.
  // By session id: the history row the rename updates is found through the
  // session's own project, never the board the main window shows. Null is a
  // clear; anything else that is not a string is refused rather than read as
  // one, since a clear also turns the namer off for good.
  ipcMain.handle(IPC.SESSION_RENAME_TRANSIENT, (_, sessionId: unknown, name: unknown) => {
    if (typeof sessionId !== 'string' || (name !== null && typeof name !== 'string')) return false;
    return context.sessionManager.renameCommandTerminal(sessionId, name);
  });

  // A saved prompt picked from a running terminal's menu, pasted into its agent.
  // By session id: the prompt is read from the terminal's own project.
  // Both ids are checked inside, where each refusal's wording lives once.
  ipcMain.handle(IPC.SESSION_SEND_BOARD_PROMPT, (_, sessionId: unknown, promptId: unknown) => (
    sendBoardPromptToCommandTerminal(context, sessionId, promptId)
  ));

  ipcMain.handle(IPC.SESSION_KILL_TRANSIENT, (_, sessionId: string, options?: { respawn?: boolean }) => {
    // The handler returns at once - the window closes at once - and only the
    // session directory's delete waits for the shell (endCommandTerminal). An
    // id with no live row is a no-op, as it always was; a task's session is
    // refused, since this channel ends a Command Terminal and nothing else.
    //
    // `respawn` is a branch switch or a resume in place: the slot starts again
    // at once under a new session, so its Browser pane is kept (see
    // `command-terminal-browser.ts`). Marked before the end, whose removal push
    // is what the browser cleanup listens for, and forgotten once the end
    // returns: the removal is synchronous, so a mark still set then is one no
    // removal spent (no row, a task's row, or a throw), and it must not keep
    // the browser through a later end of the same id.
    const respawn = options?.respawn === true;
    if (respawn) markCommandTerminalRespawn(sessionId);
    let outcome: ReturnType<typeof context.sessionManager.endCommandTerminal>;
    try {
      outcome = context.sessionManager.endCommandTerminal(sessionId);
    } finally {
      if (respawn) forgetCommandTerminalRespawn(sessionId);
    }
    if (outcome === 'not-command-terminal') throw new Error('Not a Command Terminal session');
    // A Stop pressed while a move to another account restarts this terminal names the id the move
    // ended: the move then starts nothing.
    if (outcome === 'not-found' && !respawn) stopCommandTerminalMove(sessionId);
  });

  // Session-keyed model/effort injection for transient (command-terminal)
  // sessions. These have no task row, so the task-keyed
  // TASK_SET_RUNTIME_OVERRIDE handler cannot serve them. The live slash-command
  // inject is best-effort, and what the picker set is kept on the conversation's
  // history row, where a resume starts from. Mutates no per-task state, so it
  // does not take a task lock.
  ipcMain.handle(
    IPC.SESSION_INJECT_SETTINGS,
    async (_, input: SessionInjectSettingsInput): Promise<SessionInjectSettingsResult> => {
      // Prefer the live session's actual agent (recorded at spawn); fall back
      // to the agent the renderer resolved (the project default) if the
      // registry has no record for this session.
      const resolvedAgentName = context.sessionManager.getSessionAgentName(input.sessionId) ?? input.agent;
      const adapter = agentRegistry.get(resolvedAgentName);
      if (!adapter) {
        return { ok: false, reason: `unknown agent "${resolvedAgentName}"` };
      }

      // The PTY must be live for an inject to land. Transient sessions live in
      // the session manager but carry no DB row, so look them up directly.
      const session = context.sessionManager.getSession(input.sessionId);
      if (!session) {
        return { ok: false, reason: 'session not found' };
      }

      const currentModel = input.currentModel ?? null;
      const currentEffort = input.currentEffort ?? null;
      const nextModel = input.model !== undefined ? input.model : currentModel;
      const nextEffort = input.effort !== undefined ? input.effort : currentEffort;
      const spec: SettingsChangeSpec = {
        model: nextModel,
        modelChanged: input.model !== undefined && input.model !== currentModel,
        effort: nextEffort,
        effortChanged: input.effort !== undefined && input.effort !== currentEffort,
      };

      if (isCommandTerminalSession(session)) {
        context.commandTerminalHistory?.recordRuntimeSettings(input.sessionId, {
          model: input.model ?? null,
          effort: input.effort ?? null,
        });
      }

      const sequence = adapter.getInjectionSequence?.(spec) ?? [];
      if (sequence.length === 0) return { ok: true, injected: false };

      // Best-effort live injection. Transient sessions have no DB row, so the
      // command-injection verifier (which needs a SessionRepository + task id)
      // cannot be used; schedule without one, mirroring the auto_command path.
      // The scheduler keys its coalesce/cancel map by the first argument, so
      // we pass the sessionId there as well as the PTY target.
      // A Command Terminal has no task row, so there is nothing to persist an
      // outcome against and no escalation target: its delivery is inherently
      // `unconfirmed`. It still inherits the handshake chain and clear policy,
      // because those live in `submitKeystrokes` rather than here.
      context.terminalSubmitScheduler.scheduleKeystrokes(
        input.sessionId,
        input.sessionId,
        sequence.map((text) => ({ text, verify: 'none' as const })),
        {},
      );
      return { ok: true, injected: true };
    },
  );
}

/**
 * Whether the working tree has modifications to TRACKED files (staged or not).
 * Untracked files are ignored: a checkout carries them along harmlessly, and
 * counting them would pin every terminal to its current branch the moment a
 * build artifact appears. The same filter `WorktreeManager.checkoutBranch` and
 * `TASK_UPDATE_FROM_BASE` use.
 */
async function hasTrackedChanges(git: Pick<GitClient, 'status'>): Promise<boolean> {
  const status = await git.status();
  return status.files.some((file) => file.index !== '?' && file.working_dir !== '?');
}
