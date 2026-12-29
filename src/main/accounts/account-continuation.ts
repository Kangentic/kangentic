import type { AgentAccount, AgentAccountContinuationReason, AgentAccountsConfig } from '../../shared/agent/agent-accounts';
import { firstReset, hasRoom, isNearFull, nextAccountWithRoom, nextFullAccount, topAccountWithRoom } from './account-order';
import { accountsReporter } from './account-report';

/** What a continued session is told, so the turn the limit cut short is picked up. */
export const CONTINUE_PROMPT = 'Continue.';

/** Reasons `logNotMoved` gives from more than one place. */
const SETTING_IS_OFF = 'Automatically switch is off';
const NO_OTHER_ACCOUNT = 'no other account is listed';

/**
 * An account's stored usage for a log line: its row id, each window's percentage, and when it was
 * read, which tells a fresh reading from one a failed read left in place.
 */
function usageForLog(account: AgentAccount): string {
  const windows = (account.lastUsage ?? []).map((limitWindow) => `${limitWindow.id} ${Math.round(limitWindow.usedPercentage)}%`);
  return `account ${account.id}: ${windows.join(', ') || 'no reading'}, read ${account.lastUsageAt ?? 'never'}`;
}

/** How one decision ended: the session moved, it waits for an account to free, or nothing applied. */
export type ContinuationOutcome = 'continued' | 'waiting' | 'ignored';

/** The session a limit or a refusal of its account stopped, as the continuation needs it. */
export interface LimitedSession {
  sessionId: string;
  taskId: string;
  projectId: string;
  agent: string;
  accountId: string;
  /** The session resumed an earlier conversation, rather than starting one. */
  resuming?: boolean;
}

export interface AccountContinuationDependencies {
  readConfig: () => AgentAccountsConfig;
  /** A running task session by id. Null for anything else (a Command Terminal, a workflow agent). */
  findTaskSession: (sessionId: string) => LimitedSession | null;
  /** Whether the agent's sessions can move to another account at all. */
  canContinue: (agent: string) => boolean;
  /** The adapter's own reading of a failed turn's detail: is it a usage limit? */
  isUsageLimitFailure: (agent: string, detail: string) => boolean;
  /**
   * The adapter's own reading of a failed turn's detail: did the provider refuse the account
   * itself, its plan lapsed (task #1278)? Absent: no refusal is recognized.
   */
  isPlanRefusal?: (agent: string, detail: string) => boolean;
  /**
   * Marks the session's account refused, so nothing picks it until a check turn is answered. The
   * accounts handler has usually marked it already, for every kind of session; this keeps the
   * continuation right on its own, and a second mark changes nothing (the first time stays).
   */
  markRefused?: (session: LimitedSession, detail: string) => void;
  /** A refused session waits where it is: no other account can take it now. */
  notifyRefusedWaiting?: (session: LimitedSession) => void;
  /** The agent's accounts in run order. */
  ordered: (agent: string) => AgentAccount[];
  /**
   * One account by id, listed or not. A session can run on the agent's own login after the user
   * removed it from the list (task 1347), and `ordered` leaves that row out. Absent: `ordered` only.
   */
  accountById?: (accountId: string) => AgentAccount | null;
  /**
   * Reads one account's usage from its CLI. Resolves when read; a failed read keeps the last
   * values. `now` always reads. `shared` lets the sessions deciding at the same time use one read
   * of the account (`AccountUsageRefresher.readShared`).
   */
  readUsageNow: (accountId: string, freshness: 'now' | 'shared') => Promise<void>;
  /**
   * The prompt the session was started with, from its record. Null when it started with none.
   * A session moved at its start never had that prompt answered, so the move carries it.
   */
  openingPrompt: (session: LimitedSession) => string | null;
  /**
   * Restarts the task's session on `accountId` with `prompt`, or resumes it idle with none. False
   * when it did not restart.
   */
  continueOn: (session: LimitedSession, accountId: string, prompt: string | undefined) => Promise<boolean>;
  notifySwitched: (session: LimitedSession, account: AgentAccount, reason: AgentAccountContinuationReason) => void;
  notifyAllFull: (agent: string, firstFree: { account: AgentAccount; resetsAt: number } | null) => void;
  /** The session waits where it is, with every account full, until one frees. */
  onWaiting?: (session: LimitedSession) => void;
  /**
   * Why a session at its limit, or on a refused account, did not move (task #1541), for the log.
   * The log used to give no reason, so a session that stalled overnight looked the same as one no
   * limit had stopped. A session that moved, or whose restart failed, is logged by `continueOn`.
   * Row ids only, never an email.
   */
  logNotMoved?: (session: LimitedSession, outcome: 'waits' | 'left alone', reason: string) => void;
  now?: () => number;
}

/**
 * Continues a session on the next account when its own reaches its usage limit (task #1057).
 *
 * The trigger is two facts together, never a percentage alone:
 * 1. The turn failed, and the adapter reads the failure as a usage limit. A session that is
 *    working is never touched, and neither is one whose turn ended on its own.
 * 2. A read of the session's account, at most a minute old, shows it has no room. A CLI reports a
 *    momentary rate limit with the same error as a spent plan, and retries those by itself; only
 *    an account that is actually full is left. A read that fails, or a spent window that reads 99,
 *    leaves the account near full instead: the session is remembered, and the next read decides.
 *
 * Then the next account in the list is read too, so a session is never moved onto an account that
 * filled since its last report. With no account free by its stored reading, the full ones are read
 * as well, since one may have been reset early (task #1541). With none free after that, the
 * session waits where it is: it is noted once, and continued when a later read shows room, on
 * another account or on its own once that one has reset. While it waits, the idle timeout and the
 * workflow recovery leave it alone (`limit-wait.ts`). Task sessions only; a Command Terminal or a
 * workflow's agent at its limit waits as it always has.
 *
 * A resumed session that starts on a full account is decided the same way, from its SessionStart
 * (`onSessionStarted`), since such a resume can end with no failed turn at all.
 *
 * A refusal of the account itself (task #1278: a lapsed plan, an organization that no longer
 * allows it) is decided by `decideRefused` instead, whatever Automatically switch says: the
 * session's own account is not read (its mark leaves it no room), and a session with nowhere to go
 * waits marked `refused`, told once by `notifyRefusedWaiting`.
 */
export class AccountContinuation {
  /** Sessions being decided or restarted now, so a second failure event does not start a second pass. */
  private readonly inFlight = new Set<string>();
  /**
   * Sessions in `inFlight` the provider answered meanwhile (`noteAnswered`), not to be restarted.
   * A limit or refusal after the answer takes the session out again.
   */
  private readonly answeredInFlight = new Set<string>();
  /**
   * Sessions whose every account was full, with the prompt they continue with (none: resumed
   * idle): continued when one frees.
   */
  private readonly waiting = new Map<string, { session: LimitedSession; prompt: string | undefined; refused?: boolean }>();
  /**
   * Sessions whose turn failed at a limit while their account still read near full, with the prompt
   * they would continue with (task #1541). Not known to be at their limit, so nothing leaves them
   * alone: a later read that finds the account full decides them, and one well under it drops them.
   */
  private readonly unconfirmed = new Map<string, { session: LimitedSession; prompt: string | undefined }>();
  /** Sessions whose start was already checked: a later SessionStart (a compact, a clear) is not a start. */
  private readonly startChecked = new Set<string>();
  /** Agents already told that every account is full, until one has room again. */
  private readonly allFullNotified = new Set<string>();

  constructor(private readonly dependencies: AccountContinuationDependencies) {}

  private nowSeconds(): number {
    return Math.floor((this.dependencies.now?.() ?? Date.now()) / 1000);
  }

  /** A turn failed. Resolves once the session was continued, left waiting, or left alone. */
  async onTurnFailure(sessionId: string, detail: string): Promise<ContinuationOutcome> {
    return this.reportingFailures(() => {
      const session = this.dependencies.findTaskSession(sessionId);
      // A refusal of the account itself (task #1278) is decided whatever Automatically switch says:
      // that setting is about usage limits, and nothing runs on a refused account at all.
      if (session && this.dependencies.isPlanRefusal?.(session.agent, detail)) {
        this.dependencies.markRefused?.(session, detail);
        if (!this.dependencies.canContinue(session.agent)) return 'ignored';
        this.answeredInFlight.delete(sessionId);
        return this.decideRefused(session, this.waiting.get(sessionId)?.prompt ?? CONTINUE_PROMPT);
      }
      if (!session || !this.dependencies.canContinue(session.agent)) return 'ignored';
      if (!this.dependencies.isUsageLimitFailure(session.agent, detail)) return 'ignored';
      if (!this.dependencies.readConfig().autoSwitchAtLimit) {
        this.dependencies.logNotMoved?.(session, 'left alone', SETTING_IS_OFF);
        return 'ignored';
      }
      // Stopped again after an answer: a decision still running for it carries on.
      this.answeredInFlight.delete(sessionId);
      // A session already waiting with its opening prompt keeps it: that prompt was never
      // answered, and `Continue.` would drop it. One waiting idle continues with `Continue.`.
      return this.decide(session, this.waiting.get(sessionId)?.prompt ?? CONTINUE_PROMPT, { turnFailed: true });
    });
  }

  /**
   * A task session's agent started. A resume Claude refuses at a spent limit can end with no hook
   * but its SessionStart (task #1147, Claude Code 2.1.330), so no failed turn would ever bring it
   * here. A resumed session that started on an account its row shows full, or near full, is
   * decided as a limit would be, and a move carries its opening prompt, which was never answered.
   * Only the session's first start counts: a compact or a clear fires SessionStart mid-session. A
   * fresh session is left to its failed turn, which fires, and which a move here could cut short
   * before its conversation was written. An account well short of full costs nothing: no read runs.
   */
  async onSessionStarted(sessionId: string): Promise<ContinuationOutcome> {
    return this.reportingFailures(() => {
      if (this.startChecked.has(sessionId)) return 'ignored';
      // Marked only for a live task session: a start that arrives after the session was removed
      // would otherwise leave its id here for good, since `forgetSession` already ran. Marked
      // before the setting is read, so a compact after the setting turns on is still not a start.
      const session = this.dependencies.findTaskSession(sessionId);
      if (!session) return 'ignored';
      this.startChecked.add(sessionId);
      if (!this.dependencies.readConfig().autoSwitchAtLimit) return 'ignored';
      if (!session.resuming || !this.dependencies.canContinue(session.agent)) return 'ignored';
      const sessionAccount = this.accountOf(session);
      // A resume onto an account the provider refused has no room for that reason, not a limit
      // (task #1278): it moves, or waits, as a refused turn would, and is told so.
      if (sessionAccount?.refusedAt) return this.decideRefused(session, this.dependencies.openingPrompt(session) ?? undefined);
      const nowSeconds = this.nowSeconds();
      if (!sessionAccount || (hasRoom(sessionAccount, nowSeconds) && !isNearFull(sessionAccount, nowSeconds))) return 'ignored';
      return this.decide(session, this.dependencies.openingPrompt(session) ?? undefined);
    });
  }

  /**
   * The continuation is deciding the session, or holds it waiting for an account to free: it owns
   * where the session goes next, so a move to follow the order leaves it alone.
   */
  isHandling(sessionId: string): boolean {
    return this.inFlight.has(sessionId) || this.waiting.has(sessionId);
  }

  /**
   * The session is stopped at a usage limit: being decided, or waiting for an account to free.
   * Unlike `isHandling`, false for one that waits because its account was refused, since no reset
   * ends that wait, and for one that no longer runs: a pause by hand leaves its row waiting until
   * the next recheck. One being restarted on another account still counts, between its two sessions.
   */
  isWaitingAtLimit(sessionId: string): boolean {
    if (this.inFlight.has(sessionId)) return true;
    const waiting = this.waiting.get(sessionId);
    return waiting !== undefined && !waiting.refused && this.dependencies.findTaskSession(sessionId) !== null;
  }

  /** The session ended or was replaced: nothing waits on it any more. */
  forgetSession(sessionId: string): void {
    this.waiting.delete(sessionId);
    this.unconfirmed.delete(sessionId);
    this.startChecked.delete(sessionId);
  }

  /**
   * The provider answered the session: its own agent started a tool, or it finished a turn, and one
   * stopped at a limit does neither (that turn fails). The user prompted it after its account
   * freed. It no longer waits, so it is not restarted when a read later finds the room it already
   * uses, and it is paused and recovered as any other. A decision already reading accounts for it
   * ends without a restart.
   */
  noteAnswered(sessionId: string): void {
    if (this.inFlight.has(sessionId)) this.answeredInFlight.add(sessionId);
    this.unconfirmed.delete(sessionId);
    this.stopWaiting(sessionId);
  }

  /** Drops a waiting session. After one that was at its limit, the next limit is told again. */
  private stopWaiting(sessionId: string): void {
    const waiting = this.waiting.get(sessionId);
    if (!waiting) return;
    this.waiting.delete(sessionId);
    if (!waiting.refused) this.allFullNotified.delete(waiting.session.agent);
  }

  /** An account besides the session's own, which is not listed when it is a removed own login (task 1347). */
  private hasOtherAccount(session: LimitedSession): boolean {
    return this.dependencies.ordered(session.agent).some((account) => account.id !== session.accountId);
  }

  /**
   * Why a session waiting at its limit has no way on any more, or null while it has one. Nothing
   * reads the usage of an agent's only account, so its reset would never continue the session.
   */
  private whyWaitEnded(session: LimitedSession): string | null {
    if (!this.dependencies.readConfig().autoSwitchAtLimit) return SETTING_IS_OFF;
    const own = this.accountOf(session);
    if (!own) return 'its account was removed';
    return hasRoom(own, this.nowSeconds()) || this.hasOtherAccount(session) ? null : NO_OTHER_ACCOUNT;
  }

  /**
   * Usage, the accounts or their settings changed. Continues waiting sessions whose agent has an
   * account with room, and drops those with no way on (`whyWaitEnded`), so the idle timeout and the
   * workflow recovery act on them again. Only a stored reading with room starts a decision here, and
   * that decision may read full accounts. Each read calls this again. That ends because a session
   * being decided is not decided twice, and a `shared` read of an account runs at most once a minute.
   */
  async recheck(): Promise<void> {
    for (const sessionId of [...this.waiting.keys()]) {
      // Gone when it was answered while an earlier session of this pass was decided.
      const entry = this.waiting.get(sessionId);
      if (!entry) continue;
      const { prompt, refused } = entry;
      const live = this.dependencies.findTaskSession(sessionId);
      if (!live) {
        this.waiting.delete(sessionId);
        continue;
      }
      const ended = refused ? null : this.whyWaitEnded(live);
      if (ended) {
        this.stopWaiting(sessionId);
        this.dependencies.logNotMoved?.(live, 'left alone', ended);
        continue;
      }
      const ordered = this.dependencies.ordered(live.agent);
      if (!topAccountWithRoom(ordered, this.nowSeconds())) continue;
      if (refused) await this.decideRefused(live, prompt);
      else await this.decide(live, prompt);
    }
    for (const sessionId of [...this.unconfirmed.keys()]) {
      const entry = this.unconfirmed.get(sessionId);
      if (!entry) continue;
      const live = this.dependencies.findTaskSession(sessionId);
      const own = live ? this.accountOf(live) : undefined;
      if (live && own && this.dependencies.readConfig().autoSwitchAtLimit) {
        const nowSeconds = this.nowSeconds();
        if (!hasRoom(own, nowSeconds)) {
          await this.decide(live, entry.prompt, { turnFailed: true });
          continue;
        }
        if (isNearFull(own, nowSeconds)) continue;
      }
      this.unconfirmed.delete(sessionId);
    }
  }

  /**
   * The account the session runs on, from the agent's current rows. A removed own login is not
   * listed, and a session already running on it still moves at its limit (task 1347).
   */
  private accountOf(session: LimitedSession): AgentAccount | undefined {
    return this.dependencies.ordered(session.agent).find((account) => account.id === session.accountId)
      ?? this.dependencies.accountById?.(session.accountId)
      ?? undefined;
  }

  /**
   * Runs an entry point whose checks before `decide` read the registry and the database, so a
   * throw there is reported instead of rejecting a promise its listener never awaits.
   */
  private async reportingFailures(
    entry: () => Promise<ContinuationOutcome> | 'ignored',
  ): Promise<ContinuationOutcome> {
    try {
      return await entry();
    } catch (error) {
      console.warn('[ACCOUNTS] Could not check a session for its usage limit or a refused account:', error);
      accountsReporter.report(error, { tags: { stage: 'continuation' } });
      return 'ignored';
    }
  }

  /**
   * Moves the session to the next account a read shows has room, restarting it with `prompt`. Each
   * account is read before it is chosen: first those with room by their stored reading, then the
   * full ones, whose stored reading an early reset leaves standing (task #1541). `ownLeads` starts
   * at the top of the list rather than after the session's own account. `ignored` when the restart
   * did not happen or the session was answered meanwhile, `no-room` when no account has any.
   */
  private async moveToRoom(
    session: LimitedSession,
    prompt: string | undefined,
    own: AgentAccount | undefined,
    { ownLeads, reason }: { ownLeads: boolean; reason: AgentAccountContinuationReason },
  ): Promise<'continued' | 'ignored' | 'no-room'> {
    const tried = new Set<string>([session.accountId]);
    for (;;) {
      const listed = this.dependencies.ordered(session.agent);
      // A removed own login is not listed: it leads the list here, so the rotation starts after it
      // and never picks another row naming its login.
      const leads = own !== undefined && (ownLeads || !listed.some((account) => account.id === own.id));
      const withSession = leads ? [own, ...listed.filter((account) => account.id !== own.id)] : listed;
      const untried = withSession.filter((account) => account.id === session.accountId || !tried.has(account.id));
      const candidate = nextAccountWithRoom(untried, session.accountId, this.nowSeconds())
        ?? nextFullAccount(untried, session.accountId, this.nowSeconds());
      if (!candidate) return 'no-room';
      tried.add(candidate.id);
      await this.dependencies.readUsageNow(candidate.id, 'shared');
      if (this.answeredInFlight.has(session.sessionId)) return 'ignored';
      const fresh = this.dependencies.ordered(session.agent).find((account) => account.id === candidate.id);
      if (!fresh || !hasRoom(fresh, this.nowSeconds())) continue;
      const continued = await this.dependencies.continueOn(session, fresh.id, prompt);
      if (!continued) return 'ignored';
      this.waiting.delete(session.sessionId);
      this.dependencies.notifySwitched(session, fresh, reason);
      return 'continued';
    }
  }

  /** Leaves the session waiting, and logs why, once for as long as the reason stays. */
  private wait(session: LimitedSession, prompt: string | undefined, refused: boolean): void {
    const previous = this.waiting.get(session.sessionId);
    this.waiting.set(session.sessionId, refused ? { session, prompt, refused } : { session, prompt });
    this.dependencies.onWaiting?.(session);
    if (previous && (previous.refused ?? false) === refused) return;
    const freed = firstReset(this.dependencies.ordered(session.agent), this.nowSeconds());
    const until = freed ? `account ${freed.account.id} resets first, at ${new Date(freed.resetsAt * 1000).toISOString()}` : 'no reset time is known';
    this.dependencies.logNotMoved?.(session, 'waits', refused ? 'its account was refused and no other account has room' : `no other account can take it; ${until}`);
  }

  /**
   * Moves a session whose account the provider refused (task #1278) to the next account with room,
   * restarting it with `prompt`. Its own account is not read first: it is marked, so it has no
   * room whatever its usage says, and a read would only wait on a CLI run. Each candidate is read
   * before it is chosen, as at a limit. With no account to take it, the session waits where it is
   * and is told so once; `recheck` continues it once one has room, the refused one included after
   * a check turn is answered.
   */
  private async decideRefused(session: LimitedSession, prompt: string | undefined): Promise<ContinuationOutcome> {
    if (this.inFlight.has(session.sessionId)) return 'ignored';
    this.inFlight.add(session.sessionId);
    try {
      // A session waiting on its refused account, whose check turn was since answered: it goes on
      // where it is.
      const own = this.accountOf(session);
      if (own && this.waiting.has(session.sessionId) && hasRoom(own, this.nowSeconds())) {
        const resumed = await this.dependencies.continueOn(session, own.id, prompt);
        if (!resumed) return 'ignored';
        this.waiting.delete(session.sessionId);
        return 'continued';
      }
      const moved = await this.moveToRoom(session, prompt, own, { ownLeads: true, reason: 'no-subscription' });
      if (moved !== 'no-room') return moved;
      const alreadyWaiting = this.waiting.has(session.sessionId);
      this.wait(session, prompt, true);
      if (!alreadyWaiting) this.dependencies.notifyRefusedWaiting?.(session);
      return 'waiting';
    } catch (error) {
      console.warn('[ACCOUNTS] Could not continue a session its account was refused on:', error);
      // The session stalls on a refused account with nothing on screen to say why.
      accountsReporter.report(error, { tags: { stage: 'continuation' } });
      return 'ignored';
    } finally {
      this.inFlight.delete(session.sessionId);
      this.answeredInFlight.delete(session.sessionId);
    }
  }

  /**
   * Reads the session's account and, when it is full, moves the session to the next account with
   * room, restarting it with `prompt`: `Continue.` for a turn a limit cut short, the opening
   * prompt for a session moved at its start, or none to resume it idle. `turnFailed` says a turn
   * failed at a limit, so an account that still reads near full is decided again at its next read.
   */
  private async decide(
    session: LimitedSession,
    prompt: string | undefined,
    { turnFailed = false }: { turnFailed?: boolean } = {},
  ): Promise<ContinuationOutcome> {
    if (this.inFlight.has(session.sessionId)) return 'ignored';
    this.inFlight.add(session.sessionId);
    this.unconfirmed.delete(session.sessionId);
    try {
      // No other account to move to. A session already waiting can still go on with its own.
      if (!this.waiting.has(session.sessionId) && !this.hasOtherAccount(session)) {
        this.dependencies.logNotMoved?.(session, 'left alone', NO_OTHER_ACCOUNT);
        return 'ignored';
      }
      // A stored reading with room may be from before the limit, so it is read now. One that says
      // full already agrees with the failure, and sessions that fail together share its read.
      const storedAccount = this.accountOf(session);
      const canShareRead = this.waiting.has(session.sessionId) || (storedAccount !== undefined && !hasRoom(storedAccount, this.nowSeconds()));
      await this.dependencies.readUsageNow(session.accountId, canShareRead ? 'shared' : 'now');
      if (this.answeredInFlight.has(session.sessionId)) return 'ignored';
      const sessionAccount = this.accountOf(session);
      if (!sessionAccount) return 'ignored';
      if (hasRoom(sessionAccount, this.nowSeconds())) {
        // Not full after all: a momentary limit the CLI retries by itself.
        if (!this.waiting.has(session.sessionId)) {
          if (turnFailed && isNearFull(sessionAccount, this.nowSeconds())) {
            this.unconfirmed.set(session.sessionId, { session, prompt });
            this.dependencies.logNotMoved?.(session, 'left alone', `its account reads near full, so its next read decides (${usageForLog(sessionAccount)})`);
            return 'ignored';
          }
          this.dependencies.logNotMoved?.(session, 'left alone', `its account has room (${usageForLog(sessionAccount)})`);
          return 'ignored';
        }
        // It was waiting for room and its own account is the one that freed: it continues there.
        const resumed = await this.dependencies.continueOn(session, sessionAccount.id, prompt);
        if (!resumed) return 'ignored';
        this.waiting.delete(session.sessionId);
        this.allFullNotified.delete(session.agent);
        return 'continued';
      }

      const moved = await this.moveToRoom(session, prompt, sessionAccount, { ownLeads: false, reason: 'limit' });
      if (moved === 'continued') this.allFullNotified.delete(session.agent);
      if (moved !== 'no-room') return moved;

      // The last other account can have been removed while this decision read usage.
      if (!this.hasOtherAccount(session)) {
        this.stopWaiting(session.sessionId);
        this.dependencies.logNotMoved?.(session, 'left alone', NO_OTHER_ACCOUNT);
        return 'ignored';
      }
      this.wait(session, prompt, false);
      if (!this.allFullNotified.has(session.agent)) {
        this.allFullNotified.add(session.agent);
        this.dependencies.notifyAllFull(session.agent, firstReset(this.dependencies.ordered(session.agent), this.nowSeconds()));
      }
      return 'waiting';
    } catch (error) {
      console.warn('[ACCOUNTS] Could not continue a session at its usage limit:', error);
      // The session stalls at its limit with nothing on screen to say why.
      accountsReporter.report(error, { tags: { stage: 'continuation' } });
      return 'ignored';
    } finally {
      this.inFlight.delete(session.sessionId);
      this.answeredInFlight.delete(session.sessionId);
    }
  }
}
