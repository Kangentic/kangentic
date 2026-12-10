import type { PtyDisposable, PtyHandle } from '../host/pty-host-client';
import type { ExitSequenceStep, SessionStatus } from '../../../shared/types';
import { writeExitSteps } from './exit-sequence';
import type { SessionQueue } from '../session-queue';
import type { SessionFileManager } from '../lifecycle/session-file-manager';
import type { FirstOutputTracker } from '../lifecycle/first-output-tracker';
import { isYoungSession, type DeferredKillRegistry } from '../lifecycle/deferred-kill';

/**
 * Error-tolerant write of an agent exit sequence to a PTY, pauses included
 * (`exit-sequence.ts`).
 *
 * PTYs may die between `.write()` calls (agent processed `/exit` and
 * the underlying shell exited), in which case node-pty throws. Each
 * command is attempted independently and errors are swallowed - the
 * caller's next step is to force-kill anyway. Keys after a pause land on a
 * timer; once the PTY is killed they reach nothing, which is harmless.
 */
export function writeExitSequence(ptyRef: PtyHandle, exitSequence: readonly ExitSequenceStep[]): void {
  writeExitSteps((data) => ptyRef.write(data), exitSequence);
}

/** Minimum shape of a managed session that shutdown operations touch. */
export interface ShutdownSession {
  id: string;
  taskId: string;
  pty: PtyHandle | null;
  status: SessionStatus;
  startedAt: string;
  exitSequence: ExitSequenceStep[];
  /** Closing the console is the agent's graceful exit; see ManagedSession.consoleCloseIsGraceful. */
  consoleCloseIsGraceful?: boolean;
  /** Closing the console leaves the running turn going on; see ManagedSession.closeLeavesTurnRunning. */
  closeLeavesTurnRunning?: boolean;
  /** First alt-screen entry, epoch ms; see ManagedSession.altScreenEnteredAt. */
  altScreenEnteredAt?: number;
  /** onData / onExit listener disposables, detached at kill so node-pty
   *  stops invoking our callbacks after the session dir is deleted. See
   *  ManagedSession.ptyDisposables for the full contract: only set on the
   *  normal-spawn path, left undefined for placeholder/queued sessions. */
  ptyDisposables?: PtyDisposable[];
}

export interface ShutdownContext<S extends ShutdownSession = ShutdownSession> {
  sessions: Map<string, S>;
  sessionQueue: SessionQueue;
  sessionFiles: SessionFileManager;
  firstOutputTracker: FirstOutputTracker;
  killPty: (ptyRef: PtyHandle) => boolean;
}

/**
 * What the synchronous cleanup killed, handed to the before-quit exit-callback
 * drain (exit-callback-drain.ts).
 *
 * A count as well as a pid list because the two can disagree. A PTY whose child
 * pid is unreadable is still a kill whose exit callback can land after
 * `node::Stop()`; it just cannot be probed, so the drain waits it out on a fixed
 * budget instead. Reporting only the pids let such a kill skip the drain for the
 * whole shutdown.
 *
 * Only a backstop produces that disagreement. node-pty 1.2 sets a ConPTY's pid
 * only after `spawn()` returns, but the pty host answers a spawn only once the
 * pid is set (`host/root-pid-gate.ts`), so a `RemotePty` main holds carries a
 * real pid, including one killed before its first data event. A process that
 * never started is answered as a failed spawn, which leaves a `pty: null`
 * placeholder the loop below skips outright. The exception is the gate's 10 s
 * backstop, which answers with pid 0, and logs, when node-pty reported neither
 * a pid nor an exit; node-pty's own 5 s connect timeout should end such a PTY
 * first. So `killedCount` is a DEFENSIVE guard: it keeps the drain armed for a
 * PTY it cannot name, a case no measured spawn has reached.
 */
export interface PtyKillReport {
  /** Child pids of the killed PTYs; each is probed until it is gone. */
  pids: number[];
  /** Total PTYs killed, including any whose child pid was unreadable.
   *  Always >= pids.length. */
  killedCount: number;
  /**
   * How many of `killedCount` are DEFERRED: their exit sequence is written and
   * their force-kill fires on a timer (`KILL_GRACE_MS`) that the drain must
   * outlast. Counted in `killedCount` and `pids` like any other kill, so the
   * drain arms and probes them; this number only tells it to extend its
   * deadline by the grace. Zero on every route where no drain follows.
   */
  deferredCount: number;
}

export interface KillAllSessionsOptions {
  /**
   * Let a young session's force-kill wait out the exit-sequence grace on the
   * deferred registry's timer instead of landing now. Only for a route where
   * the before-quit drain WILL run (it is what keeps the loop alive for the
   * timer and holds the quit until the kill has landed). Defaults to false:
   * the instant kill, with every previously deferred PTY flushed as well.
   */
  allowGrace?: boolean;
  /** The manager's deferred-kill registry. Without it nothing can be deferred. */
  deferredKills?: DeferredKillRegistry;
}

/**
 * Synchronously kill every PTY and delete all session files.
 *
 * CRITICAL: must remain synchronous. This runs from Electron's
 * `before-quit` handler, which cannot await. If it ever does, the
 * main process stays alive while Chromium child processes (GPU,
 * utility, crashpad) survive as zombies - on Windows installed
 * builds this also causes the app to auto-reopen. See
 * .claude/rules/synchronous-shutdown.md.
 *
 * Best-effort graceful exit: each PTY gets the exit sequence written
 * to it before kill() lands. For a MATURE session the write buffer may or
 * may not flush in time (we do NOT wait). For a YOUNG session (inside Claude
 * Code's fullscreen boot-canary window, see lifecycle/deferred-kill.ts) and
 * only when `allowGrace` is set, the kill is instead parked on the deferred
 * registry's 1500 ms timer, which fires inside the before-quit drain: the
 * loop stays alive for it, the exit sequence lands, and the drain (whose
 * deadline extends by the grace when `deferredCount` is set) still holds the
 * quit until the child is gone. Every parked PTY's listeners are detached
 * here either way, exactly as for the rows below.
 *
 * Returns a PtyKillReport. The before-quit handler feeds it to the
 * exit-callback drain (exit-callback-drain.ts), which holds the quit until
 * those children are gone and node-pty's exit callbacks have been dispatched
 * while JS is still callable. A pid is reported even when killPty says the
 * child was already dead: it polls dead on the first tick, and the drain's
 * settle ticks still cover an exit callback that is queued but not yet
 * dispatched. `killedCount` counts every kill, including one whose child pid
 * was unreadable and so contributes no pid to probe; see PtyKillReport for why
 * that is a guard rather than a live path.
 */
export function killAllSessions<S extends ShutdownSession>(
  context: ShutdownContext<S>,
  options: KillAllSessionsOptions = {},
): PtyKillReport {
  const pids: number[] = [];
  let killedCount = 0;
  let deferredCount = 0;
  const deferredKills = options.deferredKills;
  const deferYoung = options.allowGrace === true && deferredKills !== undefined;
  // What an earlier kill() parked, read BEFORE the loop parks anything of its
  // own, so a row deferred below is counted once, not again as "pending".
  const previouslyParkedPids = deferredKills?.pendingPids() ?? [];
  const previouslyParkedCount = deferredKills?.size ?? 0;
  for (const session of context.sessions.values()) {
    // A session on a remote host (#913) is left as it is: the quit ends nothing there. The agent keeps
    // running on the host and the next launch takes it back (`rejoin-sessions.ts`). So the PTY is not
    // sealed (a seal is kept by the host and would stop a rejoined agent taking keystrokes), nothing is
    // signalled, typed or waited for, and the session's folder here stays: its status, events and hook
    // files are what the rejoin reads on.
    const ptyRef = session.pty;
    // Read before nulling: the drain needs the child pid, not the wrapper. Null for a PTY on a remote host.
    const childPid = ptyRef ? ptyRef.pid : null;
    const onRemoteHost = ptyRef !== null && childPid === null;
    if (ptyRef && childPid !== null) {
      // An agent whose console close is its graceful exit gets the close alone,
      // at any age (see SessionManager.kill).
      const closeIsGraceful = session.consoleCloseIsGraceful === true;
      // Sealed first, as in kill(): a renderer's keystrokes stop reaching it
      // before the exit sequence, which the seal lets through, is written.
      ptyRef.sealUserInput();
      session.pty = null; // prevent double-kill (conpty heap corruption on Windows)
      if (!closeIsGraceful) writeExitSequence(ptyRef, session.exitSequence);
      if (deferYoung && !closeIsGraceful && (session.closeLeavesTurnRunning === true || isYoungSession(session))) {
        // The registry's timer does the kill; the listeners are detached just
        // below like every other row's, so the entry carries none.
        deferredKills.schedule({ sessionId: session.id, ptyRef, pid: childPid });
        deferredCount += 1;
      } else {
        context.killPty(ptyRef);
      }
      // Count the kill first, unconditionally. An unreadable pid means the drain
      // has nothing to probe for this child, NOT that nothing was killed.
      killedCount += 1;
      if (Number.isInteger(childPid) && childPid > 0) pids.push(childPid);
    }
    // Detach our onData / onExit listeners so node-pty stops invoking the
    // callbacks on a later tick. Without this a final ConPTY chunk fires
    // onData into the session dir detachAndDelete is about to remove (the
    // dev-only trace-recorder ENOENT), and every late callback keeps the
    // libuv loop referenced past a clean quit. Shutdown-only: the graceful
    // per-session paths (suspend, remove) must keep onExit live.
    if (session.ptyDisposables) {
      for (const disposable of session.ptyDisposables) {
        try {
          disposable.dispose();
        } catch {
          // report-ok: detaching a listener at quit from a PTY that was just killed. An
          // emitter already torn down has nothing left to deliver.
        }
      }
      session.ptyDisposables = undefined;
    }
    if (onRemoteHost) context.sessionFiles.detachPreservingFiles(session.id);
    else context.sessionFiles.detachAndDelete(session.id);
  }
  // PTYs an earlier kill() parked, whose rows may already be gone. Their
  // listeners come off now for the same reason as the rows' above; the kill
  // itself either rides the timer (a drain follows) or lands here (none does).
  if (deferredKills) {
    deferredKills.detachAllListeners();
    if (deferYoung) {
      pids.push(...previouslyParkedPids);
      killedCount += previouslyParkedCount;
      deferredCount += previouslyParkedCount;
    } else {
      // Nothing was parked by the loop above on this branch, so the flush
      // covers exactly the previously parked PTYs.
      const flushed = deferredKills.flushAll();
      pids.push(...flushed.pids);
      killedCount += flushed.count;
    }
  }
  context.sessions.clear();
  context.sessionQueue.clear();
  context.firstOutputTracker.clear();
  return { pids, killedCount, deferredCount };
}
