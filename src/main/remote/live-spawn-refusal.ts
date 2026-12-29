/**
 * A start on an SSH host that the host refused because the task's earlier PTY is still alive there
 * (`SPAWN_REFUSED_LIVE`, Sentry DESKTOP-6M). The helper allows one live PTY per task, and three things leave
 * one behind when a new start arrives:
 *
 * - The earlier PTY is still exiting. A suspend gives an agent that is typed into its keys, a kill and a
 *   bounded wait, then returns whether or not the exit arrived, and the helper counts the PTY live until
 *   its exit lands. This app still holds that PTY, so the answer is to wait for it, bounded.
 * - The app let go of the earlier PTY and it never exited (Sentry DESKTOP-6S). No session uses it, but its handle
 *   waits for an exit that does not come: the kill reached the host under a PTY id the host no longer knew (an app
 *   or pty host restart before the rebind), or it arrived and the shell stayed up, and the host sends only one. Once
 *   it has had its grace it is hung up by pid, which needs no PTY id. One a session uses is never ended.
 * - The earlier PTY outlived its owner: a take whose registration failed after a new boot, whose old wire
 *   id no kill can reach any more. Nothing here holds it, so it is hung up by pid, but only under the
 *   rule `endUnownedHostSessions` already keeps: never one this app holds, and never one a `running`
 *   record names, since that agent is waiting to be taken back. Could not ask is never gone.
 *
 * It asks only `snapshot` and `runCommand` and sends only the ordinary kill, which every host program has, so it
 * works on a program older than the app as well as on one that has the helper's own fix.
 *
 * Imports nothing of electron.
 */

import { KILL_GRACE_MS } from '../pty/lifecycle/deferred-kill';
import { SPAWN_REFUSED_LIVE_CODE, type HelperSessionRecord } from './protocol/messages';

/**
 * How long a settle waits, all told, for the PTYs beside the start to exit: a hung-up one's exit and this app's own
 * exiting one share it. Past a suspend's two 1.5 s waits. The task lock is held for this, plus each ask of the host
 * (bounded by the link's own request timeout) and the hangup script's own bound.
 */
export const LIVE_REFUSAL_WAIT_MS = 5_000;
const LIVE_REFUSAL_POLL_MS = 250;

/**
 * What became of the PTY the host refused the start beside. A fixed word: it is a report tag.
 *
 * - `cleared`: gone by the time the host was asked. A start still in flight beside it shows in no snapshot, so it
 *   reads `cleared` too, and its one retry is then likely refused (`retry_refused`).
 * - `cleared_by_wait`: a PTY this app holds finished exiting within the wait.
 * - `ended_unowned`: a PTY nothing here holds was hung up, and exited.
 * - `ended_let_go`: a PTY this app had let go of outlived its grace, was hung up by pid, and exited.
 * - `let_go_outlived`: the same, and the hangup failed with the host saying a PTY is still alive.
 * - `pending_take_back`: a `running` record names it, so it is an agent waiting to be taken back. Nothing is ended.
 * - `still_live`: a PTY this app holds was still alive at the end of the wait: a session uses it, a `running` record
 *   names it, or the wait ended inside its grace.
 * - `hangup_failed`: the hangup of a PTY nothing holds failed, or it outlived the wait.
 * - `could_not_ask`: the host or the project's records could not be read. Nothing is ended.
 * - `retry_refused`: it cleared, and the host refused the one retry anyway.
 * - `retry_skipped`: it cleared, but the start was ended or the app began to quit before the one retry.
 * - `not_settled`: nothing here could look (no host service wired).
 */
export type LiveRefusalOutcome =
  | 'cleared'
  | 'cleared_by_wait'
  | 'ended_unowned'
  | 'ended_let_go'
  | 'let_go_outlived'
  | 'pending_take_back'
  | 'still_live'
  | 'hangup_failed'
  | 'could_not_ask'
  | 'retry_refused'
  | 'retry_skipped'
  | 'not_settled';

/** What this app knows of a terminal on a host it has let go of and not heard the exit of. */
export interface LetGoTerminal {
  /** When its kill was first sent, or null when none was. */
  killSentAtMs: number | null;
  /** It was sent its exit keys, and its kill waits out the grace. */
  parked: boolean;
}

/**
 * What had been sent to a let-go terminal when a start was refused beside it, and how long before. A fixed word: it
 * is a report tag. It tells a terminal nothing ever ended (`none`) from one whose kill was lost or not enough.
 */
export type OldKill = 'none' | 'parked' | 'under_5s' | 'under_1m' | 'under_10m' | 'over_10m';

function oldKillOf(terminal: LetGoTerminal, nowMs: number): OldKill {
  if (terminal.parked) return 'parked';
  if (terminal.killSentAtMs === null) return 'none';
  const agoMs = nowMs - terminal.killSentAtMs;
  if (agoMs < 5_000) return 'under_5s';
  if (agoMs < 60_000) return 'under_1m';
  return agoMs < 10 * 60_000 ? 'under_10m' : 'over_10m';
}

export interface LiveRefusalSettlement {
  outcome: LiveRefusalOutcome;
  /** How long the settle took, for a `ran_for` bucket. */
  ranForMs: number;
  /** Set when a terminal this app had let go of was alive beside the start. */
  oldKill?: OldKill;
  /**
   * The sessions the host held alive for the task when it was last asked, or undefined when it could not say.
   * A refused start's sibling drain posts no `removeSession` for these: an older program deletes a live entry
   * on it, which lets the next start run a second agent beside the live one.
   */
  liveSessionIds?: readonly string[];
}

/** A refusal nothing here could look at: no settler is wired. */
export function unsettledRefusal(): LiveRefusalSettlement {
  return { outcome: 'not_settled', ranForMs: 0 };
}

/** The outcomes after which the start is tried once more. */
export function isClearedRefusal(outcome: LiveRefusalOutcome): boolean {
  return outcome === 'cleared' || outcome === 'cleared_by_wait' || outcome === 'ended_unowned' || outcome === 'ended_let_go';
}

/** What a refused start's sibling drain does with one sibling's session on the host. */
export type SiblingHostRemoval = 'now' | 'at_exit' | 'keep';

/**
 * How the drain of a refused start treats a sibling's session on the host (Sentry DESKTOP-6M). An older host program
 * deletes even a live entry on `removeSession`, which disarms its one-PTY-per-task guard, so a live sibling's entry
 * is never removed while its PTY runs. One whose PTY this app still holds is removed when that PTY's exit lands, so
 * neither the host's ledger entry nor its ring outlives it. One the host may hold alive that nothing here can hear
 * the exit of is kept. Every other sibling is gone there and is removed now.
 *
 * `liveSessionIds` undefined means the host could not say which are alive, so every sibling nothing here holds is kept.
 */
export function siblingHostRemoval(
  siblingId: string,
  heldHere: ReadonlySet<string>,
  liveSessionIds: readonly string[] | undefined,
): SiblingHostRemoval {
  if (heldHere.has(siblingId)) return 'at_exit';
  if (liveSessionIds === undefined || liveSessionIds.includes(siblingId)) return 'keep';
  return 'now';
}

/** A spawn the host refused because the task's earlier PTY is alive, or starting, there. */
export function isLiveSpawnRefusal(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === SPAWN_REFUSED_LIVE_CODE;
}

const settlementsByError = new WeakMap<Error, LiveRefusalSettlement>();

/** Keep what became of a refusal on the error that carries it, for the report the failed spawn files. */
export function noteLiveRefusal(error: Error, settlement: LiveRefusalSettlement): void {
  settlementsByError.set(error, settlement);
}

/** What became of the refusal this error carries, or null for an error that is no settled refusal. */
export function liveRefusalOf(error: unknown): LiveRefusalSettlement | null {
  return error instanceof Error ? settlementsByError.get(error) ?? null : null;
}

export interface LiveRefusalInput {
  hostId: string;
  taskId: string;
  projectId: string;
  /** The session the refused start is for, which is never the PTY it was refused beside. */
  sessionId: string;
}

export interface LiveSpawnRefusalSettler {
  settle(input: LiveRefusalInput): Promise<LiveRefusalSettlement>;
}

export interface LiveSpawnRefusalDeps {
  /** The host's own ledger. A failed ask rejects. */
  snapshot(hostId: string): Promise<{ sessions: HelperSessionRecord[] }>;
  /** The sessions on this host this app holds a live PTY for. */
  heldHere(hostId: string): ReadonlySet<string>;
  /** Of those, the ones this app has let go of: no session uses the terminal any more. */
  letGo(hostId: string): ReadonlyMap<string, LetGoTerminal>;
  /** Send the ordinary kill to a let-go terminal that was never sent one. */
  kill(hostId: string, sessionId: string): void;
  /**
   * The host says a let-go terminal is gone, with its exit code when it has one. Its exit may still be on its way,
   * since the host sends the session's last hook records first, so that is given time to arrive.
   */
  settleGone(hostId: string, sessionId: string, exitCode: number | null): void;
  /** The sessions the project's records still name as running on a host. Throws when the records cannot be read. */
  runningRecordIds(projectId: string): ReadonlySet<string>;
  /**
   * Hang up exactly these sessions' PTYs and wait up to `waitMs` for them to exit
   * (`RemoteHostService.endSessionsLeftRunning` narrowed to them). Resolves only once they are gone. Rejects when the
   * host cannot be asked or one outlives the wait. Resolves with how many it hung up, which is none for one this app
   * holds unless it is still let go of when the host has answered.
   */
  hangUp(hostId: string, projectId: string, sessionIds: ReadonlySet<string>, keepSessionIds: ReadonlySet<string>, waitMs: number): Promise<number>;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
}

export function createLiveSpawnRefusalSettler(deps: LiveSpawnRefusalDeps): LiveSpawnRefusalSettler {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); }));
  const waitMs = deps.waitMs ?? LIVE_REFUSAL_WAIT_MS;
  const pollMs = deps.pollMs ?? LIVE_REFUSAL_POLL_MS;

  return {
    async settle(input) {
      const startedAt = now();
      // One budget for every wait below, so a hangup and the poll after it never add up to two.
      const deadline = startedAt + waitMs;
      let lastSeen: readonly string[] | undefined;
      let oldKill: OldKill | undefined;
      /** The let-go terminals seen alive, each with when this settle first saw it. */
      const letGoSeenAt = new Map<string, number>();
      /** The let-go terminals the host said are gone, which are settled once. */
      const saidGone = new Set<string>();
      /** The let-go terminals already hung up, which are not hung up again. */
      const hungUp = new Set<string>();
      const settlementOf = (outcome: LiveRefusalOutcome): LiveRefusalSettlement => ({
        outcome,
        ranForMs: now() - startedAt,
        ...(oldKill === undefined ? {} : { oldKill }),
        ...(lastSeen === undefined ? {} : { liveSessionIds: lastSeen }),
      });
      const noteLetGoAlive = (sessionIds: readonly string[]): void => {
        const letGo = deps.letGo(input.hostId);
        for (const sessionId of sessionIds) {
          const terminal = letGo.get(sessionId);
          if (!terminal || letGoSeenAt.has(sessionId)) continue;
          letGoSeenAt.set(sessionId, now());
          oldKill ??= oldKillOf(terminal, now());
        }
      };
      /**
       * Settle this task's let-go terminals the host says are gone. One with no record at all is gone only when this
       * settle saw it alive: an older program forgets a live terminal's entry on `removeSession`.
       */
      const settleLetGoGone = (letGoIds: Iterable<string>, sessions: readonly HelperSessionRecord[]): void => {
        for (const sessionId of letGoIds) {
          if (saidGone.has(sessionId)) continue;
          const record = sessions.find((candidate) => candidate.sessionId === sessionId);
          const gone = record ? !record.alive && record.taskId === input.taskId : letGoSeenAt.has(sessionId);
          if (!gone) continue;
          saidGone.add(sessionId);
          deps.settleGone(input.hostId, sessionId, record?.exitCode ?? null);
        }
      };
      /** Ask the host which of the task's other terminals are alive, and take in what it says of the let-go ones. */
      const askLiveBeside = async (): Promise<HelperSessionRecord[]> => {
        // Read before the ask, so a terminal let go of while the host answered is not judged by an older answer.
        const letGoBeforeAsk = [...deps.letGo(input.hostId).keys()];
        const { sessions } = await deps.snapshot(input.hostId);
        const records = sessions.filter((record) => record.alive && record.taskId === input.taskId && record.sessionId !== input.sessionId);
        lastSeen = records.map((record) => record.sessionId);
        noteLetGoAlive(lastSeen);
        settleLetGoGone(letGoBeforeAsk, sessions);
        return records;
      };
      /** The let-go terminals among these whose grace has passed, counted from their kill, or from first sight without one. */
      const letGoPastGrace = (records: readonly HelperSessionRecord[]): Array<{ sessionId: string; killSent: boolean }> => {
        const letGo = deps.letGo(input.hostId);
        return records.flatMap(({ sessionId }) => {
          const terminal = letGo.get(sessionId);
          if (!terminal || terminal.parked) return [];
          const graceFromMs = terminal.killSentAtMs ?? letGoSeenAt.get(sessionId) ?? now();
          return now() - graceFromMs < KILL_GRACE_MS ? [] : [{ sessionId, killSent: terminal.killSentAtMs !== null }];
        });
      };
      let live: HelperSessionRecord[];
      try {
        live = await askLiveBeside();
      } catch {
        // report-ok: could not ask is never gone. Nothing is ended, and the refused start reports this outcome.
        return settlementOf('could_not_ask');
      }
      if (live.length === 0) return settlementOf('cleared');

      const held = deps.heldHere(input.hostId);
      const notHeld = live.filter((record) => !held.has(record.sessionId));
      const unowned = new Set<string>();
      if (notHeld.length > 0) {
        // The records are read only for a PTY nothing here holds: this app's own exiting PTY needs no ownership check.
        let running: ReadonlySet<string>;
        try {
          running = deps.runningRecordIds(input.projectId);
        } catch {
          // report-ok: records that cannot be read are never "none running". Nothing is ended, and this outcome is reported.
          return settlementOf('could_not_ask');
        }
        if (notHeld.some((record) => running.has(record.sessionId))) return settlementOf('pending_take_back');
        for (const record of notHeld) unowned.add(record.sessionId);
        try {
          await deps.hangUp(input.hostId, input.projectId, unowned, running, Math.max(0, deadline - now()));
        } catch {
          // report-ok: a hangup that failed or did not finish leaves the start refused, and that outcome is reported.
          return settlementOf('hangup_failed');
        }
        // The hangup resolves only once every PTY it hung up is gone, so with none of this app's own beside them
        // there is nothing left to wait for.
        if (notHeld.length === live.length) {
          lastSeen = [];
          return settlementOf('ended_unowned');
        }
      }
      // What is left is this app's own PTY. One still exiting after its kill is waited for, and one this app has let
      // go of is hung up by pid once its grace has passed, all within the one budget.
      let endedLetGo = false;
      for (;;) {
        try {
          live = await askLiveBeside();
        } catch {
          // report-ok: could not ask is never gone, and the refused start reports this outcome.
          return settlementOf('could_not_ask');
        }
        if (live.length === 0) return settlementOf(endedLetGo ? 'ended_let_go' : unowned.size > 0 ? 'ended_unowned' : 'cleared_by_wait');
        const pastGrace = letGoPastGrace(live).filter(({ sessionId }) => !hungUp.has(sessionId));
        if (pastGrace.length > 0) {
          let running: ReadonlySet<string>;
          try {
            running = deps.runningRecordIds(input.projectId);
          } catch {
            // report-ok: records that cannot be read are never "none running". Nothing is ended, and this outcome is reported.
            return settlementOf('could_not_ask');
          }
          const toHangUp = new Set<string>();
          for (const { sessionId, killSent } of pastGrace) {
            if (running.has(sessionId)) continue;
            if (killSent) toHangUp.add(sessionId);
            else deps.kill(input.hostId, sessionId);
          }
          if (toHangUp.size > 0) {
            let ended: number;
            try {
              ended = await deps.hangUp(input.hostId, input.projectId, toHangUp, running, Math.max(0, deadline - now()));
            } catch {
              // report-ok: the hangup rejects for a terminal that outlived it and for a host it could not ask, so the
              // host is asked once more, and a start that stays refused reports which it was.
              try {
                live = await askLiveBeside();
              } catch {
                // report-ok: could not ask is never gone, and never "it outlived the hangup" either.
                return settlementOf('could_not_ask');
              }
              return settlementOf(live.length === 0 ? 'ended_let_go' : 'let_go_outlived');
            }
            if (ended > 0) {
              endedLetGo = true;
              for (const sessionId of toHangUp) hungUp.add(sessionId);
              continue;
            }
          }
        }
        if (now() >= deadline) return settlementOf('still_live');
        await sleep(pollMs);
      }
    },
  };
}
