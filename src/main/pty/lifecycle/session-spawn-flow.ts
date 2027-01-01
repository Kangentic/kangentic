import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import * as traceRecorder from '../../activity-engine/trace-recorder';
import type { AgentParser, Session, SessionContext, SpawnSessionInput } from '../../../shared/types';
import type { SessionRegistry, ManagedSession } from '../session-registry';
import { toSession } from '../session-registry';
import type { SessionTelemetry } from '../../activity-engine/session-telemetry';
import type { SessionIdManager } from './session-id-manager';
import { quotedIdTokens } from './quoted-session-ids';
import type { SessionFileManager } from './session-file-manager';
import { resetStatusFiles, type StatusFileReader } from '../readers/status-file-reader';
import type { SessionHistoryReader } from '../readers/session-history-reader';
import type { SessionQueue } from '../session-queue';
import type { FirstOutputTracker } from './first-output-tracker';
import type { PtyHandle, PtyHostClient, PtyHostSpawnOutcome } from '../host/pty-host-client';
import { attachAdapter, disposeAdapterAttachment, removeAdapterHooks } from './adapter-lifecycle';
import { safeKillPty } from './pty-kill';
import { AgentStartRefusedError, assertAgentCwdExists } from '../spawn/agent-start-refused';
import { resolveShellArgs, buildSpawnEnv, resolveSpawnCwd, SPAWN_SETTABLE_CLAUDE_CODE_KEYS } from '../spawn/pty-spawn';
import { HYPERLINK_ENV_KEY } from '../hyperlink-env';
import { addTaskProcessTag, listInWslEnv, parseWslShellSpec, TASK_PROCESS_TAG_ENV } from '../process-tag/task-process-tag';
import { WSL_HOOK_DIRECTORY_ENV, wslHookPaths } from '../../agent/shared/wsl-hook-transport';
import { handleSpawnFailure } from '../spawn/spawn-failure-handler';
import { isShuttingDown } from '../../shutdown-state';
import { traceTerminal } from '../terminal-trace';
import { planRemoteSpawn } from '../spawn/remote-spawn';
import { localPathToHost, placeFromStored, rootPathToHost } from '../../agent/shared/cli-target';
import { remoteTranscriptSource, type RemoteSessionRegistration } from '../../remote/remote-session-relay';
import {
  isClearedRefusal,
  isLiveSpawnRefusal,
  noteLiveRefusal,
  siblingHostRemoval,
  unsettledRefusal,
  type LiveRefusalSettlement,
  type LiveSpawnRefusalSettler,
} from '../../remote/live-spawn-refusal';
import { batchShimEnvironmentOf, batchShimGiveUpDetailOf } from '../../agent/shared/npm-shim-target';
import { buildTypedLaunch, launcherFilePath, launchRefusal, TYPED_LINE_BYTE_BUDGET, type TypedLaunch } from '../spawn/typed-launch';
import { typedLaunchInput } from '../spawn/typed-launch-input';
import { sessionManagerReporter } from '../session-manager-report';
import { noteSessionIdCaptureWindowOpened } from '../agent-launch-report';
import { isShellPaneSession } from '../../../shared/sessions/session-owner';
import { awaitHookNode, hookNodeStateNow, type HookNodeState } from '../../agent/shared/hook-node';

/**
 * The longest a spawn of a node-hook adapter waits for the hook-node lookup. The
 * lookup settles at boot, so only a spawn that early (a startup recovery) waits at
 * all, and a Git Bash profile slower than this still gets its node for the next spawn.
 */
const HOOK_NODE_SPAWN_WAIT_MS = 5_000;

/**
 * Default PTY dimensions a session is spawned at, before any renderer-driven
 * resize, when there is no better grid (a respawn starts at its predecessor's,
 * see SpawnFlowContext.inheritedGrid, and a resume with no in-memory
 * predecessor at its record's, see SpawnSessionInput.restoredGrid). A
 * background (never-opened) session
 * keeps this size until something shows it or a phone's resting-grid park
 * reshapes it; the terminal mount resizes to the real viewport when a card is
 * opened.
 * Exported so SessionManager.getDimensions can report the same grid for a
 * queued/suspended session with no PTY and no stashed resize.
 */
export const DEFAULT_PTY_COLS = 120;
export const DEFAULT_PTY_ROWS = 30;

/**
 * Collaborators that the spawn flow reads and mutates. Grouped into a
 * single object so the signature stays readable as new modules get
 * wired into the lifecycle.
 *
 * Callbacks (`getShell`, `emit`) use getters instead of value snapshots
 * because the underlying state can change after spawn (shell config is
 * mutable; emit is the session manager's inherited method).
 */
export interface SpawnFlowContext {
  registry: SessionRegistry;
  /** The pty host: spawns the PTY and owns its output pipeline (buffer,
   *  transcript, detectors). */
  host: PtyHostClient;
  telemetry: SessionTelemetry;
  sessionIdManager: SessionIdManager;
  sessionFiles: SessionFileManager;
  statusFileReader: StatusFileReader;
  sessionHistoryReader: SessionHistoryReader;
  sessionQueue: SessionQueue;
  firstOutputTracker: FirstOutputTracker;
  /** Record the column count a session's ring was seeded at (main's mirror
   *  for `resize()`'s colsChanged report). */
  setBufferCols: (sessionId: string, cols: number) => void;
  getShell: () => Promise<string>;
  /**
   * Consume any resize that arrived before this session's PTY existed (see
   * SessionManager.pendingResizes). Returns the stashed dims and clears the
   * entry, or undefined if none. Lets the spawn use the real fitted size.
   */
  takePendingResize: (sessionId: string) => { cols: number; rows: number } | undefined;
  /**
   * Drop every grid kept for a row this spawn replaces under a different id
   * (a stashed resize, the desktop restore target, a pending park), once
   * `inheritedGrid` has read what it needs. Nothing reads them again: the
   * successor has its own id. A context built without this keeps them.
   */
  forgetSessionGrid?: (sessionId: string) => void;
  /**
   * Drop the transcript anchors kept for a row this spawn replaces under a
   * different id: that id ends no more turns. A context built without this
   * keeps them.
   */
  forgetTranscriptAnchors?: (sessionId: string) => void;
  /**
   * Drop a resize stashed under this spawn's own id after `takePendingResize`
   * read it: one that reached a promotion's placeholder during the host round
   * trip. A context built without this keeps it.
   */
  discardPendingResize?: (sessionId: string) => void;
  /**
   * The grid a successor spawned under a new id should start at, from the row
   * it replaces (the scrollback carry-over source), or undefined for the
   * default. The policy (which predecessors qualify, the strip-grid guard)
   * lives with the caller. A context built without this never inherits.
   */
  inheritedGrid?: (predecessor: ManagedSession) => { cols: number; rows: number } | undefined;
  /**
   * Vet a grid read from the replaced session record (`input.restoredGrid`):
   * the grid to spawn at, or undefined to fall through to the default. A
   * context built without this never restores.
   */
  restoredGrid?: (grid: { cols: number; rows: number }) => { cols: number; rows: number } | undefined;
  emit: (event: string, ...args: unknown[]) => void;
  /**
   * Load what the session's earlier runs (earlier records of its task and
   * isolated swimlane) add to its tool-call count, so a resumed session's pill
   * does not start at zero. Called once the row is registered and telemetry
   * initialised, before the status-file reader can stamp a first usage. The
   * caller skips a transient session (a Command Terminal, which has no track)
   * and never throws. A context built without this counts this run alone.
   */
  loadEarlierRuns?: (sessionId: string) => void;
  /**
   * True once a teardown aimed at this session or its task (a kill, remove or
   * suspend, by id or task-wide) has landed while it spawns. SessionManager
   * tracks every spawn it starts; a context built without this never cancels.
   */
  isSpawnCancelled?: (sessionId: string) => boolean;
  /**
   * A cancelled spawn whose PTY the host had already started: `ptyExited`
   * settles once that PTY has exited. It holds the session's working directory
   * until then, so a teardown that removes the directory waits on it.
   */
  onSpawnAbandoned?: (sessionId: string, ptyExited: Promise<void>) => void;
  /**
   * The PTY's exit has been handled and announced: every 'exit' listener has
   * run against the still-registered row. SessionManager ends a Command
   * Terminal here (its row goes, its window closes). A context built without
   * this keeps every exited row.
   */
  onPtyExited?: (sessionId: string) => void;
  /**
   * What a session on a remote host needs around its PTY (#913): its files pushed to the host and the
   * host's watcher started before the agent runs, and both ended with the session. A context built
   * without this cannot start a remote session, which then fails with a sentence.
   */
  remoteSessions?: {
    register(registration: RemoteSessionRegistration): Promise<void>;
    release(sessionId: string): Promise<void>;
  };
  /**
   * Settles a start a host refused because the task's earlier PTY is still alive there (Sentry DESKTOP-6M):
   * waits for one this app holds, hangs up one nothing owns, and says which. A context built without this
   * leaves the refusal as the spawn's failure.
   */
  liveSpawnRefusal?: LiveSpawnRefusalSettler;
  /**
   * The session's PTY exited, before anything of the exit was applied. Every
   * ending but a quit passes here (`killAllSessions` detaches the listener), so
   * a launch that ended before its agent showed it ran is noticed here.
   */
  onLaunchEnded?: (session: ManagedSession, exit: { exitCode: number; signal: number | null; intentional: boolean }) => void;
}

/**
 * Give up a spawn a teardown overtook (`SpawnFlowContext.isSpawnCancelled`).
 * The host round trip is a window in which a To Do move, a reset or a suspend
 * can tear the session down; registering it after that would bring back a
 * running session the teardown already ended, with a PTY nothing stops.
 *
 * Stops the PTY the host started, if it got that far, registers nothing, and
 * fails as an abort: the board's spawn paths read that as "the task was taken
 * over", not as a failed spawn, so it is not counted, reported or notified.
 * kill() already marked a cancelled promotion's placeholder exited and emitted
 * its intentional exit; the placeholder branch here is the fallback for a
 * teardown that did not go through kill().
 */
function abandonCancelledSpawn(id: string, startedPty: PtyHandle | null, context: SpawnFlowContext): never {
  if (startedPty) {
    // Listened for before the kill, so the exit cannot land unheard.
    const ptyExited = new Promise<void>((resolve) => {
      context.host.onPtyExit(startedPty.ptyId, () => resolve());
    });
    context.onSpawnAbandoned?.(id, ptyExited);
    // No exit sequence and no grace, as in the quit branch below: the host
    // started it one round trip ago, before the agent reaches its boot canary.
    safeKillPty(startedPty);
    // The host made state for the session; with its row gone, nothing else
    // will remove it. A row the teardown kept is removed with that row.
    if (!context.registry.get(id)) context.host.post({ type: 'removeSession', sessionId: id });
  }
  const placeholder = context.registry.get(id);
  if (placeholder && placeholder.status === 'queued') {
    placeholder.status = 'exited';
    placeholder.exitCode = -1;
    context.emit('exit', id, -1, true);
  }
  throw new DOMException('The session was ended while it was being spawned', 'AbortError');
}

/**
 * Which drained sibling's scrollback and geometry the new session inherits.
 *
 * The most recently started row that is not the id being reused: a queued
 * placeholder being promoted reuses its own id and has no scrollback, while
 * the row it queued behind (a suspended-in-place session) does. Among the
 * rest, the latest `startedAt` is the session the user last saw. Compared as
 * ISO strings; a missing value sorts oldest. Falls back to any sibling so a
 * lone placeholder keeps the (empty) carry-over it always had.
 */
function pickCarryoverSource(siblings: ManagedSession[], reusedId: string): ManagedSession | null {
  let source: ManagedSession | null = null;
  for (const sibling of siblings) {
    if (sibling.id === reusedId) continue;
    if (!source || (sibling.startedAt || '') > (source.startedAt || '')) source = sibling;
  }
  return source ?? siblings[0] ?? null;
}

/**
 * The registry name of the adapter behind an `AgentParser`. The parser is the
 * full `AgentAdapter` instance at runtime (see ManagedSession.agentParser), so
 * its `name` is the key the pty host resolves the detectors by.
 */
function adapterNameOf(parser: AgentParser): string | null {
  const name = (parser as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

/** The adapter a refused start was for, which its report names (`AgentStartRefusedError.agentName`). */
function refusedAgentOf(input: SpawnSessionInput): string | null {
  return input.agentName ?? (input.agentParser ? adapterNameOf(input.agentParser) : null);
}

/** Runs a check that may refuse the start, naming the refused agent on the refusal. */
function withRefusedAgent(input: SpawnSessionInput, check: () => void): void {
  try {
    check();
  } catch (error) {
    if (error instanceof AgentStartRefusedError) error.agentName = refusedAgentOf(input);
    throw error;
  }
}

/** The variables Kangentic sets on a PTY itself, which a shim's chain never sets in their place. */
const KANGENTIC_PTY_NAMES: ReadonlySet<string> = new Set([TASK_PROCESS_TAG_ENV, 'KANGENTIC_EVENTS_PATH']);

/** Whether a variable is one Kangentic sets on a PTY itself, in any case. */
function isKangenticPtyName(name: string): boolean {
  return KANGENTIC_PTY_NAMES.has(name.toUpperCase());
}

/**
 * A shim chain's variables without Kangentic's own names, whatever case the shim
 * spells them in. Windows matches names without case, so a second spelling beside
 * Kangentic's would leave the child reading either one, and the task's leftover
 * reap reads the tag.
 */
function withoutKangenticNames(shimEnvironment: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(shimEnvironment).filter(([name]) => !isKangenticPtyName(name)));
}

/** A shim chain's unset names without Kangentic's own, whatever case the shim spells them in. */
function unsetWithoutKangenticNames(shimUnset: readonly string[]): string[] {
  return shimUnset.filter((name) => !isKangenticPtyName(name));
}

/**
 * The adapter's variables with the ones a `.cmd` head's chain sets on top, and
 * without the ones it unsets. A name the chain sets or unsets replaces the
 * adapter's in any case, as Windows matches names, so the PTY never gets `PATH`
 * and `Path` side by side.
 */
function withShimEnvironment(
  adapterEnv: Record<string, string> | undefined,
  shimEnvironment: Readonly<Record<string, string>>,
  shimUnset: readonly string[],
): Record<string, string> {
  const shimNames = new Set([...Object.keys(shimEnvironment), ...shimUnset].map((name) => name.toUpperCase()));
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(adapterEnv ?? {})) {
    if (!shimNames.has(name.toUpperCase())) result[name] = value;
  }
  return { ...result, ...shimEnvironment };
}

/**
 * The PTY's environment without the variables a `.cmd` head's chain unsets, in
 * any case. Applied after `buildSpawnEnv`, which merges main's environment
 * underneath, so main's value of an unset name does not come back.
 */
function withoutUnsetNames(environment: Record<string, string>, shimUnset: readonly string[]): Record<string, string> {
  if (shimUnset.length === 0) return environment;
  const unsetNames = new Set(shimUnset.map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !unsetNames.has(name.toUpperCase())));
}

/** Write the launcher file a typed line sources. False when it could not be written. */
async function writeLauncher(launcher: NonNullable<TypedLaunch['launcher']>, sessionId: string): Promise<boolean> {
  try {
    await mkdir(path.dirname(launcher.filePath), { recursive: true });
    // Owner-only: the file holds the task's prompt.
    await writeFile(launcher.filePath, launcher.contents, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch (error) {
    // The whole command is typed instead, which works only once the shell has
    // reached its prompt. The launcher exists so a launch does not depend on that.
    sessionManagerReporter.report(error, { tags: { stage: 'launcher_write' } });
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    console.warn(`[SPAWN] Launcher file write failed (${code}) for session=${sessionId.slice(0, 8)}, typing the command`);
    return false;
  }
}

/**
 * A session the host kept running while the app was closed, taken back instead of started (#913). The PTY
 * is the one `PtyHostClient.adoptRemoteSessions` made for it, already rebound to the running agent. A
 * rejoin starts nothing and types nothing, empties no file the session already wrote, and registers with
 * the host as a reattach (its files are already there). Everything after the PTY is the ordinary spawn's:
 * the registry row, the readers, telemetry, the exit handling.
 */
export interface RejoinSpawn {
  pty: PtyHandle;
  /** The command and prompt the agent was started with, for the ids quoted in them. A rejoin types neither. */
  openingText?: string | null;
}

/** A spawn's PTY: one the host started or a rejoin was handed, or the failure a placeholder reports. */
type StartedPty = { ok: true; pty: PtyHandle } | Extract<PtyHostSpawnOutcome, { ok: false }>;

/**
 * Execute a PTY spawn for a SpawnSessionInput.
 *
 * Orchestrates the full lifecycle of turning a spawn request into a
 * running ManagedSession:
 *
 *   1. Shutdown guard (refuses spawn during `before-quit`).
 *   2. Existing-session cleanup: for EVERY prior registry row of the
 *      taskId, kill its PTY, detach watchers while preserving files
 *      (so the new session inherits them), remove from caches. Draining
 *      all of them is what keeps the registry at one row per task.
 *   3. Scrollback carry-over: the previous session's raw scrollback
 *      is preserved so resumes show unbroken history.
 *   4. Shell resolution + env + cwd fixup resolution (see spawn/pty-spawn.ts).
 *   5. pty.spawn() with structured failure handling (a failed spawn
 *      still registers a placeholder so the renderer doesn't crash).
 *   6. Module initialization: buffer, session files, usage tracker,
 *      status file reader, session-ID capture, adapter attachment.
 *   7. Attach PTY handlers (see pty-data-handler, pty-exit-handler).
 *   8. Emit session-changed, write any Windows cwd fixup (cmd.exe UNC
 *      `pushd` / PowerShell bracket `Set-Location`), and optionally send
 *      the initial command.
 *
 * All state lives in the SpawnFlowContext; this function is stateless
 * and can be unit-tested with mocks.
 */
export async function performSpawn(
  input: SpawnSessionInput,
  context: SpawnFlowContext,
  rejoin?: RejoinSpawn,
): Promise<Session> {
  if (isShuttingDown()) {
    throw new Error('Cannot spawn session during shutdown');
  }

  // A session on a remote host decides its shell, cwd, environment and quoting from the host, never
  // from this computer (remote-spawn.ts). Every local-only decision below branches on this one plan.
  const remotePlan = input.remote ? planRemoteSpawn(input, input.remote) : null;
  const place = remotePlan ? placeFromStored(input.cliTarget ?? null) : null;
  const hostSessionDirectory = place?.kind === 'ssh' && input.statusOutputPath
    ? rootPathToHost(path.dirname(input.statusOutputPath), place)
    : null;
  // The folder on the host that this session's hooks publish into (the relay registers the same one).
  // An agent whose hook script is a shared copy outside that folder (Codex, Gemini, Qwen, Grok) is
  // told where to publish through this variable, as a WSL spawn is (below).
  if (remotePlan && input.eventsOutputPath && place?.kind === 'ssh') {
    remotePlan.env[WSL_HOOK_DIRECTORY_ENV] = wslHookPaths(localPathToHost(path.dirname(input.eventsOutputPath), place.roots)).directory.replace(/\\/g, '/');
  }

  // An agent never falls back to the home directory (`resolveSpawnCwd` is for
  // plain shells). Ahead of the sibling drain, so a respawn into a folder that
  // went does not kill the old PTY and then refuse. A queued session passes
  // through here at promotion, so this is also where it looks at its folder again.
  // Not for a session on a host: this computer's disk cannot say a host's folder is gone, and the
  // folder here is an empty stand-in. Only the host proves a path absent (#913).
  if (!remotePlan && input.agentParser) withRefusedAgent(input, () => assertAgentCwdExists(input.cwd));

  // The spawn's own shell when its CLI decides it (`wsl -d <distro>` for a CLI
  // installed in that distro), else the Terminal setting, as before. A remote
  // session is typed into the host's shell, named by its program (zsh, fish, ...).
  const shell = remotePlan ? remotePlan.shellName : (input.shell ?? await context.getShell());
  // What the shell gets typed, built ahead of the refusal below, which reads it. A rejoin types
  // nothing. A session on a host builds through its plan, quoted for the host's shell, with any
  // launcher file in the host's session folder (the relay stages it there before the PTY opens).
  const launchInput = input.command && !remotePlan && !rejoin ? typedLaunchInput(input, input.command, shell) : null;
  let typedLaunch = remotePlan && input.command && !rejoin
    ? remotePlan.typedLaunch(input.command, hostSessionDirectory)
    : launchInput ? buildTypedLaunch(launchInput) : null;
  // A command that cannot start never reaches a PTY, and ahead of the sibling
  // drain for the reason the folder check above is. Agents only: a raw command's
  // failure shows in its own terminal. A host is always Linux, whatever this computer is.
  if (input.agentParser && input.command) {
    const refusal = launchRefusal({
      command: input.command,
      shell,
      platform: remotePlan ? 'linux' : process.platform,
      typedLaunch,
      shimGiveUpDetailOf: (shimPath) => batchShimGiveUpDetailOf(shimPath, { environment: batchShimEnvironmentOf(input.env) }),
    });
    if (refusal) {
      refusal.agentName = refusedAgentOf(input);
      throw refusal;
    }
  }
  // EVERY registry row for the task, not the first match. The registry holds
  // one row per task by contract, but a stale suspended placeholder (a repeat
  // project open) or a suspended-in-place row (a settings restart) could
  // accumulate ahead of the spawn, and a spawn that drained only the first of
  // them left the survivor listed ahead of the live PTY: the renderer's
  // first-wins consumers painted "Resume session" over a running agent.
  const siblings = input.taskId ? context.registry.listByTaskId(input.taskId) : [];

  // Use the caller-provided ID, or generate a fresh one as fallback.
  // For queue promotions, the ID was set on the input when the placeholder
  // was created in spawn(), so it matches the task's DB reference.
  // For respawns without a caller ID, a fresh UUID forces the renderer to
  // remount (TerminalTab is keyed by session ID).
  const id = input.id ?? uuidv4();

  // Torn down while the shell resolved: nothing of it or its siblings has been
  // touched yet, and the host has started nothing.
  if (context.isSpawnCancelled?.(id)) abandonCancelledSpawn(id, null, context);

  for (const sibling of siblings) {
    // Kill any existing PTY for this task to prevent orphaned processes
    // that would emit data with the same session ID (double output).
    if (sibling.pty) {
      const ptyRef = sibling.pty;
      ptyRef.sealUserInput();
      sibling.pty = null;
      safeKillPty(ptyRef);
    }
    // Detach watchers and readers but preserve files on disk and
    // nullify paths so the old session's onExit handler cannot
    // race-delete files the new spawn is about to reuse. See
    // SessionFileManager.detachPreservingFiles.
    context.sessionFiles.detachPreservingFiles(sibling.id);
    // Cancel the old session's diagnostic timer and drop its scanner
    // so a spurious "session ID not captured" warning cannot fire
    // 30s after respawn.
    context.sessionIdManager.removeSession(sibling.id);
    // Drop the old session's first-output latch (and any ceiling it still
    // had armed). A queue promotion reuses its placeholder's id, and a
    // latched entry under the reused id would permanently suppress
    // 'first-output' for the new session, leaving its terminal behind the
    // launch overlay. SessionManager arms the new session's ceiling only
    // after this spawn resolves, so this cannot cancel it.
    context.firstOutputTracker.removeSession(sibling.id);
    // Tear down any adapter-attached work from the previous spawn.
    disposeAdapterAttachment(sibling);
  }

  // Carry over previous scrollback so scroll history is preserved across
  // respawns (including resume). Claude CLI's TUI uses full-screen draws that
  // overwrite the active viewport without corrupting scroll history. The host
  // holds the rings: it reads the source's bytes and the geometry they were
  // drawn for before it drops the old sessions, so initSession can keep the
  // replay's geometry gate accurate instead of frame-routing every respawn.
  const carryoverSource = pickCarryoverSource(siblings, id);

  // Shell invocation (exe + args) and spawn env. See pty-spawn.ts.
  const shellName = shell.toLowerCase();
  const { exe: shellExe, args: shellArgs } = remotePlan ? { exe: remotePlan.file, args: remotePlan.args } : resolveShellArgs(shell);
  // Export KANGENTIC_EVENTS_PATH whenever the session has an events
  // output path. Adapters whose hooks shell out to event-bridge.js read
  // the path from their hook command line, but adapters whose hooks run
  // inline in the agent process (OpenCode plugins) need the path on
  // process.env. Setting it universally is harmless: hook-bridge-based
  // adapters ignore the env var. Not for a remote session: the path is a file on THIS computer,
  // and the host's hooks publish into their own inbox, which the helper relays back.
  // A launch that starts a `.cmd` head's target directly carries the variables
  // the shim's chain would have set (Sentry DESKTOP-3Y on 0.66.0). After the
  // adapter's, as through the shim, whose `SET` runs after the PTY's environment;
  // before the task tag and `buildSpawnEnv`, so the tag still wins and the whole
  // environment passes through `childProcessEnv`. The shell holds them for the
  // session, as it holds `launch.cmd`'s `PATHEXT` line. A launcher that cannot
  // be written below is typed through the shim instead, which sets them again.
  // The variables the chain unsets (`SET NAME=`) are removed the same way, never one
  // of Kangentic's own (Sentry DESKTOP-3Y on 0.72.0).
  const shimEnvironment = withoutKangenticNames(typedLaunch?.environment ?? {});
  const shimUnset = unsetWithoutKangenticNames(typedLaunch?.unset ?? []);
  let spawnEnv = withShimEnvironment(input.env, shimEnvironment, shimUnset);
  if (input.eventsOutputPath && !remotePlan) {
    spawnEnv.KANGENTIC_EVENTS_PATH = input.eventsOutputPath;
  }
  // Tag every process this session's agent starts, so the end of its task, or
  // of its Command Terminal, can stop what it left running however it detached
  // (see process-tag/). A Command Terminal runs an agent too, so it is tagged
  // with its own made-up task id, which no other session shares; its leftovers
  // are reaped when the terminal ends (`command-terminal-leftovers.ts`). That
  // replaces any tag inherited from main's environment (Kangentic started from
  // a task's terminal), whose outer reap still stops this app's own tree.
  const wslShell = !remotePlan && parseWslShellSpec(shell) !== null;
  spawnEnv = addTaskProcessTag(spawnEnv, input.processTag ?? input.taskId, {
    wslShell,
    inheritedWslEnv: process.env.WSLENV,
  });
  // A distro sees a Windows variable only when WSLENV names it, so the
  // agent variables this spawn sets are listed too, or the agent in a WSL
  // shell never reads them.
  if (wslShell) {
    const agentKeys = [...SPAWN_SETTABLE_CLAUDE_CODE_KEYS, HYPERLINK_ENV_KEY].filter((key) => spawnEnv[key] !== undefined);
    spawnEnv = listInWslEnv(spawnEnv, agentKeys, process.env.WSLENV);
    // A CLI installed in the distro gets its whole environment from there, so
    // every variable its adapter set is listed, and the events path is
    // translated (`/up`) to the path the distro sees. A Windows CLI started
    // through a WSL shell keeps exactly what it had.
    if (input.cliTarget) {
      const adapterKeys = Object.keys(input.env ?? {}).filter((key) => key !== 'WSLENV');
      spawnEnv = listInWslEnv(spawnEnv, adapterKeys, process.env.WSLENV);
      if (input.eventsOutputPath) {
        // The hook folder its hooks publish into (wsl-hook-transport.ts), for
        // a hook script that does not live in it.
        spawnEnv[WSL_HOOK_DIRECTORY_ENV] = wslHookPaths(path.dirname(input.eventsOutputPath)).directory;
        spawnEnv = listInWslEnv(spawnEnv, ['KANGENTIC_EVENTS_PATH', WSL_HOOK_DIRECTORY_ENV], process.env.WSLENV, 'up');
      }
    }
  }
  // An agent whose hooks start a bare `node` reads it off the PATH built below, so a spawn waits,
  // bounded, for the lookup that adds a login shell's node to main's PATH (hook-node.ts). It
  // settles at boot, so only a spawn that early waits at all. Its answer is stamped now, since
  // the quit's record of a launch is written synchronously.
  const hooksUseLocalNode = input.agentParser?.hooksRunNode === true && !remotePlan && !wslShell && !input.cliTarget;
  if (hooksUseLocalNode) await awaitHookNode(HOOK_NODE_SPAWN_WAIT_MS);
  const nodeOnPathAtSpawn: HookNodeState = hooksUseLocalNode ? hookNodeStateNow() : 'unknown';
  // A remote session sends the plan's environment as it is: `buildSpawnEnv` would merge in main's
  // whole environment, and the helper layers a spawn's variables OVER the host's own, so main's
  // PATH, HOME and TEMP would replace the host's.
  const cleanEnv = remotePlan ? remotePlan.env : withoutUnsetNames(buildSpawnEnv(spawnEnv, new Set(Object.keys(shimEnvironment))), shimUnset);

  // Validate cwd + resolve any Windows cwd fixup command. See pty-spawn.ts. A remote session's cwd
  // is a folder on the host: tested against this computer's disk it would not exist, and be
  // replaced with a local home folder.
  const { effectiveCwd, cwdFixupCommand } = remotePlan
    ? { effectiveCwd: remotePlan.cwd, cwdFixupCommand: null }
    : resolveSpawnCwd({ requestedCwd: input.cwd, shellName, platform: process.platform });

  // Spawn at the real fitted dimensions if a resize arrived before the PTY
  // existed under THIS id (a queue promotion: a renderer fit, or the resting-grid
  // park, stashed while the placeholder waited) - takePendingResize wins even
  // when the caller also passed input.cols/rows, since it reflects a resize
  // that happened AFTER the caller computed its own grid. Next,
  // input.cols/rows: a caller-known grid (e.g. a Command Terminal branch
  // respawn reusing its still-mounted xterm's current size). Next, the grid of
  // the row this spawn replaces: every board respawn (a column move, a model
  // switch, a resume) mints a new id, so the predecessor's last grid is the
  // best guess at what the successor will be shown at - the surface that
  // showed the old session, or the phone's resting grid. Otherwise the
  // default: a background session that is never opened keeps this size, and an
  // opened one is resized to its container on mount. Spawning at the fitted
  // size means that mount-time resize is a no-op, avoiding the stale-width
  // repaint window and the boot-time geometry re-asserts entirely.
  // takePendingResize is called unconditionally so its entry is always
  // consumed, even when input.cols/rows also apply.
  const pendingResize = context.takePendingResize(id);
  // A caller-supplied grid is clamped here exactly the way SessionManager.resize
  // clamps before it stashes a pendingResize: node-pty throws on 0 or negative,
  // and a non-finite value (a layout edge case yielding parseInt -> NaN) must
  // never reach pty.spawn. pendingResize is already clamped at its source;
  // input.cols/rows arrives straight off the IPC boundary, so it is clamped here.
  const requestedCols = input.cols !== undefined && Number.isFinite(input.cols)
    ? Math.max(2, Math.floor(input.cols))
    : undefined;
  const requestedRows = input.rows !== undefined && Number.isFinite(input.rows)
    ? Math.max(1, Math.floor(input.rows))
    : undefined;
  // A queue promotion's fallback carry-over source is its own placeholder,
  // which has no grid of its own to hand on.
  const inheritedGrid = carryoverSource && carryoverSource.id !== id
    ? context.inheritedGrid?.(carryoverSource)
    : undefined;
  // Last before the default: the grid recorded on the session record this
  // spawn replaces, for the resumes no in-memory row can speak for (after a
  // desktop restart the registry is empty; after a pty host crash the lost row
  // is exited, which inheritedGrid refuses).
  const restoredGrid = input.restoredGrid ? context.restoredGrid?.(input.restoredGrid) : undefined;
  const spawnCols = pendingResize?.cols ?? requestedCols ?? inheritedGrid?.cols ?? restoredGrid?.cols ?? DEFAULT_PTY_COLS;
  const spawnRows = pendingResize?.rows ?? requestedRows ?? inheritedGrid?.rows ?? restoredGrid?.rows ?? DEFAULT_PTY_ROWS;

  // Empty the session's status and events files before the agent exists, so
  // its first lines land after the reset (see resetStatusFiles). Awaited off
  // main's thread; a teardown that lands meanwhile is handled as one that
  // lands in the host round trip below, with no PTY started.
  // Not for a rejoin: the files hold what the running agent already reported, and are read as it goes on.
  if (!rejoin && (input.statusOutputPath || input.eventsOutputPath)) {
    await resetStatusFiles(input.statusOutputPath || null, input.eventsOutputPath || null);
    if (context.isSpawnCancelled?.(id)) abandonCancelledSpawn(id, null, context);
  }

  // A session on a remote host: its files go to the host and the host starts sending its hook
  // files BEFORE the agent exists, since the agent's first hook can fire in its first second. A
  // failure here fails the spawn with the host's own words: an agent whose hooks have nowhere to
  // publish would run with no activity and no plan approval. A registration the host refuses or never
  // answers is that failure too, reported as a failed spawn (an exited placeholder with the host's
  // words), never thrown: a throw here left a promoted queue row `queued` for good.
  //
  // Every way out of the spawn after this point releases the registration once, through releaseRemote.
  let remoteReleased = false;
  const releaseRemote = (): void => {
    if (!remotePlan || remoteReleased || isShellPaneSession(input)) return;
    remoteReleased = true;
    void context.remoteSessions?.release(id);
  };
  let registrationError: Error | null = null;
  // A shell pane (#1302) runs no agent: it has no hooks, no session folder and no
  // transcript on the host, so it registers nothing and its PTY alone is the session.
  if (remotePlan && !isShellPaneSession(input)) {
    if (place?.kind !== 'ssh' || !context.remoteSessions || !input.statusOutputPath || !hostSessionDirectory) {
      throw new Error('This session needs its host connection and its session folder, and one is missing.');
    }
    const sessionDirectory = path.dirname(input.statusOutputPath);
    const transcripts = input.cliTarget ? remoteTranscriptSource(input.agentParser, input.cwd, input.cliTarget, sessionDirectory) : null;
    // A rejoin writes no launcher, but names the one its first start may have staged so a release removes it.
    const launcher = rejoin
      ? { filePath: launcherFilePath(shell, hostSessionDirectory, 'linux') }
      : typedLaunch?.launcher;
    try {
      // Only a host session folder too long for the budget gets here, since a launcher's line is that
      // path and a few words. Inside the try, so it ends as a failed spawn like a refused registration.
      if (typedLaunch && typedLaunch.typedLineBytes > TYPED_LINE_BYTE_BUDGET) {
        throw new Error('The SSH agent launcher invocation is too long for the host terminal.');
      }
      await context.remoteSessions.register({
        hostId: remotePlan.hostId,
        sessionId: id,
        place,
        localSessionDirectory: sessionDirectory,
        statusOutputPath: input.statusOutputPath,
        extraFiles: input.agentParser?.remoteSessionFiles?.() ?? [],
        ...(launcher ? { launcher } : {}),
        // The transcript of a conversation whose id the spawn already has (a caller-owned id, or a resume),
        // so the viewer, the search index and the token ledger have it on this computer.
        transcriptFiles: input.agentSessionId ? transcripts?.files(input.agentSessionId) ?? [] : [],
        agentSessionId: input.agentSessionId ?? null,
        ...(rejoin ? { reattach: true } : {}),
        ...(transcripts ? { transcripts } : {}),
        // Only a resume: finding the earlier folder reads every session record of the project.
        resumeSeed: !rejoin && input.resuming && input.agentSessionId && input.cliTarget
          ? input.agentParser?.remoteResumeSeed?.({ agentSessionId: input.agentSessionId, cliTarget: input.cliTarget, sessionDirectory }) ?? null
          : null,
      });
    } catch (error) {
      // report-ok: kept and handed on. A rejoin throws it below, and a new spawn returns
      // it as the failed spawn handleSpawnFailure passes to recordSpawnFailure, which
      // reports it unless the link refused.
      registrationError = error instanceof Error ? error : new Error(String(error));
      releaseRemote();
    }
    if (!registrationError && context.isSpawnCancelled?.(id)) {
      releaseRemote();
      abandonCancelledSpawn(id, null, context);
    }
    // A rejoin has a running agent and no failed-spawn placeholder to show for it: a session with no
    // registration would run with no hooks and no transcript. The agent stays, and the record waits for a
    // later attempt (`adoptRemoteSession`).
    if (rejoin && registrationError) throw registrationError;
  }

  // A launcher file the typed line sources has to exist before it is typed, so
  // it is written here; a short command never waits. One that cannot be written
  // falls back to typing the whole command, which still works once the shell has
  // reached its prompt.
  if (launchInput && typedLaunch?.launcher) {
    const written = await writeLauncher(typedLaunch.launcher, id);
    if (!written) typedLaunch = buildTypedLaunch({ ...launchInput, sessionDirectory: null });
    if (context.isSpawnCancelled?.(id)) abandonCancelledSpawn(id, null, context);
  }

  // The terminal echoes the command, and the agent's id is read from the output. An id quoted in the
  // prompt must not be read back as this session's (GitHub #392). A launch that already has its id
  // needs this too. The host does not scan it, but the suspend does until the agent reports one.
  const quotedSessionIds = quotedIdTokens(rejoin ? rejoin.openingText ?? '' : input.command, input.agentSessionId);

  // The host spawns the PTY (CreateProcess runs on its thread, not main's: 36
  // to 47 ms a spawn on Windows) and seeds the new ring. The adapter's name
  // lets it run the output detectors; a session with no adapter has none.
  const spawnPty = async (): Promise<StartedPty> => {
    if (rejoin) return { ok: true, pty: rejoin.pty };
    if (registrationError) return { ok: false, error: registrationError, previousScrollback: '' };
    return context.host.spawn({
      sessionId: id,
      projectId: carryoverSource?.projectId || input.projectId,
      agentName: input.agentParser ? (input.agentName ?? adapterNameOf(input.agentParser)) : null,
      transient: input.transient === true,
      file: shellExe,
      args: shellArgs,
      cwd: effectiveCwd,
      env: cleanEnv,
      cols: spawnCols,
      rows: spawnRows,
      carryoverFromSessionId: carryoverSource?.id ?? null,
      agentSessionIdKnown: !!input.agentSessionId,
      ...(quotedSessionIds.length > 0 ? { quotedSessionIds } : {}),
      exitSequence: input.exitSequence ?? ['\x03'],
      taskId: input.taskId,
      ...(remotePlan ? { hostId: remotePlan.hostId } : {}),
    });
  };
  let spawnOutcome = await spawnPty();

  // The host refused the start because the task's earlier PTY is still alive there (Sentry DESKTOP-6M): one
  // still exiting after its kill, or one nothing here holds any more. Settle it, then start once more, while
  // the registration is still held and before the siblings are drained. The task lock is held for the settle's
  // one wait budget (`LIVE_REFUSAL_WAIT_MS`) plus its asks of the host, each bounded by the link.
  let liveRefusal: LiveRefusalSettlement | null = null;
  if (remotePlan && !rejoin && !spawnOutcome.ok && isLiveSpawnRefusal(spawnOutcome.error) && input.taskId) {
    liveRefusal = context.liveSpawnRefusal
      ? await context.liveSpawnRefusal.settle({ hostId: remotePlan.hostId, taskId: input.taskId, projectId: input.projectId, sessionId: id })
      : unsettledRefusal();
    if (isClearedRefusal(liveRefusal.outcome)) {
      if (context.isSpawnCancelled?.(id) || isShuttingDown()) {
        // A teardown or the quit during the settle starts nothing more: the refused outcome goes on to the checks
        // below, which release the registration and abandon or fail the start as for any refused spawn.
        liveRefusal = { ...liveRefusal, outcome: 'retry_skipped' };
      } else {
        const retried = await spawnPty();
        if (retried.ok) {
          console.log(`[PTY] start on host succeeded after the task's earlier terminal cleared (${liveRefusal.outcome}) session=${id.slice(0, 8)}`);
          liveRefusal = null;
        } else if (isLiveSpawnRefusal(retried.error)) {
          // What the settle last saw read clear, and the host refused anyway, so it no longer says which sessions are
          // alive there: drop it, and the drain keeps every sibling it cannot hear the exit of.
          liveRefusal = { outcome: 'retry_refused', ranForMs: liveRefusal.ranForMs, ...(liveRefusal.oldKill ? { oldKill: liveRefusal.oldKill } : {}) };
        } else {
          liveRefusal = null;
        }
        spawnOutcome = retried;
      }
    }
    if (liveRefusal && !spawnOutcome.ok) noteLiveRefusal(spawnOutcome.error, liveRefusal);
  }

  // A remote session whose PTY did not start has no use for the host's watcher.
  if (!spawnOutcome.ok) releaseRemote();

  // Torn down during the host round trip. Ahead of every outcome branch: a
  // failed spawn's placeholder would bring back a row a remove() announced gone.
  if (context.isSpawnCancelled?.(id)) {
    releaseRemote();
    abandonCancelledSpawn(id, spawnOutcome.ok ? spawnOutcome.pty : null, context);
  }

  // The quit can begin during the host round trip. killAll found no row for
  // this session, so nothing else would stop the PTY the host just started,
  // and the host's own shutdown kills no session PTY. Started milliseconds
  // ago, the agent has not reached its boot canary, so no grace is owed.
  if (spawnOutcome.ok && isShuttingDown()) {
    releaseRemote();
    // A rejoined agent was running before this launch: it is left running, as the quit leaves every agent on a host.
    if (!rejoin) safeKillPty(spawnOutcome.pty);
    throw new Error('Cannot spawn session during shutdown');
  }

  // Remove the old rows from the map and caches so the task's only registry
  // row is the new session, and stale usage/activity data doesn't persist.
  // After the spawn, so the task is never without a row while it is in flight.
  // The host drops their rings here too, not with the spawn: a spawn cancelled
  // in the round trip leaves its siblings' host rings and registry rows, a
  // suspended session's scrollback included, where they were (their PTYs and
  // file watchers were already stopped above). The reused id is the new
  // session's own.
  //
  // This drain emits no 'session-removed' for a sibling, and it runs before
  // the new session's 'session-changed'. session-replica-contract.md names it
  // as the one exception to its removal rule. The mobile bridge's read-stream
  // successor hop (mobile-bridge/handlers/read-stream.ts) relies on both to
  // name the resumed session to a paired phone; session-spawn-flow.test.ts
  // pins them. Change the two together.
  //
  // A start the host refused beside a live PTY leaves that PTY's session on the host while it runs: an older
  // host program deletes even a live ledger entry on `removeSession`, which disarms the one-PTY-per-task
  // guard, so the next start would run a second agent beside it (Sentry DESKTOP-6M). `siblingHostRemoval`
  // says, per sibling, whether its session goes now, at its PTY's exit, or stays.
  const heldOnHost = liveRefusal && remotePlan
    ? new Set(context.host.liveRemotePtys(remotePlan.hostId).map((route) => route.sessionId))
    : null;
  for (const sibling of siblings) {
    context.registry.delete(sibling.id);
    context.telemetry.removeSession(sibling.id);
    context.sessionFiles.removeSession(sibling.id);
    if (sibling.id !== id) {
      const hostRemoval = liveRefusal && heldOnHost ? siblingHostRemoval(sibling.id, heldOnHost, liveRefusal.liveSessionIds) : 'now';
      if (hostRemoval === 'now') context.host.post({ type: 'removeSession', sessionId: sibling.id });
      else if (hostRemoval === 'at_exit') sibling.removeFromHostAtExit = true;
      context.forgetSessionGrid?.(sibling.id);
      context.forgetTranscriptAnchors?.(sibling.id);
    }
  }

  if (!spawnOutcome.ok) {
    return handleSpawnFailure(spawnOutcome.error, {
      id,
      input,
      shell,
      shellExe,
      effectiveCwd,
      previousScrollback: spawnOutcome.previousScrollback,
      // Names the host call that failed, so the report says which (DESKTOP-5T).
      ...(remotePlan ? { remoteStep: registrationError ? 'register' as const : 'spawn' as const } : {}),
    }, {
      registry: context.registry,
      host: context.host,
      setBufferCols: context.setBufferCols,
      emit: context.emit,
    });
  }
  const ptyProcess = spawnOutcome.pty;

  // A queue promotion replaces its placeholder, and a queued Command Terminal
  // was named on that row: a resume seeds it, and a user can rename it there.
  // Read from `siblings`: the drain above took the row out of the registry.
  const promotedRow = siblings.find((sibling) => sibling.id === id);

  const session: ManagedSession = {
    id,
    taskId: input.taskId,
    projectId: carryoverSource?.projectId || input.projectId,
    pty: ptyProcess,
    status: 'running',
    shell,
    cwd: effectiveCwd,
    commandCwd: input.cwd,
    startedAt: new Date().toISOString(),
    exitCode: null,
    resuming: input.resuming ?? false,
    transient: input.transient ?? false,
    workflowId: input.workflowId ?? null,
    shellFor: input.shellFor ?? null,
    designAgentFor: input.designAgentFor ?? null,
    commandTerminalSlot: input.commandTerminalSlot ?? null,
    commandTerminalBranch: input.commandTerminalBranch ?? null,
    commandTerminalLabel: promotedRow?.commandTerminalLabel,
    commandTerminalNamedByUser: promotedRow?.commandTerminalNamedByUser,
    hasUserInput: input.hasUserInput === true || undefined,
    designAgentLastTurnMs: input.designAgentLastTurnMs ?? null,
    isolatedSwimlaneId: input.isolatedSwimlaneId,
    exitSequence: input.exitSequence ?? ['\x03'],
    // Asked for this platform's own console only: a WSL shell's close (ConPTY
    // closing wsl.exe, then a hangup in the distro) is not measured, so an
    // agent there is typed into as before.
    // A session on a host is asked about THAT platform: Claude's hangup is measured on Linux, and
    // this computer's console close (Windows) says nothing of a process on the host.
    consoleCloseIsGraceful: remotePlan
      ? remotePlan.consoleCloseIsGraceful
      : !wslShell && input.agentParser?.consoleCloseIsGraceful?.(process.platform) === true,
    idlePauseLosesConversation: input.agentParser?.resumePromptDelivery === 'no-resume',
    ...(remotePlan ? { hostId: remotePlan.hostId } : {}),
    reportsBackgroundCommands: input.agentParser?.backgroundCommands !== undefined,
    reportsAgentStart: input.agentParser?.reportsAgentStart === true,
    hooksRunNode: input.agentParser?.hooksRunNode === true,
    // The command was built under this session's id (`ptySessionId`), so the adapter's answers for it are keyed by `id`.
    hookTrust: input.agentParser?.takeSpawnHookTrust?.(id) ?? null,
    folderTrust: input.agentParser?.takeSpawnFolderTrust?.(id) ?? null,
    pluginMajor: input.agentParser?.takeSpawnPluginMajor?.(id) ?? null,
    rendererFrom: input.rendererFrom ?? null,
    nodeOnPathAtSpawn,
    agentParser: input.agentParser,
    agentName: input.agentName ?? 'agent',
    accountId: input.accountId ?? null,
    homeAccountId: input.accountId ?? null,
    accountKind: input.accountKind ?? null,
    permissionMode: input.permissionMode ?? null,
    // Known before launch (a caller-owned id, or a chat created for this
    // start). Capture still overwrites it when the agent reports another.
    ...(input.agentSessionId ? { agentSessionId: input.agentSessionId } : {}),
    ...(quotedSessionIds.length > 0 ? { quotedSessionIds } : {}),
    cliTarget: input.cliTarget ?? null,
    lastPtyGrid: { cols: spawnCols, rows: spawnRows },
    typedLineBytes: typedLaunch?.typedLineBytes ?? null,
    // Not a launcher's line, which runs a file and holds no head to compare a term with, and not
    // a host session's. `launcherPath` is null for a host session too: the path is the host's, and
    // the relay removes that file when the session is released. `typedLineEcho` is kept for every
    // launch, since each of these lines is echoed on a screen main reads.
    typedLine: !remotePlan && typedLaunch && typedLaunch.launcher === null ? typedLaunch.typedLine : null,
    typedLineEcho: typedLaunch?.typedLine ?? null,
    launcherUsed: typedLaunch !== null && typedLaunch.launcher !== null,
    typedRoute: typedLaunch?.route ?? null,
    launcherPath: remotePlan ? null : typedLaunch?.launcher?.filePath ?? null,
    startPath: input.startPath,
    ...(input.openingPrompt ? { openingPrompt: input.openingPrompt } : {}),
    ...(input.sessionIdCreation ? { sessionIdCreation: input.sessionIdCreation } : {}),
    // Kept only with the id it describes. The never-ran test reads both, and a
    // flag with no id would say a launch minted an id it never had.
    ...(input.mintedAgentSessionId && input.agentSessionId ? { mintedAgentSessionId: true } : {}),
    agentCliVersion: input.agentCliVersion ?? null,
    agentCliPath: input.agentCliPath ?? null,
    adapterEnv: input.env ?? null,
    eventsOutputPath: input.eventsOutputPath || null,
    resumeEvidence: input.resumeEvidence ?? null,
  };

  context.registry.set(id, session);
  // A queue promotion keeps its id, and its row stayed 'queued' through the
  // host round trip, so a resize that reached it meanwhile (a renderer fit, or
  // a phone's subscribe-time park) was stashed for a spawn that had already
  // read its stash. Drop it. Left in place it would outlive this PTY and,
  // after a later suspend, outrank the grid the PTY really had
  // (successorGridFor). Neither intent is lost: the 'spawn' pty-resize below
  // lets a mounted xterm re-assert its fit, and SessionManager reconsiders the
  // park once this spawn resolves.
  context.discardPendingResize?.(id);

  // The host seeded the ring at the ACTUAL spawn cols, so the first renderer
  // resize reports colsChanged truthfully: an unchanged width (PTY spawned at
  // the fitted size) reports false and skips the repaint-settle, while a
  // change from the spawn grid to the fitted one (a cold launch at the 120x30
  // default, say) reports true and arms it. Main keeps the
  // same number for that report. See PtyBufferManager.onResize.
  context.setBufferCols(id, spawnCols);
  context.sessionFiles.register({
    sessionId: id,
    statusOutputPath: input.statusOutputPath || null,
  });
  // Seed a fresh task spawn as thinking - it is already processing its initial
  // prompt - so the indicator does not flash idle during boot. Resumes and
  // transient command terminals start idle: they wait for the user, and so
  // does a fresh spawn launched with no prompt (`seedIdle`, an agent started
  // while its worktree's setup script runs).
  // A shell pane (#1302) runs no agent, so the activity engine never tracks it:
  // it is never thinking or idle, never idle-paused, and never notifies.
  if (!isShellPaneSession(input)) {
    context.telemetry.initSession(id, input.agentParser, !input.resuming && !input.transient && input.seedIdle !== true);
  }
  context.loadEarlierRuns?.(id);

  // Dev-only trace recorder: register the session directory so passive
  // PTY-chunk and status-delta recording can target the right files.
  // The recorder's body is dead-code-eliminated in production via
  // __KANGENTIC_DEV__, so this call becomes a no-op in shipped builds.
  if (input.statusOutputPath) {
    traceRecorder.setSessionDir(id, path.dirname(input.statusOutputPath));
  }

  // Attach the status-file telemetry reader for sessions that provide
  // status/events file paths (every adapter that declares `statusFile`). The reader owns the
  // FileWatcher instances and dispatches parsed telemetry via the
  // generic SessionTelemetry primitives wired in StatusFileReader's
  // callbacks. The files were emptied before the spawn, above. When the
  // session has no parser, the reader skips the status watcher.
  if (input.statusOutputPath || input.eventsOutputPath) {
    context.statusFileReader.attach({
      sessionId: id,
      statusOutputPath: input.statusOutputPath || null,
      eventsOutputPath: input.eventsOutputPath || null,
      ...(rejoin ? { eventsFromEnd: true } : {}),
      statusFileHook: input.agentParser?.runtime?.statusFile ?? null,
      // A distro CLI's hooks publish into its session directory instead of
      // appending to the events file (wsl-hook-transport.ts).
      wslHookSessionDirectory: input.cliTarget && input.eventsOutputPath ? path.dirname(input.eventsOutputPath) : null,
    });
  }

  // Session-ID capture: arm the diagnostic timer and kick off the
  // filesystem-based pathway. See SessionIdManager for the
  // full capture strategy. Skip the diagnostic timer when the agent
  // session ID is caller-owned (already set at spawn time) - the
  // 30s "not captured" warning would be a false positive since we
  // never expected the agent to report it.
  // Not for a remote session: its filesystem pathway looks for the agent's transcript folder on THIS
  // computer, where the host's does not exist. The hook and output pathways need no init, and a
  // caller-owned id (Claude's `--session-id`) is already known.
  // The capture window opens here, so a late id's report can ask whether the OS stopped running
  // the pty host inside it (Sentry DESKTOP-4C on 0.69.0). A session on an SSH host takes no mark.
  noteSessionIdCaptureWindowOpened(session);
  // A shell pane has no agent conversation to capture an id for.
  if (!remotePlan && !isShellPaneSession(input)) {
    context.sessionIdManager.init(
      id,
      input.agentParser,
      effectiveCwd,
      session.agentName ?? 'agent',
      !!input.agentSessionId,
      input.cliTarget ?? null,
    );
  }

  // Caller-owned session ID short-circuit: when the adapter declares
  // `supportsCallerSessionId = true` the spawn pipeline pre-generates
  // a UUID and passes it on the CLI (--session-id / --session). For
  // adapters that ALSO declare `runtime.sessionHistory` we attach the
  // reader immediately so model + token telemetry starts streaming
  // without waiting for capture pathways to round-trip.
  //
  // Why not call `usageTracker.notifyAgentSessionId` instead: that
  // path also fires the `agent-session-id` event which dispatches to
  // `recoverStaleSessionId(sessionRepo, ...)`. The DB record is
  // inserted by the caller AFTER spawn() returns, so during the
  // notify the latest session record is still the previous (retired)
  // one. recoverStaleSessionId would then misattribute the new ID to
  // the old record. Calling attach() directly skips that chain.
  // sessionHistoryReader.attach is idempotent; a later capture
  // pathway firing the full notify chain is harmless.
  //
  // No "status already flowed" guard is needed here (unlike the
  // onAgentSessionId re-attach path in session-manager): this fires at
  // spawn, and resetStatusFiles emptied any stale status.json before it,
  // so a previous run's status cannot have flowed. For Claude this is the sole
  // trigger that starts the transcript fallback for a background session.
  const callerOwnedSessionHistory = input.agentParser?.runtime?.sessionHistory;
  // Not for a remote session: the copy of its transcript here backfills on a resume, and the reader
  // would count that backfill as fresh usage. The live figures come from the status line the hooks carry.
  if (input.agentSessionId && callerOwnedSessionHistory && !remotePlan) {
    context.sessionHistoryReader.attach({
      sessionId: id,
      agentSessionId: input.agentSessionId,
      cwd: effectiveCwd,
      hook: callerOwnedSessionHistory,
      agentName: session.agentName,
      // On a resume the transcript already exists and its tail is PRE-suspend
      // (stale) occupancy - start at EOF so only fresh post-resume entries
      // produce usage. The spawn-time model seed still shows the model name.
      startAtEnd: input.resuming === true,
      cliTarget: input.cliTarget ?? null,
      reportsBackgroundCommands: session.reportsBackgroundCommands,
    }).catch((error: unknown) => {
      // The reader catches its own file and parser failures, so this is the
      // attach itself: the session shows no model, tokens or context.
      sessionManagerReporter.report(error, { tags: { stage: 'history_attach' } });
      console.warn(`[session-history] attach failed for session=${id.slice(0, 8)}:`, error);
    });
  }

  // Generic adapter lifecycle hook. See adapter-lifecycle.ts for the
  // contract. The attachment is disposed on PTY exit and on remove()
  // so adapter fire-and-forget work is cancelled cleanly.
  const adapterContext: SessionContext = {
    sessionId: id,
    applyUsage: (usage) => {
      if (!context.registry.has(id)) return;
      context.telemetry.setSessionUsage(id, usage);
    },
    // A take-back did not start this agent. Cursor's `agent about` would ask
    // this computer and replace the live model with the account default.
    ...(rejoin ? { takingBack: true } : {}),
  };
  attachAdapter(session, adapterContext);

  // Eagerly seed the card's model name from the spawn command so a background
  // (never-opened) session shows its model (e.g. "Opus 4.8") IMMEDIATELY,
  // instead of a "Starting agent..." spinner while it waits for status.json -
  // which a background PTY may never write on its own (it only paints its
  // statusline in a foreground/tall terminal). The agent's own telemetry
  // overrides this via a full usage replace, so a later in-session /model
  // change is reflected accurately. Only agents that encode a model on the
  // command (Claude --model) and implement the hook seed; others are unaffected.
  // `input.command` is the raw pre-shell-adaptation command; the parser reads the
  // model only from the flag region (before the end-of-options `--`), never the
  // prompt, so the input shape is stable regardless of the target shell.
  const configuredModel = input.agentParser?.configuredModelFromCommand?.(input.command);
  if (configuredModel) {
    context.telemetry.setSessionUsage(id, {
      model: { id: configuredModel.id, displayName: configuredModel.displayName },
    });
  }

  // The PTY's output never reaches this process. The host runs the per-chunk
  // pipeline (the ring and headless parser, the transcript, the session-id
  // scan, stream telemetry, the redraw filter, idle detection) and sends main
  // what it needs as events; SessionManager.handleHostEvent applies them.

  // PTY exit cleanup sequence. Don't overwrite 'suspended' - suspend()
  // sets that before killing the PTY, and the new status must survive.
  const ptyExitDisposable = context.host.onPtyExit(ptyProcess.ptyId, (exitCode, signal) => {
    // Captured BEFORE the status mutation below. `intentional` means Kangentic
    // ended this session deliberately, so a non-zero force-kill exit must not be
    // misclassified as a crash. Two deliberate-end mechanisms set it:
    //   - suspend() sets status='suspended' before the force-kill (move-to-Done,
    //     isolated-session switch, settings restart, idle auto-suspend, user
    //     Suspend).
    //   - kill(sessionId, true) sets session.intentionalExit before the
    //     force-kill for hard-reset teardown that does NOT suspend (move-to-To-Do
    //     reset, task delete, backlog demote via cleanupTaskSession).
    // The flag rides the 'exit' event so App.tsx can suppress the false crash
    // notification without depending on cross-channel store-status ordering.
    const intentional = session.status === 'suspended' || session.intentionalExit === true;
    // Ahead of the synthetic session_end below, and with the raw code: whatever
    // ended this session, this is the one place every ending but a quit reaches.
    context.onLaunchEnded?.(session, { exitCode, signal: signal ?? null, intentional });
    if (session.status !== 'suspended') {
      session.status = 'exited';
      // Synthetic session_end - Claude Code's hook won't fire on kill
      context.telemetry.emitSessionEnd(id);
    }
    // The OS code is deliberately MASKED when an override is set. Today only the
    // agent-absence sweep sets one (always 0): it force-kills a shell whose agent
    // had already exited normally, and every platform reports a force-kill as
    // abnormal - which `SessionRepository.getInterruptedExited` would then resume
    // on the next launch, resurrecting the conversation the user ended. See
    // ManagedSession.overrideExitCode.
    const resolvedExitCode = session.overrideExitCode ?? exitCode;
    // When it ended, beside how: with `agentRanAt` it is how long the agent ran,
    // which tells an agent that died at its start from a conversation whose id
    // was missed (Sentry DESKTOP-36, the session-id report).
    session.exitedAt = Date.now();
    session.exitCode = resolvedExitCode;
    session.pty = null;

    // Cancel the session-ID diagnostic timer but keep the scanner so
    // the scrollback fallback in suspend() can still use its buffer.
    context.sessionIdManager.clearDiagnostic(id);
    // Stop the folder scan: an agent that exited makes no session of its own.
    context.sessionIdManager.noteExited(id);
    disposeAdapterAttachment(session);

    // The host flushed this session's transcript before it reported the exit.

    // Final flush: process any unread events written before PTY exited.
    // Catches the common race where the agent writes ToolEnd just before
    // the PTY exits, but fs.watch hasn't fired the callback yet.
    context.statusFileReader.flushPendingEvents(id);
    // The host sent the session's last hook files ahead of this exit; its watcher is done.
    releaseRemote();
    // A refused start's drain or remove() left this session on its host while the PTY ran (Sentry DESKTOP-6M).
    // Its exit has landed, so the host's ledger entry and ring go now, unless a later start took the id back.
    if (session.removeFromHostAtExit && !context.registry.get(id)) context.host.post({ type: 'removeSession', sessionId: id });

    // Release this session's hold on what its adapter wrote, so hooks don't
    // accumulate across sessions. Keyed by this session's id: a late exit of a
    // parked PTY releases only its own hold, never the hold of the task's
    // next session. See adapter-lifecycle.removeAdapterHooks.
    removeAdapterHooks(session);

    // Close watchers but preserve session files on disk - they are
    // needed for crash recovery. Files are cleaned up by
    // pruneStaleResources(), remove(), or killAll(). See
    // SessionFileManager.detachOnPtyExit.
    context.sessionFiles.detachOnPtyExit(id);

    // Fallback push capture, ahead of the PR fallback below on purpose: when
    // it fires, both land on the same per-task queue, so the branch is on the
    // row before the ladder that reads it runs.
    //
    // "When it fires" is the real bound. A caller that reaches
    // `SessionManager.remove()` without awaiting exit first (the Backlog sweep,
    // project delete, MCP task delete) wipes the detector's pending entry
    // synchronously, so this reads null and emits nothing. The everyday paths
    // are unaffected: a natural `tool_end` reports the push directly, suspend
    // leaves the detector alone, and `cleanupTaskSession` awaits exit before
    // removing. `PRCommandDetector` below has the same bound.
    const pendingPushedBranch = context.telemetry.takePendingPushedBranch(id);
    if (pendingPushedBranch) {
      context.emit('branch-pushed', id, pendingPushedBranch);
    }

    // Fallback PR resolution: if a PR command was flagged (ToolStart seen) but
    // ToolEnd was never processed (event lost or never written), fire the
    // candidate now as a last resort before the session is fully closed. The
    // IPC listener runs the authoritative branch->PR query (with the scrollback
    // as a degradation fallback).
    if (context.telemetry.hasPendingPRCommand(id)) {
      context.telemetry.clearPendingPRCommand(id);
      // The ring is in the host and outlives the exit (it goes with remove()).
      void context.host.getRawScrollback(id).then(
        (scrollback) => context.emit('pr-candidate', id, scrollback),
        // report-ok: the host could not hand over the scrollback (down or restarting).
        // The candidate still fires, and the listener's branch query needs no text.
        () => context.emit('pr-candidate', id, ''),
      );
    }

    // Dev-only: stop trace recording for this session. Files persist
    // on disk so a "Capture trace" devtool call after exit still
    // bundles them. The next attach() with the same sessionId
    // reattaches.
    traceRecorder.clearSessionDir(id);

    context.emit('exit', id, resolvedExitCode, intentional);
    context.sessionQueue.notifySlotFreed();
    // Last: it may remove the row the listeners above just read.
    context.onPtyExited?.(id);
  });

  // Retain the exit listener's disposable so the synchronous shutdown path
  // (killAllSessions) can detach it at kill: a late exit must not run the
  // handling above after the session dir is deleted.
  session.ptyDisposables = [ptyExitDisposable];

  context.emit('session-changed', id, toSession(session));
  // Announce the grid the PTY actually spawned at. A mobile-bridge
  // subscriber that snapshotted this session while it was still queued
  // reported the pending/default dims (its subscribe parked the placeholder,
  // so normally the stashed resting grid this spawn just used); this closes
  // any gap the same way a live resize does (read-stream forwards it as a
  // terminal-resize event).
  // The 'spawn' origin lets a mounted xterm treat a respawn under it like any
  // desktop reshape: re-assertable if the spawn grid disagrees with its fit.
  context.emit('pty-resize', id, spawnCols, spawnRows, 'spawn');

  // After a brief delay, write any Windows cwd fixup (so the session lands
  // in the real project directory) and then the initial command. The fixup
  // is written even when there is no command so a bare shell also lands
  // correctly. It is written RAW (not through adaptCommandForShell, which
  // would add a spurious `& ` prefix): cmd.exe `pushd "<unc>"` maps the UNC
  // path to a temporary drive letter, PowerShell `Set-Location -LiteralPath`
  // corrects its wildcard-mangled provider location for bracketed paths.
  //
  // These timers hold the raw ptyProcess, not session.pty, so they would
  // outlive the kill / respawn / exit paths that null session.pty (each in
  // its own tick before the 100ms fires). Every write therefore re-checks
  // that the session still owns THIS pty and tolerates node-pty throwing on
  // a just-died child; the exit path owns the cleanup either way.
  const writeIfStillOwned = (text: string): void => {
    if (session.pty !== ptyProcess) {
      traceTerminal(id, 'deferred-write-skipped', { bytes: text.length });
      return;
    }
    try {
      ptyProcess.write(text);
    } catch (error) {
      // report-ok: the PTY died between the timer arming and firing, so there is nothing
      // to deliver to, and its exit path owns the cleanup.
      traceTerminal(id, 'deferred-write-failed', { bytes: text.length, message: String(error) });
    }
  };
  const typedLineToWrite = typedLaunch?.typedLine ?? null;
  if (typedLineToWrite !== null || cwdFixupCommand) {
    setTimeout(() => {
      if (cwdFixupCommand) {
        writeIfStillOwned(cwdFixupCommand + '\r');
      }
      if (typedLineToWrite !== null) {
        // Every command typed here launches an agent: a task's, a Command
        // Terminal's (which ends with its agent, so no usable shell is left)
        // or a workflow's. Each gets the shell's own clear prefixed onto the
        // typed line, so the shell erases its startup preamble and command
        // echo at execution time - see buildSpawnClearPrelude for why this
        // beats every marker heuristic.
        const cmd = typedLineToWrite;
        if (cwdFixupCommand) {
          setTimeout(() => writeIfStillOwned(cmd + '\r'), 200);
        } else {
          writeIfStillOwned(cmd + '\r');
        }
      }
    }, 100);
  }

  return toSession(session);
}
