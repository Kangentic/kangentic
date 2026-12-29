import fs from 'node:fs';
import path from 'node:path';
import {
  EmptyUsageReadError,
  IdentityReadError,
  PlanCheckError,
  UnreadableUsageError,
  unreadableUsageKeysOf,
  usageCacheAgeOf,
  type AccountIdentity,
  type DeriveContext,
  type EmptyUsageReadReason,
  type FolderAccountSupport,
  type IdleUsageReading,
  type PlanCheck,
  type SharedEntry,
  type UsageCacheAge,
} from '../../../accounts/account-support';
import { withoutByteOrderMark } from '../../../accounts/byte-order-mark';
import type { RateLimitWindow } from '../../../../shared/types';
import { readFileTracked } from '../../../open-reads';
import { execRunFailureOf } from '../../../utility-process/off-main-exec';
import { describeUnreadableCliOutput } from '../../../shared/cli-output-shape';
import { isKangenticMadeFolder } from '../../shared/kangentic-made-folder';
import { isPlainRecord } from '../../shared/plain-record';
import { builtinClaudeHomeDir, claudeHomeDir, claudeStatePathForHome, isDefaultClaudeHome, withClaudeJsonFileLock } from './claude-json-lock';
import { runClaudeCli } from './cli-run';
import { claudeTakesSafeMode, SAFE_MODE_FLAG } from './safe-mode';
import { carryClaudeConversation } from './transcript-carry';
import { RATE_LIMIT_WINDOWS } from './status-parser';

/**
 * Claude Code accounts (task #1057). `CLAUDE_CONFIG_DIR` is Claude's documented way to stay
 * signed in to several accounts (Authentication, "Log in with multiple accounts"): each folder
 * keeps its own `.credentials.json` and, on macOS, its own Keychain entry. Read from the published
 * packages (1.0.128, 2.0.77 and 2.1.112, the last with readable source, Sentry DESKTOP-4R): with
 * `CLAUDE_CONFIG_DIR` set, the item's name ends in the first 8 hex digits of the folder's SHA-256,
 * so no account's process can write another home's login (`homeLoginsKeptApart`, probe P5 in
 * `docs/integrations/accounts.md`). That was read from code and docs, not run on a Mac. The one
 * exception Claude's docs name, a Console sign-in with no API key, is kept outside the folder and has
 * no plan to track.
 *
 * Measured with three real accounts on Claude Code 2.1.319: a second login in its own folder left
 * the default one signed in; an interactive session wrote its transcript through a `projects`
 * junction into the default home; a conversation with a signed thinking block started on one
 * account resumed on another; two accounts writing at once left both transcripts whole; the
 * prompt history hard link survived Claude's writes.
 *
 * Measured on 2.1.322 (task #1070, `scripts/probe-claude-plan-tool-approval.js --layouts`, a
 * sandboxed home and a local API stand-in): Claude checks a Write through a link both as asked and
 * where it lands. Through a `plans` junction into `~/.claude` the plan file Write prompted ("Do you
 * want to create ...md?") and through a junction anywhere else plan mode refused it, so `plans` is
 * each account's own folder and a resume carries its plan file over (`plan-carry.ts`). An auto
 * memory Write through the `projects` junction prompted the same way in default and acceptEdits
 * mode, so an account session names its memory folder by its real path in the default home
 * (`auto-memory-folder.ts`), which wrote with no prompt. With every other folder linked, Write,
 * Read, Edit and Bash in the project ran with no prompt and the transcript landed through the
 * link. A real account session wrote `file-history`, `session-env` and `shell-snapshots` through
 * their links with no prompt. `todos`, `tasks` and `paste-cache` are unmeasured.
 */

/** Keys Claude resets on logout, plus install ids and caches: the account's own, never copied. */
const ACCOUNT_BOUND_KEYS = new Set([
  'oauthAccount',
  'userID',
  'machineID',
  'primaryApiKey',
  'firstStartTime',
  'firstStartVersion',
  'claudeCodeFirstTokenDate',
  'subscriptionNoticeCount',
  'hasAvailableSubscription',
  'additionalModelOptionsCache',
  'additionalModelOptionsAnsweredAt',
  'additionalModelCostsCache',
  'modelAccessCache',
  'orgModelDefaultCache',
  'cachedArtifactRoster',
  'artifactRosterDenied',
  'lastSeenOrgDefaultUpdatedAt',
  'clientDataCache',
  'clientDataCacheSlots',
  'autoCompactWindowsCache',
  'cachedUsageUtilization',
  'metricsStatusCache',
  'metricsStatusCacheByPrincipal',
  'githubWebConnectionStatusCache',
  'startupPrefetchedAt',
  // The fullscreen boot canary is per process and per folder. Copying another folder's record
  // would read as a failed start of this one (pty-teardown-grace.md).
  'fullscreenBootPending',
]);

function isAccountBound(key: string): boolean {
  return ACCOUNT_BOUND_KEYS.has(key) || key.includes('Cache') || key.startsWith('cached') || key.startsWith('passes');
}


/** Per-entry maps: the default home wins for entries it has, the account keeps its own others. */
const MERGED_BY_ENTRY = new Set(['projects', 'mcpServers']);

/**
 * The keys Claude's settings reference lists with the scope "Global config": settings `/config`
 * and its commands store in `.claude.json`, and ignore in `settings.json`
 * (code.claude.com/docs/en/settings-reference, read 2026-11-19, with the two keys it marks as
 * removed left out). Theme, model, effort and permission rules are not here: Claude keeps those
 * in `settings.json`. This list only decides what a refresh reports as replaced, so a key missing
 * from it costs a report and breaks nothing.
 */
const GLOBAL_CONFIG_KEYS = [
  'autoConnectIde',
  'autoInstallIdeExtension',
  'claudeInChromeDefaultEnabled',
  'copyFullResponse',
  'copyOnSelect',
  'defaultToAgentsView',
  'diffTool',
  'externalEditorContext',
  'leftArrowOpensAgents',
  'prStatusFooterEnabled',
];

/**
 * What a user sets in a folder's entry: its local-scope MCP servers (`claude mcp add`, the
 * default scope) and its approval lists. Every other field is Claude's own record of the last
 * run there, and trust is kept by the derive itself.
 */
const PROJECT_USER_FIELDS = ['mcpServers', 'allowedTools', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'disabledMcpServers'];

/**
 * The server Kangentic's own trust step approves in every folder it spawns in
 * (`applyMcpServerTrust` in `trust-manager.ts`). No user put it there, so it is no part of what
 * one configures. Measured on the dogfooding machine: it was in 6,146 of 6,643 folders, and
 * counting it made the record 1.4 MB.
 */
const KANGENTIC_MCP_SERVER = 'kangentic';

function userServerPart(name: string): string {
  return `mcpServers/${name}`;
}

/** A folder's approved `.mcp.json` servers, without the one Kangentic approves itself. */
function userApprovedServers(value: unknown): unknown {
  return Array.isArray(value) ? value.filter((name) => name !== KANGENTIC_MCP_SERVER) : value;
}

/** A field's value as a part: nothing for an empty list or map, a list of names in one order. */
function userFieldValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    return value.every((item) => typeof item === 'string') ? [...value].sort() : value;
  }
  if (isPlainRecord(value)) return Object.keys(value).length === 0 ? undefined : value;
  return value ?? undefined;
}

/**
 * What a user configures in a Claude state file, as the parts a refresh watches (`userParts`):
 * each user-scope MCP server, each folder's local-scope servers and approval lists, and the
 * global config keys. Measured on Claude Code 2.1.328: one session rewrote eight shared top-level
 * keys of this file by itself (`numStartups`, `tipsHistory`, `lastReleaseNotesSeen`,
 * `githubRepoPaths` and others) and each folder's `last*` fields, so nothing of that kind is a
 * part, or every spawn would report a change nobody made.
 *
 * Empty lists and maps are left out, and so is the one server Kangentic approves by itself. A
 * home's file holds thousands of folders nobody configured, and the record of it stays a handful
 * of lines.
 */
export function claudeUserConfigParts(state: Record<string, unknown>): Record<string, unknown> {
  const parts: Record<string, unknown> = {};
  for (const key of GLOBAL_CONFIG_KEYS) {
    if (state[key] !== undefined) parts[`config/${key}`] = state[key];
  }
  if (isPlainRecord(state.mcpServers)) {
    for (const [name, server] of Object.entries(state.mcpServers)) parts[userServerPart(name)] = server;
  }
  if (isPlainRecord(state.projects)) {
    for (const [folder, entry] of Object.entries(state.projects)) {
      if (!isPlainRecord(entry)) continue;
      for (const field of PROJECT_USER_FIELDS) {
        const value = userFieldValue(field === 'enabledMcpjsonServers' ? userApprovedServers(entry[field]) : entry[field]);
        if (value !== undefined) parts[`projects/${folder}/${field}`] = value;
      }
    }
  }
  return parts;
}

const NOTHING_REMOVED: DeriveContext = { removedFromHome: new Set() };

/** Settings maps whose entries are each a part: an environment variable, an enabled plugin. */
const SETTINGS_MAPS_BY_ENTRY = new Set(['env', 'enabledPlugins']);

/** Permission lists whose rules are each a part, so a rule added in the home and one added on the account both stay. */
const PERMISSION_RULE_LISTS = new Set(['allow', 'deny', 'ask']);

/**
 * What a user sets in Claude's `settings.json`, as the parts a refresh keeps or replaces one by
 * one: each top-level key, except each environment variable (`env/<name>`), each plugin
 * (`enabledPlugins/<id>`), each permission rule (`permissions/allow/<rule>`) and each other
 * permission key (`permissions/<key>`). An empty map or list, or one that is not the shape Claude
 * documents, is one part under its own name. A rule listed twice is one part, and is written back
 * once. `settingsFromParts` reads these names back, so the two change together.
 *
 * Claude also writes this file by itself. Measured on 2.1.332 with a temp `CLAUDE_CONFIG_DIR`
 * and no login: one start rewrote a legacy `model` id to `opus` and moved an accepted bypass
 * prompt out of `.claude.json` as `skipDangerousModePermissionPrompt`. A part the account changed
 * stays, so such a write is kept rather than replaced and reported at every spawn.
 */
export function claudeSettingsParts(settings: Record<string, unknown>): Record<string, unknown> {
  const parts: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) continue;
    if (SETTINGS_MAPS_BY_ENTRY.has(key) && isPlainRecord(value) && Object.keys(value).length > 0) {
      for (const [name, entryValue] of Object.entries(value)) parts[`${key}/${name}`] = entryValue;
    } else if (key === 'permissions' && isPlainRecord(value) && Object.keys(value).length > 0) {
      for (const [permissionKey, permissionValue] of Object.entries(value)) {
        const rules = Array.isArray(permissionValue) && PERMISSION_RULE_LISTS.has(permissionKey) ? permissionValue : null;
        if (rules && rules.length > 0 && rules.every((rule) => typeof rule === 'string')) {
          for (const rule of rules) parts[`permissions/${permissionKey}/${rule}`] = true;
        } else {
          parts[`permissions/${permissionKey}`] = permissionValue;
        }
      }
    } else {
      parts[key] = value;
    }
  }
  return parts;
}

/**
 * A settings file's text as an object, or null. A leading byte order mark, which some Windows
 * editors save, is no content: `JSON.parse` refuses it, and the home's file would read as
 * unreadable at every refresh, so no change of the home's would reach an account.
 */
export function parseSettingsText(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(withoutByteOrderMark(text));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    // report-ok: text that is not JSON is an answer the refresh judges (unreadable), not a failure.
    return null;
  }
}

/**
 * Settings built from `claudeSettingsParts` parts, in their order: a part's map or list is made
 * where it first appears. Each map and rule list is copied once and then filled in place, so a
 * value a part carried from the home's or the account's file is never changed, and a list of N
 * rules costs N steps.
 */
function settingsFromParts(parts: Record<string, unknown>): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  const builtMaps = new Map<string, Record<string, unknown>>();
  const builtRuleLists = new Map<string, { rules: unknown[]; written: Set<unknown> }>();
  // A whole-map part placed after the map was built replaces it, so the next entry copies again.
  const builtMap = (key: string): Record<string, unknown> => {
    const built = builtMaps.get(key);
    if (built && settings[key] === built) return built;
    const existing = settings[key];
    const made: Record<string, unknown> = isPlainRecord(existing) ? { ...existing } : {};
    builtMaps.set(key, made);
    settings[key] = made;
    return made;
  };
  for (const [part, value] of Object.entries(parts)) {
    const [head, ...rest] = part.split('/');
    if (rest.length === 0 || (!SETTINGS_MAPS_BY_ENTRY.has(head) && head !== 'permissions')) {
      settings[part] = value;
    } else if (head !== 'permissions' || rest.length === 1) {
      builtMap(head)[rest.join('/')] = value;
    } else {
      const permissions = builtMap(head);
      const [permissionKey, ...ruleWords] = rest;
      const rule = ruleWords.join('/');
      let list = builtRuleLists.get(permissionKey);
      if (!list || permissions[permissionKey] !== list.rules) {
        const existing = permissions[permissionKey];
        const rules: unknown[] = Array.isArray(existing) ? [...existing] : [];
        list = { rules, written: new Set(rules) };
        builtRuleLists.set(permissionKey, list);
        permissions[permissionKey] = rules;
      }
      if (!list.written.has(rule)) {
        list.rules.push(rule);
        list.written.add(rule);
      }
    }
  }
  return settings;
}

/**
 * The account's `settings.json`: the default home's, with each part the account changed by itself
 * since the last refresh (`accountOwnParts`) kept as the account has it, or kept removed. A part
 * the home changed too is the home's. Rules keep the home's order, with the account's own after.
 */
export function deriveClaudeSettings(
  source: Record<string, unknown>,
  current: Record<string, unknown>,
  context: DeriveContext = NOTHING_REMOVED,
): Record<string, unknown> {
  const ownParts = context.accountOwnParts ?? new Set<string>();
  if (ownParts.size === 0) return { ...source };
  const accountParts = claudeSettingsParts(current);
  const parts = claudeSettingsParts(source);
  for (const part of ownParts) {
    if (Object.hasOwn(accountParts, part)) {
      parts[part] = accountParts[part];
    } else {
      delete parts[part];
    }
  }
  return settingsFromParts(parts);
}

/**
 * The account's `.claude.json`: every shared answer from the default home (onboarding, trusted
 * folders, MCP servers), and its own login fields and caches untouched. A folder trusted only in
 * this account stays trusted. A user-scope server the home held and removed goes from the
 * account too; one added on the account stays there.
 */
export function deriveClaudeAccountState(
  source: Record<string, unknown>,
  current: Record<string, unknown>,
  context: DeriveContext = NOTHING_REMOVED,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(source)) {
    if (isAccountBound(key)) continue;
    if (MERGED_BY_ENTRY.has(key) && isPlainRecord(value) && isPlainRecord(current[key])) {
      const own = current[key] as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...own, ...value };
      if (key === 'projects') {
        // Kangentic trusts a folder it made in the home before any account spawns there, so a
        // Kangentic-made folder the home no longer holds is one its removal dropped. Merged with
        // `{ ...own, ...home }` alone, every account kept its own copy of thousands of them, and
        // a sweep of one file was refilled from the other ten minutes later (task #1190). The
        // home's other folders are not judged: an account may have trusted one by itself.
        for (const folder of Object.keys(own)) {
          if (!isKangenticMadeFolder(folder) || Object.hasOwn(value, folder)) continue;
          delete merged[folder];
          for (const part of Object.keys(claudeUserConfigParts({ projects: { [folder]: own[folder] } }))) {
            context.discardedParts?.add(part);
          }
        }
        for (const [folder, entry] of Object.entries(value)) {
          const ownEntry = own[folder];
          if (isPlainRecord(ownEntry) && ownEntry.hasTrustDialogAccepted === true && isPlainRecord(entry)) {
            merged[folder] = { ...entry, hasTrustDialogAccepted: true };
          }
        }
      }
      next[key] = merged;
    } else {
      next[key] = value;
    }
  }
  // Done after the loop, which visits only keys the home still has: when the home removes its
  // last server its file has no `mcpServers` left, and the merge above never runs.
  if (context.removedFromHome.size > 0 && isPlainRecord(next.mcpServers)) {
    next.mcpServers = Object.fromEntries(
      Object.entries(next.mcpServers).filter(([name]) => !context.removedFromHome.has(userServerPart(name))),
    );
  }
  return next;
}

const CONVERSATION_FOLDERS = ['projects', 'file-history', 'session-env', 'shell-snapshots', 'todos', 'tasks', 'paste-cache', 'transcripts'];
const SETUP_FOLDERS = ['skills', 'agents', 'commands', 'plugins', 'rules', 'themes', 'workflows', 'output-styles'];

const SHARED_ENTRIES: readonly SharedEntry[] = [
  ...CONVERSATION_FOLDERS.map((name): SharedEntry => ({ name, how: 'link-dir', conversationBearing: true })),
  ...SETUP_FOLDERS.map((name): SharedEntry => ({ name, how: 'link-dir', conversationBearing: false })),
  // Plan mode allows a plan file Write only where it lands in the account's own `plans`, so this
  // one is never a link. A resume carries the conversation's plan file in (`carryConversation`).
  { name: 'plans', how: 'own-dir' },
  { name: 'history.jsonl', how: 'hardlink-file', conversationBearing: false },
  // Claude saves these two by replacing the file, which would break a link, so neither is linked.
  // `settings.json` (`/config` options, the model, enabled plugins, permission rules, a status
  // line) is built part by part, so what the account changed stays on that account until the
  // home changes the same part (Sentry DESKTOP-65). It has no `lock`, because Claude takes none on
  // this file. `keybindings.json` is a whole copy, and a copy that replaces a change made from a
  // session on the account is reported.
  {
    name: 'settings.json',
    how: 'derive-json',
    derive: deriveClaudeSettings,
    userParts: claudeSettingsParts,
    keepAccountParts: true,
    parse: parseSettingsText,
    writeSource: 'agent_account_settings',
  },
  { name: 'keybindings.json', how: 'copy-file', reportReplaced: true },
  {
    // An import, not a copy: Claude already loads ~/.claude/CLAUDE.md as a parent folder's memory
    // for projects under the home folder, so a copy would load it twice.
    name: 'CLAUDE.md',
    how: 'text',
    text: (home) => {
      if (isDefaultClaudeHome(home)) return '@~/.claude/CLAUDE.md\n';
      try {
        return fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8');
      } catch {
        return null;
      }
    },
  },
  {
    name: '.claude.json',
    how: 'derive-json',
    sourcePath: claudeStatePathForHome,
    targetPath: (accountFolder) => path.join(accountFolder, '.claude.json'),
    derive: deriveClaudeAccountState,
    userParts: claudeUserConfigParts,
    lock: (targetPath, operation) => withClaudeJsonFileLock(targetPath, operation),
  },
];

/**
 * Reads `claude auth status` (JSON, never a token). A signed-out folder exits non-zero and still
 * prints `{"loggedIn": false}` (measured on 2.1.327). Null for output that is not that JSON, or JSON
 * with no `loggedIn` answer: the CLI gave no answer, which is not the same as an answer that says
 * signed out.
 */
export function parseClaudeAuthStatus(output: string): AccountIdentity | null {
  let parsed: Record<string, unknown> | null;
  try {
    const value: unknown = JSON.parse(output);
    parsed = isPlainRecord(value) ? value : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed.loggedIn !== 'boolean') return null;
  const signedIn = parsed.loggedIn;
  const email = typeof parsed.email === 'string' && parsed.email !== '' ? parsed.email : null;
  const orgId = typeof parsed.orgId === 'string' && parsed.orgId !== '' ? parsed.orgId : null;
  const planSource = typeof parsed.planTier === 'string' && parsed.planTier
    ? parsed.planTier
    : typeof parsed.subscriptionType === 'string' && parsed.subscriptionType
      ? parsed.subscriptionType
      : null;
  // The CLI's own name, made readable: `max_20x` reads "Max 20x".
  const planWords = planSource ? planSource.replace(/[_-]+/g, ' ').trim() : '';
  const plan = planWords ? planWords.charAt(0).toUpperCase() + planWords.slice(1) : null;
  const usesSubscription = parsed.authMethod === undefined || parsed.authMethod === 'claude.ai';
  return {
    signedIn,
    email,
    orgId,
    plan,
    hasSubscription: signedIn && usesSubscription ? plan !== null : null,
  };
}

/**
 * The login a Claude state file records (`oauthAccount.emailAddress` and `organizationUuid`,
 * present on 2.1.327), with no CLI run. Null when the file records none: no answer, never a
 * change of login.
 */
export function claudeStateLogin(state: unknown): { email: string; orgId: string | null } | null {
  if (!isPlainRecord(state) || !isPlainRecord(state.oauthAccount)) return null;
  const { emailAddress, organizationUuid } = state.oauthAccount;
  if (typeof emailAddress !== 'string' || emailAddress.trim() === '') return null;
  return {
    email: emailAddress.trim(),
    orgId: typeof organizationUuid === 'string' && organizationUuid !== '' ? organizationUuid : null,
  };
}

/** The last login read from each state file, with the size and time it was read at. */
const stateLoginCache = new Map<string, { size: number; changedAtMs: number; login: { email: string; orgId: string | null } | null }>();

/**
 * `readHomeIdentity` for Claude: the home's state file, read with no lock and no CLI. The file
 * also holds every project's history and runs past a megabyte, and this read runs at each turn
 * end, so it is parsed again only when its size or time has changed since the last read.
 */
async function readClaudeHomeLogin(home: string | null): Promise<{ email: string; orgId: string | null } | null> {
  const statePath = claudeStatePathForHome(home ?? claudeHomeDir());
  try {
    const stat = await fs.promises.stat(statePath);
    const cached = stateLoginCache.get(statePath);
    if (cached && cached.size === stat.size && cached.changedAtMs === stat.mtimeMs) return cached.login;
    const text = await readFileTracked(statePath);
    const login = claudeStateLogin(JSON.parse(text));
    stateLoginCache.set(statePath, { size: stat.size, changedAtMs: stat.mtimeMs, login });
    return login;
  } catch {
    // report-ok: a state file that is missing or mid-write is no answer, which the caller treats
    // as no change; the CLI read that confirms a change reports its own failures.
    return null;
  }
}

/**
 * The file a Claude sign-in rewrites in a home: `.credentials.json` on Windows and Linux. On macOS
 * the login is in the Keychain, so there is nothing to watch, and a replaced login there is
 * noticed at the next turn end, session end or scheduled pass.
 */
function claudeLoginFiles(home: string | null): string[] {
  if (process.platform === 'darwin') return [];
  return [path.join(home ?? claudeHomeDir(), '.credentials.json')];
}

/** The env that points one CLI run at an account's home. None for the agent's own login. */
function homeEnv(home: string | null): Record<string, string> | undefined {
  return home ? { CLAUDE_CONFIG_DIR: home } : undefined;
}

/** How old Claude's cached usage may be and still count as this read's answer. */
const IDLE_USAGE_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * The `limits[]` kinds whose spent flag fills a whole window, by the window's `utilization` key.
 * Only the kind measured spent is here (2.1.330, task #1147). A scoped entry (`weekly_scoped`, one
 * model's allowance) never fills the account, which other models can still use.
 */
const SPENT_LIMIT_WINDOW_KEYS: Readonly<Record<string, string>> = { weekly_all: 'seven_day' };

/**
 * The `utilization` keys of the windows Claude itself marks spent: a `limits[]` entry with
 * `is_active: true`, `percent` 100 and no `scope`. Measured on 2.1.330 with a spent weekly
 * allowance: the status line read 99 while the cache read `utilization` 100 and a `weekly_all`
 * entry at `percent` 100, `severity` `critical`, `is_active` true. A window Claude marks spent is
 * full whatever its percentage says, so a 99.x read never offers an account Claude will refuse.
 * The entry's own `percent` must say 100 too: an active entry under it was never measured, and
 * reading it as spent would hold a usable account at 100 until its reset.
 */
function spentWindowKeys(utilization: Record<string, unknown>): Set<string> {
  const spent = new Set<string>();
  if (!Array.isArray(utilization.limits)) return spent;
  for (const limit of utilization.limits) {
    if (!isPlainRecord(limit) || limit.is_active !== true || (limit.scope !== null && limit.scope !== undefined)) continue;
    if (typeof limit.percent !== 'number' || limit.percent < 100) continue;
    const key = typeof limit.kind === 'string' ? SPENT_LIMIT_WINDOW_KEYS[limit.kind] : undefined;
    if (key) spent.add(key);
  }
  return spent;
}

/**
 * The windows in Claude's own cached usage (`cachedUsageUtilization` in the account's state
 * file), in the shape the status line's `rate_limits` parse to. Measured on 2.1.319: each window
 * is null when it does not apply (Ultra has no 5h window), `utilization` is a percentage (99 where
 * `/usage` printed "99% used"), and `resets_at` is an ISO time. A window Claude marks spent in
 * `limits[]` reads 100 (`spentWindowKeys`). Otherwise why it gives no current windows: the state is
 * not a record (`state-not-record`), it holds no cache with a numeric `fetchedAtMs` (`no-cache`,
 * what a home looks like before Claude's first usage fetch, as with an API-key login), the cache is
 * older than `maxAgeMs` (`cache-stale`, with its age as a fixed word), or it holds no window.
 *
 * Throws `UnreadableUsageError` with the record's keys when `utilization` names none of the windows
 * this reader knows, and with the cache's keys when `utilization` is missing or neither a record
 * nor null. Either is a Claude Code release renaming the fields, which would empty every Claude
 * account's reading, and Sentry DESKTOP-4E could not tell it from a plan whose windows are all
 * null, which stays `no-windows`.
 */
export function readClaudeCachedUsage(
  state: unknown,
  nowMs: number,
  maxAgeMs: number = IDLE_USAGE_MAX_AGE_MS,
): IdleUsageReading | { empty: EmptyUsageReadReason; cacheAge?: UsageCacheAge } {
  if (!isPlainRecord(state)) return { empty: 'state-not-record' };
  const cache = state.cachedUsageUtilization;
  if (!isPlainRecord(cache) || typeof cache.fetchedAtMs !== 'number') return { empty: 'no-cache' };
  const cacheAgeMs = nowMs - cache.fetchedAtMs;
  if (cacheAgeMs > maxAgeMs) return { empty: 'cache-stale', cacheAge: usageCacheAgeOf(cacheAgeMs) };
  const utilization = cache.utilization;
  // Null is how Claude marks what does not apply. A missing field or another type is a renamed or
  // reshaped one, and the cache's own keys name what took its place.
  if (utilization === null) return { empty: 'no-windows' };
  if (!isPlainRecord(utilization)) throw new UnreadableUsageError(unreadableUsageKeysOf(cache));
  if (!RATE_LIMIT_WINDOWS.some(({ key }) => Object.hasOwn(utilization, key))) {
    throw new UnreadableUsageError(unreadableUsageKeysOf(utilization));
  }
  const spent = spentWindowKeys(utilization);
  const windows: RateLimitWindow[] = [];
  // A window the cache names as null is one the account does not have. A missing key says nothing.
  const absentWindowIds: string[] = [];
  for (const { key, ...windowShape } of RATE_LIMIT_WINDOWS) {
    const windowRaw = utilization[key];
    if (windowRaw === null) {
      absentWindowIds.push(windowShape.id);
      continue;
    }
    if (!isPlainRecord(windowRaw) || typeof windowRaw.utilization !== 'number' || !Number.isFinite(windowRaw.utilization)) continue;
    const resetsAtMs = typeof windowRaw.resets_at === 'string' ? Date.parse(windowRaw.resets_at) : Number.NaN;
    windows.push({
      ...windowShape,
      usedPercentage: spent.has(key) ? 100 : Math.min(100, Math.max(0, windowRaw.utilization)),
      resetsAt: Number.isFinite(resetsAtMs) ? Math.floor(resetsAtMs / 1000) : 0,
    });
  }
  return windows.length > 0 ? { windows, absentWindowIds, fetchedAtMs: cache.fetchedAtMs } : { empty: 'no-windows' };
}

/**
 * An idle account's usage, from `claude -p /usage`. Measured on 2.1.319 (task #1057): the run
 * takes about 1.2 s, makes no model turn and costs nothing, and with `--no-session-persistence`
 * adds no line to the shared `history.jsonl` and no transcript. Typing `/usage` into a hidden
 * terminal added both, and `--safe-mode` there runs no status line, so that route was dropped.
 * The run refreshes the account's cached usage once it is stale, and the cache is what is read:
 * the printed text carries the same numbers as prose in the machine's time zone. Throws
 * `EmptyUsageReadError` naming why when the read gives no current windows, and
 * `UnreadableUsageError` for a cache that names none of the known windows. A CLI too old for
 * `--safe-mode` is not run at all (`safe-mode.ts`): the read says `cli-too-old`, which the service
 * counts and does not report.
 */
async function readClaudeIdleUsage(cliPath: string, home: string | null): Promise<IdleUsageReading> {
  if (!claudeTakesSafeMode(cliPath)) throw new EmptyUsageReadError('cli-too-old');
  try {
    await runClaudeCli(cliPath, ['-p', '/usage', '--no-session-persistence', SAFE_MODE_FLAG], 30_000, homeEnv(home));
  } catch (error) {
    // The run's own text can name a folder, so only its first line stays here, in the local log.
    console.warn('[ACCOUNTS] Claude usage run failed:', error instanceof Error ? error.message.split('\n')[0] : String(error));
    // The error and how the run ended go on with it: a timeout, an exit and a CLI that would
    // not start all read `run-failed`, and the service's report could not tell them apart.
    throw new EmptyUsageReadError('run-failed', { cause: error, runFailure: execRunFailureOf(error) });
  }
  let state: unknown;
  try {
    state = JSON.parse(await readFileTracked(claudeStatePathForHome(home ?? claudeHomeDir())));
  } catch {
    // report-ok: a state file that is missing or mid-write is what this error names, and the
    // account service reports it.
    throw new EmptyUsageReadError('state-unreadable');
  }
  const reading = readClaudeCachedUsage(state, Date.now());
  if ('empty' in reading) throw new EmptyUsageReadError(reading.empty, { cacheAge: reading.cacheAge });
  return reading;
}

/**
 * The plan's own name ("Ultra"), which Claude keeps in the account's state file
 * (`oauthAccount.planDisplayName`) and shows in its banner. `claude auth status` reports only
 * the tier (`max_20x`). Null when the file has none.
 */
export function claudePlanDisplayName(state: unknown): string | null {
  if (!isPlainRecord(state) || !isPlainRecord(state.oauthAccount)) return null;
  const name = state.oauthAccount.planDisplayName;
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
}

async function readClaudePlanDisplayName(home: string | null): Promise<string | null> {
  try {
    const statePath = claudeStatePathForHome(home ?? claudeHomeDir());
    return claudePlanDisplayName(JSON.parse(await readFileTracked(statePath)));
  } catch {
    return null;
  }
}

/**
 * Who is signed in to a Claude home. A signed-out home exits non-zero and prints its JSON, which
 * is read as signed out. A run that printed no JSON (a timeout, a CLI mid-update) throws
 * `IdentityReadError`, so a busy machine never marks an account signed out. A run stopped at its
 * timeout is no answer whatever it printed.
 */
async function identifyClaudeAccount(cliPath: string, home: string | null): Promise<AccountIdentity> {
  let output: string;
  let runError: unknown;
  let runFailed = false;
  try {
    output = await runClaudeCli(cliPath, ['auth', 'status'], 30_000, homeEnv(home));
  } catch (error) {
    // report-ok: a signed-out home exits non-zero, so its printed answer is read below, and a run
    // with no answer throws `IdentityReadError` carrying this error. The account service reports
    // it from the second failed run in a row for the account.
    const failure = error as { stdout?: unknown; killed?: unknown };
    output = failure.killed !== true && typeof failure.stdout === 'string' ? failure.stdout : '';
    runError = error;
    runFailed = true;
  }
  const identity = parseClaudeAuthStatus(output);
  if (!identity && runFailed) {
    // The error and how the run ended go on with it: a timeout on a busy machine, an exit and a
    // CLI that would not start all read `run-failed`, and the report could not tell them apart.
    throw new IdentityReadError('run-failed', { cause: runError, runFailure: execRunFailureOf(runError) });
  }
  // The run exited 0, so only what it printed can say why. Its shape and length go on, never the text.
  if (!identity) throw new IdentityReadError('unreadable', { output: describeUnreadableCliOutput(output) });
  if (!identity.signedIn) return identity;
  // The name the user knows their plan by, when Claude has recorded one; the tier otherwise.
  const displayName = await readClaudePlanDisplayName(home);
  return displayName ? { ...identity, plan: displayName } : identity;
}

/**
 * The StopFailure `error` values that refuse the account itself rather than one turn: the hooks
 * reference lists `oauth_org_not_allowed`, `account_on_hold` and `billing_error` (task #1278). A
 * lapsed plan was measured as `oauth_org_not_allowed` on 2.1.333. None of them clears by waiting,
 * so the account takes no session until a check turn is answered.
 */
const PLAN_REFUSAL_HOOK_ERRORS: readonly string[] = ['oauth_org_not_allowed', 'account_on_hold', 'billing_error'];

/** Whether a failed turn's StopFailure `error` refuses the account itself. */
export function isClaudePlanRefusal(detail: string): boolean {
  return PLAN_REFUSAL_HOOK_ERRORS.includes(detail.trim());
}

/**
 * The `api_error_code` values of a `claude -p --output-format json` result that refuse the
 * account. Measured on 2.1.333 with a lapsed plan: exit 1, `is_error: true`, `api_error_status`
 * 403, `api_error_type` `permission_error`, `api_error_code` `oauth_not_allowed_for_organization`,
 * and Claude's own message in `result`. The hook names the same refusal `oauth_org_not_allowed`.
 */
const PLAN_REFUSAL_API_CODES: readonly string[] = ['oauth_not_allowed_for_organization', 'oauth_org_not_allowed'];

/** The first sentence of Claude's message: it joins a line of advice and a link with ` · `. */
function refusalFirstSentence(result: unknown): string | null {
  if (typeof result !== 'string') return null;
  const first = result.split(' · ')[0]?.trim() ?? '';
  if (first === '') return null;
  const sentence = /[.!?]$/.test(first) ? first : `${first}.`;
  return sentence.length > 300 ? `${sentence.slice(0, 297)}...` : sentence;
}

/**
 * Reads a check turn's JSON result. Null when the output holds no result Claude printed, which a
 * timeout or a CLI that would not start leaves.
 */
export function parseClaudePlanCheck(output: string): PlanCheck | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    // report-ok: output that is not the JSON result is no answer, which the caller turns into a
    // `PlanCheckError`.
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.type !== 'result' || typeof parsed.is_error !== 'boolean') return null;
  if (!parsed.is_error) return { outcome: 'answered' };
  // Only the measured codes: another 403 (a model the organization has not enabled) is not a
  // lapsed plan, and marking it would keep the account off every spawn.
  const code = typeof parsed.api_error_code === 'string' ? parsed.api_error_code : '';
  return PLAN_REFUSAL_API_CODES.includes(code) ? { outcome: 'refused', text: refusalFirstSentence(parsed.result) } : null;
}

/**
 * One short turn on a Claude home, to learn whether Claude takes the account (task #1278). Measured
 * on 2.1.333: a refused run takes under a second and costs nothing; `--no-session-persistence`
 * keeps the turn out of the conversations and the shared history. A refused run exits non-zero
 * and still prints its JSON, which is read the same way. Every argument stays a plain word:
 * `runClaudeCli` refuses any other, which would read as a check with no answer. A CLI too old for
 * `--safe-mode` gives no answer either, without a run (`safe-mode.ts`).
 */
async function checkClaudePlan(cliPath: string, home: string | null): Promise<PlanCheck> {
  if (!claudeTakesSafeMode(cliPath)) throw new PlanCheckError({ cause: undefined });
  let output: string;
  let runError: unknown;
  try {
    output = await runClaudeCli(cliPath, ['-p', 'hi', '--output-format', 'json', '--no-session-persistence', SAFE_MODE_FLAG], 60_000, homeEnv(home));
  } catch (error) {
    // report-ok: a refused run exits non-zero with its answer on stdout, read below; a run with
    // no answer throws `PlanCheckError` carrying this error, and the caller decides.
    const timedOut = isPlainRecord(error) && error.killed === true;
    output = !timedOut && isPlainRecord(error) && typeof error.stdout === 'string' ? error.stdout : '';
    runError = error;
  }
  const check = parseClaudePlanCheck(output);
  if (!check) throw new PlanCheckError({ cause: runError });
  return check;
}

export const CLAUDE_ACCOUNT_SUPPORT: FolderAccountSupport = {
  kind: 'folder',
  accountEnv: (accountFolder) => ({ CLAUDE_CONFIG_DIR: accountFolder }),
  homeEnvVars: ['CLAUDE_CONFIG_DIR'],
  // The agent's own home (account #1), which honours an inherited `CLAUDE_CONFIG_DIR`.
  defaultHome: claudeHomeDir,
  builtinHome: builtinClaudeHomeDir,
  loginArgs: ['auth', 'login'],
  // `claude auth login --email` fills in the address on the sign-in page; the browser still signs
  // in whatever claude.ai login it holds.
  loginEmailArgs: (email) => ['--email', email],
  readHomeIdentity: readClaudeHomeLogin,
  loginFiles: claudeLoginFiles,
  // Each `CLAUDE_CONFIG_DIR` keeps its own Keychain item and `.credentials.json` (probe P5, read
  // from the packages and docs, not run on a Mac).
  homeLoginsKeptApart: true,
  sharedEntries: SHARED_ENTRIES,
  carryConversation: carryClaudeConversation,
  identify: identifyClaudeAccount,
  readIdleUsage: readClaudeIdleUsage,
  // The 5h and 7d windows a Claude subscription can have. A plan may have no 5h window at all,
  // which its cached usage says with `five_hour: null` (`absentWindowIds`); a 5h window it has is
  // reported only once the account has run in it, and reads Not started until then.
  usageWindows: RATE_LIMIT_WINDOWS.map(({ id, label, iconKind, windowDurationSeconds }) => ({ id, label, iconKind, windowDurationSeconds })),
  // Claude's StopFailure hook names a usage limit `rate_limit`, the same word it uses for a
  // momentary 429 it retries by itself. The account layer tells the two apart by reading the
  // account's usage: only a full account is continued elsewhere.
  isUsageLimitFailure: (detail) => detail.includes('rate_limit'),
  isPlanRefusal: isClaudePlanRefusal,
  checkPlan: checkClaudePlan,
  // Claude's docs rank these above any stored login.
  overridingCredentialEnvVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE'],
};
