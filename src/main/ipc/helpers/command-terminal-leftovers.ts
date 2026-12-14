/**
 * Reaps what a Command Terminal's agent left running, once the terminal ends.
 *
 * A terminal's PTY carries its own made-up task id as `KANGENTIC_TASK_ID`
 * (performSpawn), so the task reap (`reapTaskLeftovers`) finds what its agent
 * detached: a server it started with `Start-Process` or `nohup`, which nothing
 * else stops or reports. Measured in a preview: a detached `ping` a terminal's
 * agent started kept running after the terminal ended, with no report. The reap
 * honors "Stop leftover processes" and reports under the terminal's name, as a
 * task's does, and kills only what carries THIS terminal's tag and works inside
 * its folder (`process-tag/reap-plan.ts`).
 *
 * A reap must never force-kill an agent mid-exit. A Stop closes the console,
 * and Claude spends 0.4 to 4 s on its own clean exit (SessionEnd hook,
 * transcript records); a shell that died leaves its agent to the pty host's
 * ask-then-terminate cleanup, which can take its whole grace. The reap itself
 * waits out both before it scans: the host records a terminal's root the moment
 * its kill arrives, or when its shell exits on its own, and `awaitAgentExit`
 * (`pty/host/exited-root-wait.ts`) answers once what the shell left running is
 * gone, the orphan cleanup's grace included. So the reap runs
 * `COMMAND_TERMINAL_REAP_DELAY_MS` after the row's removal only as a backstop
 * for a root that wait cannot hold: a WSL shell, whose agent runs inside the
 * distro, and the in-process core that takes over after repeated host crashes.
 * It covers Claude's longest measured exit after a close. Before the wait it was
 * 12 s, past the orphan grace. Nothing is reaped once the app is quitting: a
 * quit never reaps, as for tasks.
 *
 * A conversation `/bg` moved into the agent CLI's own background session is
 * still the terminal's agent, and it runs outside the PTY, tagged and in the
 * terminal's folder, so the reap would kill it with no exit of its own. The
 * stop (`stopEndedCommandTerminalBackgroundSession`) starts at the removal,
 * while the registry row still names the terminal's agent and place, and the
 * reap waits for it. A quit stops nothing here either; an Earlier resume of the
 * conversation stops its background session first.
 *
 * A reap that did not finish runs once more `COMMAND_TERMINAL_REAP_RETRY_DELAY_MS`
 * later. Nothing else ever reaps a Command Terminal's tag: no task row holds it,
 * so the startup sweep never sees it. On a Mac `lsappinfo` ran out of time twice
 * with the app in front, and the dev server the terminal's agent left kept
 * running (Sentry DESKTOP-71). The later reap is the same reap, so "Stop
 * leftover processes" still gates every kill, and it is skipped during a quit
 * and when a terminal runs under the tag again, since a restored or re-homed
 * terminal keeps its id (task #1200). A later reap that fails too runs no third.
 * The two reaps share one report hold (`TaskReapReportHold`): the first reap's
 * failure is reported, with `later_reap: failed`, only when the later reap
 * fails too, and counted when it finishes or is skipped.
 */
import type { Session, StoredCliTarget } from '../../../shared/types';
import { translateText } from '../../i18n/main-i18n';
import { commandTerminalDisplayName } from '../../../shared/command-terminal/command-terminal-name';
import { isCommandTerminalSession } from '../../../shared/sessions/session-owner';
import { parseWslShellSpec } from '../../pty/process-tag/task-process-tag';
import type { EndedCommandTerminal } from './command-terminal-background-session';
import { TaskReapReportHold, holdOutcomeAfterReap, type LaterReapOutcome } from '../../pty/task-reap-failure-report';

export const COMMAND_TERMINAL_REAP_DELAY_MS = 5_000;

/** How long after a reap that did not finish the terminal is reaped once more. */
export const COMMAND_TERMINAL_REAP_RETRY_DELAY_MS = 60_000;

/** `failed`: the reap did not finish (`reapTaskLeftovers`' `onIncomplete`), or it threw. */
export type CommandTerminalReapOutcome = 'done' | 'failed';

export interface CommandTerminalLeftoverTask {
  id: string;
  worktree_path: string | null;
  title: string;
}

type RemovedListener = (sessionId: string, session?: Session) => void;

export interface CommandTerminalLeftoverDeps {
  sessionManager: {
    on(event: 'session-removed', listener: RemovedListener): unknown;
    off(event: 'session-removed', listener: RemovedListener): unknown;
    /** Read during the removal, while the registry row is still there. */
    getSessionAgentName?(sessionId: string): string | undefined;
    getSessionCliTarget?(sessionId: string): StoredCliTarget | null;
    /** The account whose home the session ran in, which a `/login` there never changes. */
    getSessionHomeAccountId?(sessionId: string): string | null;
  };
  /**
   * `reapTaskLeftovers` for one terminal: its folder, its tag, its name for the
   * report, and the distro its shell ran in when that is WSL (a CLI path into a
   * distro gives the terminal a WSL shell whatever shell is configured).
   * Resolves `failed` when the reap did not finish. `reportHold` is shared by
   * the terminal's first and later reap, and the reaper settles it.
   */
  reap(projectPath: string, task: CommandTerminalLeftoverTask, wslDistros: string[], reportHold: TaskReapReportHold): Promise<CommandTerminalReapOutcome>;
  /**
   * A session runs or is starting under the ended terminal's tag again. Asked
   * when a later reap is due: what runs under the tag is then that terminal's.
   */
  tagIsLive(session: Session): boolean;
  /**
   * Stop the agent CLI's own background session still holding the terminal's
   * conversation (`stopEndedCommandTerminalBackgroundSession`). Started at the
   * removal; the reap waits for it.
   */
  stopBackgroundSession?(ended: EndedCommandTerminal): Promise<void>;
  /**
   * The terminal comes back (`isRestorableAfterHostLoss`), so it did not end:
   * what its agent left running stays for the conversation that returns to it.
   */
  willRestore?(session: Session): boolean;
  /**
   * For a terminal a move to another account ended (`commandTerminalRespawn`):
   * `starting` while its slot's next start is still in flight, `back` once a
   * live terminal runs under its tag again, `gone` when the move gave up. Left
   * out, a respawn reaps nothing.
   */
  respawnOutcome?(session: Session): 'starting' | 'back' | 'gone';
  isShuttingDown(): boolean;
  /** Injectable for tests. */
  delayMs?: number;
}

export class CommandTerminalLeftoverReaper {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Holds whose later reap has not settled them yet, which `dispose` settles as skipped. */
  private readonly openHolds = new Set<TaskReapReportHold>();
  private started = false;
  private disposed = false;

  constructor(private readonly deps: CommandTerminalLeftoverDeps) {}

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.deps.sessionManager.on('session-removed', this.onRemoved);
  }

  /**
   * Synchronous: detaches the listener and drops every scheduled reap. A later reap that
   * will now never run settles its hold as skipped, so a first reap's held failure is
   * counted, not lost.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.started) this.deps.sessionManager.off('session-removed', this.onRemoved);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const hold of this.openHolds) hold.settle('skipped');
    this.openHolds.clear();
  }

  private readonly onRemoved: RemovedListener = (sessionId, session) => {
    // A workflow's own agent is transient too, but runs no shell tool, and its
    // end already waits for its process to exit (`endWorkflowAgent`).
    if (!session || !isCommandTerminalSession(session) || !session.cwd || this.disposed) return;
    // Read now, while the registry row that names its agent and place is still
    // there: it is deleted once the removal's listeners return.
    const ended = this.endedTerminal(sessionId, session);
    if (session.commandTerminalRespawn) {
      // Ended to start again in its slot (a move to another account), under the
      // same tag: what its agent left running is the next terminal's, unless the
      // move gives up, which makes this an end like any other.
      this.awaitRespawn(session, ended);
      return;
    }
    if (this.deps.willRestore?.(session)) return;
    this.scheduleReap(session, this.startBackgroundStop(ended));
  };

  /**
   * Waits for a moved terminal's next start to settle, then reaps only when no
   * terminal came back under its tag.
   */
  private awaitRespawn(session: Session, ended: EndedCommandTerminal | null): void {
    const { respawnOutcome } = this.deps;
    if (!respawnOutcome) return;
    const check = (): void => {
      if (this.disposed || this.deps.isShuttingDown()) return;
      const outcome = respawnOutcome(session);
      if (outcome === 'starting') this.later(check);
      else if (outcome === 'gone') this.scheduleReap(session, this.startBackgroundStop(ended));
    };
    this.later(check);
  }

  /** The reap for an ended terminal, after the delay and any background-session stop. */
  private scheduleReap(session: Session, backgroundStop: Promise<void> | null): void {
    // The terminal's own folder is the reap's directory. It is never passed as
    // a worktree: the macOS orphan rule treats a worktree as wholly the task's,
    // and a project root is shared with every task that has no worktree.
    const projectPath = session.cwd;
    const task: CommandTerminalLeftoverTask = {
      id: session.taskId,
      worktree_path: null,
      title: commandTerminalDisplayName(session.commandTerminalLabel, session.commandTerminalSlot, translateText),
    };
    const wslDistro = parseWslShellSpec(session.shell)?.distro;
    const wslDistros = wslDistro ? [wslDistro] : [];
    // Both reaps share one hold, so a first reap's failure is reported only if the later one
    // fails too (Sentry DESKTOP-71). A quit drops what it holds; a dispose counts it as skipped.
    const reportHold = new TaskReapReportHold();
    this.openHolds.add(reportHold);
    const settleHold = (outcome: LaterReapOutcome): void => {
      this.openHolds.delete(reportHold);
      reportHold.settle(outcome);
    };
    const runReap = (attempt: 'first' | 'later'): void => {
      if (this.disposed || this.deps.isShuttingDown()) return;
      // The terminal's slot may run again under the same tag by now; the first reap needs no
      // check, since the removal that scheduled it is that tag's end.
      if (attempt === 'later' && this.deps.tagIsLive(session)) {
        settleHold('skipped');
        return;
      }
      void this.deps.reap(projectPath, task, wslDistros, reportHold).catch((error: unknown): CommandTerminalReapOutcome => {
        // report-ok: the reap is reapTaskLeftovers, which catches its own failures, and a
        // failed host reap is reported or held by reapTaskProcesses (reportOrHoldTaskReapFailure),
        // then sent or counted when this reaper settles the hold.
        console.warn('[COMMAND_TERMINAL] leftover reap failed (non-fatal):', error instanceof Error ? error.message : String(error));
        return 'failed';
      }).then((outcome) => {
        const settlement = holdOutcomeAfterReap(attempt, outcome !== 'failed');
        if (settlement !== 'reap_later') {
          settleHold(settlement);
          return;
        }
        console.log(`[COMMAND_TERMINAL] leftover reap did not finish: reaping once more in ${COMMAND_TERMINAL_REAP_RETRY_DELAY_MS / 1000} s`);
        this.later(() => runReap('later'), COMMAND_TERMINAL_REAP_RETRY_DELAY_MS);
      });
    };
    this.later(() => {
      if (backgroundStop) void backgroundStop.then(() => runReap('first'));
      else runReap('first');
    });
  }

  /** Runs `work` after `delayMs` (the reap delay by default), on a timer `dispose` clears. */
  private later(work: () => void, delayMs: number = this.deps.delayMs ?? COMMAND_TERMINAL_REAP_DELAY_MS): void {
    if (this.disposed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      work();
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  /** What the background-session stop needs about an ended terminal. Null when there is nothing to ask about. */
  private endedTerminal(sessionId: string, session: Session): EndedCommandTerminal | null {
    if (!this.deps.stopBackgroundSession || !session.agentSessionId) return null;
    return {
      agentName: this.deps.sessionManager.getSessionAgentName?.(sessionId),
      agentSessionId: session.agentSessionId,
      cwd: session.cwd,
      cliTarget: this.deps.sessionManager.getSessionCliTarget?.(sessionId) ?? null,
      // Its background sessions are listed only under the home it ran in, which a `/login` there
      // does not move, though the account it runs as may follow the new login.
      accountId: this.deps.sessionManager.getSessionHomeAccountId?.(sessionId) ?? session.accountId,
    };
  }

  /**
   * The background-session stop for an ended terminal, started now. Null when
   * there is nothing to ask about. Never rejects.
   */
  private startBackgroundStop(ended: EndedCommandTerminal | null): Promise<void> | null {
    const { stopBackgroundSession } = this.deps;
    if (!stopBackgroundSession || !ended || this.deps.isShuttingDown()) return null;
    // Called on a later tick, so a dep that throws never throws into the emit.
    return Promise.resolve().then(() => stopBackgroundSession(ended)).catch((error: unknown) => {
      // report-ok: the stop is stopEndedCommandTerminalBackgroundSession, which catches its
      // own failures, and the reap that follows ends whatever a failed stop left running.
      console.warn('[COMMAND_TERMINAL] background session stop failed (non-fatal):', error instanceof Error ? error.message : String(error));
    });
  }
}
