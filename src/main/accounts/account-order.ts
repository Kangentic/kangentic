import { accountFreesAt, isLiveRateLimitWindow, type AgentAccount } from '../../shared/agent/agent-accounts';
import type { RateLimitWindow } from '../../shared/types';
import { loginOf, oneRowPerLogin, sameLogin } from './account-identity';

/**
 * The agents with two or more accounts: the only ones whose usage is read on a schedule, and whose
 * homes are watched and compared with their rows.
 */
export function multiAccountAgents(accounts: readonly AgentAccount[]): Set<string> {
  const perAgent = new Map<string, number>();
  for (const account of accounts) perAgent.set(account.agent, (perAgent.get(account.agent) ?? 0) + 1);
  return new Set([...perAgent].filter(([, count]) => count >= 2).map(([agent]) => agent));
}

/**
 * Pure ordering rules for one agent's accounts (docs/integrations/accounts.md). No I/O, so they are unit-tested
 * against fixed clocks.
 */

/** See `isLiveRateLimitWindow`: shared, so the Accounts tab reads a window as main does. */
const isLive = isLiveRateLimitWindow;

function liveWindows(account: AgentAccount, nowSeconds: number): RateLimitWindow[] {
  return (account.lastUsage ?? []).filter((limitWindow) => isLive(limitWindow, nowSeconds));
}

/**
 * How far a report's reset may sit past a full window's and still be that window. Two sources of
 * one window can round its reset differently (Claude's cache keeps fractions of a second, its
 * status line whole seconds). A window's next reset is 5 hours or 7 days later.
 */
export const SAME_WINDOW_SLACK_SECONDS = 10 * 60;

/**
 * A live report never takes a full window down before its reset. Of `next`, a window that would
 * lower a stored window at 100 is replaced by the stored one, while that window's reset is still ahead and the
 * report's reset is not a later one (a new window). Claude's status line reads 99 for a weekly
 * window its own cache reads 100 and spent (measured on 2.1.330, task #1147): a live report on
 * another session of the account wrote the 99 over the 100 a continuation had just read, and the
 * next spawn took the spent account. A window with no reset time is never held, since it would
 * never expire.
 */
export function keepFullWindows(
  previous: readonly RateLimitWindow[],
  next: readonly RateLimitWindow[],
  nowSeconds: number,
): RateLimitWindow[] {
  const isHeld = (limitWindow: RateLimitWindow): boolean => limitWindow.usedPercentage >= 100 && limitWindow.resetsAt > nowSeconds;
  // Every live report passes through here, and almost none find a full window: copy and go.
  if (!previous.some(isHeld)) return [...next];
  const fullById = new Map(previous
    .filter(isHeld)
    .map((limitWindow): [string, RateLimitWindow] => [limitWindow.id, limitWindow]));
  return next.map((reported) => {
    const full = fullById.get(reported.id);
    if (!full || reported.usedPercentage >= 100) return reported;
    return reported.resetsAt <= full.resetsAt + SAME_WINDOW_SLACK_SECONDS ? full : reported;
  });
}

/**
 * A window at or above this may be spent. Claude's status line reads 99 for a weekly window Claude
 * has spent (task #1147). So an account this near full is read before a session is trusted to it,
 * an idle read this high never lowers a stored 100 (`keepFullWindowsOfIdleRead`), and a session
 * whose turn failed at a limit here is decided again at the next read. The percentage alone never
 * moves a session.
 */
export const NEAR_FULL_PERCENT = 95;

/**
 * `keepFullWindows` for an idle read (a CLI run of its own, never a session's live report), which
 * alone may lower a full window before its reset. The provider can reset an account early. Its
 * usage goes to 0% and its reset time stays as it was, so nothing in the reading but the percentage
 * says so. An account reset early kept its stored 100, and no session at a limit moved to it (task
 * #1541). Two conditions keep the hold where it is right:
 * - The reading is under `NEAR_FULL_PERCENT`. A 99 can be a spent window (task #1147).
 * - It was fetched after the stored reading was written. Claude's cache can be minutes old, and an
 *   80 from before the account filled is not a reset. A read that cannot say when it was fetched
 *   is held as a live report is.
 * A live report never lowers one: it is the CLI's last known value, not a fresh answer.
 */
export function keepFullWindowsOfIdleRead(
  previous: readonly RateLimitWindow[],
  next: readonly RateLimitWindow[],
  readTimes: { storedAtMs: number | null; fetchedAtMs: number | null },
  nowSeconds: number,
): RateLimitWindow[] {
  const kept = keepFullWindows(previous, next, nowSeconds);
  const { storedAtMs, fetchedAtMs } = readTimes;
  if (storedAtMs === null || fetchedAtMs === null || !(fetchedAtMs > storedAtMs)) return kept;
  return next.map((reported, index) => (reported.usedPercentage < NEAR_FULL_PERCENT ? reported : kept[index]));
}

/** True when any live window of the account is at `NEAR_FULL_PERCENT` or above. */
export function isNearFull(account: AgentAccount, nowSeconds: number): boolean {
  return liveWindows(account, nowSeconds).some((limitWindow) => limitWindow.usedPercentage >= NEAR_FULL_PERCENT);
}

/** An account that can take a new session: signed in with a plan, links in place, no full window. */
export function hasRoom(account: AgentAccount, nowSeconds: number): boolean {
  return account.status === 'ok' && !hasFullWindow(account, nowSeconds);
}

/**
 * The reset that orders an account under Automatic: the longest window the CLI reports (7d weekly
 * before 5h session), because that is the allowance a reset hands back the most of. Null when the
 * account reports no live window of that length. Once every longest window has reset since the
 * reading, the next reset is unknown until a read, so the account orders with the accounts that
 * have no reading. A shorter window never stands in, since its reset is hours away while a week
 * that just rolled over resets in about 7 days.
 */
export function orderingReset(account: AgentAccount, nowSeconds: number): number | null {
  // A window with no reset time has nothing to order by. Expired windows still say which length
  // is the longest the account reports. A window with no length counts as the shortest.
  const dated = (account.lastUsage ?? []).filter((limitWindow) => limitWindow.resetsAt > 0);
  if (dated.length === 0) return null;
  const longestDuration = Math.max(...dated.map((limitWindow) => limitWindow.windowDurationSeconds ?? 0));
  const liveLongest = dated.find((limitWindow) =>
    (limitWindow.windowDurationSeconds ?? 0) === longestDuration && isLive(limitWindow, nowSeconds),
  );
  return liveLongest?.resetsAt ?? null;
}

/** Sorts by a time, soonest first; a null time after every known one; ties by position. */
function bySoonest(entries: Array<{ account: AgentAccount; time: number | null }>): AgentAccount[] {
  return entries
    .sort((left, right) => {
      if (left.time === null && right.time === null) return left.account.position - right.account.position;
      if (left.time === null) return 1;
      if (right.time === null) return -1;
      return left.time - right.time || left.account.position - right.account.position;
    })
    .map((entry) => entry.account);
}

/** When a full account has usage again (see `accountFreesAt`). */
export function freesAt(account: AgentAccount, nowSeconds: number): number | null {
  return accountFreesAt(account.lastUsage ?? [], nowSeconds);
}

/**
 * Automatic order (task #1247): accounts with room first, the one whose longest window resets
 * soonest at #1, so an allowance is used before it resets; accounts with no reading keep their
 * place after those with one. Then accounts at their limit, the one that frees first on top, so the
 * top of the list is always an account that can run while any can. Accounts that cannot run go
 * last, in their current order.
 */
export function automaticOrder(accounts: readonly AgentAccount[], nowSeconds: number): AgentAccount[] {
  const byPosition = [...accounts].sort((left, right) => left.position - right.position);
  // One login counts once: a second row naming a login an earlier one names sorts with the
  // skipped, so its reading never ranks that login twice.
  const firstOfLogin = new Set(oneRowPerLogin(byPosition.filter((account) => account.status === 'ok')).map((account) => account.id));
  const runnable = byPosition.filter((account) => firstOfLogin.has(account.id));
  const skipped = byPosition.filter((account) => !firstOfLogin.has(account.id));
  const withRoom = bySoonest(runnable
    .filter((account) => hasRoom(account, nowSeconds))
    .map((account) => ({ account, time: orderingReset(account, nowSeconds) })));
  const full = bySoonest(runnable
    .filter((account) => !hasRoom(account, nowSeconds))
    .map((account) => ({ account, time: freesAt(account, nowSeconds) })));
  return [...withRoom, ...full, ...skipped];
}

/** The account new sessions start on: the first in list order with room. */
export function topAccountWithRoom(ordered: readonly AgentAccount[], nowSeconds: number): AgentAccount | null {
  return ordered.find((account) => hasRoom(account, nowSeconds)) ?? null;
}

/**
 * The accounts a session can leave its own for: those after the one it ran on, then from the top.
 * Never the account it ran on, and never another row naming its login, which would continue it on
 * the login that just ran out.
 */
function otherLoginsAfter(ordered: readonly AgentAccount[], currentAccountId: string): AgentAccount[] {
  const index = ordered.findIndex((account) => account.id === currentAccountId);
  if (index < 0) return [...ordered];
  const current = ordered[index];
  return [...ordered.slice(index + 1), ...ordered.slice(0, index)]
    .filter((account) => !sameLogin(loginOf(current), loginOf(account)));
}

/** Where a session at its limit continues: the first of `otherLoginsAfter` with room. */
export function nextAccountWithRoom(
  ordered: readonly AgentAccount[],
  currentAccountId: string,
  nowSeconds: number,
): AgentAccount | null {
  return otherLoginsAfter(ordered, currentAccountId).find((account) => hasRoom(account, nowSeconds)) ?? null;
}

/**
 * The next account worth a read when none has room: the first of `otherLoginsAfter` that is signed
 * in and full by its stored reading, which an early reset can have made wrong (task #1541).
 */
export function nextFullAccount(
  ordered: readonly AgentAccount[],
  currentAccountId: string,
  nowSeconds: number,
): AgentAccount | null {
  return otherLoginsAfter(ordered, currentAccountId)
    .find((account) => account.status === 'ok' && !hasRoom(account, nowSeconds)) ?? null;
}

/** True when a stored window is full: before its reset, only an idle read can lower it. */
export function hasFullWindow(account: AgentAccount, nowSeconds: number): boolean {
  return liveWindows(account, nowSeconds).some((limitWindow) => limitWindow.usedPercentage >= 100);
}

/** When every account is full: the account and time of the soonest reset that frees one. */
export function firstReset(
  ordered: readonly AgentAccount[],
  nowSeconds: number,
): { account: AgentAccount; resetsAt: number } | null {
  let best: { account: AgentAccount; resetsAt: number } | null = null;
  for (const account of ordered) {
    if (account.status !== 'ok') continue;
    // Null when nothing is full, or a full window has no reset time (nobody knows when it frees).
    const freedAt = freesAt(account, nowSeconds);
    if (freedAt === null) continue;
    if (!best || freedAt < best.resetsAt) best = { account, resetsAt: freedAt };
  }
  return best;
}
