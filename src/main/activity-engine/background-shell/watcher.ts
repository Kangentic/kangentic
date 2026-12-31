import fs from 'node:fs';
import {
  filterTopmostShellLikeDescendants,
  hasNoNonConsoleDescendants,
  indexByParent,
  isShellLike,
  walkDescendantsFromIndex,
  type ProcessIndexByParent,
  type ProcessInfo,
  type ProcessTreeProbe,
} from './process-tree';

/**
 * The watcher periodically enumerates the OS process tree rooted at
 * each session's PTY pid - which is the SHELL, not the agent CLI:
 * Kangentic spawns a shell and writes the agent's command to its
 * stdin, so the agent is a DESCENDANT of the root (`getSessionRootPid`
 * returns `session.pty.pid`). It infers from that tree when a
 * background shell has exited naturally. Two tiers compose for that:
 *
 * **Tier A (PID-aware)**: the watcher tracks `shellId -> pid` and looks for
 * the PID in the tree each cycle. A PID is exact when the CLI reported it
 * (`registerShellPid`, or an id that is the PID) and a guess when it came from
 * the foreground memo or the tree diff. When an exact PID is gone,
 * `onShellPidExited` fires. When a guessed one is gone it fires only for an
 * agent that reports no ends of its own (`reportsShellEnds`).
 *
 * **Tier B (count-based heuristic, always-on)**: At every background-
 * shell lifecycle event (the engine reports a tracked-shell-count
 * change), the watcher snapshots the count of "shell-like"
 * descendants of the session's root PID. On each cycle, if the live
 * shell-like descendant count drops below the snapshot AND the engine
 * reports non-zero tracked shells, fires `onNaturalExit(delta)` for
 * the difference. Works without knowing PIDs.
 *
 * A THIRD tier rides the same cycle but answers a different question, about the
 * SESSION rather than its background shells: the **agent-absence sweep** retires
 * a session whose agent CLI exited while its shell PTY survived (`/exit`, a CLI
 * crash, a failed launch), which nothing else notices because the surviving
 * shell means the PTY never fires `onExit`. It runs on its own much slower
 * cadence (`AGENT_ABSENCE_SWEEP_INTERVAL_MS`), though it also evaluates for
 * free on any cycle already enumerating for bg-shell work, so a busy board
 * detects a phantom in seconds and only an idle one waits out the
 * interval. Its remedy is a session-status
 * change via `onAgentProcessAbsent`, not a bg-shell drain. Note the contrast
 * with `onRootProcessDied` below: there the root is GONE, here it is ALIVE and
 * only its agent child is missing. See docs/architecture/sessions/agent-absence-sweep.md,
 * "Deciding the agent is gone".
 *
 * **A session on an SSH host** has a PTY and no pid here (`getRootPid` answers
 * null). There is no tree to walk and nothing on this machine to probe, so none
 * of the tiers above run for it. It gets the two checks that need no process:
 * the transcript drain and the holders' own time limits (#1387). A shell of its
 * that ends with no notice in the transcript is still held until the engine's
 * five minute cap.
 *
 * Failure modes:
 *   - Probe times out -> empty descendants -> no signal this cycle.
 *   - Claude CLI itself dies -> isAlive(rootPid) false -> watcher
 *     unregisters the session and forces idle via callbacks.
 *   - Shell-like filter misses (e.g. python test runner) -> Tier B
 *     under-counts -> falls back to the engine's escape hatch.
 *
 * Polling runs while any session is registered, but each cycle is lazy: when no
 * session has descendant-tracking work (no shell-like helper baseline, no
 * helper waiting for its second look, no tracked bg shells, no in-flight PID
 * capture, no running foreground tool), the cycle skips the OS process
 * enumeration and does only a cheap per-PID root-death probe and the transcript
 * drain. The full tree walk runs only on cycles where at least one
 * session needs it. Polling stops when all sessions unregister.
 */

export interface BgShellWatcherCallbacks {
  /**
   * Called when Tier B detects that K bg shells appear to have exited
   * naturally. The engine should drain `K` from its anonymous bg shell
   * counter (or, if PID-aware tracking is also active, from the
   * untracked surplus).
   */
  onNaturalExit(sessionId: string, exitedCount: number): void;
  /**
   * Tier A: a tracked shell PID is no longer alive. Not called for a guessed PID
   * when `reportsShellEnds` holds.
   */
  onShellPidExited(sessionId: string, shellId: string): void;
  /**
   * A NAMED bg shell's terminal state was observed directly in the agent's
   * durable session transcript (task #386's definitive drain) - not a
   * process-tree inference. It fires the instant the transcript confirms
   * completion, regardless of output/count state. The engine should drain the named
   * shell by id.
   */
  onNamedShellTerminated(sessionId: string, shellId: string): void;
  /**
   * Called when the session's PTY ROOT (its shell) dies, taking the whole tree
   * with it. Engine should forceIdle.
   *
   * Contrast `onAgentProcessAbsent`: there the root is ALIVE and only the agent
   * below it is gone, which is why root-death detection never caught that case.
   */
  onRootProcessDied(sessionId: string): void;
  /**
   * May the agent-absence sweep judge this session at all?
   *
   * The watcher decides only what the PROCESS TREE says; every session-shaped
   * arm of the decision (is it running, does it have an agent adapter, has its
   * spawn grace elapsed) lives behind this callback so the watcher needs no
   * session knowledge. A Command Terminal is judged like any task agent: it
   * runs the project's agent CLI, and the session manager ENDS it on a confirmed
   * absence rather than keeping an exited row.
   *
   * Returning false also resets the session's absence counter, so a session
   * that becomes a candidate later starts from a clean slate.
   */
  isAgentAbsenceCandidate(sessionId: string): boolean;
  /**
   * Confirmed over `AGENT_ABSENCE_CONFIRM_CYCLES` consecutive healthy probes:
   * the session's PTY root (its SHELL) is alive but nothing except a console
   * host is running under it, so the agent CLI has exited on its own - a user
   * `/exit`, a crash, or a launch that failed. Nothing else notices this,
   * because the shell surviving means the PTY never fires `onExit`.
   *
   * Distinct from `onRootProcessDied` (the root is GONE, and the remedy there
   * is an activity-state change): here the root is alive and the remedy is a
   * session-status change - the session should be retired.
   */
  onAgentProcessAbsent(sessionId: string): void;
  /**
   * Tier B positive-liveness: every engine-tracked bg shell is present in
   * the OS tree this cycle (`shellLikeCount === preExistingHelpers + tracked`
   * with `tracked > 0`). The engine refreshes the bg-shell sole-holder grace
   * anchor so a genuinely-running long bg shell is not reclaimed at the 30s
   * grace. Fires ONLY on the in-sync branch - never on a deficit (possible
   * exit), a surplus (helper churn), a probe failure, or the first-cycle
   * anchor - so a phantom (which shows a deficit) is still reclaimed.
   */
  onShellsObservedAlive(sessionId: string): void;
  /**
   * Resolve the on-disk output file for a NAMED background shell, or null
   * when the agent has no such file or it cannot be located. The watcher
   * stats it each cycle; growth is ground-truth liveness for a named shell
   * with no captured OS PID (Incident B). Agent-specific path knowledge
   * stays behind this generic callback (agent-adapters-boundary).
   */
  resolveShellOutputFile(sessionId: string, shellId: string): string | null;
  /**
   * Report which of `shellIds` (NAMED shells with no PID or a guessed one, and
   * the ledger's own) have a terminal notification in the agent's durable
   * transcript - definitive
   * proof of completion (task #386). Returns the subset observed terminated.
   * Agent-specific transcript knowledge stays behind this generic callback
   * (agent-adapters-boundary); an agent without such a signal returns [].
   */
  reportTerminatedShellsFromTranscript(sessionId: string, shellIds: string[]): string[];
  /**
   * Does this session's agent report every shell's end, in the transcript
   * `reportTerminatedShellsFromTranscript` reads or through an end hook? Then the
   * exit of a PID the watcher only guessed ends nothing, because the guess can be
   * another shell's and the real end is reported anyway. Optional, default false.
   * Without it the exit of the guessed PID is the only end there is.
   */
  reportsShellEnds?(sessionId: string): boolean;
  /**
   * Shell ids the session's open-work ledger still holds that the engine no
   * longer tracks: drained by an engine-only guess (the escape hatch), so only
   * their real end may close them. Asked about in the transcript beside the named
   * shells with no exact PID, in the same read. Optional: a watcher built without
   * a ledger asks nothing more.
   */
  getLedgerOnlyShellIds?(sessionId: string): string[];
  /** The transcript reported a ledger-only shell's end (`getLedgerOnlyShellIds`). */
  onLedgerShellTerminated?(sessionId: string, shellId: string): void;
  /**
   * Once a cycle, enumerating or not: end the holders whose own time limit
   * ran out (a Monitor's `timeoutMs`). Optional.
   */
  endExpiredHolders?(sessionId: string): void;
  /**
   * The pid of the session's PTY root on this machine. Null: its PTY runs on an
   * SSH host, so there is no process here to watch. Undefined: it has no PTY.
   */
  getRootPid(sessionId: string): number | null | undefined;
  /**
   * Read accessors for the watcher to introspect engine state. The
   * watcher does not own counters - it observes them.
   */
  getActiveShellCount(sessionId: string): number;
  /**
   * The engine's currently-tracked NAMED background shell ids (from
   * `background_shell_start` hooks with a shell_id). The watcher derives the
   * anonymous count as `getActiveShellCount - getNamedShellIds().length` and
   * uses the named ids to drive Tier A PID liveness. The watcher does not own
   * these - it observes them.
   */
  getNamedShellIds(sessionId: string): string[];
  /**
   * In-flight tool count from the engine. The watcher uses this to
   * suppress baseline rebasing while a foreground tool is executing -
   * a `Bash`, `BashList`, or `BashOutput` invocation spawns a
   * short-lived direct-child bash that we don't want to fold into
   * `preExistingHelpers`. Once the tool ends and pendingToolCount
   * drops to zero, any persistent shell-like children are treated
   * as helpers and rebased up on their second look.
   */
  getPendingToolCount(sessionId: string): number;
}

/** A point-in-time sample of a background shell's output file. */
export interface OutputFileSample {
  sizeBytes: number;
  mtimeMs: number;
}

export interface BgShellWatcherOptions {
  callbacks: BgShellWatcherCallbacks;
  probe: ProcessTreeProbe;
  /** Polling cadence. Default 2000ms. */
  pollIntervalMs?: number;
  /**
   * Filter for "shell-like" descendants. Default uses the
   * `SHELL_LIKE_COMM_PATTERNS` allowlist. Override for tests.
   */
  isShellLike?: (comm: string) => boolean;
  /**
   * Stat a background shell's output file. Default wraps `fs.statSync` and
   * returns null on any error (missing file, permission, etc.). Override for
   * tests so the file-growth liveness path is exercised without real I/O.
   */
  statOutputFile?: (filePath: string) => OutputFileSample | null;
  /**
   * Dedicated cadence for the agent-absence sweep. Default 60s. Override for
   * tests, the same way `pollIntervalMs` is.
   */
  agentAbsenceSweepIntervalMs?: number;
}

/** Default output-file stat: size + mtime, or null on any filesystem error. */
function defaultStatOutputFile(filePath: string): OutputFileSample | null {
  try {
    const stats = fs.statSync(filePath);
    return { sizeBytes: stats.size, mtimeMs: stats.mtimeMs };
  } catch {
    return null;
  }
}

interface SessionWatchState {
  /** Root PID for this session: its PTY, i.e. the SHELL. The agent CLI is a
   *  DESCENDANT of this pid, never this pid itself. Null for a PTY on an SSH
   *  host: only the transcript drain and the time limits run for it. */
  rootPid: number | null;
  /**
   * Count of pre-existing direct shell-like descendants captured on
   * the first cycle. These are background helpers the agent CLI itself
   * spawns (Claude's MCP servers, statusline workers, etc.) that pass
   * the shell-like allowlist but should NOT be tracked as bg work.
   *
   * `null` until the first cycle anchors against the live probe.
   *
   * Combined with `engine.getActiveShellCount()` to compute expected
   * shells each cycle: `expected = preExistingHelpers + engineTracked`.
   * Comparing `shellLikeCount` to `expected` (instead of a stored
   * baseline) keeps the watcher's view always derived from the
   * engine's current truth - foreground tool bashes never inflate the
   * baseline.
   */
  preExistingHelpers: number | null;
  /** Tier A: per-shellId tracked OS PIDs. */
  trackedShellPids: Map<string, number>;
  /** The `trackedShellPids` ids whose PID is the memo's or the tree diff's, not one the CLI reported. */
  guessedPidShellIds: Set<string>;
  /**
   * When each topmost shell-like PID was first listed (epoch ms), for those that
   * appeared after the first-cycle anchor. It never restarts while the PID
   * lives, so a helper can be taken back only for `LATE_START_HOOK_WINDOW_MS`.
   */
  shellFirstSeenAt: Map<number, number>;
  /**
   * Helpers `noteCommandAnnounced` unfiled. One may be the shell of a command
   * announced late, or a real helper that outlives every command. So it does
   * not make the foreground memo ambiguous for good, and its being alive never
   * confirms an unnamed shell, whose end no notice reports.
   */
  takenBackPids: Set<number>;
  /**
   * Topmost shell-like descendant PIDs that are NOT background work: the
   * pre-existing helpers captured at the first-cycle anchor (agent CLI's
   * MCP servers, statusline workers) plus any helper that materializes
   * post-anchor, filed on its second look (`unsettledHelperPids`). Used to
   * exclude helpers when diffing the tree to capture a new bg shell's PID (Tier A).
   * Pruned to live PIDs on healthy cycles (Windows reuses PIDs aggressively).
   * Over-inclusive at resume (resumed bg shells are anonymous and never
   * Tier-A capture candidates), which is acceptable.
   */
  helperPids: Set<number>;
  /**
   * PIDs a surplus folded into the count while a shell was still waiting for
   * its PID, so they could not be told from that shell. Filed in `helperPids`
   * once no shell waits. The count lands at once, so no later surplus would
   * ever file them.
   */
  heldBackHelperPids: Set<number>;
  /**
   * Unaccounted PIDs waiting for their second look. A shell runs a moment
   * before its start hook is read, so a PID is folded only when a second cycle
   * with no foreground tool still finds it unexplained. A cycle with a tool
   * running in between keeps the first look, and any other cycle that does not
   * see the PID drops it.
   */
  unsettledHelperPids: Set<number>;
  /**
   * Named bg shells (from `noteBackgroundShellStarted`) awaiting OS-PID
   * capture, mapped to remaining retry cycles. Resolved by tree-diff: when
   * exactly one topmost shell-like descendant is neither a helper nor
   * already tracked, it is that shell's PID. Cleared on capture, on giving
   * up (retries exhausted or persistently ambiguous), or when the transcript
   * reports the end.
   */
  pendingCaptures: Map<string, number>;
  /**
   * The new topmost shell-like PID taken for a running foreground tool's shell
   * (`pendingTools > 0`, `foregroundMemoPid`). When that tool auto-backgrounds
   * (Claude promotes a long `Bash`/`PowerShell` to a background shell), its
   * `background_shell_start` arrives via `noteBackgroundShellStarted` and we
   * adopt this memo as the shell's PID immediately - the empirical
   * auto-background path, where by promotion time app-under-test churn has
   * made a fresh tree-diff ambiguous. Null when the new shells do not say which
   * one it is, or after it is consumed.
   */
  candidateForegroundShellPid: number | null;
  /**
   * Number of consecutive cycles where we've observed
   * `shellLikeCount < expected`. Used to delay natural-exit firing
   * by one cycle - guards against the bash-spawn-lag race where a
   * `background_shell_start` hook fires (engine increments tracked)
   * but the OS bash takes 50-500ms to appear in the process tree.
   * Without this, a watcher cycle landing in the lag window would
   * see deficit and false-fire a natural exit.
   */
  consecutiveDeficitCycles: number;
  /**
   * Per-named-shell output-file samples. The resolved path is cached after the
   * first hit (an adapter may list folders to find it); growth in size or mtime
   * since the previous cycle is positive liveness for a named shell whose OS PID
   * was never captured (Incident B). No growth says nothing. Entries are pruned
   * when the engine stops tracking the shell, and dropped (to force a
   * re-resolve) if the file vanishes.
   */
  shellOutputFiles: Map<string, OutputFileSample & { filePath: string }>;
  /**
   * Consecutive HEALTHY probes on which this session's shell showed no
   * non-console descendant. Requiring `AGENT_ABSENCE_CONFIRM_CYCLES` of them
   * before retiring guards the one gap the probe-health check cannot see: a
   * genuine momentary tree gap (an agent the user exited and is about to
   * relaunch by hand). Reset by any real descendant, and by the session not
   * being a candidate.
   */
  agentAbsentObservations: number;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;

/**
 * How many poll cycles a `noteBackgroundShellStarted` PID-capture attempt
 * survives before giving up. Covers the 50-500ms OS spawn lag (a couple of
 * 2s cycles). On give-up the shell is governed by the count heuristic plus
 * the engine's 5-min named-shell cap.
 */
const PID_CAPTURE_RETRY_CYCLES = 3;

/**
 * How long after its first look a filed helper can still turn out to be a
 * command's shell. A start hook was read 4.5 s after its shell started on a
 * computer busy with builds, two polls later, so the shell was a helper by
 * then and the hook's own shell was adopted in its place. A hook later than
 * this leaves the shell filed. The capture then finds no candidate or a wrong
 * one, and the hold waits for the notice or the cap.
 */
export const LATE_START_HOOK_WINDOW_MS = 30_000;

/**
 * The process id a background shell id spells, or null. A CLI that reports
 * the PID of the process running the command (Gemini) gives an id the watcher
 * can adopt exactly, rather than by tree diff. An id that only looks numeric
 * (Codex's exec session number) is adopted only if that number is the PID of a
 * live process in the session's own tree.
 */
function reportedProcessIdOf(shellId: string): number | null {
  return /^[1-9]\d{0,9}$/.test(shellId) ? Number(shellId) : null;
}

/**
 * The topmost shell-like PIDs nothing accounts for yet: neither a helper nor a
 * tracked shell, and not nested under another of them or under a tracked shell.
 *
 * `filterTopmostShellLikeDescendants` keeps a `cmd.exe` whose parent is `node` or
 * `dotnet`, so a build's own children look like shells of their own. Left in,
 * they keep the diff ambiguous, and worse, one can be the only candidate left
 * and get adopted as the shell that started it. Then its exit reads as the
 * shell's, seconds into a run that lasts minutes.
 *
 * Helpers are deliberately not containers here. The agent CLI's own `cmd.exe`
 * shim is a helper and sits above every shell the agent starts, the reason
 * `filterTopmostShellLikeDescendants` reads only the immediate parent.
 *
 * Every descendant is reachable from the session's root, so a parent chain ends
 * at the root and cannot loop.
 */
function unaccountedShellPids(
  state: SessionWatchState,
  topmostShellLike: readonly ProcessInfo[],
  descendants: readonly ProcessInfo[],
): number[] {
  const trackedPids = new Set(state.trackedShellPids.values());
  const unaccounted = topmostShellLike
    .map((descendant) => descendant.pid)
    .filter((pid) => !state.helperPids.has(pid) && !trackedPids.has(pid));
  if (unaccounted.length === 0) return unaccounted;
  const containers = new Set([...unaccounted, ...trackedPids]);
  const parentOf = new Map(descendants.map((descendant) => [descendant.pid, descendant.ppid]));
  return unaccounted.filter((pid) => {
    for (let ancestor = parentOf.get(pid); ancestor !== undefined; ancestor = parentOf.get(ancestor)) {
      if (containers.has(ancestor)) return false;
    }
    return true;
  });
}

/**
 * Adaptive poll backoff. The full host-process enumeration (`listAllProcesses`)
 * fires every cycle where any session "needs tree" - which, with several
 * agents running tools, is nearly
 * continuous. Under that sustained load the sweep burns CPU exactly when the
 * machine is already saturated. So after a run of consecutive tree cycles the
 * poll interval stretches (2s -> 4s -> 6s), and any background-shell lifecycle
 * transition (a new capture, an observed deficit, a (re)registered session)
 * snaps it back to the base cadence so detection latency stays tight when
 * something is actually changing. Cost trade-off: Tier B natural-exit detection
 * can lag up to one stretched interval before the 2-cycle deficit confirmation
 * (which itself runs at base cadence once a deficit is seen), so worst-case
 * ~8s vs ~4s today - well within the 5-min watchdog backstop. Multipliers are
 * applied to `pollIntervalMs` so a test's small base interval scales too.
 *
 * The backoff was sized against a ~200ms PowerShell CIM query per cycle. The
 * pty host now answers on Windows with Toolhelp (about 8 ms,
 * `host-process-table.ts`), and the stages were left as they were.
 */
export const POLL_BACKOFF_STAGE_ONE_TREE_CYCLES = 5;
export const POLL_BACKOFF_STAGE_TWO_TREE_CYCLES = 15;
const POLL_BACKOFF_STAGE_ONE_MULTIPLIER = 2;
const POLL_BACKOFF_STAGE_TWO_MULTIPLIER = 3;

/**
 * The agent-absence sweep runs on its OWN cadence, decoupled from the poll
 * interval and the backoff above.
 *
 * A phantom session is not urgent, and the signal it needs (the full host
 * process enumeration) is the expensive one: a ~200ms PowerShell CIM query on
 * Windows when this was written, about 8 ms of Toolhelp in the pty host now,
 * and a host round trip either way. Tying it to the 2s poll would defeat the
 * laziness that exists to protect CPU when several agents are running. At 60s it costs roughly one
 * snapshot per minute regardless of session count, and the sweep is FREE on any
 * cycle that already enumerated for bg-shell work, so a busy machine detects a
 * phantom in seconds while a fully idle one takes 60-120s.
 *
 * A PTY-quiet filter was considered and rejected: shells emit bytes (prompt
 * repaints, OSC titles, prompt themes), so "produced output" does not imply
 * "agent alive"; and an idle-but-alive agent is quiet for hours too, so the
 * quiet set is nearly every session and filters nothing.
 */
export const AGENT_ABSENCE_SWEEP_INTERVAL_MS = 60_000;

/**
 * Consecutive agent-absent OBSERVATIONS required before retiring - observations,
 * not poll cycles. At the 60s sweep cadence over a 2s poll, ~29 of every 30
 * cycles are skips; if a skip reset the counter it could never reach this
 * threshold and the sweep would never fire at all.
 */
export const AGENT_ABSENCE_CONFIRM_CYCLES = 2;

/**
 * How many enumerating cycles a `requestAgentAbsenceCheck` keeps the sweep due
 * for its session. Several, not one: the request follows the agent's own
 * SessionEnd hook, which fires as the CLI BEGINS to exit, so the first look
 * can still see the process. At the 2 s base cadence this is about 10 s of
 * looking, after which the session waits for the ordinary 60 s sweep again.
 * An agent that ends and starts again, as `/clear` does, withdraws the request
 * with its SessionStart (`cancelAgentAbsenceCheck`), so it spends none of them.
 */
export const AGENT_ABSENCE_REQUEST_CYCLES = 5;

export class BgShellWatcher {
  private readonly callbacks: BgShellWatcherCallbacks;
  private readonly probe: ProcessTreeProbe;
  private readonly pollIntervalMs: number;
  private readonly isShellLikeFn: (comm: string) => boolean;
  private readonly statOutputFileFn: (filePath: string) => OutputFileSample | null;
  private readonly agentAbsenceSweepIntervalMs: number;
  private readonly states = new Map<string, SessionWatchState>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private disposed = false;
  // Consecutive cycles that ran the full OS enumeration (reset by a skip cycle
  // or any bg-shell lifecycle transition). Drives the adaptive poll backoff.
  private consecutiveTreeCycles = 0;
  // Wall-clock ms of the last cycle that enumerated the host process list, from
  // the agent-absence sweep's point of view. Stamped on EVERY enumerating cycle,
  // not just sweep-driven ones, so a cycle the bg-shell path already paid for
  // counts as this sweep's turn and no extra snapshot is taken behind it.
  // 0 = never enumerated, so the first candidate sweeps immediately.
  private lastAgentAbsenceSweepAt = 0;
  // Sessions a caller asked to have judged now (requestAgentAbsenceCheck), with
  // the enumerating cycles each request has left.
  private readonly absenceCheckRequests = new Map<string, number>();

  constructor(options: BgShellWatcherOptions) {
    this.callbacks = options.callbacks;
    this.probe = options.probe;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.isShellLikeFn = options.isShellLike ?? isShellLike;
    this.statOutputFileFn = options.statOutputFile ?? defaultStatOutputFile;
    this.agentAbsenceSweepIntervalMs =
      options.agentAbsenceSweepIntervalMs ?? AGENT_ABSENCE_SWEEP_INTERVAL_MS;
  }

  /**
   * Register a session for watching. Idempotent. Captures the root
   * PID from callbacks once available and resets the baseline. A session with
   * no PTY is refused; one whose PTY is on an SSH host (null) is watched without
   * a tree.
   */
  registerSession(sessionId: string): void {
    if (this.disposed) return;
    const rootPid = this.callbacks.getRootPid(sessionId);
    if (rootPid === undefined || (rootPid !== null && rootPid <= 0)) return;
    if (this.states.has(sessionId)) {
      const existing = this.states.get(sessionId)!;
      existing.rootPid = rootPid;
      // The re-register is the ONE path where an absence count outlives the PTY
      // it was counted against: a resume swaps in a fresh root pid in place. A
      // session that had banked an observation against its OLD tree would then
      // need just one more to retire a freshly spawned agent.
      existing.agentAbsentObservations = 0;
      // A resume is a transition too: watch the new tree at base cadence.
      this.resetPollBackoff();
      return;
    }
    this.resetPollBackoff();
    this.states.set(sessionId, {
      rootPid,
      // Anchored on the first cycle from the live probe.
      preExistingHelpers: null,
      trackedShellPids: new Map(),
      guessedPidShellIds: new Set(),
      shellFirstSeenAt: new Map(),
      takenBackPids: new Set(),
      helperPids: new Set(),
      heldBackHelperPids: new Set(),
      unsettledHelperPids: new Set(),
      pendingCaptures: new Map(),
      candidateForegroundShellPid: null,
      consecutiveDeficitCycles: 0,
      shellOutputFiles: new Map(),
      agentAbsentObservations: 0,
    });
    this.maybeStartPolling();
  }

  /** Remove a session from watching. */
  unregisterSession(sessionId: string): void {
    this.states.delete(sessionId);
    this.absenceCheckRequests.delete(sessionId);
    if (this.states.size === 0) this.stopPolling();
  }

  /**
   * Judge this session's agent on the next few cycles instead of waiting for
   * the 60 s sweep: its agent just reported its own end (a Command Terminal's
   * `/exit`), so a bare shell is likely. The base-cadence poll resumes at once
   * and each of the next `AGENT_ABSENCE_REQUEST_CYCLES` cycles enumerates for
   * it. Nothing else changes: the session must still be a candidate, and two
   * consecutive empty observations are still what retires it.
   */
  requestAgentAbsenceCheck(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state || state.rootPid === null) return;
    this.absenceCheckRequests.set(sessionId, AGENT_ABSENCE_REQUEST_CYCLES);
    this.resetPollBackoff();
  }

  /**
   * Withdraw a `requestAgentAbsenceCheck`: the agent started again (a
   * `/clear` ends and starts in one go), so the remaining looks would each
   * list every process on the machine to find it alive. The ordinary sweep
   * still judges the session on its own interval.
   */
  cancelAgentAbsenceCheck(sessionId: string): void {
    this.absenceCheckRequests.delete(sessionId);
  }

  /**
   * Subsystem C entry point: a hook directive extracted a real OS PID
   * for a tracked shell. Adds to Tier A tracking.
   */
  registerShellPid(sessionId: string, shellId: string, pid: number): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state || state.rootPid === null) return;
    if (!Number.isInteger(pid) || pid <= 0) return;
    state.trackedShellPids.set(shellId, pid);
    state.guessedPidShellIds.delete(shellId);
    state.pendingCaptures.delete(shellId);
    // A newly-tracked shell PID is a transition: poll at base while it settles.
    this.resetPollBackoff();
  }

  /**
   * A tool or a background command was announced (its start hook was read). On a
   * busy computer that hook can be seconds late, and two polls that saw the
   * command's shell first have filed it as a helper. A filed helper is never a
   * capture candidate, so another shell was adopted and its exit ended the hold.
   *
   * Every helper first seen within `LATE_START_HOOK_WINDOW_MS` is unfiled here:
   * it gives its slot in the count back and waits for its second look again,
   * which files a real helper on the next quiet poll. A foreground call counts
   * too, because the CLI may move it to the background minutes later, and its
   * shell has to be the foreground memo by then.
   *
   * Only for an agent that reports each shell's end. Taking back a real helper
   * leaves two candidates, so the command gets no PID. Without a notice either, it
   * is then held to the cap after it finishes. In simulation an agent without
   * notices had its finished commands held longer, even with every hook on time.
   */
  noteCommandAnnounced(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state || state.preExistingHelpers === null || state.helperPids.size === 0) return;
    if (!this.reportsShellEnds(sessionId)) return;
    const oldestFirstLook = Date.now() - LATE_START_HOOK_WINDOW_MS;
    const recentHelperPids = [...state.helperPids].filter((pid) => (state.shellFirstSeenAt.get(pid) ?? 0) >= oldestFirstLook);
    if (recentHelperPids.length === 0) return;
    for (const pid of recentHelperPids) {
      state.helperPids.delete(pid);
      state.unsettledHelperPids.add(pid);
      state.takenBackPids.add(pid);
    }
    state.preExistingHelpers = Math.max(0, state.preExistingHelpers - recentHelperPids.length);
    this.logTransition(sessionId, `took back recent helper PIDs ${recentHelperPids.join(', ')} for an announced command`);
  }

  /**
   * A `background_shell_start` hook with a shell_id arrived (wired from
   * `SessionTelemetry.ingestEvents`). Attempt to capture the shell's OS PID
   * for Tier A liveness:
   *   - If this shell is a foreground call the CLI moved to the background
   *     (`movedFromForeground`) and a foreground-tool shell PID was memoized
   *     this cycle window and is still alive, that IS this shell (the
   *     auto-background path) - adopt it.
   *   - Otherwise queue a tree-diff capture over the next few cycles.
   * Either way Tier A liveness (`onShellsObservedAlive` even when the count
   * heuristic is out of sync) only kicks in once the PID is captured; until
   * then the count heuristic and the 5-min named cap govern. A session on an
   * SSH host has no tree to capture from: an id there that looks like a pid would
   * name an unrelated process on this machine.
   */
  noteBackgroundShellStarted(sessionId: string, shellId: string, options: { movedFromForeground?: boolean } = {}): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state || state.rootPid === null) return;
    if (state.trackedShellPids.has(shellId)) return;
    // A new bg shell is the key transition: snap to base cadence so the
    // PID_CAPTURE_RETRY_CYCLES budget operates on its designed ~2s window
    // instead of a stretched interval.
    this.resetPollBackoff();
    // An id that names a live process is most likely the PID the CLI reported
    // (Gemini's "moved to background (PID: N)"). The next cycle checks it is
    // in this session's tree and adopts it; the memo is not consulted, since
    // it can name an unrelated shell that happened to start beside it.
    const reportedPid = reportedProcessIdOf(shellId);
    if (reportedPid !== null && this.probe.isAlive(reportedPid)) {
      state.pendingCaptures.set(shellId, PID_CAPTURE_RETRY_CYCLES);
      return;
    }
    // The memo is the shell of a call running in the foreground. Only that
    // call's own move makes it this shell: a launch beside it would otherwise
    // adopt it, and read its exit as the launch's.
    const memoPid = options.movedFromForeground === true ? state.candidateForegroundShellPid : null;
    if (memoPid !== null && this.probe.isAlive(memoPid)) {
      this.trackGuessedPid(sessionId, state, shellId, memoPid, 'the foreground call that moved');
      state.candidateForegroundShellPid = null;
      return;
    }
    state.pendingCaptures.set(shellId, PID_CAPTURE_RETRY_CYCLES);
  }

  /** Force one cycle of polling. Used by tests. */
  async pollNow(): Promise<void> {
    await this.cycle();
  }

  /** Tear down. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
    this.states.clear();
    // Release the probe's long-lived resources (a local Windows probe's
    // persistent PowerShell child; the pty host's probe holds none).
    // Synchronous so it slots into the before-quit shutdown contract.
    this.probe.dispose();
  }

  // ==== Internal ====

  private reportsShellEnds(sessionId: string): boolean {
    return this.callbacks.reportsShellEnds?.(sessionId) ?? false;
  }

  /**
   * Which of the new shells is the running foreground call's, or null when they
   * do not say. A single new shell is. Several are ambiguous, except that a helper
   * taken back for this call does not make it ambiguous for good: the one shell
   * that was never filed and outlasted the window is the call's.
   */
  private foregroundMemoPid(sessionId: string, state: SessionWatchState, newPids: number[]): number | null {
    if (newPids.length === 1) return newPids[0];
    if (!this.reportsShellEnds(sessionId)) return null;
    const oldestFirstLook = Date.now() - LATE_START_HOOK_WINDOW_MS;
    const lastingPids = newPids.filter((pid) => (
      !state.takenBackPids.has(pid) && (state.shellFirstSeenAt.get(pid) ?? Infinity) < oldestFirstLook
    ));
    return lastingPids.length === 1 ? lastingPids[0] : null;
  }

  /**
   * One line per change in what a hold is tied to, never one per poll. A wrong
   * PID leaves no other trace: the end it causes looks like the command's own.
   */
  private logTransition(sessionId: string, message: string): void {
    console.debug(`[BG-SHELL] session ${sessionId.slice(0, 8)}: ${message}`);
  }

  private trackGuessedPid(sessionId: string, state: SessionWatchState, shellId: string, pid: number, source: string): void {
    state.trackedShellPids.set(shellId, pid);
    state.guessedPidShellIds.add(shellId);
    state.pendingCaptures.delete(shellId);
    this.logTransition(sessionId, `shell ${shellId} is PID ${pid}, guessed from ${source}`);
  }

  private maybeStartPolling(): void {
    if (this.timer !== null) return;
    if (this.disposed) return;
    if (this.states.size === 0) return;
    // A self-scheduling setTimeout chain (rather than a fixed setInterval) lets
    // the next delay vary with the adaptive backoff. The chain never overlaps
    // itself: the next tick is armed only after the current cycle resolves.
    this.scheduleNextCycle(this.pollIntervalMs);
  }

  private scheduleNextCycle(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runScheduledCycle();
    }, delayMs);
    this.timer.unref();
  }

  private async runScheduledCycle(): Promise<void> {
    if (this.disposed || this.states.size === 0) return;
    // Preserve the overlap-drop semantics for a concurrent pollNow() (tests):
    // skip this scheduled cycle if one is already running, but still re-arm.
    if (!this.polling) {
      try {
        await this.cycle();
      } catch {
        // Probe failures are already handled inside cycle(); this catch
        // is just defense against unexpected throws.
      }
    }
    // A lifecycle transition during the await may have already armed a fresh
    // base-delay timer (resetPollBackoff); don't double-arm over it.
    if (this.disposed || this.states.size === 0 || this.timer !== null) return;
    this.scheduleNextCycle(this.computeNextPollDelayMs());
  }

  private computeNextPollDelayMs(): number {
    if (this.consecutiveTreeCycles >= POLL_BACKOFF_STAGE_TWO_TREE_CYCLES) {
      return this.pollIntervalMs * POLL_BACKOFF_STAGE_TWO_MULTIPLIER;
    }
    if (this.consecutiveTreeCycles >= POLL_BACKOFF_STAGE_ONE_TREE_CYCLES) {
      return this.pollIntervalMs * POLL_BACKOFF_STAGE_ONE_MULTIPLIER;
    }
    return this.pollIntervalMs;
  }

  /**
   * Snap the poll cadence back to base on a bg-shell lifecycle transition. Zeroes
   * the backoff counter, and if a stretched timer is currently armed, re-arms it
   * at the base delay so a fresh transition is not left waiting out a 4-6s gap.
   * When called mid-cycle (timer already consumed to null) it only zeroes the
   * counter; runScheduledCycle then re-arms at base via computeNextPollDelayMs.
   */
  private resetPollBackoff(): void {
    this.consecutiveTreeCycles = 0;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
      this.scheduleNextCycle(this.pollIntervalMs);
    }
  }

  private stopPolling(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async cycle(): Promise<void> {
    if (this.disposed) return;
    this.polling = true;
    try {
      // Snapshot session ids first - cycle is async and registrations
      // can change in flight. Sessions on an SSH host are done here, before the
      // listing below: nothing past this point applies to them, and a slow or
      // failed listing must not hold their drain back.
      const sessionIds: string[] = [];
      for (const [sessionId, state] of [...this.states]) {
        if (state.rootPid === null) this.cycleHostSession(sessionId, state);
        else sessionIds.push(sessionId);
      }
      if (sessionIds.length === 0) {
        this.consecutiveTreeCycles = 0;
        return;
      }

      // Per-cycle laziness: when NO session has descendant-tracking work this
      // cycle (no shell-like helper baseline, no helper waiting for its second
      // look, no tracked bg shells, no in-flight PID capture, no running
      // foreground tool - see `sessionNeedsTree`), skip the expensive OS
      // enumeration entirely and do only the cheap per-PID root-death probe. `isAlive` is a native process.kill(pid, 0);
      // `listAllProcesses` is a pty host round trip that lists every process.
      // Any path to a new bg shell first raises pendingToolCount or
      // activeShellCount (engine state updates synchronously on the event), so
      // the next cycle re-enters the full path before the watcher must act -
      // bg-shell detection was already 2s-granular, so this adds no delay.
      const anyNeedsTree = sessionIds.some((sessionId) => {
        const state = this.states.get(sessionId);
        return state !== undefined && this.sessionNeedsTree(sessionId, state);
      });
      // The agent-absence sweep has its own, much slower cadence (see
      // AGENT_ABSENCE_SWEEP_INTERVAL_MS). It can force an enumeration on a
      // cycle no bg-shell work needs, because a phantom session is by
      // definition one with no tracked shells and no pending tools - the exact
      // shape `sessionNeedsTree` skips, so an opportunistic-only sweep would
      // never run on the idle board where phantoms actually sit.
      // Short-circuited on a cycle that will enumerate anyway: there the sweep
      // rides along for free inside cycleSession, so asking whether it is "due"
      // would only cost a candidate lookup per session on every busy cycle.
      const absenceSweepDue = !anyNeedsTree && this.isAgentAbsenceSweepDue(sessionIds);
      if (!anyNeedsTree && !absenceSweepDue) {
        // A skip cycle costs nothing, so it resets the backoff: the moment work
        // resumes we start from the base cadence again.
        this.consecutiveTreeCycles = 0;
        for (const sessionId of sessionIds) this.skipCycleSession(sessionId);
        return;
      }

      // Only BG-SHELL work feeds the backoff. A sweep-only cycle neither
      // increments nor resets it: the sweep's cost is already bounded by its own
      // interval, and letting a once-a-minute enumeration stretch a backoff
      // meant for bg-shell churn would slow bg-shell detection for an unrelated
      // reason.
      if (anyNeedsTree) {
        // A needy cycle ran the OS enumeration; count it toward the backoff. A
        // probe that later times out to [] still cost a spawn, so it counts.
        this.consecutiveTreeCycles += 1;
      }
      // Stamp before the await: this cycle IS the sweep's turn whether it was
      // the sweep or bg-shell work that paid for the snapshot.
      this.lastAgentAbsenceSweepAt = Date.now();

      // Single OS query shared across all sessions in this cycle.
      // Without this, each session's cycleSession would call
      // `listDescendants` which spawns its own PowerShell on Windows.
      // For 10 sessions that's 10 PowerShell spawns × ~200ms = ~2s
      // per cycle, saturating one CPU core. With the shared snapshot,
      // it's one ~200ms spawn per cycle regardless of session count.
      const allProcesses = await this.probe.listAllProcesses();
      // Precompute pids once per cycle for the snapshot-health check
      // in cycleSession. Avoids an O(N) linear scan per session
      // (O(M*N) total) when the host has many processes.
      const allProcessPids = new Set(allProcesses.map((process) => process.pid));
      // Group processes by parent PID ONCE per cycle. Every session's subtree
      // walk reuses this shared index; rebuilding it per session would repeat
      // the O(P) grouping S times against the identical snapshot.
      const byParent = indexByParent(allProcesses);

      for (const sessionId of sessionIds) {
        await this.cycleSession(sessionId, byParent, allProcessPids);
      }
      // Each enumerating cycle spends one look of every pending request.
      for (const [sessionId, cyclesLeft] of this.absenceCheckRequests) {
        if (cyclesLeft <= 1) this.absenceCheckRequests.delete(sessionId);
        else this.absenceCheckRequests.set(sessionId, cyclesLeft - 1);
      }

      // A live deficit is a state transition worth watching closely: snap back
      // to the base cadence so the Tier B 2-cycle natural-exit confirmation runs
      // at full resolution instead of a stretched interval.
      const anyDeficit = sessionIds.some((sessionId) => {
        const state = this.states.get(sessionId);
        return state !== undefined && state.consecutiveDeficitCycles > 0;
      });
      if (anyDeficit) this.resetPollBackoff();
    } finally {
      this.polling = false;
    }
  }

  /**
   * One cycle of a session whose PTY is on an SSH host. Its agent's transcript is
   * copied here, so a finished shell is known from that. Nothing announces the
   * end of such a session to the watcher the way a dead root pid does, so a
   * session whose PTY is gone is dropped here, with no idle forced: its own exit
   * path has settled its state.
   */
  private cycleHostSession(sessionId: string, state: SessionWatchState): void {
    if (this.callbacks.getRootPid(sessionId) === undefined) {
      this.unregisterSession(sessionId);
      return;
    }
    this.drainFromTranscript(sessionId, state);
  }

  /**
   * Does this session have any tracking work that requires the full process
   * tree this cycle? Root-death detection does NOT (it uses the cheap
   * `isAlive(rootPid)` probe); everything else needs the enumeration. The arms:
   *
   * - `preExistingHelpers !== 0`: the baseline is unanchored (`null`, first
   *   cycle) OR there ARE shell-like helpers (`> 0`). A non-zero baseline must
   *   be kept fresh every cycle: if a helper exits during a skip gap the stale
   *   high count would make the next bg-shell cycle see a phantom deficit and
   *   false-fire a natural exit. Only a zero baseline (no shell-like helpers to
   *   lose) is safe to skip - a deficit is then impossible and a new helper is a
   *   benign surplus reconciled when the tree is next walked.
   * - `unsettledHelperPids`: the second look that files a new helper.
   * - tracked bg shells / in-flight PID captures: Tier A and the count
   *   heuristic need the tree to confirm liveness and detect exits.
   * - `pendingToolCount > 0`: the surplus branch memoizes a foreground bash PID
   *   for the auto-background Tier A path, and every route to a new bg shell
   *   passes through a running foreground tool first, so keeping the tree warm
   *   while one runs keeps `helperPids` pruned and the memo fresh.
   */
  private sessionNeedsTree(sessionId: string, state: SessionWatchState): boolean {
    return (
      state.preExistingHelpers !== 0
      || state.unsettledHelperPids.size > 0
      || state.pendingCaptures.size > 0
      || state.trackedShellPids.size > 0
      || this.callbacks.getActiveShellCount(sessionId) > 0
      || this.callbacks.getPendingToolCount(sessionId) > 0
    );
  }

  /**
   * Is the agent-absence sweep due, and is there anything for it to look at?
   *
   * Both arms matter. The interval keeps the expensive enumeration rare; the
   * candidate check means a board with nothing to judge (only freshly-spawned
   * sessions, only WSL sessions) never pays for a snapshot at all.
   */
  private isAgentAbsenceSweepDue(sessionIds: string[]): boolean {
    // A requested check is due on every cycle until its looks run out,
    // whatever the interval says.
    for (const sessionId of this.absenceCheckRequests.keys()) {
      if (this.callbacks.isAgentAbsenceCandidate(sessionId)) return true;
    }
    if (Date.now() - this.lastAgentAbsenceSweepAt < this.agentAbsenceSweepIntervalMs) {
      return false;
    }
    return sessionIds.some((sessionId) => this.callbacks.isAgentAbsenceCandidate(sessionId));
  }

  /**
   * Per-session work for a skipped (no-enumeration) cycle. The full
   * `cycleSession` is not run, so do the two things it would that do not need
   * the tree: clear the foreground-shell memo (only valid while a foreground
   * tool runs, and we skip only when every session has `pendingToolCount === 0`,
   * mirroring cycleSession's own clear), and the cheap `isAlive(rootPid)`
   * root-death probe (fires `onRootProcessDied` + unregisters, as cycleSession
   * does).
   */
  private skipCycleSession(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state || state.rootPid === null) return;
    state.candidateForegroundShellPid = null;
    if (!this.probe.isAlive(state.rootPid)) {
      this.callbacks.onRootProcessDied(sessionId);
      this.unregisterSession(sessionId);
      return;
    }
    // A shell the engine already drained has no tree work left, so a skipped
    // cycle is where its real end reaches the ledger.
    this.drainFromTranscript(sessionId, state);
  }

  /**
   * Definitive drain (task #386): a NAMED shell whose OS PID was never
   * captured is invisible to Tier A (which only drains shells with a known
   * PID), and a guessed PID can be another shell's, one that outlives the
   * command. So every named shell without an exact PID is asked about. Ask the
   * adapter whether that shell's terminal <task-notification>
   * has appeared in the durable transcript - a signal a hook can never
   * deliver for it (Claude sends the notification as a queued_command
   * attachment, not a hooked user turn), but which IS definitive proof of
   * completion once observed. It needs neither the descendant walk nor a
   * healthy process snapshot. A live shell has emitted no such notification,
   * so this path can never drain one early.
   *
   * The same read asks about shells the ledger still holds after the engine
   * drained them on a guess, whose notice used to reach nobody: one task's
   * step check read its expired Monitors as running work for hours. One read
   * serves both, so the transcript is opened once a cycle.
   */
  private drainFromTranscript(sessionId: string, state: SessionWatchState): void {
    this.callbacks.endExpiredHolders?.(sessionId);
    const unprovenNamedIds = this.callbacks
      .getNamedShellIds(sessionId)
      .filter((shellId) => !state.trackedShellPids.has(shellId) || state.guessedPidShellIds.has(shellId));
    const ledgerOnlyIds = this.callbacks.getLedgerOnlyShellIds?.(sessionId) ?? [];
    if (unprovenNamedIds.length === 0 && ledgerOnlyIds.length === 0) return;
    const terminatedIds = this.callbacks.reportTerminatedShellsFromTranscript(sessionId, [...unprovenNamedIds, ...ledgerOnlyIds]);
    const ledgerOnly = new Set(ledgerOnlyIds);
    for (const shellId of terminatedIds) {
      // Its PID may live on or exit next cycle. Neither may end the shell twice.
      state.trackedShellPids.delete(shellId);
      state.guessedPidShellIds.delete(shellId);
      state.pendingCaptures.delete(shellId);
      this.logTransition(sessionId, `shell ${shellId} ended: its notice is in the transcript`);
      if (ledgerOnly.has(shellId)) {
        this.callbacks.onLedgerShellTerminated?.(sessionId, shellId);
        continue;
      }
      state.shellOutputFiles.delete(shellId);
      this.callbacks.onNamedShellTerminated(sessionId, shellId);
    }
  }

  private async cycleSession(
    sessionId: string,
    byParent: ProcessIndexByParent,
    allProcessPids: Set<number>,
  ): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state || state.rootPid === null) return;

    // Detect Claude CLI death first.
    if (!this.probe.isAlive(state.rootPid)) {
      this.callbacks.onRootProcessDied(sessionId);
      this.unregisterSession(sessionId);
      return;
    }

    // The transcript drain (`drainFromTranscript`) runs BEFORE the
    // process-tree probe-health guard below, because it needs neither the
    // descendant walk nor a healthy process snapshot: gating it on the probe
    // would suppress the drain during exactly the host-load spells that both
    // time out the probe AND leave a named shell PID-less (task #386's target
    // scenario). `trackedShellPids` still holds the previous cycle's captures
    // here (Tier A prunes below); a shell with an exact PID that just exited is
    // therefore not asked about, but Tier A drains it this same cycle, so
    // nothing is missed.
    this.drainFromTranscript(sessionId, state);

    // Walk the per-session subtree from the shared cycle index. In-memory
    // only; sub-millisecond regardless of process count.
    const descendants = walkDescendantsFromIndex(byParent, state.rootPid);
    const topmostShellLike = filterTopmostShellLikeDescendants(descendants, this.isShellLikeFn);
    const shellLikeCount = topmostShellLike.length;

    // PROBE-HEALTH GUARD: process-tree.ts:listAllProcesses returns []
    // on probe failure (PowerShell timeout, child crash, permission
    // error). A successful poll enumerates every process on the host,
    // which by definition includes rootPid (verified alive above).
    // When the snapshot is empty or doesn't contain rootPid the poll
    // is untrustworthy - skip the cycle so we don't false-fire
    // natural-exits for shells that may still be running.
    //
    // The previous guard tried to detect probe failure with a
    // count-shape heuristic (`shellLikeCount==0 && previously>0 &&
    // tracked>0`) which produced the same signature as a genuine
    // post-exit state, trapping leaked anonymous bg-shell counts in
    // an indefinite skip loop until the 5-min bg-shell-hatch fired.
    // Snapshot health is the actual, precise discriminator.
    if (allProcessPids.size === 0 || !allProcessPids.has(state.rootPid)) {
      return;
    }

    // AGENT-ABSENCE SWEEP. `rootPid` is the session's SHELL (getRootPid is
    // pty.pid) and Kangentic writes the agent CLI command to that shell's
    // stdin, so the agent is a DESCENDANT. When it exits on its own - a user
    // `/exit`, a CLI crash, a launch that failed - the shell survives, the PTY
    // never fires onExit, and nothing else in the app notices: the record stays
    // `running`, the status bar counts a phantom agent, and the bottom panel
    // keeps a tab (derivePanelSessions filters on status === 'running'). The
    // root-death check at the top of this method cannot see it, because the
    // root is alive - that is the whole shape of the bug.
    //
    // Placed AFTER the probe-health guard above, unlike the transcript drain,
    // which deliberately runs before it: an untrustworthy snapshot showing an
    // empty tree is precisely the false positive this must never act on, and
    // marking a LIVE agent dead is worse than leaving the phantom.
    //
    // Console hosts are excluded rather than assumed absent because Windows
    // parents a ConPTY's conhost inconsistently - see CONSOLE_HOST_COMM_PATTERNS.
    if (this.callbacks.isAgentAbsenceCandidate(sessionId)) {
      if (hasNoNonConsoleDescendants(descendants)) {
        state.agentAbsentObservations += 1;
        if (state.agentAbsentObservations >= AGENT_ABSENCE_CONFIRM_CYCLES) {
          state.agentAbsentObservations = 0;
          this.callbacks.onAgentProcessAbsent(sessionId);
          // Same shape as the root-death path above: hand off, unregister, and
          // return. The retirement's own kill never unregisters (onExit does
          // not clear telemetry tracking), so this is the one that does.
          this.unregisterSession(sessionId);
          return;
        }
      } else {
        state.agentAbsentObservations = 0;
      }
    } else {
      state.agentAbsentObservations = 0;
    }

    // We capture tracked HERE (before Tier A might fire) because Tier
    // A's onShellPidExited callbacks decrement engine state - a fresh
    // read after Tier A is taken below to compute `expected`.
    const trackedAtCycle = this.callbacks.getActiveShellCount(sessionId);

    // First-cycle anchor: capture pre-existing direct shell-like
    // descendants (Claude's MCP servers, statusline workers, etc.) so
    // we don't adopt them as background work. Subtract any shells the
    // engine already tracks (resumed sessions can have non-zero
    // tracked count at register time) so they don't get double-attributed
    // to "pre-existing" AND "engine-tracked". `trackedAtCycle` was
    // captured above and the engine state hasn't mutated since.
    const liveDescendantPids = new Set(descendants.map((descendant) => descendant.pid));

    if (state.preExistingHelpers === null) {
      state.preExistingHelpers = Math.max(0, shellLikeCount - trackedAtCycle);
      // Anchor the helper-PID baseline: every topmost shell-like descendant
      // present before any bg work is, by definition, a pre-existing helper
      // (over-inclusive at resume - see the field doc). New bg shells appear
      // post-anchor and are diffed against this set for Tier A capture.
      state.helperPids = new Set(topmostShellLike.map((descendant) => descendant.pid));
      return;
    }

    // Prune helper PIDs to those still alive (Windows reuses PIDs eagerly, so
    // a dead helper's PID must not linger and shadow a future bg shell).
    if (state.helperPids.size > 0) {
      for (const pid of [...state.helperPids]) {
        if (!liveDescendantPids.has(pid)) state.helperPids.delete(pid);
      }
    }

    // Date each shell on its first look, whatever it turns out to be. A helper
    // with no date was here at the anchor, so no start hook is still on its way.
    for (const pid of [...state.shellFirstSeenAt.keys()]) {
      if (liveDescendantPids.has(pid)) continue;
      state.shellFirstSeenAt.delete(pid);
      state.takenBackPids.delete(pid);
    }
    for (const { pid } of topmostShellLike) {
      if (!state.shellFirstSeenAt.has(pid) && !state.helperPids.has(pid)) state.shellFirstSeenAt.set(pid, Date.now());
    }

    // Tier A: check tracked shell PIDs. Each Tier A exit corresponds
    // to a shell-like descendant disappearing. Engine.tracked drops
    // accordingly when onShellPidExited fires (engine deletes the id),
    // so the next `expected` calculation reflects the change.
    if (state.trackedShellPids.size > 0) {
      for (const [shellId, pid] of [...state.trackedShellPids.entries()]) {
        if (liveDescendantPids.has(pid)) continue;
        state.trackedShellPids.delete(shellId);
        const guessed = state.guessedPidShellIds.delete(shellId);
        if (guessed && this.reportsShellEnds(sessionId)) {
          // A hook's short-lived shell was adopted for a command that ran 45
          // minutes more, and its exit idled the task. The notice says when the
          // command really ends. Until then the shell is one with no PID.
          this.logTransition(sessionId, `PID ${pid}, guessed for shell ${shellId}, exited: waiting for the shell's notice`);
          continue;
        }
        this.logTransition(sessionId, `shell ${shellId} ended: its ${guessed ? 'guessed' : 'reported'} PID ${pid} exited`);
        this.callbacks.onShellPidExited(sessionId, shellId);
      }
    }

    // Compute the expected direct shell-like count from engine state.
    // Re-read tracked: Tier A above may have called onShellPidExited
    // which decremented engine.tracked. Foreground tool bashes do NOT
    // contribute to this expectation - they are transient and
    // reconciled via the pending-tools guard.
    const tracked = this.callbacks.getActiveShellCount(sessionId);
    const expected = state.preExistingHelpers + tracked;
    const pendingToolsThisCycle = this.callbacks.getPendingToolCount(sessionId);
    const namedIds = this.callbacks.getNamedShellIds(sessionId);
    const anonCount = Math.max(0, tracked - namedIds.length);

    // The foreground-shell memo is only valid while a foreground tool runs.
    // Clear it once the window closes so a stale PID cannot be mis-adopted by
    // a later, unrelated auto-background.
    if (pendingToolsThisCycle === 0) {
      state.candidateForegroundShellPid = null;
    }

    // Tier A PID capture: resolve queued `noteBackgroundShellStarted` ids by
    // tree-diff. A candidate is a topmost shell-like descendant that is
    // neither a known helper nor already tracked, nor nested under either kind
    // of shell (`unaccountedShellPids`). Only auto-assign when the
    // diff is unambiguous (exactly one pending id AND exactly one candidate);
    // otherwise decrement the retry budget and fall back to the count
    // heuristic + 5-min named cap. The foreground-tool memo (consumed in
    // `noteBackgroundShellStarted`) covers the ambiguous auto-background case.
    if (state.pendingCaptures.size > 0) {
      const trackedPids = new Set(state.trackedShellPids.values());
      const candidatePids = unaccountedShellPids(state, topmostShellLike, descendants);
      for (const [shellId, retriesLeft] of [...state.pendingCaptures.entries()]) {
        // Exact match first (task #859): an id that is the PID of a live
        // process in this session's tree is that shell, whatever else started
        // beside it, and even when the first-cycle anchor folded it into the
        // helpers because the anchor ran after it started.
        const reportedPid = reportedProcessIdOf(shellId);
        if (reportedPid !== null && liveDescendantPids.has(reportedPid) && !trackedPids.has(reportedPid)) {
          if (state.helperPids.delete(reportedPid) && state.preExistingHelpers !== null && state.preExistingHelpers > 0) {
            state.preExistingHelpers -= 1;
          }
          state.trackedShellPids.set(shellId, reportedPid);
          trackedPids.add(reportedPid);
          state.pendingCaptures.delete(shellId);
          this.logTransition(sessionId, `shell ${shellId} is PID ${reportedPid}, as the CLI reported`);
          continue;
        }
        if (state.pendingCaptures.size === 1 && candidatePids.length === 1) {
          this.trackGuessedPid(sessionId, state, shellId, candidatePids[0], 'the process tree');
        } else if (retriesLeft <= 1) {
          state.pendingCaptures.delete(shellId);
          this.logTransition(sessionId, `shell ${shellId} has no PID: ${candidatePids.length} candidates in the process tree`);
        } else {
          state.pendingCaptures.set(shellId, retriesLeft - 1);
        }
      }
    }

    // No shell waits for its PID any more, so what the surplus fold held back
    // can be filed. A shell whose capture gave up is filed with them, which is
    // what stops it being adopted for the next one.
    if (state.heldBackHelperPids.size > 0 && state.pendingCaptures.size === 0 && anonCount === 0) {
      const trackedPids = new Set(state.trackedShellPids.values());
      for (const pid of state.heldBackHelperPids) {
        if (liveDescendantPids.has(pid) && !trackedPids.has(pid)) state.helperPids.add(pid);
      }
      state.heldBackHelperPids.clear();
    }

    // Tier A liveness: when every tracked NAMED shell has a captured PID still
    // alive in the tree (and there are no anonymous shells muddying the
    // count), confirm liveness REGARDLESS of whether the count heuristic is in
    // sync. This is the churn-proof path: a backgrounded `npx playwright test`
    // that spawns/kills its own app-under-test shells makes the count oscillate
    // (surplus then permanent deficit), but the named shell's own PID is the
    // ground truth. Refreshing the grace anchor here keeps it active until it
    // actually exits, which the Tier A drain above or the shell's notice ends.
    let livenessConfirmed = false;
    if (namedIds.length > 0 && anonCount === 0) {
      const allNamedAlive = namedIds.every((shellId) => {
        const pid = state.trackedShellPids.get(shellId);
        return pid !== undefined && liveDescendantPids.has(pid);
      });
      if (allNamedAlive) {
        this.callbacks.onShellsObservedAlive(sessionId);
        livenessConfirmed = true;
      }
    }

    // Output-file liveness: ground truth for a NAMED shell with no captured OS
    // PID (Incident B: a backgrounded `npx playwright test --project=electron`
    // was alive but its app-under-test churn kept the count in permanent
    // deficit, so it false-idled at the 5-min cap while its output file kept
    // growing). Growth in size or mtime since the last cycle proves the shell
    // (or its children) is alive. Runs BEFORE the surplus/deficit branches
    // because that deficit is permanent and would otherwise conclude the cycle.
    // ANY growing shell suffices: the hold anchor is session-level and one
    // genuinely-running bg shell justifies ACTIVE; a phantom sibling is
    // reclaimed once the live shell ends (task-notification end or Tier A exit)
    // and stops refreshing. Growth-STOPPED is not an exit signal: a quiet live
    // shell looks the same as a dead one, short process count included.
    if (!livenessConfirmed && namedIds.length > 0) {
      if (this.sampleNamedShellOutputGrowth(sessionId, state, namedIds)) {
        this.callbacks.onShellsObservedAlive(sessionId);
        livenessConfirmed = true;
      }
    } else if (namedIds.length === 0 && state.shellOutputFiles.size > 0) {
      // No named shells tracked anymore: release any cached output-file samples.
      state.shellOutputFiles.clear();
    }

    const seenBefore = state.unsettledHelperPids;
    state.unsettledHelperPids = new Set();

    if (shellLikeCount > expected) {
      // Symmetric counterpart to the deficit-side rebase below: a
      // helper process appeared after the first-cycle anchor (MCP
      // server restart, statusline worker spawn, npm.cmd wrapper from
      // an MCP server tool, etc.). Rebase `preExistingHelpers` up so
      // future cycles treat it as part of the baseline.
      //
      // We deliberately do NOT track this as bg work. Real bg shells
      // fire `background_shell_start` hooks which the engine ingests
      // via `processEvent`; anything not on disk is by definition not
      // user/agent-initiated background work. Pre-fix the watcher
      // adopted these as anonymous bg shells and pinned the session in
      // `thinking` indefinitely (the empirical "phantom counter" bug).
      const surplus = shellLikeCount - expected;
      const newPids = unaccountedShellPids(state, topmostShellLike, descendants);
      if (pendingToolsThisCycle > 0) {
        // Foreground tool's transient bash. Don't rebase yet - it
        // will exit and rebalance against expected on its own. Crucially:
        // do NOT touch `preExistingHelpers` here, otherwise the foreground
        // bash gets baked into pre-existing and we lose the ability
        // to detect its exit naturally.
        //
        // Memoize the call's shell so that, if Claude auto-backgrounds this
        // tool, `noteBackgroundShellStarted` can adopt it as the bg shell's
        // PID for Tier A liveness (the empirical auto-background path).
        state.candidateForegroundShellPid = this.foregroundMemoPid(sessionId, state, newPids);
        // Keep a first look taken before this tool. An agent that runs tools
        // back to back rarely leaves two quiet polls in a row, and an unfiled
        // helper makes every capture and this memo ambiguous.
        state.unsettledHelperPids = new Set(newPids.filter((pid) => seenBefore.has(pid)));
        state.consecutiveDeficitCycles = 0;
        return;
      }
      // pendingTools === 0: a persistent helper materialized post-anchor.
      // Fold it into the baseline AND remember its PID so it is excluded from
      // future Tier A capture diffs.
      //
      // While a shell has no PID of its own, the count folds at once and the
      // PIDs wait: only `surplus` of `newPids` are extra, and the shell itself
      // can be among them. Filing it as a helper removes it from the capture
      // diff, and the next short-lived shell is then the only candidate. Seven
      // holds on one run ended on that shell's exit, 4 to 8 s into commands that
      // ran for minutes. An anonymous slot counts too: the shell has started
      // and its id has not arrived.
      const shellAwaitsItsPid = state.pendingCaptures.size > 0 || anonCount > 0;
      // LAG TOLERANCE, the counterpart of GUARD 1 below: a poll can land after
      // a shell starts and before its start hook is read. Folded on that first
      // look, the shell is a helper for good. A foreground call started beside
      // it is then the only capture candidate, and its exit ended the hold and
      // the ledger entry of a watch that ran ten minutes more.
      const settledPids = newPids.filter((pid) => seenBefore.has(pid));
      if (!shellAwaitsItsPid && settledPids.length < newPids.length) {
        // A PID on its second look is filed even though another is new, or a
        // different hook shell on every poll would keep it out for good. Not
        // while a named shell runs without a PID (its capture gave up): that
        // shell can be the settled one, `expected` already counts it, and
        // counting it twice makes a live shell look gone.
        if (namedIds.every((shellId) => state.trackedShellPids.has(shellId))) {
          // Leave only the unseen PIDs outside the count. A settled PID can be a
          // restarted helper whose old slot the baseline still holds, and a
          // second slot would read as an exited shell.
          const unseenCount = newPids.length - settledPids.length;
          state.preExistingHelpers += Math.min(settledPids.length, Math.max(0, surplus - unseenCount));
          for (const pid of settledPids) state.helperPids.add(pid);
        }
        state.unsettledHelperPids = new Set(newPids.filter((pid) => !state.helperPids.has(pid)));
        state.consecutiveDeficitCycles = 0;
        return;
      }
      state.preExistingHelpers += surplus;
      const destination = shellAwaitsItsPid ? state.heldBackHelperPids : state.helperPids;
      for (const pid of newPids) destination.add(pid);
      state.consecutiveDeficitCycles = 0;
      return;
    }

    if (shellLikeCount < expected) {
      // GUARD 1 (lag tolerance): the OS bash takes 50-500ms to appear
      // after the synchronous hook (worse on Windows). Wait through 2
      // cycles (~4 seconds) before firing natural-exit. The probe-
      // failure guard upstream independently protects against probe
      // timeouts dropping shellLikeCount to 0, and the 5-min escape
      // hatch backstops any permanent miscount.
      state.consecutiveDeficitCycles += 1;
      if (state.consecutiveDeficitCycles < 2) {
        return;
      }

      // GUARD 2 (foreground-tool conflation): a foreground `Bash` /
      // `BashOutput` / `BashList` invocation contributes a transient
      // direct-child bash to `shellLikeCount` until it ends. If a
      // genuine bg shell exits while the foreground bash is still
      // alive, `shellLikeCount` only drops once both have exited -
      // and at that moment we can't tell which exit was the bg shell
      // versus the foreground tool. Suppressing decrement while
      // pending tools exist defers the natural-exit attribution to a
      // cycle when no foreground noise is present.
      if (pendingToolsThisCycle > 0) {
        return;
      }

      const delta = expected - shellLikeCount;
      if (anonCount > 0) {
        // Drain ANONYMOUS shells only. A "bg shell exited without firing
        // BackgroundShellEnd" is common on Windows (lost end hook), and
        // anonymous shells have no PID identity for Tier A, so the count
        // heuristic is their only reclaim path. Named shells are deliberately
        // excluded: the engine's ambiguity guard refuses an anonymous
        // (count-based) decrement against a named shell anyway, and named
        // shells are governed by Tier A PID-exit + the 5-min named cap.
        const reported = Math.min(delta, anonCount);
        if (reported > 0) {
          this.logTransition(sessionId, `${reported} unnamed shell(s) ended: ${shellLikeCount} shells in the process tree, ${expected} expected`);
          this.callbacks.onNaturalExit(sessionId, reported);
        }
      } else if (namedIds.length > 0) {
        // Only named shells are tracked, and a short count cannot say one of
        // them exited. A command whose PID was missed shows the same deficit for
        // as long as it runs, and going quiet does not tell it from a dead one:
        // a `gh run watch` prints once a minute, a test run can print nothing
        // for ten. Task #225 added a release that needed both signs. On a replay
        // it ended a live command after 60 s, so it was removed. The end is the
        // transcript's notice (`drainFromTranscript`), Tier A, or the engine's
        // 5-min named cap.
        //
        // Nothing is rebased either. `preExistingHelpers` lowered here would
        // put the count back in sync and confirm a dead shell alive every cycle.
      } else {
        // No engine-tracked shells to attribute the exit to. A
        // pre-existing helper (MCP server, statusline worker)
        // restarted or crashed. Adjust `preExistingHelpers` down so
        // future cycles don't keep firing this branch.
        state.preExistingHelpers = Math.max(0, state.preExistingHelpers - delta);
      }
      state.consecutiveDeficitCycles = 0;
    } else {
      // In sync (shellLikeCount === expected): every tracked bg shell is
      // present in the OS tree. Reset the lag-tolerance counter and, when the
      // engine has tracked bg shells, confirm liveness so the engine refreshes
      // the bg-shell sole-holder grace anchor for a long-running shell. Not
      // fired on the surplus branch above (ambiguous helper birth, returns
      // early) nor on a deficit (a possible exit must NOT refresh the grace).
      // Skipped when Tier A liveness already confirmed this cycle (above) so
      // the keep-alive is not double-fired.
      //
      // Nor for an unnamed shell while a helper taken back from the count can be
      // what fills its slot: it would read as alive for as long as that helper
      // lives. No notice ends a shell with no id, so the cap has to. One that a
      // named shell has since adopted fills that shell's slot instead.
      state.consecutiveDeficitCycles = 0;
      const trackedPids = new Set(state.trackedShellPids.values());
      const countLeansOnTakenBackPid = anonCount > 0
        && [...state.takenBackPids].some((pid) => !state.helperPids.has(pid) && !trackedPids.has(pid));
      if (!livenessConfirmed && tracked > 0 && !countLeansOnTakenBackPid) {
        this.callbacks.onShellsObservedAlive(sessionId);
      }
    }
  }

  /**
   * Sample each named shell's output file and report whether any grew since the
   * previous cycle. The first sample for a shell is a BASELINE (records the
   * size/mtime, reports no growth) so a shell that is alive but quiet is not
   * mistaken for growth on its first observation. Returns true when at least
   * one tracked named shell's file advanced in size or mtime.
   */
  private sampleNamedShellOutputGrowth(
    sessionId: string,
    state: SessionWatchState,
    namedIds: string[],
  ): boolean {
    // Prune samples for shells the engine no longer tracks.
    if (state.shellOutputFiles.size > 0) {
      const trackedNamedShellIdSet = new Set(namedIds);
      for (const shellId of [...state.shellOutputFiles.keys()]) {
        if (!trackedNamedShellIdSet.has(shellId)) state.shellOutputFiles.delete(shellId);
      }
    }

    let grew = false;
    for (const shellId of namedIds) {
      const entry = state.shellOutputFiles.get(shellId);
      if (!entry) {
        const filePath = this.callbacks.resolveShellOutputFile(sessionId, shellId);
        if (!filePath) continue;
        const sample = this.statOutputFileFn(filePath);
        if (!sample) continue;
        // First observation is a baseline, not growth.
        state.shellOutputFiles.set(shellId, {
          filePath,
          sizeBytes: sample.sizeBytes,
          mtimeMs: sample.mtimeMs,
        });
        continue;
      }
      const sample = this.statOutputFileFn(entry.filePath);
      if (!sample) {
        // File vanished: drop the entry so the next cycle re-resolves the path.
        state.shellOutputFiles.delete(shellId);
        continue;
      }
      if (sample.sizeBytes > entry.sizeBytes || sample.mtimeMs > entry.mtimeMs) {
        grew = true;
      }
      entry.sizeBytes = sample.sizeBytes;
      entry.mtimeMs = sample.mtimeMs;
    }
    return grew;
  }

}
