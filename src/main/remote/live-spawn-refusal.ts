/**
 * A start on an SSH host that the host refused because the task's earlier PTY is still alive there
 * (`SPAWN_REFUSED_LIVE`, Sentry DESKTOP-6M). The helper allows one live PTY per task, and two things leave
 * one behind when a new start arrives:
 *
 * - The earlier PTY is still exiting. A suspend gives an agent that is typed into its keys, a kill and a
 *   bounded wait, then returns whether or not the exit arrived, and the helper counts the PTY live until
 *   its exit lands. This app still holds that PTY, so the answer is to wait for it, bounded.
 * - The earlier PTY outlived its owner: a take whose registration failed after a new boot, whose old wire
 *   id no kill can reach any more. Nothing here holds it, so it is hung up by pid, but only under the
 *   rule `endUnownedHostSessions` already keeps: never one this app holds, and never one a `running`
 *   record names, since that agent is waiting to be taken back. Could not ask is never gone.
 *
 * It asks only `snapshot` and `runCommand`, which every host program has, so it works on a program older
 * than the app as well as on one that has the helper's own fix.
 *
 * Imports nothing of electron.
 */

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
 * - `pending_take_back`: a `running` record names it, so it is an agent waiting to be taken back. Nothing is ended.
 * - `still_live`: a PTY this app holds was still alive at the end of the wait.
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
  | 'pending_take_back'
  | 'still_live'
  | 'hangup_failed'
  | 'could_not_ask'
  | 'retry_refused'
  | 'retry_skipped'
  | 'not_settled';

export interface LiveRefusalSettlement {
  outcome: LiveRefusalOutcome;
  /** How long the settle took, for a `ran_for` bucket. */
  ranForMs: number;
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
  return outcome === 'cleared' || outcome === 'cleared_by_wait' || outcome === 'ended_unowned';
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
  /** The sessions the project's records still name as running on a host. Throws when the records cannot be read. */
  runningRecordIds(projectId: string): ReadonlySet<string>;
  /**
   * Hang up exactly these sessions' PTYs and wait up to `waitMs` for them to exit
   * (`RemoteHostService.endSessionsLeftRunning` narrowed to them). Resolves only once they are gone. Rejects when the
   * host cannot be asked or one outlives the wait.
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
      const settlementOf = (outcome: LiveRefusalOutcome): LiveRefusalSettlement => ({
        outcome,
        ranForMs: now() - startedAt,
        ...(lastSeen === undefined ? {} : { liveSessionIds: lastSeen }),
      });
      const liveBeside = async (): Promise<HelperSessionRecord[]> => {
        const records = (await deps.snapshot(input.hostId)).sessions
          .filter((record) => record.alive && record.taskId === input.taskId && record.sessionId !== input.sessionId);
        lastSeen = records.map((record) => record.sessionId);
        return records;
      };
      let live: HelperSessionRecord[];
      try {
        live = await liveBeside();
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
      // What is left is this app's own PTY, still exiting after its kill: wait for its exit, within the one budget.
      for (;;) {
        try {
          live = await liveBeside();
        } catch {
          // report-ok: could not ask is never gone, and the refused start reports this outcome.
          return settlementOf('could_not_ask');
        }
        if (live.length === 0) return settlementOf(unowned.size > 0 ? 'ended_unowned' : 'cleared_by_wait');
        if (now() >= deadline) return settlementOf('still_live');
        await sleep(pollMs);
      }
    },
  };
}
