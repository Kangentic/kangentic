import type { RateLimitWindow } from '../types';

/**
 * Multiple accounts per agent (task #1057). One ordered list of accounts per agent; new sessions
 * start on the top account with room. Account #1 is the agent's own home (`default`), so a user
 * with one account sees no change. The design is docs/integrations/accounts.md.
 */

/**
 * A rate-limit window's identity across accounts: its id, scoped by the account that reported it.
 * Two accounts' `five-hour` windows are two windows, so main's ledger and the renderer's snapshot
 * merge both key by this, never by the id alone.
 */
export function rateLimitWindowKey(rateLimitWindow: Pick<RateLimitWindow, 'id' | 'accountId'>): string {
  return rateLimitWindow.accountId ? `${rateLimitWindow.accountId}:${rateLimitWindow.id}` : rateLimitWindow.id;
}

/**
 * How an account keeps itself apart from the agent's other accounts.
 * - `default`: the agent's own home folder (`~/.claude`, `~/.codex`, ...). Setup never moves,
 *   renames or overwrites anything in it.
 * - `folder`: a folder of Kangentic's holding only this account's login. Every other entry is a
 *   link or a copy back to the default home, so conversations stay in one place.
 * - `key-file`: an API key read from a file the user owns, put in the session's env at spawn.
 */
export type AgentAccountKind = 'default' | 'folder' | 'key-file';

const AGENT_ACCOUNT_KINDS: Readonly<Record<AgentAccountKind, true>> = { default: true, folder: true, 'key-file': true };

/** Whether a value is an account kind, for a value that arrives typed but unchecked. */
export function isAgentAccountKind(value: unknown): value is AgentAccountKind {
  return typeof value === 'string' && Object.hasOwn(AGENT_ACCOUNT_KINDS, value);
}

/**
 * What the last check found. Only `ok` accounts take new sessions.
 * - `signed-out`: the folder exists but its login is gone or expired.
 * - `no-subscription`: signed in, but with no plan the CLI can use. The sign-in read says so, or
 *   the provider refused a turn on it (`refusedAt`, task #1278): `auth status` can keep reporting a
 *   lapsed plan from a cached profile, so the refusal is stored apart and a read that answers `ok`
 *   does not clear it. A check turn that is answered does.
 * - `not-found`: a key file or folder that no longer exists or cannot be read.
 * - `link-failed`: a conversation-bearing link could not be made, so a session there could write
 *   history Kangentic cannot read. Skipped until the link is made.
 * - `replaced`: the login this row names was replaced in its home by another one (a `/login` in a
 *   session, a sign-in outside Kangentic). The row keeps its email and offers Sign in; nothing
 *   runs on it until the login is back.
 */
export type AgentAccountStatus = 'ok' | 'signed-out' | 'no-subscription' | 'not-found' | 'link-failed' | 'replaced';

/** Statuses a row reads as signed out with: the tab offers Sign in, and its usage is not shown. */
export function isSignedOutStatus(status: AgentAccountStatus): boolean {
  return status === 'signed-out' || status === 'replaced';
}

export interface AgentAccount {
  id: string;
  agent: string;
  kind: AgentAccountKind;
  /** The account's home for a `folder` account, null for `default` (the agent's own) and `key-file`. */
  folderPath: string | null;
  /** The user's key file for a `key-file` account. Kangentic never stores the key itself. */
  keyFilePath: string | null;
  /** The variable names the key file holds, never their values. */
  keyNames: string[];
  /** The email the CLI reports, or null when it reports none (a key-file account). */
  email: string | null;
  /**
   * The organization the login belongs to, as the CLI reports it. With the email it names one
   * login: one email in two organizations is two accounts. Null until a read reports one.
   */
  orgId: string | null;
  /** The plan name the CLI reports (`Ultra`, `Pro`), as reported. */
  plan: string | null;
  status: AgentAccountStatus;
  /** 1-based place in the agent's list. Lower runs first. */
  position: number;
  /** This account's prompt history could not be shared (another drive), so it stays private. */
  historyPrivate: boolean;
  /** The last usage windows read for this account, exactly as the CLI reported them. */
  lastUsage: RateLimitWindow[] | null;
  /** UTC ISO time of `lastUsage`. */
  lastUsageAt: string | null;
  /**
   * Ids of the agent's declared usage windows this account does not have at all, as its last idle
   * read said (a Claude plan with no 5h limit). Its row draws no line for them. Empty until a read
   * says so; a window the account has but has not opened yet is not one.
   */
  absentWindowIds: string[];
  /**
   * UTC ISO time the provider first refused a turn on this account for its plan (task #1278), or
   * null. While set the account reads `no-subscription` and takes no session.
   */
  refusedAt: string | null;
  /** The provider's own words for that refusal, its first sentence, when one was read. */
  refusalText: string | null;
  /**
   * UTC ISO time the user removed the agent's own login (`default`) from the list (task #1347), or
   * null. Only a `default` row is ever hidden; every other row is deleted by Remove. A hidden row is
   * never listed to the renderer. Absent on a row built by hand reads as listed.
   */
  hiddenAt?: string | null;
  createdAt: string;
}

/** The agent's own login, removed from the list by the user (task #1347). */
export function isHiddenAccount(account: Pick<AgentAccount, 'hiddenAt'>): boolean {
  return Boolean(account.hiddenAt);
}

/**
 * The name an account goes by in a toast or a tip: its email, else its key file's name. Null when
 * it has neither (the agent's own login before its email is read, a folder with no sign-in yet).
 */
export function accountDisplayName(account: Pick<AgentAccount, 'email' | 'keyFilePath'>): string | null {
  return account.email ?? account.keyFilePath?.split(/[\\/]/).pop() ?? null;
}

/**
 * A window still counts until its reset passes; after that the CLI has not reported it again. A
 * window with no reset time (`resetsAt` 0, a CLI that reports none) never expires by the clock:
 * it counts until a later report replaces it. Main's `hasRoom` and `accountFreesAt` both read
 * windows through this, so a refusal and the time it names never disagree.
 */
export function isLiveRateLimitWindow(rateLimitWindow: RateLimitWindow, nowSeconds: number): boolean {
  return rateLimitWindow.resetsAt <= 0 || rateLimitWindow.resetsAt > nowSeconds;
}

/**
 * When an account at its limit has usage again: the latest reset among its live windows at 100%,
 * since it takes a session only once every full window has reset. Null when no window is full, or
 * when a full window reports no reset time, so nobody knows when it frees. Main orders full
 * accounts by this and names it when it refuses one, and the Accounts tab's tip names it too.
 */
export function accountFreesAt(rateLimitWindows: readonly RateLimitWindow[], nowSeconds: number): number | null {
  const full = rateLimitWindows.filter((rateLimitWindow) =>
    rateLimitWindow.usedPercentage >= 100 && isLiveRateLimitWindow(rateLimitWindow, nowSeconds));
  if (full.length === 0 || full.some((rateLimitWindow) => rateLimitWindow.resetsAt <= 0)) return null;
  return Math.max(...full.map((rateLimitWindow) => rateLimitWindow.resetsAt));
}

export type AgentAccountOrderMode = 'automatic' | 'manual';

/** Global (System) settings for accounts: `AppConfig.agent.accounts`. */
export interface AgentAccountsConfig {
  /**
   * Automatic sorts by the soonest reset and holds a Switch to pick first until it fills or is
   * refused; a drag sets Manual.
   */
  orderMode: AgentAccountOrderMode;
  /** Sessions at 100% continue on the next account in the list. */
  autoSwitchAtLimit: boolean;
}

export const DEFAULT_AGENT_ACCOUNTS_CONFIG: AgentAccountsConfig = {
  orderMode: 'automatic',
  autoSwitchAtLimit: true,
};

/**
 * A credential in the environment that the CLI uses ahead of every account. Kangentic never
 * removes it; the card only names the variable that is set.
 */
export interface AgentAccountOverride {
  /** The variable's name, never its value. */
  variable: string;
  /** Where Kangentic found it: the environment it started from. */
  source: 'environment';
}

/** What starts a sign-in: a new account of `agent`, or the signed-out or `replaced` account `accountId` again. */
export type AgentAccountLoginRequest = { agent: string } | { accountId: string };

export type AgentAccountLoginStart =
  | { ok: true; loginId: string; accountId: string }
  /** `unsupported`: the agent has no folder accounts. `no-cli`: its CLI is not installed. */
  | { ok: false; reason: 'unsupported' | 'no-cli' | 'failed'; message?: string };

/** A sign-in's terminal ended. */
export interface AgentAccountLoginEnded {
  loginId: string;
  /** The account that is now signed in, or null when the sign-in did not finish. */
  account: AgentAccount | null;
  /** The account already in the list that this sign-in turned out to be. Nothing was added. */
  duplicateOf: AgentAccount | null;
  cancelled: boolean;
}

export type AgentAccountKeyFileResult =
  | { ok: true; account: AgentAccount }
  /** `no-keys`: the file sets none of the agent's key variables. */
  | { ok: false; reason: 'unsupported' | 'unreadable' | 'no-keys' | 'duplicate' };

/** How a Switch to ended, once the agent's running sessions have each been looked at once. */
export interface AgentAccountSwitchResult {
  /** The account is now #1. False when it is no longer in the list, cannot run, or is at its limit. */
  ok: boolean;
  agent: string | null;
  /** The account as its row names it (its email, or its key file), when it has a name. */
  accountName: string | null;
  /** Running sessions restarted on the account now: they were idle, or between two tool calls. */
  moved: number;
  /** Running sessions that move at their next safe point: they were mid-tool, or had a draft. */
  pending: number;
  /** Running sessions that could not be restarted, and stay on the account they were on. */
  failed: number;
}

/**
 * Automatic order put another account first, and the agent's running sessions are moving to it,
 * each at its next safe point (task #1200). One per order change, not one per session.
 */
export interface AgentAccountsFollowing {
  agent: string;
  /** The account they move to, as its row names it. */
  accountName: string | null;
}

/**
 * Why a task's session left its account: a usage limit, or the provider refusing the account's
 * plan (task #1278).
 */
export type AgentAccountContinuationReason = 'limit' | 'no-subscription';

/** A task's session reached its account's usage limit, or was refused, and continues on another account. */
export interface AgentAccountSwitched {
  projectId: string;
  taskId: string;
  agent: string;
  /** The account it continues on, as its row names it. */
  accountName: string | null;
  reason: AgentAccountContinuationReason;
}

/**
 * A session waits where it is. `limit`: every account of an agent is at its limit, so a session
 * waits for the first reset. `no-subscription`: one refused task session waits for an account that
 * can take it (task #1278), named so its toast opens the task.
 */
export type AgentAccountsAllFull =
  | {
      reason: 'limit';
      agent: string;
      /** Epoch seconds of the reset that frees the first account, when one is known. */
      resetsAt: number | null;
    }
  | {
      reason: 'no-subscription';
      agent: string;
      /** No reset frees a refused account. */
      resetsAt: null;
      projectId: string;
      taskId: string;
    };

/** What a check turn on an account found (task #1278): Claude answered, or refused its plan again. */
export interface AgentAccountPlanCheckResult {
  outcome: 'answered' | 'refused';
  /** The account's agent, null when the account is gone. */
  agent: string | null;
  /** The account as its row names it. */
  accountName: string | null;
}

/**
 * A usage window the agent's plans have, whether or not an account has opened it yet (Claude
 * reports its 5h window only once an account has run in it). The Accounts tab draws one line per
 * declared window on a row, an unopened one as Not started, and none for a window the account
 * does not have (`AgentAccount.absentWindowIds`), so the rows of one agent can differ in height.
 */
export type AgentUsageWindowShape = Pick<RateLimitWindow, 'id' | 'label' | 'iconKind' | 'windowDurationSeconds'>;

/** One agent's card in Settings > Accounts. */
export interface AgentAccountsCard {
  agent: string;
  /** How this agent keeps accounts apart, or null when it cannot (the card says so). */
  kind: 'folder' | 'key-file' | null;
  /** In run order: Automatic re-sorts by reset, Manual keeps the saved order. */
  accounts: AgentAccount[];
  /** The account new sessions start on now: the first in the list with room. Null when none has. */
  activeAccountId: string | null;
  /** The agent reports usage windows, so its rows draw usage lines. */
  reportsUsage: boolean;
  /** The windows the agent always has, shortest first. Empty when it declares none. */
  usageWindows: AgentUsageWindowShape[];
  /** The sign-in happens on the CLI's own screen, which the user leaves when done. */
  signInIsInteractive: boolean;
  /** Switch to moves the agent's running sessions too. False where a conversation stays on its account. */
  switchMovesSessions: boolean;
  overrides: AgentAccountOverride[];
  /** The CLI runs in WSL, where account folders are not provisioned in this release. */
  unsupportedTarget: boolean;
}

/**
 * What Settings > Accounts lists (task #1202). Until the CLI check of this run lands, main answers
 * from the agents the last checked list held and their saved rows, so the tab paints at once, and
 * `checked` is false. Main pushes `accounts:changed` when the check lands.
 */
export interface AgentAccountsList {
  cards: AgentAccountsCard[];
  /** The cards come from this run's CLI check, so an empty list means no agent has accounts. */
  checked: boolean;
  /**
   * The name each account removed from the list had, by its id (task #1248). A task's artifact
   * links name the account they were published from, and that login can still open them.
   */
  removedNames: Record<string, string>;
}

/** One agent the last checked list held, saved between launches for the next launch's first answer. */
export interface ListedAgent {
  agent: string;
  unsupportedTarget: boolean;
}
