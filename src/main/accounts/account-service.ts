import fs from 'node:fs';
import path from 'node:path';
import type { AgentAdapter } from '../agent/agent-adapter';
import { isHiddenAccount, type AgentAccount, type AgentAccountStatus, type AgentAccountsCard, type AgentAccountsConfig, type AgentAccountsList, type ListedAgent } from '../../shared/agent/agent-accounts';
import type { RateLimitWindow, ResumeAccountMatch } from '../../shared/types';
import type { AgentAccountRepository } from '../db/repositories/agent-account-repository';
import { accountsRootOf, provisionAccountFolder, type AccountFolderProblemCode } from './account-folder';
import { automaticOrder, hasRoom, keepFullWindows, keepFullWindowsOfIdleRead, topAccountWithRoom } from './account-order';
import { decideIdentity, duplicateLoginRows, isSignedIn, loginFromRead, loginOf, NO_LOGIN, preferSignedIn, sameLogin, type IdentityDecision, type LoginIdentity } from './account-identity';
import { readKeyFile } from './key-file';
import { defaultHomeOrigin, type DefaultHomeOrigin } from './inherited-home-env';
import {
  EmptyUsageReadError,
  IdentityReadError,
  PlanCheckError,
  UnreadableUsageError,
  sessionsCanMove,
  type AccountIdentity,
  type AgentAccountSupport,
  type EmptyUsageReadReason,
} from './account-support';
import { accountsReporter, ALL_SIGNED_OUT, type AccountProblem, type AccountProblemCountReason, type AccountProblemFacts, type AccountProblemTags } from './account-report';
import { cliVersionTag } from '../agent/shared/cli-version-tag';
import type { ExecRunFailure } from '../utility-process/off-main-exec';
import type { HostSchedulingGap, HostSchedulingGapMark, HostSchedulingGapSource } from '../pty/host/host-scheduling-gap';
import { HOST_STDERR_SETTLE_MS } from '../pty/host/pty-host-request-errors';

/**
 * How many usage reads in a row must give a `REPORTED_WHEN_REPEATED` reason before it is reported,
 * and how many sign-in reads in a row must fail their CLI run. One failed run during a network drop
 * or on a host out of memory is not a defect (Sentry DESKTOP-60), and neither is a run that worked
 * while its own usage fetch did not. A flag the CLI does not know, or a cache that never refreshes,
 * gives it every time, so it still reports, one read later.
 */
const REPORTED_REPEATS = 2;
/**
 * How often a failed background run or a stale usage read may check its account (tasks #1278,
 * #1279): the usage pass's interval.
 */
const DOUBT_CHECK_INTERVAL_MS = 15 * 60 * 1000;
/**
 * How long a stale usage read waits for its check turn (task #1279). A refused or answered turn
 * returns within seconds, so the read normally returns with the account already marked. A run
 * with no network can last to the check's own 60 s bound, and every account reads stale then. The
 * read stops waiting here and the check finishes on its own; a mark it sets late re-places
 * sessions through `onRefused`. The refresher reads one account at a time, so such a pass takes
 * up to 10 s per stale account, once per account per 15 minutes. A spawn still waits no longer
 * than its own read-before-ranking bound.
 */
const STALE_READ_CHECK_WAIT_MS = 10_000;

/** The reasons one moment offline can give, reported only once they repeat. */
const REPORTED_WHEN_REPEATED: ReadonlySet<EmptyUsageReadReason> = new Set(['run-failed', 'cache-stale']);

/**
 * How many reads in a streak were a CLI run that timed out while the pty host was not scheduled,
 * and whether the streak was counted in place of a report (Sentry DESKTOP-4E). When every read in
 * the streak was one, the streak is counted once and never reported.
 */
interface HostGapStreak {
  reads: number;
  hostGapReads: number;
  counted: boolean;
}

/** How many usage reads in a row gave no windows for one reason. Another reason starts a new one. */
interface EmptyUsageStreak extends HostGapStreak {
  reason: EmptyUsageReadReason;
}

/** How many sign-in reads in a row failed their CLI run, and which reads that count has seen. */
interface IdentityRunFailureStreak extends HostGapStreak {
  /**
   * The number of the last sign-in read started when this count was last raised. A failed read
   * numbered at or below it ran beside the one counted, so both fell to the same moment.
   */
  countedThrough: number;
}

/** A child's exit code as a tag: the code itself in the range a shell reports, else `other`. */
function exitCodeTag(exitCode: number | null): string {
  return exitCode !== null && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? String(exitCode) : 'other';
}

/** The folder problems worth a report, by the name they are reported under. */
const REPORTABLE_FOLDER_PROBLEM: Partial<Record<AccountFolderProblemCode, AccountProblem>> = {
  'link-failed': 'folder-link-failed',
  'user-owned': 'folder-entry-user-owned',
  'kept-aside': 'folder-entries-kept-aside',
  'change-replaced': 'folder-change-replaced',
};

/** True when `filePath` is a file this process can read. */
function isReadableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** An account's status from its links and what the CLI said about its sign-in. */
function statusFor(linked: boolean, identity: AccountIdentity): AgentAccountStatus {
  if (!linked) return 'link-failed';
  if (!identity.signedIn) return 'signed-out';
  return identity.hasSubscription === false ? 'no-subscription' : 'ok';
}

/**
 * True when the agent's usage reaches Kangentic: its sessions report rate limits, or its account
 * folders can be read idle. Only such an agent's list has resets for Automatic to sort by, so only
 * its order follows the global order mode.
 */
function adapterReportsUsage(adapter: AgentAdapter): boolean {
  const support = adapter.accounts;
  return adapter.reportsRateLimits === true || (support?.kind === 'folder' && support.readIdleUsage !== undefined);
}

/** The conversation a spawn resumes, for an adapter that carries files between homes. */
export interface SpawnResume {
  agentSessionId: string;
  cwd: string;
}

/** The account a spawn runs on, and the env that selects it. */
export interface ResolvedAccount {
  id: string;
  agent: string;
  kind: AgentAccount['kind'];
  /** Variables the spawn sets: the CLI's home variable, or the key file's keys. Empty for `default`. */
  env: Record<string, string>;
}

export interface AccountServiceDependencies {
  repository: AgentAccountRepository;
  getAdapter: (agent: string) => AgentAdapter | undefined;
  /** Kangentic's config folder; account folders live in `<configDir>/accounts/<agent>/<n>`. */
  configDir: string;
  readConfig: () => AgentAccountsConfig;
  now?: () => number;
  /** Every registered adapter, for the Accounts tab's cards. Absent: no cards. */
  listAdapters?: () => AgentAdapter[];
  /** The agent's CLI on this machine, or null when it is not installed. Absent: no CLI reads. */
  resolveCliPath?: (agent: string) => Promise<string | null>;
  /**
   * The agent's CLI for the Accounts tab's cards alone. Where nothing has started the agent this
   * launch, main answers it from what the CLI's file said on an earlier one, so drawing a card
   * never starts a CLI nobody is using. Nothing that runs the CLI asks through this. Absent: the
   * cards ask `resolveCliPath`.
   */
  listCliPath?: (agent: string) => Promise<string | null>;
  /** The version that CLI printed at detection, for a report's tag. Absent: the tag reads `unknown`. */
  resolveCliVersion?: (agent: string) => Promise<string | null>;
  /**
   * True when the agent's CLI runs somewhere account folders do not reach (a WSL distro). A caller
   * that already holds the CLI's path passes it, and is answered about that path.
   */
  usesRemoteTarget?: (agent: string, knownCliPath?: string) => Promise<boolean>;
  /**
   * An account was newly marked refused (task #1278). Automatic order changed, so running sessions
   * on it can follow the new top account now rather than at the next usage read. Absent: nothing.
   */
  onRefused?: (accountId: string) => void;
  /**
   * The agents the last checked list held, saved between launches, so the tab's first answer after
   * a restart needs no CLI check. Null when nothing is saved or it cannot be read. Absent: nothing is
   * saved, and the tab's first answer is empty until the check lands.
   */
  readListedAgents?: () => ListedAgent[] | null;
  /**
   * Saves the agents a checked list held. Called only when they changed. False when the write
   * failed, so the next check tries again.
   */
  saveListedAgents?: (agents: ListedAgent[]) => boolean;
  /** Saves the global accounts settings (a drag sets Manual; Switch to leaves the order mode alone). */
  writeConfig?: (next: AgentAccountsConfig) => void;
  /** Called after any change the Accounts tab shows. */
  onChanged?: () => void;
  /** The environment Kangentic runs in, read for the card's line naming a variable that overrides its accounts. */
  environment?: () => NodeJS.ProcessEnv;
  /** Sends an account problem to error reporting (`account-report.ts`). Absent: nothing is sent. */
  reportProblem?: (problem: AccountProblem, agent: string, facts?: AccountProblemFacts, error?: unknown, tags?: AccountProblemTags) => void;
  /** Counts an account problem in place of a report (`countAccountProblem`). Absent: nothing is counted. */
  countProblem?: (problem: AccountProblem, agent: string, reason: AccountProblemCountReason) => void;
  /**
   * Whether the pty host, which runs a read's CLI, went unscheduled during the run
   * (`host-scheduling-gap.ts`). Absent: every timed-out run reads `unknown` and reports as before.
   */
  hostSchedulingGap?: HostSchedulingGapSource;
  /**
   * How long a timed-out run waits before asking `hostSchedulingGap`, so a watchdog line written
   * as the host resumed has reached main. Absent: `HOST_STDERR_SETTLE_MS`.
   */
  hostGapSettleMs?: number;
  /**
   * Reads the stale or missing readings among an agent's accounts before a spawn ranks them, in
   * either order mode (`AccountUsageRefresher.readBeforeRanking`). Must resolve within its own bound and
   * never reject. Absent: a spawn ranks on the stored readings.
   */
  readBeforeRanking?: (accounts: readonly AgentAccount[]) => Promise<void>;
  /**
   * The login in an account's home changed, so every live session running in that home now runs
   * as `toAccountId` (the home's own row, or the row that already names the login it holds). The
   * handler re-points each live session, so usage and the continuation follow the login, not the
   * home. Its record keeps the home it started in. Returns how many live sessions it moved, which the
   * `identity-changed` report carries. Absent: sessions keep the account they started on.
   */
  repointSessions?: (homeAccountId: string, toAccountId: string) => number;
  /**
   * True when no Kangentic window has held the OS focus at any moment since `sinceMs` (epoch ms),
   * and none holds it now (`appUnfocusedSince` in `run-state-tags.ts`). Absent: the app counts as
   * present, so a `to-listed` change is reported.
   */
  appUnfocusedSince?: (sinceMs: number) => boolean;
}

/**
 * What the check turn after a stale usage read did, as the fixed word its report carries
 * (`plan_check`, Sentry DESKTOP-4E): it was skipped because the account was already marked or was
 * checked in the last 15 minutes, it answered or refused, it gave no answer, it failed with a
 * defect (reported apart), or it was still running when the read stopped waiting (`pending`).
 */
type DoubtCheckOutcome = 'skipped_marked' | 'skipped_recent' | 'answered_ok' | 'refused' | 'no_answer' | 'failed' | 'pending';

/** How a home whose login changed was reconciled, for the log and the `identity-changed` report. */
type IdentityChangeKind = 'to-listed' | 'to-new' | 'merged' | 'already-listed' | 'duplicate';

/** The last read of a row's home that found the row's own login. */
interface OwnLoginRead {
  atMs: number;
  /** The agent's `signInsEnded` count at that read, so a later sign-in orders after it on any clock. */
  signInsEnded: number;
}

/**
 * Time since a row's last read of its own login, as a fixed word for the `identity-changed` report
 * (Sentry DESKTOP-4R). `unknown` when no read in this run found it.
 */
type SinceOwnReadBucket = '<5m' | '5-60m' | '1-6h' | '6h+' | 'unknown';

const MINUTE_MS = 60_000;

/**
 * A CLI run that asked whether a row set aside may take the login of a listed row that cannot run
 * (`checkHomeIdentity`). Kept while the row stays set aside.
 */
interface SetAsideCheck {
  /** What the run was asked: the login found and the listed row's id and status. */
  question: string;
  running: Promise<void>;
  /** When the run ended (epoch ms), or null while it runs. */
  endedAtMs: number | null;
}

/** How long a row still set aside after a `SetAsideCheck` waits before the same question is asked again. */
const SET_ASIDE_RECHECK_MS = MINUTE_MS;

/**
 * How long before a row's last read of its own login the app must already have lost the focus for
 * a `to-listed` change to count as a sign-in outside Kangentic. A `/login` typed in a Kangentic
 * session blurs the app for its browser step, and a read during that step still finds the old
 * login, so a window that started at the read alone would hide it. A browser step left open longer
 * than this is still counted.
 */
const OUTSIDE_SIGN_IN_FOCUS_MARGIN_MS = 15 * MINUTE_MS;

function sinceOwnReadBucket(elapsedMs: number | null): SinceOwnReadBucket {
  if (elapsedMs === null) return 'unknown';
  if (elapsedMs < 5 * MINUTE_MS) return '<5m';
  if (elapsedMs < 60 * MINUTE_MS) return '5-60m';
  if (elapsedMs < 6 * 60 * MINUTE_MS) return '1-6h';
  return '6h+';
}

/** How many live sessions a re-point moved, as a fixed word for the `identity-changed` report. */
type MovedSessionsBucket = '0' | '1' | '2+' | 'unknown';

/** `unknown` when the re-point threw or had no handler. */
function movedSessionsBucket(moved: number | null): MovedSessionsBucket {
  if (moved === null) return 'unknown';
  if (moved <= 0) return '0';
  return moved === 1 ? '1' : '2+';
}

/** What runs an account's sign-in in a terminal: the CLI's own login, pointed at the account's home. */
export interface AccountLoginCommand {
  cliPath: string;
  args: readonly string[];
  env: Record<string, string>;
  /** Where the terminal starts, when not the user's home folder (an interactive sign-in). */
  cwd?: string;
}

export type AddKeyFileResult =
  | { ok: true; account: AgentAccount }
  | { ok: false; reason: 'unsupported' | 'unreadable' | 'no-keys' | 'duplicate' };

/**
 * Chooses the account each spawn runs on and keeps account folders ready. The one place spawns
 * ask; every spawn chokepoint passes the result into `CommandOptions.account`.
 */
export class AccountService {
  /**
   * Each account's run of usage reads that gave no windows for one reason: a repeat is not logged
   * again, and some reasons are reported only once they repeat (`REPORTED_WHEN_REPEATED`).
   */
  private readonly emptyUsageStreaks = new Map<string, EmptyUsageStreak>();

  /**
   * Each account's run of sign-in reads whose CLI run failed (`run-failed`), counted apart from
   * usage reads. Any answer, and any other reason, starts it again.
   */
  private readonly identityRunFailures = new Map<string, IdentityRunFailureStreak>();
  /** When each account was last checked after a failed background run or a stale usage read (epoch ms). */
  private readonly doubtChecks = new Map<string, number>();
  /** Each account's check turn while it runs, so every caller that overlaps shares one turn. */
  private readonly planChecks = new Map<string, Promise<'answered' | 'refused'>>();

  /**
   * How many sign-in reads have started, as a number for each one. The Accounts tab reads outside
   * the scheduler's queue, so two reads of one account can run at once. Both fail on one host out
   * of memory, and the number keeps them from counting as two in a row.
   */
  private identityReadsStarted = 0;

  /**
   * How many Sign in or Add account terminals ended for each agent in this run. `completeLogin`
   * adds one before its read, so a sign-in that reads back signed out still counts. With
   * `ownLoginReads` it says whether one ended since a row last read its own login
   * (`kangentic_sign_in`, Sentry DESKTOP-4R).
   */
  private readonly signInsEnded = new Map<string, number>();
  /** Each row's last read of its home that found its own login, in this run. */
  private readonly ownLoginReads = new Map<string, OwnLoginRead>();
  /** The agents whose outside sign-in was already counted this run, so each is counted once. */
  private readonly outsideSignInsCounted = new Set<string>();
  /**
   * Rows Add account made whose sign-in has not ended. The login watch can read such a row while
   * the terminal is still open, set it aside or name its login, and the end must still treat it as
   * a new row.
   */
  private readonly rowsBeingSignedIn = new Set<string>();
  /** Each set-aside row's last check of a listed login that cannot run, so repeats share one CLI run. */
  private readonly setAsideChecks = new Map<string, SetAsideCheck>();

  /** The agents the last checked list held, as saved. Undefined until read; null when nothing is saved. */
  private listedAgents: ListedAgent[] | null | undefined;
  /** This run's first CLI check for the tab, while it runs. */
  private tabCheck: Promise<void> | null = null;
  /** A CLI check finished in this run, so the tab's list is the live one. */
  private tabChecked = false;

  constructor(private readonly dependencies: AccountServiceDependencies) {}

  private nowMs(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private nowSeconds(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  /**
   * Whether the agent's list follows the global order mode. An agent that reports no usage has no
   * reset to sort by, so its list is always the user's order, and a drag or Switch to on it leaves
   * the mode alone. An agent with no registered adapter keeps following the mode.
   */
  followsOrderMode(agent: string): boolean {
    const adapter = this.dependencies.getAdapter(agent);
    return adapter === undefined || adapterReportsUsage(adapter);
  }

  /**
   * The agent's accounts in run order: Automatic re-sorts by reset, Manual keeps positions. Under
   * Automatic the account Switch to picked stays first while it has room (task #1279), so the
   * follower, the spawn chooser, the continuation and the tab's Active row all keep the pick. Once
   * it has none (at its limit, refused, signed out or gone) the pick is dropped, not skipped, so
   * the account does not jump back to the top when its window resets: Automatic order resumes.
   * The agent's own login the user removed (task #1347) is not among them.
   */
  ordered(agent: string): AgentAccount[] {
    const accounts = this.listedFor(agent);
    const mode = this.dependencies.readConfig().orderMode;
    if (mode !== 'automatic' || !this.followsOrderMode(agent)) return accounts;
    const nowSeconds = this.nowSeconds();
    const sorted = automaticOrder(accounts, nowSeconds);
    const pickedId = this.dependencies.repository.pickedFor(agent);
    if (pickedId === null) return sorted;
    const picked = sorted.find((account) => account.id === pickedId);
    if (!picked || !hasRoom(picked, nowSeconds)) {
      if (this.dependencies.repository.clearPick(agent)) {
        console.info(`[ACCOUNTS] The account Switch to picked for ${agent} can no longer run; Automatic order resumes`);
      }
      return sorted;
    }
    return [picked, ...sorted.filter((account) => account.id !== pickedId)];
  }

  /** The agent's rows in position order, less its own login when the user removed it (task #1347). */
  private listedFor(agent: string): AgentAccount[] {
    return this.dependencies.repository.listForAgent(agent).filter((account) => !isHiddenAccount(account));
  }

  /** The agent's own login (`default`) row, listed or removed (task #1347). */
  private ownLoginRow(agent: string): AgentAccount | undefined {
    return this.dependencies.repository.listForAgent(agent).find((account) => account.kind === 'default');
  }

  /** Lists a removed own login again (task #1347). Nothing for a row that is listed. */
  private revealIfHidden(account: AgentAccount, why: string): void {
    if (!isHiddenAccount(account)) return;
    this.dependencies.repository.reveal(account.id);
    console.info(`[ACCOUNTS] The removed own login of ${account.agent} ${why}; it is listed again`);
  }

  /**
   * Lists the agent's own login again once nothing else is listed (task #1347): it is then what the
   * agent runs on, and a card with no row would leave the user nothing to sign in with.
   */
  private revealOwnLoginWhenAlone(agent: string): void {
    if (this.listedFor(agent).length > 0) return;
    const own = this.ownLoginRow(agent);
    if (own) this.revealIfHidden(own, 'is its only account again');
  }

  /** Where Kangentic keeps a new folder account for `agent`. */
  nextFolderPath(agent: string): string {
    const base = path.join(accountsRootOf(this.dependencies.configDir), agent);
    let index = 2;
    while (fs.existsSync(path.join(base, String(index)))) index += 1;
    return path.join(base, String(index));
  }

  /**
   * Makes the next free folder for a new account of `agent` and returns it. The folder is created
   * here, synchronously and without `recursive`, so two calls that overlap can never be handed
   * the same one: the second finds it taken and moves on.
   */
  private reserveFolder(agent: string): string {
    const base = path.join(accountsRootOf(this.dependencies.configDir), agent);
    fs.mkdirSync(base, { recursive: true });
    for (let index = 2; ; index += 1) {
      const folderPath = path.join(base, String(index));
      try {
        fs.mkdirSync(folderPath);
        return folderPath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  /**
   * Make sure an agent that supports accounts has its `default` row, so the list always shows
   * what the user already has as #1: the CLI's own login, or for a key-file agent whatever it
   * runs on with no key file. Idempotent.
   */
  ensureDefaultAccount(agent: string): AgentAccount | null {
    const adapter = this.dependencies.getAdapter(agent);
    if (!adapter?.accounts) return null;
    return this.ownLoginRow(agent) ?? this.dependencies.repository.insert({ agent, kind: 'default' });
  }

  /**
   * Refreshes a folder account's links and copies (before each spawn). A conversation-bearing
   * link that cannot be made marks the account `link-failed`, so it is skipped. A `replaced` row
   * keeps its status. It takes no session either way, and `link-failed` would make its login, which
   * its home does not hold, read as one to reconcile again on every pass.
   */
  async refreshFolder(account: AgentAccount): Promise<boolean> {
    const adapter = this.dependencies.getAdapter(account.agent);
    const support = adapter?.accounts;
    if (!support || support.kind !== 'folder' || !account.folderPath) return false;
    const report = await provisionAccountFolder({
      accountFolder: account.folderPath,
      defaultHome: support.defaultHome(),
      entries: support.sharedEntries,
      accountDataSubfolder: support.accountDataSubfolder,
      knownHomes: {
        builtinHome: support.builtinHome?.(),
        accountsRoot: accountsRootOf(this.dependencies.configDir),
      },
    });
    for (const problem of report.problems) {
      const reportable = REPORTABLE_FOLDER_PROBLEM[problem.code];
      if (!reportable) continue;
      // Fixed words only: the entry's name, what stood there and where a link pointed, as a
      // class. The detail holds the user's folder paths. The shape is the reason, so a file and
      // a link in one run each latch their own report.
      this.reportProblem(reportable, account.agent, {
        entry: problem.entry,
        blocksAccount: report.conversationLinkFailed,
        ...(problem.shape ? { reason: problem.shape, shape: problem.shape } : {}),
        ...(problem.linkTarget ? { link_target: problem.linkTarget } : {}),
        default_home: this.defaultHomeOrigin(account.agent),
      });
    }
    if (report.historyPrivate !== account.historyPrivate) {
      this.dependencies.repository.setHistoryPrivate(account.id, report.historyPrivate);
    }
    if (report.conversationLinkFailed) {
      if (account.status !== 'replaced') this.dependencies.repository.updateStatus(account.id, 'link-failed');
      return false;
    }
    if (account.status === 'link-failed') this.dependencies.repository.updateStatus(account.id, 'ok');
    return true;
  }

  private envFor(account: AgentAccount, adapter: AgentAdapter): Record<string, string> | null {
    const support = adapter.accounts;
    if (!support || account.kind === 'default') return {};
    if (account.kind === 'folder' && support.kind === 'folder' && account.folderPath) {
      return support.accountEnv(account.folderPath, support.defaultHome());
    }
    if (account.kind === 'key-file' && support.kind === 'key-file' && account.keyFilePath) {
      const keys = readKeyFile(account.keyFilePath, support.keyEnvVars);
      if (!keys) return null;
      return support.envFileVar ? { ...keys.values, [support.envFileVar]: account.keyFilePath } : keys.values;
    }
    return null;
  }

  /** Sends an account problem to error reporting, when this service was given a reporter. */
  reportProblem(problem: AccountProblem, agent: string, facts?: AccountProblemFacts, error?: unknown, tags?: AccountProblemTags): void {
    try {
      this.dependencies.reportProblem?.(problem, agent, facts, error, tags);
    } catch {
      // Reporting never breaks what it reports on.
    }
  }

  /**
   * A session on `accountId` started and its CLI said it is not signed in. The account is marked
   * signed out, so the next spawn passes over it and its row offers Sign in. For an agent whose
   * accounts are unproven it is also reported: the CLI may not have read the login Kangentic did.
   */
  noteSessionNotSignedIn(accountId: string): void {
    const account = this.dependencies.repository.getById(accountId);
    if (!account || account.kind !== 'folder' || account.status !== 'ok') return;
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    this.dependencies.repository.updateStatus(accountId, 'signed-out');
    this.changed();
    if (support?.kind === 'folder' && support.unproven) this.reportProblem('session-not-signed-in', account.agent);
  }

  /**
   * The provider refused a turn on `accountId` for the account itself (task #1278): its plan
   * lapsed, its organization no longer allows it, it is on hold. The account is marked, so it reads
   * `no-subscription` and no spawn, Automatic order or Switch to picks it, whatever a sign-in read
   * that still reports the old plan says. The first refusal is logged and reported (the code as a
   * tag, never the provider's words), and a check turn runs at once for those words: a refused one
   * costs nothing, and one that is answered clears the mark again.
   */
  notePlanRefused(accountId: string, rawCode: string): void {
    // The code is a tag and a latch key: whitespace around a hook's value must not split either.
    const code = rawCode.trim();
    const account = this.dependencies.repository.getById(accountId);
    if (!account || account.kind === 'key-file') return;
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    if (support?.kind !== 'folder') return;
    if (!this.applyRefusal(accountId, null)) return;
    console.warn(`[ACCOUNTS] The provider refused account ${accountId} (${code}); it takes no session until a check turn is answered`);
    this.reportProblem('plan-refused', account.agent, { reason: code.replace(/_/g, '-') }, undefined, { error_code: code });
    // The check only fills in the provider's words; the 15-minute pass checks again.
    void this.checkInBackground(accountId, 'after_refusal');
  }

  /**
   * Runs one short turn on the account to learn whether the provider takes it again (task #1278):
   * Try again on its row, the 15-minute pass while it is marked, a refused turn, a failed
   * background run. Calls that overlap for one account share one turn. Answered: the mark is
   * cleared, the sign-in is read again, and the change listener lets a session waiting on it move.
   * Refused: it is marked (or stays marked) with the provider's words. Throws `PlanCheckError` when
   * the run gave no answer, which changes nothing. An account the adapter cannot check, or whose CLI
   * runs where its home does not reach, has only its sign-in read again.
   */
  checkPlan(accountId: string): Promise<'answered' | 'refused'> {
    const running = this.planChecks.get(accountId);
    if (running) return running;
    const check = this.runPlanCheck(accountId).finally(() => {
      this.planChecks.delete(accountId);
    });
    this.planChecks.set(accountId, check);
    return check;
  }

  /** `checkPlan`'s one turn, for the one caller that holds no turn for the account already. */
  private async runPlanCheck(accountId: string): Promise<'answered' | 'refused'> {
    const account = this.dependencies.repository.getById(accountId);
    if (!account) return 'refused';
    // The own login the user removed (task #1347) runs no check turn: a passing one would not list
    // it again, and the turn would spend the user's plan on a login they took off the list.
    if (isHiddenAccount(account)) return account.refusedAt ? 'refused' : 'answered';
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    const cliPath = support?.kind === 'folder' && support.checkPlan && account.kind !== 'key-file'
      ? await this.dependencies.resolveCliPath?.(account.agent)
      : null;
    const remote = account.kind === 'folder' && (await this.usesRemoteTarget(account.agent));
    if (!support || support.kind !== 'folder' || !support.checkPlan || !cliPath || remote) {
      // No check turn reaches this account, so the sign-in read decides alone. It cannot clear a
      // mark, which is why an adapter that recognizes a refusal also runs `checkPlan`.
      const read = await this.refreshIdentity(accountId);
      return read?.status === 'ok' ? 'answered' : 'refused';
    }
    const markedBefore = account.refusedAt;
    const check = await support.checkPlan(cliPath, account.folderPath);
    if (check.outcome === 'refused') {
      if (this.applyRefusal(accountId, check.text)) {
        // Found by a check, not a refused turn: a background run failed on it, or Try again on a
        // row that a sign-in read alone had said has no plan.
        console.warn(`[ACCOUNTS] A check turn found account ${accountId} refused; it takes no session until one is answered`);
      }
      return 'refused';
    }
    const markedNow = this.dependencies.repository.getById(accountId)?.refusedAt ?? null;
    // A refused turn marked the account while this check ran: the refusal is newer than the answer.
    if (markedNow !== null && markedNow !== markedBefore) return 'refused';
    this.dependencies.repository.clearRefusal(accountId);
    if (markedNow !== null) {
      console.info(`[ACCOUNTS] The provider answered a check turn on account ${accountId}; it takes sessions again`);
      // The change listener also lets a session waiting for an account that can take it move.
      this.changed();
    }
    // The turn was answered, so the account takes turns. The sign-in read writes the plan the row
    // shows again, and only a read that itself says there is no plan keeps it `no-subscription`.
    const after = await this.refreshIdentity(accountId);
    return after?.status === 'no-subscription' ? 'refused' : 'answered';
  }

  /**
   * Marks the account refused, with the provider's words when known, and tells the listeners.
   * True when the mark is new: the caller logs it, and the refusal listener has heard of it.
   */
  private applyRefusal(accountId: string, text: string | null): boolean {
    const newlyMarked = !this.dependencies.repository.getById(accountId)?.refusedAt;
    this.dependencies.repository.setRefusal(accountId, new Date(this.nowMs()).toISOString(), text);
    this.changed();
    if (newlyMarked) this.noteRefused(accountId);
    return newlyMarked;
  }

  /**
   * Something on an unmarked account looked like a plan that ran out, and one check turn tells
   * (tasks #1278, #1279). `failed-run`: a background run (a name, a condition check, a draft, an
   * answer) failed on it, and a run's own error text is not the provider's code. `stale-usage`: its
   * usage read came back `cache-stale`, which is how a lapsed plan's read looks, and nothing else
   * read while it is idle tells a lapsed plan from a working one. A refused account is marked, so
   * no spawn, Automatic order or follower picks it. At most one check per account per 15 minutes,
   * since an answered check is a short paid turn; a marked account is left to the scheduled pass.
   * Resolves once the check has answered or given none. Never rejects.
   */
  checkPlanWhenInDoubt(accountId: string, cause: 'failed-run' | 'stale-usage'): Promise<void> {
    return this.doubtCheck(accountId, cause).then(() => undefined);
  }

  /** `checkPlanWhenInDoubt`, resolving with what the check did (`DoubtCheckOutcome`). Never rejects. */
  private doubtCheck(accountId: string, cause: 'failed-run' | 'stale-usage'): Promise<DoubtCheckOutcome> {
    const account = this.dependencies.repository.getById(accountId);
    if (!account || account.refusedAt || account.kind === 'key-file') return Promise.resolve('skipped_marked');
    const nowMs = this.nowMs();
    const last = this.doubtChecks.get(accountId);
    if (last !== undefined && nowMs - last < DOUBT_CHECK_INTERVAL_MS) return Promise.resolve('skipped_recent');
    this.doubtChecks.set(accountId, nowMs);
    return this.checkInBackground(accountId, cause === 'failed-run' ? 'after_failed_run' : 'after_stale_usage');
  }

  /**
   * Waits for `work` at most `boundMs`, and resolves `timedOut` past that; the work goes on running
   * and nobody waits. Never rejects.
   */
  private waitBounded<Value>(work: Promise<Value>, boundMs: number, timedOut: Value): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<Value>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), boundMs);
      timer.unref?.();
    });
    return Promise.race([work, bound]).finally(() => clearTimeout(timer));
  }

  /**
   * Runs a check turn and settles once it has, with what it found. A check with no answer
   * (`PlanCheckError`) changes nothing and is not a defect; anything else is. Never rejects, so a
   * caller may leave it running.
   */
  private checkInBackground(accountId: string, stage: 'after_refusal' | 'after_failed_run' | 'after_stale_usage'): Promise<DoubtCheckOutcome> {
    return this.checkPlan(accountId).then(
      (outcome): DoubtCheckOutcome => (outcome === 'answered' ? 'answered_ok' : 'refused'),
      (error: unknown): DoubtCheckOutcome => {
        if (error instanceof PlanCheckError) {
          console.warn('[ACCOUNTS] A check turn gave no answer; the next pass checks again');
          return 'no_answer';
        }
        console.warn('[ACCOUNTS] A check turn failed:', error instanceof Error ? error.name : 'unknown');
        accountsReporter.report(error, { tags: { stage: `plan_check_${stage}` } });
        return 'failed';
      },
    );
  }

  /** Tells the refusal listener, which must never break the mark it is told about. */
  private noteRefused(accountId: string): void {
    try {
      this.dependencies.onRefused?.(accountId);
    } catch (error) {
      // The mark is already stored; the sessions on the account follow the order at the next read.
      console.warn('[ACCOUNTS] A refusal listener failed:', error instanceof Error ? error.name : String(error));
      accountsReporter.report(error, { tags: { stage: 'refusal_listener' } });
    }
  }

  /** How the agent's accounts are kept (`folder` or `key-file`), or null when it has none. */
  agentAccountKind(agent: string): AgentAccountSupport['kind'] | null {
    return this.dependencies.getAdapter(agent)?.accounts?.kind ?? null;
  }

  /** True when the CLI at `cliPath` runs where account folders do not reach (a WSL distro). */
  runsWhereHomesDoNotReach(agent: string, cliPath: string): Promise<boolean> {
    return this.usesRemoteTarget(agent, cliPath);
  }

  /** True when the agent's folder accounts were built without a real second account to run on. */
  isUnproven(agent: string): boolean {
    const support = this.dependencies.getAdapter(agent)?.accounts;
    return support?.kind === 'folder' && support.unproven === true;
  }

  private changed(): void {
    try {
      this.dependencies.onChanged?.();
    } catch (error) {
      console.warn('[ACCOUNTS] A change listener failed:', error);
    }
  }

  /** True when the agent's CLI runs where account folders do not reach. False when that cannot be told. */
  private async usesRemoteTarget(agent: string, knownCliPath?: string): Promise<boolean> {
    try {
      const answer = knownCliPath === undefined
        ? await this.dependencies.usesRemoteTarget?.(agent)
        : await this.dependencies.usesRemoteTarget?.(agent, knownCliPath);
      return answer ?? false;
    } catch {
      return false;
    }
  }

  /** One agent's card, from its saved rows. The live list and the saved one build it the same way. */
  private cardFor(
    adapter: AgentAdapter,
    support: AgentAccountSupport,
    unsupportedTarget: boolean,
    environment: NodeJS.ProcessEnv,
  ): AgentAccountsCard {
    const accounts = this.ordered(adapter.name);
    return {
      agent: adapter.name,
      kind: support.kind,
      accounts,
      activeAccountId: topAccountWithRoom(accounts, this.nowSeconds())?.id ?? null,
      reportsUsage: adapterReportsUsage(adapter),
      usageWindows: [...(support.usageWindows ?? [])],
      signInIsInteractive: support.kind === 'folder' && support.loginIsInteractive === true,
      switchMovesSessions: sessionsCanMove(support) === true,
      overrides: support.overridingCredentialEnvVars
        .filter((variable) => (environment[variable] ?? '').trim() !== '')
        .map((variable) => ({ variable, source: 'environment' as const })),
      unsupportedTarget,
    };
  }

  /** The agents the last checked list held, as saved, read from the dependency once. */
  private savedListedAgents(): ListedAgent[] | null {
    if (this.listedAgents === undefined) this.listedAgents = this.dependencies.readListedAgents?.() ?? null;
    return this.listedAgents;
  }

  /**
   * Saves the agents a checked list held, when they differ from what is saved. The copy in memory
   * moves only once the write lands, so a failed write is tried again by the next check.
   */
  private rememberListedAgents(cards: readonly AgentAccountsCard[]): void {
    const listed = cards.map((card) => ({ agent: card.agent, unsupportedTarget: card.unsupportedTarget }));
    if (JSON.stringify(listed) === JSON.stringify(this.savedListedAgents())) return;
    if (this.dependencies.saveListedAgents?.(listed) === false) return;
    this.listedAgents = listed;
  }

  /**
   * What Settings > Accounts lists (task #1202). Once this run's CLI check has landed it is the live
   * list. Before that it answers at once from the agents the last checked list held and their saved
   * rows and usage, starts the check, and pushes a change when the check lands. Detecting every
   * agent's CLI took 12 s after a restart, and the tab was blank all that time.
   */
  async listForTab(): Promise<AgentAccountsList> {
    // Removed accounts by name (task #1248): a task's artifact links still name the login they were published from.
    const removedNames = this.dependencies.repository.removedNames();
    if (this.tabChecked) return { cards: await this.cards(), checked: true, removedNames };
    this.tabCheck ??= this.cards().then(
      () => {
        this.tabChecked = true;
        this.tabCheck = null;
        this.changed();
      },
      (error: unknown) => {
        // The tab keeps the saved cards, and its next open checks again.
        this.tabCheck = null;
        accountsReporter.report(error, { tags: { stage: 'tab_list_check' } });
      },
    );
    return { cards: this.savedCards(), checked: false, removedNames };
  }

  /** The cards the last checked list held, from their saved rows. Writes nothing and starts no CLI. */
  private savedCards(): AgentAccountsCard[] {
    const environment = this.dependencies.environment?.() ?? process.env;
    return (this.savedListedAgents() ?? []).flatMap((listed) => {
      const adapter = this.dependencies.getAdapter(listed.agent);
      const support = adapter?.accounts;
      // An agent with no rows was never listed by this database, so it has nothing saved to show.
      if (!adapter || !support || this.dependencies.repository.listForAgent(listed.agent).length === 0) return [];
      return [this.cardFor(adapter, support, listed.unsupportedTarget, environment)];
    });
  }

  /** One card per installed agent that declares accounts, its accounts in run order. */
  async cards(): Promise<AgentAccountsCard[]> {
    const cards: AgentAccountsCard[] = [];
    const environment = this.dependencies.environment?.() ?? process.env;
    const adapters = (this.dependencies.listAdapters?.() ?? []).filter((adapter) => adapter.accounts);
    // Every agent's CLI is looked for at once. One after another, a list that has to probe them
    // waits out each probe in turn.
    const lookUpCliPath = this.dependencies.listCliPath ?? this.dependencies.resolveCliPath;
    const places = await Promise.all(adapters.map(async (adapter) => {
      const cliPath = lookUpCliPath ? await lookUpCliPath(adapter.name).catch(() => null) : null;
      return { cliPath, unsupportedTarget: cliPath ? await this.usesRemoteTarget(adapter.name, cliPath) : false };
    }));
    // The rows are written and read in adapter order, as before.
    for (const [index, adapter] of adapters.entries()) {
      const { cliPath, unsupportedTarget } = places[index];
      const support = adapter.accounts;
      if (!support || !cliPath) continue;
      this.ensureDefaultAccount(adapter.name);
      cards.push(this.cardFor(adapter, support, unsupportedTarget, environment));
    }
    this.rememberListedAgents(cards);
    return cards;
  }

  /**
   * Asks the CLI who is signed in to the account and stores the answer. A home that holds another
   * login than its row names is reconciled (`applyIdentity`), and any login two running rows name
   * is then set aside on one of them. A CLI that gives no answer changes nothing.
   */
  async refreshIdentity(accountId: string): Promise<AgentAccount | null> {
    const account = this.dependencies.repository.getById(accountId);
    if (!account) return null;
    const read = await this.readIdentity(account);
    if (read === 'skipped') return account;
    if (read === 'no-answer') return this.dependencies.repository.getById(accountId);
    await this.applyIdentity(account, read.identity, read.linked);
    this.reconcileDuplicateLogins(account.agent);
    this.changed();
    return this.dependencies.repository.getById(accountId);
  }

  /**
   * Asks the CLI who is signed in to an account's home. `skipped` where nothing can be read (no
   * folder support, no CLI, a CLI in WSL for a folder account); `no-answer` when the CLI gave none,
   * which is logged and changes nothing. An answer the adapter cannot read (`unreadable`) is
   * reported at once. A failed run is reported from the second in a row for the account, with how
   * it ended, as a usage read's is (Sentry DESKTOP-60). A folder account's links are refreshed
   * first, so `link-failed` is never overwritten by a good sign-in.
   */
  private async readIdentity(account: AgentAccount): Promise<{ identity: AccountIdentity; linked: boolean } | 'skipped' | 'no-answer'> {
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    if (!support || support.kind !== 'folder' || account.kind === 'key-file') return 'skipped';
    const cliPath = await this.dependencies.resolveCliPath?.(account.agent);
    if (!cliPath) return 'skipped';
    // A CLI in a WSL distro keeps its one login: a read there would answer for that login, not
    // for this folder, so a folder account is left as it was.
    if (account.kind === 'folder' && (await this.usesRemoteTarget(account.agent))) return 'skipped';
    const linked = account.kind === 'default' || (await this.refreshFolder(account));
    this.identityReadsStarted += 1;
    const readNumber = this.identityReadsStarted;
    const hostMark = this.hostGapMark();
    try {
      const identity = await support.identify(cliPath, account.folderPath);
      this.identityRunFailures.delete(account.id);
      return { identity, linked };
    } catch (error) {
      if (!(error instanceof IdentityReadError)) throw error;
      // No answer is not a signed-out answer: the account keeps the status it had. Marking it
      // signed out here parked a working account at the bottom of Automatic for days, since only
      // a sign-in read sets it back.
      console.warn(`[ACCOUNTS] Could not read who is signed in to a ${account.kind} account (${error.reason}); it keeps its status`);
      const hostGap = await this.hostGapOfTimeout(hostMark, error.runFailure);
      await this.noteIdentityReadFailed(account, error, readNumber, hostGap);
      return 'no-answer';
    }
  }

  private hostGapMark(): HostSchedulingGapMark | null {
    return this.dependencies.hostSchedulingGap?.mark() ?? null;
  }

  /**
   * For a CLI run that timed out: whether the pty host, which ran it, wrote a `process not
   * scheduled` line since `mark`. Null for any other ending, which the host's scheduling cannot
   * explain. Asked `hostGapSettleMs` after the timeout: on a hidden Mac the watchdog is unscheduled
   * too, and its line and the late timeout land in no fixed order once the host runs again.
   */
  private async hostGapOfTimeout(mark: HostSchedulingGapMark | null, runFailure: ExecRunFailure | null): Promise<HostSchedulingGap | null> {
    if (runFailure?.kind !== 'timeout') return null;
    const source = this.dependencies.hostSchedulingGap;
    if (!source || !mark) return 'unknown';
    const settleMs = this.dependencies.hostGapSettleMs ?? HOST_STDERR_SETTLE_MS;
    if (settleMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, settleMs).unref?.());
    return source.since(mark);
  }

  /**
   * Counts a streak due a report in place of that report, and returns true, when every read in it
   * timed out while the host was not scheduled. The first such call counts it, and later ones send
   * nothing. False, with nothing counted, for any other streak.
   */
  private countInPlaceOfReport(problem: AccountProblem, agent: string, streak: HostGapStreak): boolean {
    if (streak.hostGapReads !== streak.reads) return false;
    if (!streak.counted) {
      streak.counted = true;
      this.dependencies.countProblem?.(problem, agent, 'run_timed_out_host_not_scheduled');
    }
    return true;
  }

  /** True when the stored row is marked refused or reads no plan now, as a check that refused leaves it. */
  private isMarkedRefused(accountId: string): boolean {
    const stored = this.dependencies.repository.getById(accountId);
    if (!stored) return false;
    return stored.refusedAt !== null || stored.status === 'no-subscription';
  }

  /**
   * Reports a sign-in read that gave no answer. An answer the adapter cannot read is a CLI format
   * change, reported on the first read with the answer's shape and length and the CLI's version, never
   * its text (Sentry DESKTOP-60). A failed run waits for the second in a row, as a usage
   * read's does, and carries the same tags saying how it ended. A failed read that started before
   * the last counted one ended is not counted again: both failed at the same moment.
   */
  private async noteIdentityReadFailed(
    account: AgentAccount,
    error: IdentityReadError,
    readNumber: number,
    hostGap: HostSchedulingGap | null,
  ): Promise<void> {
    const facts = { kind: account.kind, reason: error.reason };
    if (error.reason !== 'run-failed') {
      this.identityRunFailures.delete(account.id);
      this.reportProblem('identity-read-failed', account.agent, facts, undefined, {
        ...(error.output ? { output_shape: error.output.shape, output_length: error.output.length } : {}),
        agent_cli_version: await this.cliVersionTagOf(account.agent),
      });
      return;
    }
    const previous = this.identityRunFailures.get(account.id);
    if (previous && readNumber <= previous.countedThrough) return;
    const streak: IdentityRunFailureStreak = {
      reads: (previous?.reads ?? 0) + 1,
      countedThrough: this.identityReadsStarted,
      hostGapReads: (previous?.hostGapReads ?? 0) + (hostGap === 'yes' ? 1 : 0),
      counted: previous?.counted ?? false,
    };
    this.identityRunFailures.set(account.id, streak);
    if (streak.reads < REPORTED_REPEATS) return;
    if (this.countInPlaceOfReport('identity-read-failed', account.agent, streak)) return;
    const tags = await this.runFailedTags(account.agent, error.runFailure, hostGap);
    this.reportProblem('identity-read-failed', account.agent, facts, error.cause, tags);
  }

  /**
   * Stores what a sign-in read found in `account`'s home. A home whose login is no longer the one
   * its row names is reconciled (`decideIdentity`) so that no login is listed twice and none is
   * dropped: the replaced login stays listed, set aside (`replaced`), one Sign in away.
   */
  private async applyIdentity(snapshot: AgentAccount, identity: AccountIdentity, linked: boolean): Promise<void> {
    const repository = this.dependencies.repository;
    // The row as it is now, not as it was before the CLI run: two reads of one home can overlap
    // (the tab's refresh and a turn end's check), and the second must see what the first wrote,
    // or both decide `to-new` and the replaced login is listed twice. Everything from here to the
    // first write runs with no await, so the second read always lands after the first's writes.
    const account = repository.getById(snapshot.id);
    if (!account) return;
    const status = statusFor(linked, identity);
    const found = loginFromRead(identity);
    if (!identity.signedIn || !found.email) {
      // Signed out, or signed in with no email to compare (an API key): nothing names another
      // login. A signed-out answer keeps the email the row had, so the row still says whose it was.
      this.noteStatusDrop(account, status);
      const keepsReplaced = account.status === 'replaced' && identity.signedIn;
      repository.updateIdentity(account.id, {
        email: account.email,
        orgId: account.orgId,
        plan: identity.signedIn ? identity.plan : account.plan,
        status: keepsReplaced ? 'replaced' : status,
      });
      return;
    }
    const agentAccounts = repository.listForAgent(account.agent);
    // A row whose sign-in is still open takes no listed login. The end of the sign-in decides.
    const mayTakeListed = status === 'ok' && !this.rowsBeingSignedIn.has(account.id);
    const rawDecision = decideIdentity(account, agentAccounts, found, mayTakeListed);
    // A user with one account sees no change anywhere: their list is whatever their CLI is signed
    // in to, as before accounts, so a new login there is the row's new login and adds no row.
    const decision: IdentityDecision = rawDecision.kind === 'to-new' && agentAccounts.length < 2 ? { kind: 'first-read' } : rawDecision;
    const takeFound = (rowId: string): void => {
      repository.updateIdentity(rowId, { email: found.email, orgId: found.orgId, plan: identity.plan, status });
    };
    // The own login the user removed (task #1347) stays hidden while its home holds that login, or
    // a login another row lists. It is listed again in three cases:
    // - Its row takes another login: one no row names (`first-read`, `unchanged`, `to-new`), or one
    //   named by a row that cannot run (`merged`).
    // - Another row's home takes the removed login (`already-listed` or `to-listed` naming the
    //   hidden row). That home's sessions now run as it.
    // - Another row takes the login the hidden row named (`merged`) and hands it its own old one,
    //   which the user never removed.
    const newLogin = 'took another login';
    const loginSignedInElsewhere = (listedId: string): void => {
      const listed = repository.getById(listedId);
      if (listed) this.revealIfHidden(listed, 'was signed in to another account\'s home');
    };
    switch (decision.kind) {
      case 'unchanged':
      case 'first-read': {
        this.noteOwnLoginRead(account);
        this.noteStatusDrop(account, status);
        // A one-account agent's home took another login (`first-read`): a refusal was the old one's.
        if (account.email && !sameLogin(loginOf(account), found)) {
          repository.clearRefusal(account.id);
          this.revealIfHidden(account, newLogin);
        }
        // A removed own login whose row names none was last read holding none of its own, so this
        // one is new. A row never read (`ok`) may hold the very login the user removed.
        if (!account.email && account.status !== 'ok') this.revealIfHidden(account, newLogin);
        // The email as the CLI spells it now, and an org id a row from before them did not have.
        repository.updateIdentity(account.id, { email: found.email, orgId: found.orgId ?? account.orgId, plan: identity.plan, status });
        // A row set aside whose login is back in its home: its sessions run as it again.
        if (account.status === 'replaced') this.repointSessions(account.id, account.id);
        return;
      }
      case 'still-replaced':
        // Already set aside for this login: nothing is written or reported again.
        this.repointSessions(account.id, decision.listedId);
        return;
      case 'already-listed':
        this.setAside(account, NO_LOGIN);
        this.noteIdentityChanged(account, 'already-listed');
        loginSignedInElsewhere(decision.listedId);
        this.repointSessions(account.id, decision.listedId);
        return;
      case 'to-listed': {
        // The row keeps the login it named, set aside; the login its home holds now is the other
        // row's, and the sessions in this home run as that row.
        repository.updateStatus(account.id, 'replaced');
        repository.clearUsage(account.id);
        loginSignedInElsewhere(decision.listedId);
        // Re-pointed before the report, so it says how many live sessions followed the login.
        const moved = this.repointSessions(account.id, decision.listedId);
        const facts = await this.identityChangeFacts(account, found, moved, decision.listedId);
        if (this.isOutsideSignInWhileAway(account, facts)) {
          console.warn(`[ACCOUNTS] The login in a ${account.kind} account's home of ${account.agent} changed (to-listed) while the app was away`);
          if (!this.outsideSignInsCounted.has(account.agent)) {
            this.outsideSignInsCounted.add(account.agent);
            this.dependencies.countProblem?.('identity-changed', account.agent, 'outside_sign_in_while_away');
          }
          return;
        }
        this.noteIdentityChanged(account, 'to-listed', facts);
        return;
      }
      case 'merged': {
        // The row that named the new login takes the replaced one instead.
        const listed = repository.getById(decision.replacedId);
        takeFound(account.id);
        repository.clearUsage(account.id);
        // The refusal was the old login's. The new login keeps its own (task #1278), whichever row it
        // is on, until a check turn is answered.
        repository.clearRefusal(account.id);
        if (listed?.refusedAt) repository.setRefusal(account.id, listed.refusedAt, listed.refusalText);
        // A removed own login is kept on no row (task #1347): the set-aside row takes no login.
        const handedLogin = isHiddenAccount(account) ? NO_LOGIN : loginOf(account);
        this.setAside({ id: decision.replacedId, plan: account.plan }, handedLogin);
        this.revealIfHidden(account, newLogin);
        // A removed own login's row now names a login the user never removed.
        if (listed && handedLogin.email) this.revealIfHidden(listed, 'was handed another account\'s old login');
        const moved = this.repointSessions(account.id, account.id);
        // Sessions still open in the listed row's home ran as this login. A row that was already
        // set aside for another login has its sessions on that login's row, where they stay.
        if (listed && listed.status !== 'replaced') this.repointSessions(listed.id, account.id);
        // The set-aside row is read after `setAside`, which rewrites its login and status, never
        // its kind or folder.
        this.noteIdentityChanged(account, 'merged', await this.identityChangeFacts(account, found, moved, decision.replacedId));
        return;
      }
      case 'to-new': {
        takeFound(account.id);
        repository.clearUsage(account.id);
        // The refusal was the old login's; this one has not been refused (task #1278). The row that
        // keeps the old login starts unmarked too: it is set aside, and a refused turn marks it again.
        repository.clearRefusal(account.id);
        // A removed own login is not kept on a row of its own: the user took it off the list.
        if (isHiddenAccount(account)) this.revealIfHidden(account, newLogin);
        else await this.keepReplacedLogin(account);
        const moved = this.repointSessions(account.id, account.id);
        this.noteIdentityChanged(account, 'to-new', await this.identityChangeFacts(account, found, moved, null));
        return;
      }
    }
  }

  /**
   * The login a home held before it was replaced by one no row names: it moves to a new row with a
   * folder of its own, set aside (`replaced`), so its Sign in lands there and never replaces the
   * login the home holds now. Nothing on disk is moved or deleted.
   */
  private async keepReplacedLogin(previous: AgentAccount): Promise<void> {
    const support = this.dependencies.getAdapter(previous.agent)?.accounts;
    if (!support || support.kind !== 'folder') return;
    const folderPath = this.reserveFolder(previous.agent);
    const kept = this.dependencies.repository.insert({
      agent: previous.agent,
      kind: 'folder',
      folderPath,
      email: previous.email,
      orgId: previous.orgId,
      plan: previous.plan,
      status: 'replaced',
    });
    try {
      await this.refreshFolder(kept);
    } catch (error) {
      // The row stays listed either way; its links are made again before its sign-in and each spawn.
      this.reportProblem('folder-link-failed', previous.agent, { threw: true, kind: 'folder' }, error);
    }
  }

  /**
   * Sets a row aside (`replaced`) naming `login`, the login it keeps, or none, and forgets its
   * usage and any refusal mark (task #1278), which were read for a login it no longer runs as. A
   * mark kept here would stay on whatever login its home takes next.
   */
  private setAside(row: Pick<AgentAccount, 'id' | 'plan'>, login: LoginIdentity): void {
    this.dependencies.repository.updateIdentity(row.id, { email: login.email, orgId: login.orgId, plan: row.plan, status: 'replaced' });
    this.dependencies.repository.clearUsage(row.id);
    this.dependencies.repository.clearRefusal(row.id);
  }

  /** Logs a working row that a sign-in read found no longer working. */
  private noteStatusDrop(account: AgentAccount, status: AgentAccountStatus): void {
    if (account.status === 'ok' && status !== 'ok') console.warn(`[ACCOUNTS] A ${account.kind} account of ${account.agent} is now ${status}`);
  }

  /**
   * Logs and reports a home whose login changed, with how it was reconciled and never the email.
   * `account` is the row as it was before the read wrote anything, so `previous_status` says
   * whether it was running (`ok`: a duplicate the list kept) or signed out (a home signed in later).
   */
  private noteIdentityChanged(account: AgentAccount, change: IdentityChangeKind, extra: AccountProblemFacts = {}): void {
    console.warn(`[ACCOUNTS] The login in a ${account.kind} account's home of ${account.agent} changed (${change})`);
    this.reportProblem('identity-changed', account.agent, {
      kind: account.kind,
      change,
      default_home: this.defaultHomeOrigin(account.agent),
      previous_status: account.status,
      ...extra,
    });
  }

  /** A read of `account`'s home found the row's own login: noted for the next change's report. */
  private noteOwnLoginRead(account: AgentAccount): void {
    this.ownLoginReads.set(account.id, { atMs: this.nowMs(), signInsEnded: this.signInsEnded.get(account.agent) ?? 0 });
  }

  /**
   * What a `to-listed`, `merged` or `to-new` report says beyond how the home was reconciled, each a
   * fixed word (Sentry DESKTOP-4R, where a Mac's default home took a folder account's login and the
   * event could not say whether a user's `/login` or a folder account's own process put it there):
   * - `moved_sessions`: the live sessions on the home that were re-pointed, `0`, `1` or `2+`.
   * - `kangentic_sign_in`: whether a Kangentic Sign in or Add account ended since the row's last
   *   read found its own login.
   * - `since_own_read`: how long ago that read was.
   * - `listed_kind` and `listed_home_holds`: the kind of the row that named the login the home now
   *   holds, and whether that row's own home still records it (`yes` is one login in two homes, a
   *   copy). For `merged` that row is the one that could not run, which this change has just set
   *   aside with the replaced login. Only when such a row exists (`listedId`), read with no CLI run.
   */
  private async identityChangeFacts(
    account: AgentAccount,
    found: LoginIdentity,
    moved: number | null,
    listedId: string | null,
  ): Promise<AccountProblemFacts> {
    const ownRead = this.ownLoginReads.get(account.id);
    const signInsNow = this.signInsEnded.get(account.agent) ?? 0;
    const facts: AccountProblemFacts = {
      moved_sessions: movedSessionsBucket(moved),
      kangentic_sign_in: signInsNow > (ownRead?.signInsEnded ?? 0) ? 'yes' : 'no',
      since_own_read: sinceOwnReadBucket(ownRead ? Math.max(0, this.nowMs() - ownRead.atMs) : null),
    };
    const listed = listedId ? this.dependencies.repository.getById(listedId) : null;
    if (!listed) return facts;
    // Never rejects: `readHomeIdentity` answers null for a home file it cannot read.
    const listedHomeLogin = await this.homeLoginOf(listed);
    if (listedHomeLogin === null) return { ...facts, listed_kind: listed.kind, listed_home_holds: 'unknown' };
    return { ...facts, listed_kind: listed.kind, listed_home_holds: sameLogin(listedHomeLogin, found) ? 'yes' : 'no' };
  }

  /**
   * True for a `to-listed` change that is a sign-in outside Kangentic (Sentry DESKTOP-4R): the
   * agent keeps each home's login apart (`homeLoginsKeptApart`), no Kangentic Sign in or Add
   * account ran since the row last read its own login, the listed row's home still holds the login
   * (a copy, not a move), and no Kangentic window held the focus from
   * `OUTSIDE_SIGN_IN_FOCUS_MARGIN_MS` before that read until now. With no read of the row's own
   * login this run, there is no window to judge and it is reported.
   */
  private isOutsideSignInWhileAway(account: AgentAccount, facts: AccountProblemFacts): boolean {
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    if (support?.kind !== 'folder' || !support.homeLoginsKeptApart) return false;
    if (facts.kangentic_sign_in !== 'no' || facts.listed_home_holds !== 'yes') return false;
    const ownRead = this.ownLoginReads.get(account.id);
    if (!ownRead) return false;
    return this.dependencies.appUnfocusedSince?.(ownRead.atMs - OUTSIDE_SIGN_IN_FOCUS_MARGIN_MS) ?? false;
  }

  /**
   * Where the agent's default home came from, as a fixed word for a report (`DefaultHomeOrigin`):
   * `builtin`, `inherited`, `login-shell`, or `inherited-ignored` for one that named a Kangentic
   * account folder and was dropped at boot. Never the path.
   */
  private defaultHomeOrigin(agent: string): DefaultHomeOrigin {
    const support = this.dependencies.getAdapter(agent)?.accounts;
    const homeEnvVars = support?.kind === 'folder' ? support.homeEnvVars : [];
    return defaultHomeOrigin(agent, homeEnvVars, this.dependencies.environment?.() ?? process.env);
  }

  /** Re-points the home's live sessions; how many moved, or null when nothing could say (no handler, or it threw). */
  private repointSessions(homeAccountId: string, toAccountId: string): number | null {
    try {
      return this.dependencies.repointSessions?.(homeAccountId, toAccountId) ?? null;
    } catch (error) {
      // The list is already right; a session left on its old row only draws usage there.
      console.warn('[ACCOUNTS] Could not move sessions to the login their home holds:', error instanceof Error ? error.name : 'unknown');
      const agent = this.dependencies.repository.getById(homeAccountId)?.agent ?? 'unknown';
      // `reason` keys the latch (`problem:agent:reason`), so a thrown re-point is not dropped behind
      // an expected change reported earlier in the run, which carries no reason.
      this.reportProblem('identity-changed', agent, { stage: 'repoint', reason: 'repoint', default_home: this.defaultHomeOrigin(agent) }, error);
      return null;
    }
  }

  /**
   * Rows that name a login another running row names (a list written before this check): all but
   * one are set aside with no email, since the login they held before cannot be known. Returns
   * true when anything changed.
   */
  reconcileDuplicateLogins(agent: string): boolean {
    const repository = this.dependencies.repository;
    const accounts = repository.listForAgent(agent);
    const yielding = duplicateLoginRows(accounts);
    for (const account of yielding) {
      const kept = accounts.find((other) => other.id !== account.id && !yielding.includes(other) && sameLogin(loginOf(other), loginOf(account)));
      this.setAside(account, NO_LOGIN);
      this.noteIdentityChanged(account, 'duplicate');
      if (kept) this.repointSessions(account.id, kept.id);
    }
    if (yielding.length > 0) this.changed();
    return yielding.length > 0;
  }

  /**
   * The cheap check of an account's home: reads the login the CLI's own files record
   * (`readHomeIdentity`, no CLI run), and only when it is not the row's own login asks the CLI
   * (`refreshIdentity`) before anything changes. Run at each turn end and session end, when a
   * home's login file changes, on every scheduled pass, and at a spawn no account can run. A file
   * with no answer changes nothing.
   */
  async checkHomeIdentity(accountId: string): Promise<void> {
    const account = this.dependencies.repository.getById(accountId);
    if (!account || account.kind === 'key-file') return;
    const foundLogin = await this.homeLoginOf(account);
    if (!foundLogin) return;
    if (account.status !== 'replaced' && sameLogin(loginOf(account), foundLogin)) {
      this.noteOwnLoginRead(account);
      return;
    }
    if (account.status === 'replaced') {
      // Still set aside for the same listed login: nothing to ask the CLI. The home's file does not
      // say whether the login runs, so a listed row that cannot run is worth asking about.
      const agentAccounts = this.dependencies.repository.listForAgent(account.agent);
      const decision = decideIdentity(account, agentAccounts, foundLogin, !this.rowsBeingSignedIn.has(account.id));
      if (decision.kind === 'still-replaced') return;
      if (decision.kind === 'merged') {
        const listed = agentAccounts.find((other) => other.id === decision.replacedId);
        await this.checkSetAsideRow(accountId, JSON.stringify([foundLogin.email, foundLogin.orgId, decision.replacedId, listed?.status]));
        return;
      }
    }
    // Signed out rows are read too: a home signed in again outside Kangentic is noticed.
    await this.refreshIdentity(accountId);
  }

  /**
   * Asks the CLI whether a set-aside row may take a listed login, at most once per
   * `SET_ASIDE_RECHECK_MS` for one `question`. When the answer leaves the row set aside (no plan, or
   * no answer), the home's file still says the same, so every turn end and spawn would ask again.
   * Callers that overlap share the run. A read that must happen now calls `refreshIdentity` itself.
   */
  private checkSetAsideRow(accountId: string, question: string): Promise<void> {
    const last = this.setAsideChecks.get(accountId);
    if (last?.question === question && (last.endedAtMs === null || this.nowMs() - last.endedAtMs < SET_ASIDE_RECHECK_MS)) return last.running;
    const check: SetAsideCheck = { question, running: Promise.resolve(), endedAtMs: null };
    const forget = (): void => {
      if (this.setAsideChecks.get(accountId) === check) this.setAsideChecks.delete(accountId);
    };
    check.running = this.refreshIdentity(accountId).then(
      (after) => {
        check.endedAtMs = this.nowMs();
        if (after?.status !== 'replaced') forget();
      },
      (error: unknown) => {
        forget();
        throw error;
      },
    );
    this.setAsideChecks.set(accountId, check);
    return check.running;
  }

  /**
   * A usage read that gave no windows: the account keeps its last values, and the local log says
   * why each time the reason changes, so a read that keeps failing is one line, not one per pass.
   * Every reason is reported at once but three. A failed CLI run and a stale cache wait for a second
   * read in a row that gives the same (`REPORTED_WHEN_REPEATED`), each counted apart, since any other
   * answer starts the count again. A `no-cache` read on an account that never stored a reading is
   * the home before the CLI's first usage fetch (an API-key login, a CLI that has not shown its
   * usage yet), so it is logged and not reported: Sentry DESKTOP-4E took that state for a fault
   * and reported it on every launch. Once the account had a reading, losing the cache is reported.
   * A running session's report stores a reading too, so a stored reading does not prove an idle read
   * ever found a cache in the home. The report says which kind of reading the home had
   * (`reading_source`): `idle` when an idle read once found a cache there, `live` when only
   * sessions' reports were stored, `unknown` for a row whose history began before that was
   * recorded and that no idle read has stored since. Sentry
   * DESKTOP-4E's 0.73.1 `no-cache` event could not say which, nor the CLI's version. A `live` home
   * is still reported: measured on Claude Code 2.1.352 (Linux, task #1494), a subscription home
   * signed in fresh, with no cache, held one after the first `claude -p /usage` run. The read is
   * itself the first usage fetch, so a run that worked and left no cache is a fault in any home.
   *
   * A stale cache is also how a plan that ran out reads (task #1279), so it runs a check turn
   * first, at most once per 15 minutes (`checkPlanWhenInDoubt`). The read waits for it, up to
   * `STALE_READ_CHECK_WAIT_MS`: the refresher's queue and the follower after it then see the
   * account marked, never ranked on the reading it kept. The stale reading itself does not change
   * how the account ranks. A stale streak whose account is marked refused by then is the state the
   * check exists to find, so it is counted once and not reported. Otherwise the report says what
   * the check did (`plan_check`), since Sentry DESKTOP-4E could not tell a check that answered from
   * one skipped as recent or one still running.
   *
   * A read the adapter did not run because the CLI is too old for it (`cli-too-old`) is counted
   * once per streak and never reported: only the user's own update changes it.
   */
  private async noteEmptyUsageRead(
    account: AgentAccount,
    reason: EmptyUsageReadReason,
    failure: EmptyUsageReadError | null = null,
    hostGap: HostSchedulingGap | null = null,
  ): Promise<void> {
    const previous = this.emptyUsageStreaks.get(account.id);
    const continues = previous?.reason === reason;
    const streak: EmptyUsageStreak = {
      reason,
      reads: continues ? previous.reads + 1 : 1,
      hostGapReads: (continues ? previous.hostGapReads : 0) + (hostGap === 'yes' ? 1 : 0),
      counted: continues ? previous.counted : false,
    };
    this.emptyUsageStreaks.set(account.id, streak);
    if (streak.reads === 1) {
      console.warn(`[ACCOUNTS] A usage read for a ${account.kind} account of ${account.agent} gave no windows (${reason}); it keeps its last reading`);
    }
    if (reason === 'cli-too-old') {
      if (streak.reads === 1) this.dependencies.countProblem?.('usage-read-empty', account.agent, 'cli_too_old');
      return;
    }
    const planCheck = reason === 'cache-stale'
      ? await this.waitBounded<DoubtCheckOutcome>(this.doubtCheck(account.id, 'stale-usage'), STALE_READ_CHECK_WAIT_MS, 'pending')
      : null;
    if (REPORTED_WHEN_REPEATED.has(reason) && streak.reads < REPORTED_REPEATS) return;
    if (reason === 'no-cache' && account.lastUsageAt === null) return;
    if (reason === 'run-failed' && this.countInPlaceOfReport('usage-read-empty', account.agent, streak)) return;
    if (reason === 'cache-stale' && this.isMarkedRefused(account.id)) {
      if (!streak.counted) {
        streak.counted = true;
        this.dependencies.countProblem?.('usage-read-empty', account.agent, 'cache_stale_plan_refused');
      }
      return;
    }
    const tags = await this.emptyUsageTags(account, reason, failure, hostGap, planCheck);
    this.reportProblem('usage-read-empty', account.agent, { kind: account.kind, reason }, failure?.cause, tags);
  }

  /**
   * What an empty read's report says beside its reason, as fixed words. Each is here because a
   * Sentry DESKTOP-4E event had no way to say it: how a failed run ended (a timeout, an offline
   * moment and a CLI too old for a flag looked the same), how old a stale cache was (one that never
   * refreshes, or one that missed a pass), and the CLI's version (a plan whose windows are all null
   * could not be told from a release that changed what it writes), what the plan check after a
   * stale read did, and for a missing cache whether an idle read had ever found one in the home
   * (`reading_source`: a home whose readings all came from live reports, or a cache that went). A
   * reason that names its own cause has no tags, and looks up no version.
   */
  private async emptyUsageTags(
    account: AgentAccount,
    reason: EmptyUsageReadReason,
    failure: EmptyUsageReadError | null,
    hostGap: HostSchedulingGap | null,
    planCheck: DoubtCheckOutcome | null,
  ): Promise<AccountProblemTags> {
    switch (reason) {
      case 'run-failed':
        return this.runFailedTags(account.agent, failure?.runFailure ?? null, hostGap);
      case 'cache-stale':
        return {
          cache_age: failure?.cacheAge ?? 'unknown',
          ...(planCheck !== null ? { plan_check: planCheck } : {}),
          agent_cli_version: await this.cliVersionTagOf(account.agent),
        };
      case 'no-windows':
        return { agent_cli_version: await this.cliVersionTagOf(account.agent) };
      case 'no-cache':
        return {
          // The row's `usage_source`, with a reading of unknown origin sent as `unknown`.
          reading_source: this.dependencies.repository.usageSourceOf(account.id) ?? 'unknown',
          agent_cli_version: await this.cliVersionTagOf(account.agent),
        };
      default:
        return {};
    }
  }

  /**
   * What a failed CLI run's report says, for a usage read and a sign-in read alike: how the run
   * ended (`unknown` when the adapter did not say), its exit code for an `exit_code`, and the CLI's
   * version, since a CLI too old for a flag fails every run. A timeout adds `host_gap`: whether the
   * pty host, which ran the CLI, wrote a `process not scheduled` line during the run.
   */
  private async runFailedTags(agent: string, runFailure: ExecRunFailure | null, hostGap: HostSchedulingGap | null): Promise<AccountProblemTags> {
    return {
      run_failure: runFailure?.kind ?? 'unknown',
      ...(runFailure?.kind === 'exit_code' ? { run_exit: exitCodeTag(runFailure.exitCode) } : {}),
      ...(hostGap !== null ? { host_gap: hostGap } : {}),
      agent_cli_version: await this.cliVersionTagOf(agent),
    };
  }

  /** The agent CLI's version as detection read it, as a tag: `unknown` when nothing can say. */
  private async cliVersionTagOf(agent: string): Promise<string> {
    try {
      return cliVersionTag(await this.dependencies.resolveCliVersion?.(agent));
    } catch {
      // report-ok: the version is one tag on a report that is being sent either way, and it reads
      // `unknown` without it.
      return cliVersionTag(null);
    }
  }

  /**
   * Reads an account's usage with no session running on it (`readIdleUsage`) and stores it. False
   * when the adapter has no such read or it gave no windows; the account then keeps its last
   * values, and a read that gave none is logged and reported (a failed CLI run and a stale cache
   * from the second read in a row).
   */
  async refreshUsage(accountId: string): Promise<boolean> {
    const account = this.dependencies.repository.getById(accountId);
    if (!account || account.kind === 'key-file') return false;
    // The own login the user removed (task #1347) has no row to show a reading on.
    if (isHiddenAccount(account)) return false;
    // A `replaced` row's home holds another login, whose usage is not this row's. A login the CLI
    // says has no subscription (an API key) has no plan windows to read.
    if (account.status === 'signed-out' || account.status === 'not-found' || account.status === 'replaced' || account.status === 'no-subscription') {
      console.debug(`[ACCOUNTS] Usage read skipped: a ${account.kind} account is ${account.status}`);
      return false;
    }
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    if (!support || support.kind !== 'folder' || !support.readIdleUsage) return false;
    const cliPath = await this.dependencies.resolveCliPath?.(account.agent);
    if (!cliPath) return false;
    if (account.kind === 'folder' && (await this.usesRemoteTarget(account.agent))) return false;
    let windows: RateLimitWindow[] | null;
    // Only a reading that says which windows the account lacks replaces that set.
    let absentWindowIds: string[] | undefined;
    let fetchedAtMs: number | null = null;
    const hostMark = this.hostGapMark();
    try {
      const reading = await support.readIdleUsage(cliPath, account.folderPath);
      if (reading && !Array.isArray(reading)) {
        windows = reading.windows;
        absentWindowIds = reading.absentWindowIds;
        fetchedAtMs = reading.fetchedAtMs ?? null;
      } else {
        windows = reading;
      }
    } catch (error) {
      if (error instanceof EmptyUsageReadError) {
        const hostGap = await this.hostGapOfTimeout(hostMark, error.runFailure);
        await this.noteEmptyUsageRead(account, error.reason, error, hostGap);
        return false;
      }
      if (!(error instanceof UnreadableUsageError)) throw error;
      // The CLI ran and answered, in a shape the adapter does not know.
      this.emptyUsageStreaks.delete(accountId);
      this.reportProblem('usage-read-unreadable', account.agent, { keys: error.keys });
      return false;
    }
    // An empty list would replace good windows with none and still stamp the read as fresh.
    if (!windows || windows.length === 0) {
      await this.noteEmptyUsageRead(account, windows ? 'no-windows' : 'no-answer');
      return false;
    }
    // From here the run worked, whatever becomes of its reading.
    this.emptyUsageStreaks.delete(accountId);
    // The reading is the login the home holds now. When that is not the row's own login (a
    // `/login` replaced it), the reading belongs to another row: the home is reconciled instead.
    if (account.email) {
      const found = await this.homeLoginOf(account);
      if (found && !sameLogin(loginOf(account), found)) {
        await this.refreshIdentity(accountId);
        return false;
      }
    }
    // A full window the row holds stays full until its reset, unless this read is newer and well
    // under full, which means the provider reset the account early (`keepFullWindowsOfIdleRead`).
    // The row is read again, since a live report may have landed while the CLI ran.
    // A window the read says the account does not have is not carried over, full or not: its plan
    // changed, and a kept line would contradict the absent set it is stored beside.
    const row = this.dependencies.repository.getById(accountId);
    const stored = (row?.lastUsage ?? []).filter((window) => !absentWindowIds?.includes(window.id));
    const storedAtMs = row?.lastUsageAt ? Date.parse(row.lastUsageAt) : null;
    const next = keepFullWindowsOfIdleRead(stored, windows, { storedAtMs, fetchedAtMs }, this.nowSeconds());
    this.dependencies.repository.updateUsage(accountId, next, absentWindowIds, 'idle');
    this.changed();
    return true;
  }

  /**
   * Before a spawn ranks an agent's accounts: reads every account whose reading is missing or stale
   * (`needsReadBeforeRanking`), so the choice is never made from a reading that has run out.
   * Manual reads too: it skips a full account, and a reading from before the account filled says
   * it has room. Bounded by the reader. Nothing for an agent with one account, one that reports no
   * usage, or one whose accounts cannot be read idle.
   */
  private async readBeforeRanking(agent: string): Promise<void> {
    const readStaleAccounts = this.dependencies.readBeforeRanking;
    if (!readStaleAccounts || !this.followsOrderMode(agent)) return;
    const support = this.dependencies.getAdapter(agent)?.accounts;
    if (support?.kind !== 'folder' || !support.readIdleUsage) return;
    const accounts = this.listedFor(agent);
    if (accounts.length < 2) return;
    await readStaleAccounts(accounts);
  }

  /** The CLI's own sign-in for a folder account, to run in a terminal. Null when it cannot run. */
  async loginCommand(accountId: string): Promise<AccountLoginCommand | null> {
    const account = this.dependencies.repository.getById(accountId);
    if (!account) return null;
    const isOwnHome = account.kind === 'default';
    if (!isOwnHome && (account.kind !== 'folder' || !account.folderPath)) return null;
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    if (!support || support.kind !== 'folder') return null;
    const cliPath = await this.dependencies.resolveCliPath?.(account.agent);
    if (!cliPath) return null;
    // A CLI in a WSL distro keeps its own login there: a sign-in run from this side would start in
    // a folder the distro does not use.
    if (isOwnHome && (await this.usesRemoteTarget(account.agent))) return null;
    // The row's own login, filled in on the sign-in page where the CLI takes it.
    const emailArgs = account.email && support.loginEmailArgs ? support.loginEmailArgs(account.email) : [];
    // The agent's own home signs in with no home variable, exactly as the user's own terminal
    // does: naming its folder would move where the CLI keeps its state.
    const homeFolder = isOwnHome ? null : account.folderPath;
    return {
      cliPath,
      args: [...support.loginArgs, ...emailArgs],
      env: homeFolder ? support.accountEnv(homeFolder, support.defaultHome()) : {},
      ...(support.loginIsInteractive ? { cwd: homeFolder ?? support.defaultHome() } : {}),
    };
  }

  /**
   * Makes a new folder account, signed out, with its links in place, ready for its sign-in. The
   * row is at the bottom of the list and takes no session until `completeLogin` finds it signed in.
   */
  async createFolderAccount(agent: string): Promise<AgentAccount | null> {
    const support = this.dependencies.getAdapter(agent)?.accounts;
    if (!support || support.kind !== 'folder') return null;
    this.ensureDefaultAccount(agent);
    const folderPath = this.reserveFolder(agent);
    const account = this.dependencies.repository.insert({ agent, kind: 'folder', folderPath, status: 'signed-out' });
    this.rowsBeingSignedIn.add(account.id);
    try {
      await this.refreshFolder(account);
    } catch (error) {
      // The sign-in never starts, and the caller has no id to remove the row by.
      this.remove(account.id);
      throw error;
    }
    return this.dependencies.repository.getById(account.id);
  }

  /**
   * After a sign-in's terminal ends: reads who signed in. An account already in the list (the
   * same email) is not added twice: the new row goes and the existing one is named, or takes the
   * new folder when it is not signed in itself. A sign-in that did not finish removes a row that
   * never had one, and keeps one that did (a Sign in on a signed-out row). The folder is never
   * deleted.
   */
  async completeLogin(accountId: string): Promise<{ account: AgentAccount | null; duplicateOf: AgentAccount | null }> {
    try {
      return await this.completeLoginRead(accountId, this.rowsBeingSignedIn.has(accountId));
    } finally {
      // Dropped only once the read has settled. Another read of the row that lands meanwhile (the
      // login watch, the tab's refresh) must not take the listed login this read is about to place.
      // A read with no answer ends the sign-in too, so the next one may take the login.
      this.rowsBeingSignedIn.delete(accountId);
    }
  }

  /** `completeLogin`'s read. `isNewRow` says Add account made the row for this sign-in. */
  private async completeLoginRead(accountId: string, isNewRow: boolean): Promise<{ account: AgentAccount | null; duplicateOf: AgentAccount | null }> {
    const repository = this.dependencies.repository;
    const before = repository.getById(accountId);
    if (!before) return { account: null, duplicateOf: null };
    // Counted whatever the read finds, before it runs: a sign-in that reads back signed out in its
    // own folder while another home took its login is what a sign-in landing in the wrong home
    // looks like, and that home's change can be reported by this very call (`kangentic_sign_in`).
    this.signInsEnded.set(before.agent, (this.signInsEnded.get(before.agent) ?? 0) + 1);
    // A row made for this sign-in, or one that never named a login. Only such a row is ever removed
    // here, never the agent's own home or a row that named a login before (a Sign in on a row set
    // aside).
    if (before.kind === 'folder' && (isNewRow || (before.email === null && before.status === 'signed-out'))) return this.completeNewRowLogin(before);
    const account = await this.refreshIdentity(accountId);
    if (!account) return { account: null, duplicateOf: null };
    // A Sign in on a row that landed another login already listed (the browser held another
    // account): the row stays set aside, and the dialog names the row that login belongs to. A row
    // set aside with no email is the same case: without the name, the dialog read the finished
    // sign-in as one that did not finish (#982).
    if (account.status === 'replaced') {
      const homeLogin = await this.homeLoginOf(account);
      const duplicateOf = homeLogin
        ? repository.listForAgent(account.agent).find((other) => other.id !== account.id && other.status !== 'replaced' && sameLogin(loginOf(other), homeLogin)) ?? null
        : null;
      return { account, duplicateOf };
    }
    return { account, duplicateOf: null };
  }

  /** `completeLogin` for a row made for this sign-in, which named no login before it. */
  private async completeNewRowLogin(before: AgentAccount): Promise<{ account: AgentAccount | null; duplicateOf: AgentAccount | null }> {
    const repository = this.dependencies.repository;
    const read = await this.readIdentity(before);
    if (read === 'skipped' || read === 'no-answer') return { account: repository.getById(before.id), duplicateOf: null };
    if (!read.identity.signedIn) {
      repository.delete(before.id);
      // A row removed while this sign-in ran may have left only the own login the user removed.
      this.revealOwnLoginWhenAlone(before.agent);
      this.changed();
      return { account: null, duplicateOf: null };
    }
    const found = loginFromRead(read.identity);
    let duplicateOf = this.otherRowNaming(before, found);
    if (duplicateOf?.kind === 'default' && duplicateOf.status !== 'replaced' && !isSignedIn(duplicateOf)) {
      // The agent's own home may have been signed in since its row was read, and it cannot take
      // the new folder, so its CLI answers first.
      await this.refreshIdentity(duplicateOf.id);
      duplicateOf = this.otherRowNaming(before, found);
    }
    if (duplicateOf?.kind === 'folder' && !isSignedIn(duplicateOf) && before.folderPath) {
      // The login of a row that is set aside, signed out or without its links, signed in again
      // through Add account: that row takes this folder, which now holds its login, so it is
      // listed once and keeps its place. Its old folder stays on disk. Written from this read,
      // never through `refreshIdentity`: that would re-point the sessions still running in the old
      // folder of a row set aside, which holds another login, to it.
      repository.setFolderPath(duplicateOf.id, before.folderPath);
      repository.delete(before.id);
      repository.updateIdentity(duplicateOf.id, {
        email: found.email,
        orgId: found.orgId ?? duplicateOf.orgId,
        plan: read.identity.plan,
        status: statusFor(read.linked, read.identity),
      });
      this.changed();
      return { account: repository.getById(duplicateOf.id), duplicateOf: null };
    }
    if (duplicateOf?.kind === 'default' && !isSignedIn(duplicateOf)) {
      // The agent's own home lost this login, to a `/login` with another listed one or to a sign
      // out. The new folder now holds this login, so it keeps the row; the home's row is set aside
      // with no email, as a home whose login is listed elsewhere reads. A removed own login stays
      // off the list: its login is back on the new row.
      this.setAside(duplicateOf, NO_LOGIN);
      await this.applyIdentity(before, read.identity, read.linked);
      // The refusal was this login's, and its live sessions ran as it, unless the row was set aside
      // already: then it holds no mark and its sessions run as another row.
      if (duplicateOf.refusedAt) repository.setRefusal(before.id, duplicateOf.refusedAt, duplicateOf.refusalText);
      if (duplicateOf.status !== 'replaced') this.repointSessions(duplicateOf.id, before.id);
      this.changed();
      return { account: repository.getById(before.id), duplicateOf: null };
    }
    if (duplicateOf) {
      // Already listed: nothing is added, and the dialog names the existing row. The own login the
      // user removed (task #1347) is listed again instead: signing in to it is asking for it back.
      repository.delete(before.id);
      this.revealIfHidden(duplicateOf, 'was signed in through Add account');
      this.changed();
      return { account: null, duplicateOf: repository.getById(duplicateOf.id) ?? duplicateOf };
    }
    const ownRow = await this.ownHomeHolding(before.agent, found);
    if (ownRow) {
      // The agent's own home records this login but its row names no email yet (a list read before
      // its first sign-in read). Keeping the new row lists the login twice, and the next read of the
      // home sets the own row aside (Sentry DESKTOP-4R). The state file is only a hint, so the CLI
      // confirms first. The new row names no email yet, so this read finds the login listed nowhere
      // else and the own row takes it. Only a confirmed login removes the new row. A read with no
      // answer, or a home the CLI finds signed out, keeps it: a duplicate the next read settles
      // costs less than a lost sign-in.
      const confirmed = await this.refreshIdentity(ownRow.id);
      if (confirmed?.email && sameLogin(loginOf(confirmed), found)) {
        repository.delete(before.id);
        this.revealIfHidden(confirmed, 'was signed in through Add account');
        this.changed();
        return { account: null, duplicateOf: repository.getById(confirmed.id) ?? confirmed };
      }
    }
    await this.applyIdentity(before, read.identity, read.linked);
    this.changed();
    return { account: repository.getById(before.id), duplicateOf: null };
  }

  /** The row besides `row` that names `login`, one that is signed in ahead of one that is not. */
  private otherRowNaming(row: AgentAccount, login: LoginIdentity): AgentAccount | null {
    const others = this.dependencies.repository.listForAgent(row.agent).filter((other) => other.id !== row.id);
    return preferSignedIn(others.filter((other) => sameLogin(loginOf(other), login))) ?? null;
  }

  /**
   * The agent's own row when it names no email yet, is not set aside, and its home's state file
   * records `login` (read with no CLI run). Null otherwise. A stored-email check cannot see this row.
   */
  private async ownHomeHolding(agent: string, login: LoginIdentity): Promise<AgentAccount | null> {
    const own = this.ownLoginRow(agent);
    if (!own || own.email || own.status === 'replaced') return null;
    const homeLogin = await this.homeLoginOf(own);
    return homeLogin && sameLogin(homeLogin, login) ? own : null;
  }

  /**
   * The login an account's home records now, read with no CLI run. Null when it gives no answer,
   * and for a CLI in a WSL distro, whose login is not in the home this side can read.
   */
  private async homeLoginOf(account: AgentAccount): Promise<LoginIdentity | null> {
    const support = this.dependencies.getAdapter(account.agent)?.accounts;
    if (support?.kind !== 'folder' || !support.readHomeIdentity) return null;
    if (account.kind === 'folder' && !account.folderPath) return null;
    if (await this.usesRemoteTarget(account.agent)) return null;
    const found = await support.readHomeIdentity(account.kind === 'folder' ? account.folderPath : null);
    return found ? loginFromRead(found) : null;
  }

  /** Adds a key-file account: the path and the variable names it holds, never a key. */
  addKeyFileAccount(agent: string, keyFilePath: string): AddKeyFileResult {
    const support = this.dependencies.getAdapter(agent)?.accounts;
    if (!support || support.kind !== 'key-file') return { ok: false, reason: 'unsupported' };
    const keys = readKeyFile(keyFilePath, support.keyEnvVars);
    // `readKeyFile` answers null for a file it cannot read and for one that sets none of the
    // agent's variables; the user is told which.
    if (!keys) return { ok: false, reason: isReadableFile(keyFilePath) ? 'no-keys' : 'unreadable' };
    const resolved = path.resolve(keyFilePath);
    if (this.dependencies.repository.listForAgent(agent).some((account) => account.keyFilePath && path.resolve(account.keyFilePath) === resolved)) {
      return { ok: false, reason: 'duplicate' };
    }
    const account = this.dependencies.repository.insert({ agent, kind: 'key-file', keyFilePath: resolved, keyNames: keys.names });
    this.changed();
    return { ok: true, account };
  }

  /**
   * Kangentic stops using the account for new sessions. Its folder and sign-in stay on disk, so
   * removing a row never signs anyone out. The agent's own login has no row of Kangentic's to
   * delete, so it is hidden instead (task #1347), and only while another account is listed: with
   * none it is what the agent runs on. A removal that leaves only a hidden own login lists it again.
   */
  remove(accountId: string): boolean {
    const repository = this.dependencies.repository;
    const account = repository.getById(accountId);
    if (!account) return false;
    if (account.kind === 'default') {
      if (isHiddenAccount(account) || !this.listedFor(account.agent).some((other) => other.id !== accountId)) return false;
      // The row takes its Switch to pick with it, so Automatic order simply resumes.
      repository.hide(accountId);
    } else {
      repository.delete(accountId);
      this.revealOwnLoginWhenAlone(account.agent);
    }
    this.rowsBeingSignedIn.delete(accountId);
    this.setAsideChecks.delete(accountId);
    this.emptyUsageStreaks.delete(accountId);
    this.identityRunFailures.delete(accountId);
    this.changed();
    return true;
  }

  /**
   * Sets Manual, which is global. This write does not pass through the settings listener that
   * drops Switch to picks while Order is Manual, so it drops every agent's pick itself: otherwise
   * one agent's pick would come back when Order goes back to Automatic (task #1279).
   */
  private setManual(): void {
    const config = this.dependencies.readConfig();
    if (config.orderMode === 'manual') return;
    this.dependencies.writeConfig?.({ ...config, orderMode: 'manual' });
    this.dependencies.repository.clearAllPicks();
  }

  /**
   * A drag: the list takes this order and stays in it. For an agent whose list follows the order
   * mode, that sets Manual, and a Switch to pick goes with it; any other agent's list is already
   * the user's order.
   */
  reorder(agent: string, orderedIds: readonly string[]): void {
    this.dependencies.repository.reorder(agent, orderedIds);
    if (this.followsOrderMode(agent)) this.setManual();
    this.dependencies.repository.clearPick(agent);
    this.changed();
  }

  /**
   * Order is Manual, which holds no pick (task #1279). Every Switch to pick goes, so a trip through
   * Manual and back to Automatic sorts afresh rather than bringing back a pick made before it.
   * True when a pick was dropped, which has already told the change listener.
   */
  clearPicks(): boolean {
    const dropped = this.dependencies.repository.clearAllPicks();
    if (dropped) this.changed();
    return dropped;
  }

  /**
   * Switch to: the account becomes the one new sessions start on, and nothing else changes (task
   * #1279). Under Automatic, for an agent whose list follows the order mode, it is held first while
   * it has room (`ordered`), and Order stays Automatic. The saved positions are left alone, so a
   * later Manual order is still the user's own. Under Manual, or for an agent that reports no usage,
   * the account moves to the top of the saved order. Refused for an account that cannot run (signed
   * out, no plan, links missing): running sessions would be moved onto a login the CLI will not
   * accept. Refused too for an account at its limit (task #1247), since each moved session's next
   * turn would hit the limit and move away again.
   */
  switchTo(accountId: string): boolean {
    const account = this.dependencies.repository.getById(accountId);
    // A removed own login (task #1347) is not on the list a Switch to is picked from; a stale tab or
    // a click that races the removal would move running sessions onto it.
    if (!account || isHiddenAccount(account) || !hasRoom(account, this.nowSeconds())) return false;
    const holdsPick = this.dependencies.readConfig().orderMode === 'automatic' && this.followsOrderMode(account.agent);
    if (holdsPick) {
      this.dependencies.repository.setPick(account.agent, accountId);
    } else {
      // From the order on screen, so the rest of the list keeps the places the user sees.
      const ids = this.ordered(account.agent).map((other) => other.id).filter((id) => id !== accountId);
      this.dependencies.repository.reorder(account.agent, [accountId, ...ids]);
      this.dependencies.repository.clearPick(account.agent);
    }
    this.changed();
    return true;
  }

  /**
   * The envs to reach an agent's own background sessions under, for a session on `accountId`.
   * A CLI lists only the background sessions of the home it runs under, so a known account is
   * that account's env alone, and an unknown one (a record from before accounts, an Earlier
   * conversation) is every account in turn, the agent's own login first. `undefined` is the
   * agent's own login: the call runs with no extra env.
   */
  envsForBackgroundStop(agent: string, accountId: string | null | undefined): Array<Record<string, string> | undefined> {
    const adapter = this.dependencies.getAdapter(agent);
    if (!adapter?.accounts) return [undefined];
    const accounts = this.dependencies.repository.listForAgent(agent);
    const known = accountId ? accounts.find((account) => account.id === accountId) : undefined;
    const candidates = known ? [known] : [...accounts].sort((first, second) => Number(second.kind === 'default') - Number(first.kind === 'default'));
    const envs: Array<Record<string, string> | undefined> = [];
    for (const account of candidates) {
      const env = this.envFor(account, adapter);
      if (env === null) continue;
      envs.push(Object.keys(env).length > 0 ? env : undefined);
    }
    if (!known && !envs.includes(undefined)) envs.unshift(undefined);
    return envs.length > 0 ? envs : [undefined];
  }

  /**
   * Keep each account's latest windows from a live report (stamped with `accountId` by main), so
   * the Accounts tab and Automatic order read usage with no session running. A window the report
   * leaves out keeps its last value, and a full window keeps 100 until its reset whatever a later
   * report says (`keepFullWindows`). Writes only on a change: status reports repeat every few
   * seconds. Returns the ids of the accounts it changed.
   */
  recordUsage(windows: readonly RateLimitWindow[] | undefined): string[] {
    if (!windows || windows.length === 0) return [];
    const byAccount = new Map<string, RateLimitWindow[]>();
    for (const rateLimitWindow of windows) {
      if (!rateLimitWindow.accountId) continue;
      const list = byAccount.get(rateLimitWindow.accountId) ?? [];
      list.push(rateLimitWindow);
      byAccount.set(rateLimitWindow.accountId, list);
    }
    const changed: string[] = [];
    for (const [accountId, reported] of byAccount) {
      const account = this.dependencies.repository.getById(accountId);
      // A row set aside names a login its home no longer holds: a report stamped with it is the
      // home's new login, which its own row reads once the session is re-pointed.
      if (!account || account.status === 'replaced') continue;
      const previous = account.lastUsage ?? [];
      const next = keepFullWindows(previous, mergeUsage(previous, reported), this.nowSeconds());
      // A window the account was read as not having, now reported live: its plan has it now. A
      // report that leaves a window out says nothing about it, so nothing is ever added here.
      const absent = account.absentWindowIds ?? [];
      const stillAbsent = absent.filter((id) => !reported.some((rateLimitWindow) => rateLimitWindow.id === id));
      if (sameUsage(previous, next) && stillAbsent.length === absent.length) continue;
      this.dependencies.repository.updateUsage(accountId, next, stillAbsent.length === absent.length ? undefined : stillAbsent, 'live');
      changed.push(accountId);
    }
    if (changed.length > 0) this.changed();
    return changed;
  }

  /**
   * The account a new spawn of `agent` runs on. `overrideAccountId` is the continuation's choice
   * at a limit. `conversationAccountId` is the account the conversation being resumed last ran on
   * (null: the agent's own login; undefined: not a resume), which decides only for an agent whose
   * conversations stay on their account. Null for an agent that declares no accounts. When no
   * account can be prepared the spawn runs on the agent's own login and is recorded against its
   * `default` row, so its usage still lands on a row and a later limit can still move it.
   * `resume` names the conversation being resumed, whose own files the adapter carries into the
   * chosen home (`carryConversation`).
   */
  async resolveForSpawn(
    agent: string,
    overrideAccountId?: string | null,
    conversationAccountId?: string | null,
    resume?: SpawnResume,
    readFirst = true,
  ): Promise<ResolvedAccount | null> {
    const adapter = this.dependencies.getAdapter(agent);
    if (!adapter?.accounts) return null;
    // The agent's own login is account #1, so its sessions are recorded against it too and its
    // usage lands on its row. Its env is empty: the spawn is exactly what it was before accounts.
    this.ensureDefaultAccount(agent);
    // A named account needs no ranking. Otherwise what has run out is read first, in either order
    // mode, which also covers a spawn at boot, before the first scheduled read.
    if (!overrideAccountId && readFirst) await this.readBeforeRanking(agent);
    const ordered = this.ordered(agent);
    if (ordered.length === 1 && ordered[0].kind === 'default' && !overrideAccountId) {
      // One account: nothing to choose between. A resume's conversation can still be in another home.
      await this.carryConversation(adapter, ordered[0], ordered, resume);
      return { id: ordered[0].id, agent, kind: 'default', env: {} };
    }
    const prepareFrom = (accounts: readonly AgentAccount[]): Promise<ResolvedAccount | null> =>
      this.prepareRunnable(adapter, agent, accounts, overrideAccountId, conversationAccountId, resume);
    let prepared = await prepareFrom(ordered);
    if (!prepared && (await this.recoverOwnRow(agent))) prepared = await prepareFrom(this.ordered(agent));
    if (prepared) return prepared;
    // More than one account and none could be prepared: the spawn runs on the agent's own login,
    // which is the `default` row, with nothing added to its env. Read from every row: a removed own
    // login (task #1347) is still what the CLI runs on with nothing added.
    this.reportProblem('spawn-account-unresolved', agent, {
      accounts: ordered.length,
      named: Boolean(overrideAccountId),
      ...unresolvedStatusFacts(this.dependencies.repository.listForAgent(agent)),
    });
    const ownLogin = this.ownLoginRow(agent);
    // `ordered` is passed on for the folder homes a conversation's files may sit in; the own
    // login's home is added by `carryConversation` itself, listed or not.
    if (ownLogin) await this.carryConversation(adapter, ownLogin, ordered, resume);
    return ownLogin ? { id: ownLogin.id, agent, kind: 'default', env: {} } : null;
  }

  /** The first account a spawn can run on, with its folder and env ready, or null when none can. */
  private async prepareRunnable(
    adapter: AgentAdapter,
    agent: string,
    ordered: readonly AgentAccount[],
    overrideAccountId: string | null | undefined,
    conversationAccountId: string | null | undefined,
    resume: SpawnResume | undefined,
  ): Promise<ResolvedAccount | null> {
    // A named account is taken only while it can run: a session moved onto a signed-out login
    // would start on a refusal.
    const override = overrideAccountId
      ? ordered.find((account) => account.id === overrideAccountId && account.status === 'ok')
      : undefined;
    // The account the conversation was written on, for an agent that can only resume it there.
    // Taken while it is signed in, even full: a limit is a wait, a refused resume is a dead end.
    // Read from every row: a removed own login (task #1347) still holds its conversations.
    const support = adapter.accounts;
    const conversationAccount = support?.kind === 'folder' && support.conversationsStayOnAccount && conversationAccountId !== undefined
      ? this.dependencies.repository.listForAgent(agent)
        .find((account) => (conversationAccountId === null ? account.kind === 'default' : account.id === conversationAccountId) && account.status === 'ok')
      : undefined;
    const preferred = overrideAccountId
      ? [override ?? null]
      : [conversationAccount ?? null, topAccountWithRoom(ordered, this.nowSeconds()), ...ordered.filter((account) => account.status === 'ok')];
    // The same account can be named by more than one of those; each is tried once.
    const candidates = [...new Map(
      preferred.filter((account): account is AgentAccount => account !== null).map((account) => [account.id, account]),
    ).values()];
    for (const candidate of candidates) {
      try {
        if (candidate.kind === 'folder' && !(await this.refreshFolder(candidate))) continue;
      } catch (error) {
        // One account whose folder cannot be read must not cost the others their turn.
        // `reason` keys the latch, so this never drops the report that no account could run.
        this.reportProblem('spawn-account-unresolved', agent, { threw: true, kind: candidate.kind, reason: 'folder-refresh-threw' }, error);
        continue;
      }
      const env = this.envFor(candidate, adapter);
      if (!env) continue;
      await this.carryConversation(adapter, candidate, ordered, resume);
      return { id: candidate.id, agent, kind: candidate.kind, env };
    }
    return null;
  }

  /**
   * With nothing to run a spawn on, checks the agent's own home when its row is set aside, and
   * returns true when that made the row runnable. A spawn at project open can come before the first
   * scheduled read, on a list an earlier version left with every row unable to run (Sentry
   * DESKTOP-8D). The CLI runs only when the home's file names a login that could change the row, and
   * spawns share that run (`checkSetAsideRow`), so a background run waits on it once a minute at most.
   */
  private async recoverOwnRow(agent: string): Promise<boolean> {
    const own = this.ownLoginRow(agent);
    if (own?.status !== 'replaced') return false;
    try {
      await this.checkHomeIdentity(own.id);
    } catch (error) {
      // The spawn still runs on the agent's own login. `reason` keys the latch, so this never drops
      // the report of each row's status that follows it.
      this.reportProblem('spawn-account-unresolved', agent, { threw: true, kind: 'default', reason: 'own-home-check-threw' }, error);
    }
    return this.ownLoginRow(agent)?.status === 'ok';
  }

  /**
   * Hands a resume to the adapter's `carryConversation`, with every home the agent has: the
   * conversation's own files may sit in any of them. Never throws.
   */
  private async carryConversation(adapter: AgentAdapter, account: AgentAccount, ordered: readonly AgentAccount[], resume: SpawnResume | undefined): Promise<void> {
    const support = adapter.accounts;
    if (!resume || support?.kind !== 'folder' || !support.carryConversation) return;
    const defaultHome = support.defaultHome();
    const toHome = account.kind === 'folder' ? account.folderPath : defaultHome;
    if (!toHome) return;
    const folderHomes = ordered.flatMap((candidate) => (candidate.kind === 'folder' && candidate.folderPath ? [candidate.folderPath] : []));
    try {
      await support.carryConversation({ ...resume, defaultHome, toHome, homes: [defaultHome, ...folderHomes] });
    } catch (error) {
      console.warn('[ACCOUNTS] Could not carry a resumed conversation\'s files:', error instanceof Error ? error.message : String(error));
    }
  }
}

/**
 * How many of the agent's rows read each status, for a spawn no account could be prepared for
 * (Sentry DESKTOP-8D could not say). `all-signed-out` is the reason when no row could have run
 * whatever Kangentic did: that is the user's own state, sent as a warning.
 */
function unresolvedStatusFacts(accounts: readonly AgentAccount[]): AccountProblemFacts {
  const count = (status: AgentAccountStatus): number => accounts.filter((account) => account.status === status).length;
  const counts = {
    status_ok: count('ok'),
    status_signed_out: count('signed-out'),
    status_no_subscription: count('no-subscription'),
    status_not_found: count('not-found'),
    status_link_failed: count('link-failed'),
    status_replaced: count('replaced'),
  } satisfies Record<`status_${UnderscoredStatus}`, number>;
  const allSignedOut = counts.status_signed_out + counts.status_no_subscription === accounts.length;
  return { ...counts, ...(allSignedOut ? { reason: ALL_SIGNED_OUT } : {}) };
}

/** Each status as a fact's name spells it, so a new status fails typecheck until it is counted. */
type UnderscoredStatus<Status extends string = AgentAccountStatus> =
  Status extends `${infer Head}-${infer Tail}` ? `${Head}_${UnderscoredStatus<Tail>}` : Status;

/** What an account row keeps of a window: the window itself, without the per-report stamps. */
function storedWindow(rateLimitWindow: RateLimitWindow): RateLimitWindow {
  const { generation: _generation, agent: _agent, accountId: _accountId, ...kept } = rateLimitWindow;
  return kept;
}

function mergeUsage(previous: readonly RateLimitWindow[], reported: readonly RateLimitWindow[]): RateLimitWindow[] {
  const reportedById = new Map(reported.map((rateLimitWindow): [string, RateLimitWindow] => [rateLimitWindow.id, storedWindow(rateLimitWindow)]));
  const kept = previous.map((previousWindow) => {
    const reportedWindow = reportedById.get(previousWindow.id);
    reportedById.delete(previousWindow.id);
    return reportedWindow ?? previousWindow;
  });
  return [...kept, ...reportedById.values()];
}

/**
 * True when two readings would show and decide the same. A row shows whole percents and an account
 * is full at 100, so a report that moves a window by a fraction of a point is not a change: it
 * would otherwise cost a database write, a push and a re-list every few seconds of a turn.
 */
function sameUsage(first: readonly RateLimitWindow[], second: readonly RateLimitWindow[]): boolean {
  return first.length === second.length
    && first.every((rateLimitWindow, index) => rateLimitWindow.id === second[index].id
      && Math.round(rateLimitWindow.usedPercentage) === Math.round(second[index].usedPercentage)
      && (rateLimitWindow.usedPercentage >= 100) === (second[index].usedPercentage >= 100)
      && rateLimitWindow.resetsAt === second[index].resetsAt);
}

let service: AccountService | null = null;

/** Set once at startup (`register-all.ts`), where the config manager is known. */
export function setAccountService(next: AccountService | null): void {
  service = next;
}

/** The running service, or null in a process that never set one (unit tests, the pty host). */
export function getAccountService(): AccountService | null {
  return service;
}

/**
 * The account a conversation last ran on, from its task's session records: the argument a resume
 * hands `resolveSpawnAccount`. Undefined when nothing is being resumed, null for the agent's own
 * login (every record from before accounts).
 */
export function conversationAccountOf(
  records: ReadonlyArray<{ agent_session_id: string | null; account_id?: string | null }>,
  agentSessionId: string | null | undefined,
  resuming: boolean,
): string | null | undefined {
  if (!resuming || !agentSessionId) return undefined;
  return records.find((record) => record.agent_session_id === agentSessionId)?.account_id ?? null;
}

/**
 * Whether a resume runs on the account its conversation was written on, for the
 * `resume_account` tag of a launch report. An override, or a conversation account
 * that is signed out, puts the resume on another account, whose own config folder
 * has no such conversation, and the CLI answers "No conversation found" (a cause
 * Sentry DESKTOP-2M's event could not rule in or out). `none` when there is no
 * account to compare: nothing resumed, or an agent with no accounts.
 */
export function resumeAccountMatch(
  conversationAccountId: string | null | undefined,
  resolved: Pick<ResolvedAccount, 'id' | 'kind'> | null | undefined,
): ResumeAccountMatch {
  if (!resolved || conversationAccountId === undefined) return 'none';
  // Null is the agent's own login, which every record from before accounts ran on.
  const same = conversationAccountId === null ? resolved.kind === 'default' : resolved.id === conversationAccountId;
  return same ? 'same' : 'changed';
}

/**
 * A session's launch ended and its output reads as not signed in. On an account of its own, the
 * CLI did not find the login Kangentic read there, so that account is marked signed out. Nothing
 * for any other ending, or for a session with no account.
 */
export function noteLaunchNotSignedIn(outputClass: string | undefined, accountId: string | null | undefined): void {
  if (outputClass !== 'login_required' || !accountId) return;
  service?.noteSessionNotSignedIn(accountId);
}

/** Resolves a spawn's account when the service runs; null otherwise, which keeps today's spawn. */
export async function resolveSpawnAccount(
  agent: string,
  overrideAccountId?: string | null,
  conversationAccountId?: string | null,
  resume?: SpawnResume,
): Promise<ResolvedAccount | null> {
  try {
    return (await service?.resolveForSpawn(agent, overrideAccountId, conversationAccountId, resume)) ?? null;
  } catch (error) {
    // An account that cannot be prepared must not stop the spawn: it runs on the agent's own login.
    console.warn('[ACCOUNTS] Could not resolve an account for the spawn:', error);
    service?.reportProblem('spawn-account-unresolved', agent, { threw: true, reason: 'resolve-threw' }, error);
    return null;
  }
}

/** The account a background run goes on, and the variables that select it. Never a key or token. */
export interface BackgroundRunAccount {
  id: string;
  env: Record<string, string>;
}

/**
 * The account a background run (a name, a condition check, a draft, an answer) of `agent` goes
 * on (task #1278): the top account with room, as a session's spawn picks it, ranked on the
 * readings already held, so a run never waits on a usage read. Null keeps the run on the agent's
 * own login: an agent without folder accounts (a key file's variables are keys), a CLI in a WSL
 * distro (it keeps its one login, as a session's spawn does), no running service, or a lookup that
 * failed, which is reported here.
 */
export async function resolveBackgroundRunAccount(agent: string, cliPath: string): Promise<BackgroundRunAccount | null> {
  try {
    if (!service || service.agentAccountKind(agent) !== 'folder') return null;
    if (await service.runsWhereHomesDoNotReach(agent, cliPath)) return null;
    const resolved = await service.resolveForSpawn(agent, undefined, undefined, undefined, false);
    return resolved ? { id: resolved.id, env: resolved.env } : null;
  } catch (error) {
    console.warn('[ACCOUNTS] Could not pick an account for a background run:', error instanceof Error ? error.name : 'unknown');
    service?.reportProblem('spawn-account-unresolved', agent, { threw: true, reason: 'resolve-threw' }, error);
    return null;
  }
}
