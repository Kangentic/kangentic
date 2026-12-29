/**
 * The account contract an agent adapter declares (`AgentAdapter.accounts`). The generic account
 * layer in this folder reads only this shape and never branches on an agent's name
 * (`agent-adapters-boundary.md`). An adapter that declares nothing gets no Accounts card.
 */

import type { RateLimitWindow } from '../../shared/types';
import type { AgentUsageWindowShape } from '../../shared/agent/agent-accounts';
import type { ExecRunFailure } from '../utility-process/off-main-exec';
import type { UnreadableCliOutput } from '../shared/cli-output-shape';

/**
 * How one entry of an account folder relates to the default home. `name` is the entry's path
 * inside a home's data folder, with `/` between parts. `..` reaches a sibling of the data folder
 * (`../.agents` is `~/.agents` beside `~/.gemini`), for a CLI that keeps a few things there.
 * - `link-dir`: a folder link (a junction on Windows) into the default home. The account reads and
 *   writes the default home's folder. A folder the default home lacks is made empty there first,
 *   so the account always writes through the link.
 * - `hardlink-file`: a hard link to the default home's file (same drive only). Only for a file the
 *   CLI appends to in place: a save by rename breaks the link.
 * - `copy-file`: a copy, refreshed before each spawn. For files the CLI saves by replacing them,
 *   which would break a link.
 * - `derive-json`: a JSON file built from the default home's copy by `derive`, refreshed before each
 *   spawn. For a state file that mixes shared answers with this account's own login fields, or a
 *   settings file whose parts the account may change for itself (`keepAccountParts`).
 * - `text`: a file whose content `text` builds from the default home's path (an import line). Text
 *   in the account's file that is neither that content nor what an earlier refresh wrote there is
 *   moved aside before it is written.
 * - `own-dir`: a real folder of the account's own, for a folder the CLI refuses to write through a
 *   link. A link to the default home's folder, which an earlier version made, is replaced by an
 *   empty folder; the link alone is removed, never what it points at.
 *
 * A copy or a derived file runs one way, home to account, so a change made from a session on the
 * account is replaced at its next spawn, unless a derived entry keeps the account's own parts
 * (`keepAccountParts`). An entry that says what a user configures in it (`reportReplaced`,
 * `userParts`) has such a replacement reported (`home-record.ts`).
 */
export type SharedEntry =
  | {
      name: string;
      how: 'link-dir';
      /**
       * Holds conversations or checkpoints. A failed link for one of these blocks the account,
       * so a session never writes history where Kangentic cannot read it.
       */
      conversationBearing: boolean;
      /** The platforms this entry exists on, when not all (a folder only one OS's sandbox uses). */
      onlyOn?: readonly NodeJS.Platform[];
    }
  | {
      name: string;
      how: 'hardlink-file';
      conversationBearing: false;
      /**
       * What the file is, when not the CLI's prompt history. A prompt history that cannot be
       * linked marks the account (its history stays its own); another file's failure is only reported.
       */
      holds?: 'prompt-history' | 'other';
    }
  | {
      name: string;
      how: 'copy-file';
      /**
       * The account must not run on a stale or missing copy: the file decides where conversations
       * are filed. A copy that cannot be made, when the default home has the file, blocks the account.
       */
      required?: boolean;
      /** Rewrites the text on its way into the account folder (a line that must not be carried over). */
      transform?: (text: string) => string;
      /**
       * The file holds what a user sets (settings, key bindings), so a copy that replaces a change
       * made on the account is reported. Left off for a file nobody has watched the CLI write: one
       * it rewrites by itself would be reported at every spawn.
       */
      reportReplaced?: boolean;
    }
  | {
      name: string;
      how: 'derive-json';
      /** The default home's file, when it is not `name` in the default home. */
      sourcePath?: (defaultHome: string) => string;
      /** Where the account's copy lives, when it is not `name` in the account folder. */
      targetPath?: (accountFolder: string) => string;
      /** Builds the account's file from the default home's (`source`) and its current one. */
      derive: (source: Record<string, unknown>, current: Record<string, unknown>, context: DeriveContext) => Record<string, unknown>;
      /**
       * What a user configures in the file, as parts under names of the adapter's choosing: a
       * server, a folder's approvals. Never what the CLI counts or caches for itself, which it
       * rewrites on every run. A part the account changed that `derive` replaces is reported.
       * Absent: nothing in the file is judged.
       */
      userParts?: (state: Record<string, unknown>) => Record<string, unknown>;
      /**
       * A part the account changed while the home's stayed as recorded is the account's own, and
       * `derive` keeps it (`DeriveContext.accountOwnParts`). Only a part both changed is replaced,
       * and reported. A home file that gives no answer leaves the account's file as it is, and a
       * missing one is recorded as holding nothing, as for a copy. An account file that is
       * missing, empty, `{}` or unreadable has no parts of its own, and gets the home's file.
       * Needs `userParts`; without it the flag does nothing.
       */
      keepAccountParts?: boolean;
      /**
       * The `safeWriteJson` source the account's file is written under, when not the state
       * file's `agent_account_state`. A write that lands clears its source's failure latch, so
       * two files must not share one.
       */
      writeSource?: string;
      /** Runs the read and write inside the CLI's own lock on `targetPath`, when it keeps one. */
      lock?: (targetPath: string, operation: () => Promise<void>) => Promise<void>;
      /** Reads the file's text when the CLI accepts more than strict JSON (comments). Null: unreadable. */
      parse?: (text: string) => Record<string, unknown> | null;
      /**
       * The default home's file holds a setting that guards conversations (how long the CLI keeps
       * them), so an account must never run on defaults in its place. When the file exists, is not
       * empty and cannot be read, the account is blocked.
       */
      required?: boolean;
    }
  | { name: string; how: 'text'; text: (defaultHome: string) => string | null }
  | { name: string; how: 'own-dir' };

/** What a `derive-json` entry's `derive` is told about the default home's file. */
export interface DeriveContext {
  /**
   * The parts (`userParts` names) the default home's file held at the account's last refresh and
   * holds no longer, so `derive` can take them out of the account too. Empty on a first refresh,
   * for an entry with no `userParts`, and when the home's file gave no answer (missing, empty or
   * unreadable): no answer is never "the home removed everything".
   */
  removedFromHome: ReadonlySet<string>;
  /**
   * For a `keepAccountParts` entry: the parts the account holds differently from what the home
   * held at its last refresh (a value, or a removal), where the home's file still holds what was
   * recorded. `derive` keeps the account's side of each. Empty with nothing recorded, and for any
   * other entry.
   */
  accountOwnParts?: ReadonlySet<string>;
  /**
   * Filled by `derive`: the account's parts it dropped by its own rule rather than by taking the
   * home's copy (Claude drops a removed worktree's entry). A refresh does not report them as a
   * change replaced, since no copy of the home's wrote over them. Absent: `derive` still drops
   * them, and nothing hears of it.
   */
  discardedParts?: Set<string>;
}

/** A resume about to run on `toHome`, for `FolderAccountSupport.carryConversation`. */
export interface ConversationCarryInput {
  /** The conversation being resumed, as the CLI names it. */
  agentSessionId: string;
  /** Where the resumed session runs. */
  cwd: string;
  /** The agent's own home (account #1). */
  defaultHome: string;
  /** The home the resume runs on: the default home or an account folder. */
  toHome: string;
  /** Every home the agent has: the default home first, then each folder account's. */
  homes: readonly string[];
}

/**
 * Thrown by `readIdleUsage` when the CLI answered in a shape the adapter does not know, which the
 * account service reports. An adapter never reports by itself: adapters also load in the pty
 * host, which carries no error reporting. `keys` names the answer's fields, never a value.
 */
export class UnreadableUsageError extends Error {
  constructor(readonly keys: string) {
    super('The CLI answered a usage read in a shape the adapter does not know');
    this.name = 'UnreadableUsageError';
  }
}

/** How long `UnreadableUsageError.keys` may be. A report's facts stay small. */
const UNREADABLE_KEYS_MAX_LENGTH = 120;

/** A record's field names for `UnreadableUsageError`: sorted, comma-joined, and capped. */
export function unreadableUsageKeysOf(record: Record<string, unknown>): string {
  return Object.keys(record).sort().join(',').slice(0, UNREADABLE_KEYS_MAX_LENGTH);
}

/**
 * Why a usage read gave no windows. A fixed word: the account service logs and reports it.
 * - `state-unreadable`: the file the CLI keeps its usage in is missing, unreadable or mid-write.
 * - `state-not-record`: that file parsed, but not to a record.
 * - `no-cache`: the file holds no usage reading, as before the CLI's first usage fetch in that
 *   home. Not reported for an account that never stored a reading (Sentry DESKTOP-4E).
 * - `cache-stale`: the run worked and left a usage reading too old to count as its answer.
 * - `cli-too-old`: the installed CLI does not know a flag the read needs, so it was not run.
 *   Counted and never reported: no release of ours changes it (Sentry DESKTOP-4E).
 */
export type EmptyUsageReadReason =
  | 'run-failed'
  | 'state-unreadable'
  | 'state-not-record'
  | 'no-cache'
  | 'cache-stale'
  | 'cli-too-old'
  | 'no-windows'
  | 'no-answer';

/** How old the usage a `cache-stale` read found was, as a fixed word for a report's tag. */
export type UsageCacheAge = 'under_1h' | '1h_to_1d' | 'over_1d';

const HOUR_MS = 60 * 60 * 1000;

/** A cache's age as its fixed word: a cache that never refreshes reads apart from one that missed a pass. */
export function usageCacheAgeOf(ageMs: number): UsageCacheAge {
  if (ageMs < HOUR_MS) return 'under_1h';
  return ageMs < 24 * HOUR_MS ? '1h_to_1d' : 'over_1d';
}

/** What an adapter knows about an empty read: for `run-failed`, the error and how the run ended; for `cache-stale`, the cache's age. */
export interface EmptyUsageReadDetail {
  /** The error the CLI run rejected with. The service reports its class and errno, never its text. */
  cause?: unknown;
  /** How the run ended (`execRunFailureOf`), as fixed words. */
  runFailure?: ExecRunFailure;
  /** How old the cache was (`usageCacheAgeOf`). */
  cacheAge?: UsageCacheAge;
}

/**
 * Thrown by `readIdleUsage` when the read gave no windows: the CLI run failed, or what it left
 * behind holds no current reading. The account keeps its last values, and the service says so.
 * For a failed run the adapter hands on what it caught, because the service's report could not
 * otherwise tell a timeout from an exit or a CLI that would not start (Sentry DESKTOP-4E).
 */
export class EmptyUsageReadError extends Error {
  readonly runFailure: ExecRunFailure | null;
  readonly cacheAge: UsageCacheAge | null;

  constructor(readonly reason: EmptyUsageReadReason, detail: EmptyUsageReadDetail = {}) {
    super(`A usage read gave no windows (${reason})`, detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'EmptyUsageReadError';
    this.runFailure = detail.runFailure ?? null;
    this.cacheAge = detail.cacheAge ?? null;
  }
}

/**
 * Why a sign-in read gave no answer. A fixed word: the account service logs and reports it, an
 * `unreadable` answer at once and a `run-failed` read from the second in a row.
 */
export type IdentityReadReason = 'run-failed' | 'unreadable';

/**
 * What an adapter knows about a sign-in read with no answer: for `run-failed`, the error it caught
 * and how the run ended; for `unreadable`, what the CLI printed, in fixed words.
 */
export interface IdentityReadDetail {
  /** The error the CLI run rejected with. The service reports its class and errno, never its text. */
  cause?: unknown;
  /** How the run ended (`execRunFailureOf`), as fixed words. */
  runFailure?: ExecRunFailure;
  /**
   * The shape and length of an `unreadable` answer (`describeUnreadableCliOutput`), never any of
   * its text: a sign-in answer holds an email.
   */
  output?: UnreadableCliOutput;
}

/**
 * Thrown by `identify` when the CLI gave no answer about the login: the run failed and printed
 * nothing the adapter can read. Different from an answer that says signed out, which `identify`
 * returns: an account is marked signed out only on the CLI's word, never because a run failed.
 * For a failed run the adapter hands on what it caught, because the service's report could not
 * otherwise tell a timeout from an exit or a CLI that would not start. For an unreadable answer it
 * hands on the answer's shape, since one that exited 0 has no run to describe (Sentry DESKTOP-60).
 */
export class IdentityReadError extends Error {
  readonly runFailure: ExecRunFailure | null;
  readonly output: UnreadableCliOutput | null;

  constructor(readonly reason: IdentityReadReason, detail: IdentityReadDetail = {}) {
    super(`The CLI gave no answer about the login (${reason})`, detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'IdentityReadError';
    this.runFailure = detail.runFailure ?? null;
    this.output = detail.output ?? null;
  }
}

/** What the CLI says about the login in a home. */
export interface AccountIdentity {
  signedIn: boolean;
  email: string | null;
  /** The login's organization, when the CLI reports one. With the email it names one login. */
  orgId?: string | null;
  /** The plan as the CLI names it, or null when it reports none. */
  plan: string | null;
  /** False when signed in with no subscription; null when the CLI cannot tell. */
  hasSubscription: boolean | null;
}

interface AccountSupportBase {
  /**
   * Variables the CLI uses ahead of any stored login. Kangentic never removes them;
   * the agent's card names one that is set, on one line.
   */
  overridingCredentialEnvVars: readonly string[];
  /**
   * Classifies a turn failure as plan exhaustion (not a transient rate limit). Built from a
   * captured exhausted run, never guessed.
   */
  isUsageLimitFailure?(detail: string): boolean;
  /**
   * Classifies a turn failure as the provider refusing the account itself (its plan lapsed, its
   * organization no longer allows it, the account is on hold): no turn will run on it until the
   * owner acts, whatever its usage says (task #1278). Built from the CLI's documented failure
   * codes and a captured refused run, never guessed. An adapter that declares this declares
   * `checkPlan` too: an answered check turn is the only thing that clears the mark it leads to.
   */
  isPlanRefusal?(detail: string): boolean;
  /**
   * The usage windows the CLI's plans have, shortest first, including one an account has not
   * opened yet (Claude's 5h window, reported only once the account has run in it). Each account
   * row draws a line per window, an unopened one as Not started, and none for a window its idle
   * read says the account does not have (`IdleUsageReading.absentWindowIds`). Absent: rows show
   * only what was reported.
   */
  usageWindows?: readonly AgentUsageWindowShape[];
}

export interface FolderAccountSupport extends AccountSupportBase {
  kind: 'folder';
  /**
   * The variables that put one CLI run on an account folder: the CLI's own home variable
   * (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, ...) naming the folder, and anything that must go with it
   * (a keyring opt-out, a file both homes share by path). `defaultHome` is the agent's own home.
   */
  accountEnv(accountFolder: string, defaultHome: string): Record<string, string>;
  /**
   * The variables of `accountEnv` that name a place inside the account folder. A shell's rc file
   * can export one over the value a session's terminal was given, so the typed command sets them
   * again, and an inherited one that names a Kangentic account folder is dropped at boot
   * (`inherited-home-env.ts`). `tests/unit/inherited-home-env.test.ts` holds each adapter to its
   * `accountEnv`.
   */
  homeEnvVars: readonly string[];
  /**
   * The agent's own home: what account #1 uses. Honours an inherited home variable, so a user who
   * already runs the CLI with one keeps that folder as account #1.
   */
  defaultHome(): string;
  /**
   * The home the CLI uses when no home variable is set (`~/.claude`). A link into it in an account
   * folder is one Kangentic made under a launch with no inherited home, so it is relinked rather
   * than blocking the account. Absent: only the accounts folder and the recorded home count.
   */
  builtinHome?(): string;
  /**
   * Where the CLI keeps its data inside an account folder, when its home variable names the
   * parent of that data. Gemini's replaces the user's home folder, so its data is `<folder>/.gemini`
   * while `defaultHome()` is `~/.gemini` itself.
   */
  accountDataSubfolder?: string;
  /** The arguments that run the CLI's own sign-in in a terminal. Empty: the CLI itself. */
  loginArgs: readonly string[];
  /**
   * Arguments added to `loginArgs` to fill in the email of the login a row names, when the CLI's
   * sign-in takes one (Claude's `--email`). Absent: the sign-in starts with no email.
   */
  loginEmailArgs?(email: string): string[];
  /**
   * Who is signed in to `home` (null: the agent's own login), read from the CLI's own files with
   * no CLI run, so it is cheap enough for every turn end. Null when the files give no answer (a
   * file missing or mid-write, no login recorded): no answer is never a change of login. A read
   * that differs from the row is confirmed with `identify` before anything changes. It never
   * rejects: a file it cannot read is no answer, and the service awaits it after it has written
   * a change, with no catch of its own.
   */
  readHomeIdentity?(home: string | null): Promise<{ email: string; orgId: string | null } | null>;
  /**
   * The files a sign-in rewrites in `home` (null: the agent's own), watched so a login replaced
   * outside Kangentic is noticed. Empty where the login lives elsewhere (an OS keychain).
   */
  loginFiles?(home: string | null): string[];
  /**
   * The sign-in happens inside the CLI's own screen, which the user leaves when done, instead of
   * a command that ends by itself. The terminal then starts in the account folder: such a CLI
   * reads its working folder's settings as a project's, and the account folder has none.
   */
  loginIsInteractive?: boolean;
  /**
   * Each home keeps its login apart, keyed to its own folder, so no account's CLI process can
   * write another home's login. A listed login that reaches a home with no Kangentic sign-in, while
   * no Kangentic window held the focus, is then a sign-in outside Kangentic: it is counted, not
   * reported (`outside_sign_in_while_away`). Absent: such a change is reported.
   */
  homeLoginsKeptApart?: boolean;
  sharedEntries: readonly SharedEntry[];
  /**
   * Copies what a resume needs into the home it runs on: the conversation itself, when it is only in
   * a home the CLI no longer reads, and what it keeps in a home's own folder (an `own-dir` entry),
   * from whichever home holds the newest copy. Runs on every resume once the account is chosen and
   * its folder is ready, for a single login too. The account service logs a failure and the spawn
   * goes on.
   */
  carryConversation?(input: ConversationCarryInput): Promise<void>;
  /**
   * A conversation can only go on under the account that started it: the provider ties what the
   * conversation stores to that account. A resume then runs on that account while it is signed
   * in, wherever the list has moved it, and Switch to leaves running sessions where they are.
   */
  conversationsStayOnAccount?: boolean;
  /**
   * Built from the CLI's source and docs, never run on a real second account. A sign-in that
   * cannot be read back, or a session that starts signed out, is then reported, so a wrong guess
   * shows up. Left off once the declaration has been run with real accounts.
   */
  unproven?: boolean;
  /**
   * The provider's words for refusing a conversation under this account (one it tied to another
   * account). Reported when a turn fails with them.
   */
  isConversationRefusal?(detail: string): boolean;
  /**
   * Reads who is signed in to `home`, or to the agent's own login when `home` is null (the run
   * then sets no home variable, so the CLI reads exactly what the user's own terminal does).
   * Must not print or return a token. Throws `IdentityReadError` when the CLI gave no answer, so
   * a failed run never marks an account signed out.
   */
  identify(cliPath: string, home: string | null): Promise<AccountIdentity>;
  /**
   * Reads the account's usage windows with no session running on it: no model turn, no cost, and
   * nothing written to the shared history or conversations. Null, an empty list, or a thrown
   * `EmptyUsageReadError` (which names why) when it gives no windows; the account then keeps its
   * last values and the service logs it. Throws `UnreadableUsageError` for an answer in a shape
   * it does not know. Absent for a CLI with no such read. A reading may also name the declared
   * windows the account does not have at all (`IdleUsageReading.absentWindowIds`).
   */
  readIdleUsage?(cliPath: string, home: string | null): Promise<RateLimitWindow[] | IdleUsageReading | null>;
  /**
   * Runs one short turn in `home` (null: the agent's own login) to learn whether the provider takes
   * the account (task #1278). A refused turn costs nothing; an answered one is one short turn, and
   * writes no conversation. Throws `PlanCheckError` when the run gave no answer either way (a
   * timeout, no network, a CLI that would not start), so a failed check never changes an account.
   * Absent for a CLI with no such run.
   */
  checkPlan?(cliPath: string, home: string | null): Promise<PlanCheck>;
}

/**
 * What a check turn found. `refused` carries the provider's own words, its first sentence, when
 * the run printed them.
 */
export type PlanCheck = { outcome: 'answered' } | { outcome: 'refused'; text: string | null };

/** A check turn gave no answer about the account: it timed out, could not reach the provider, or printed nothing readable. */
export class PlanCheckError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The check turn gave no answer about the account', options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PlanCheckError';
  }
}

/**
 * An idle read that says which declared windows the account does not have, besides the ones it
 * reported: Claude's cache names a window the plan lacks as null (a plan with no 5h limit).
 */
export interface IdleUsageReading {
  windows: RateLimitWindow[];
  /** Ids of `usageWindows` the account does not have. A window merely not opened yet is not one. */
  absentWindowIds: string[];
  /**
   * When the provider gave these numbers (epoch ms), which a CLI's own cache can put minutes
   * before the read. Absent: unknown, and the reading then never lowers a full window
   * (`keepFullWindowsOfIdleRead`).
   */
  fetchedAtMs?: number;
}

export interface KeyFileAccountSupport extends AccountSupportBase {
  kind: 'key-file';
  /** The variable names a key file may set for this agent. A name ending in `*` is a prefix. */
  keyEnvVars: readonly string[];
  /**
   * A variable naming a file the CLI loads after its own `.env` files, over them. When set, a
   * session on a key-file account points it at the key file too, so a key in the user's home or
   * project `.env` cannot replace the account's (Aider's `AIDER_ENV_FILE`).
   */
  envFileVar?: string;
}

export type AgentAccountSupport = FolderAccountSupport | KeyFileAccountSupport;

/**
 * Whether a running session of the agent can be moved to another account: restarted there,
 * resuming its conversation. False where a conversation stays on the account that started it
 * (`conversationsStayOnAccount`, Codex). Null for an agent that declares no accounts.
 */
export function sessionsCanMove(support: AgentAccountSupport | undefined): boolean | null {
  if (!support) return null;
  return !(support.kind === 'folder' && support.conversationsStayOnAccount === true);
}
