import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { BrowserWindow } from 'electron';
import { msg } from '@lingui/core/runtime-macro';
import { FileWatcher } from '../pty/readers/file-watcher';
import { IPC } from '../../shared/ipc-channels';
import type {
  BoardColumnConfig,
  BoardConfig,
  BoardProfile,
  BoardSectionConfig,
  BoardServeConfig,
  ProjectBoard,
  ShortcutConfig,
} from '../../shared/types';
import type { BoardPromptEntry } from '../../shared/board/board-prompts';
import { boardPriorityLevels } from './board-config/priority-levels';
import {
  allFileColumns,
  AUTOMATION_OWNERSHIP_KEYS,
  carriesColumns,
  ownsColumnAutomations,
  fileFormatVersionFor,
  FORMAT_WITH_PROMPTS,
  TEAM_FILE,
  LOCAL_FILE,
  migrateBoardColumnFields,
  mergeBoardConfigs,
  readObjectList,
  isJsonObject,
  validateBoardConfig,
  parseConfigJson,
  BoardConfigUnreadableError,
  isNewerFileFormat,
  localEntriesOf,
  newerFormatReason,
  readServeConfig,
} from './board-config/config-helpers';
import { fileHoldsUnreadableAutomations } from './board-config/apply-automations';
import {
  hashFilePath,
  hashString,
  contentMatchesFile,
  contentMatchesRaw,
  serializeBoardJson,
  atomicWriteJson,
  computeFingerprint,
} from './board-config/atomic-write';
import { applyBoardConfigToDb, type ColumnFieldResets, type DroppedBoard } from './board-config/apply-config';
import {
  boardsNotWritten,
  isUnknownBoardFile,
  noteBoardsWritten,
  UNKNOWN_BOARD_REASON,
  withUnwrittenTeamBoards,
} from './board-config/board-sections';
import { getProjectDb } from '../db/database';
import { BoardRepository } from '../db/repositories/board-repository';
import { COLUMN_FIELD_DEFAULTS } from './board-config/column-field-defaults';
import { buildSplitBoardConfigFromDb, jsonEqual, readTeamBoardColumns, type TeamBoardColumns } from './board-config/split-config';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { englishText } from '../../shared/i18n/english';
import type { LocalizedText, TextTranslator } from '../../shared/i18n/text';
import { translateText } from '../i18n/main-i18n';
import { createChokepointReporter } from '../analytics/handled-report';
import { agentPathsForProjectPath } from '../remote/host-paths';
import {
  HOST_TEAM_POLL_MS,
  HOST_TEAM_PENDING_REASON,
  HOST_TEAM_TOO_LARGE_REASON,
  HOST_TEAM_UNREACHABLE_REASON,
  HOST_TEAM_WRITE_FAILED_REASON,
  HOST_TEAM_RESEND_MAX_MS,
  HOST_TEAM_TOO_LARGE_POLL_MS,
  LOG_HAS_DETAILS_REASON,
  teamNotAppliedWarning,
  hostTeamFilePath,
  readHostTeamFile,
  writeHostTeamFile,
} from '../remote/remote-board-config';

/**
 * One report per defect in the board config's own work. `stage` says which step:
 * `write_back` is the export of the board to `kangentic.json` after an edit or an
 * open. `host_read` / `host_write` / `host_poll` are a remote project's team
 * file on its host. Never a column, a path or the file's text.
 */
const boardConfigReporter = createChokepointReporter('board_config');

/** What this computer last knew of a remote project's `kangentic.json` on its host. */
interface RemoteTeamState {
  hostId: string;
  hostPath: string;
  /**
   * The text the board reads: the host's as last read, or the text a push is
   * sending. undefined: not read yet. null: the host said it is absent.
   */
  content: string | null | undefined;
  /** The text the host last confirmed, by a read or by a write that landed. Each push expects it. */
  confirmed: string | null | undefined;
  /**
   * Why the last ask of the host failed: a read that got no answer, or a push
   * that failed (`HOST_TEAM_WRITE_FAILED_REASON`). Null once a read answers.
   * It can sit beside `tooLarge`, and readers check `tooLarge` first.
   */
  unreachableReason: LocalizedText | null;
  /** The last read reached the helper's cap, so the file is never applied or written. */
  tooLarge: boolean;
  /** The open-time apply/export has run against a definitive host answer. */
  applied: boolean;
  /**
   * An edit made here never reached the host. While the host still holds
   * `confirmed`, `content` keeps the edited text, the next export sends it, and
   * no apply of the host's older text runs first. Held for this run only.
   */
  unsavedEdit: boolean;
  /** The boards whose changes are first in `content`, to note as written once the host has that text. */
  boardsSent: { projectId: string; boardIds: string[] } | null;
  /** Pushes that failed in a row. Past the first, a resend waits longer each time. */
  writeFailures: number;
  /** When the poll may next resend an unsent edit. */
  resendAt: number;
  /** Bumped by every write here, so a read that started before one drops its answer. */
  writeGeneration: number;
  /** Bumped by a conflict, so the pushes queued behind it are dropped. */
  pushEpoch: number;
  pushesInFlight: number;
  /** Pushes run one at a time, each expecting what the one before it wrote. */
  pushQueue: Promise<void>;
  pullInFlight: Promise<void> | null;
  /** When a read last answered. A project with no poll reads again before an export. */
  readAt: number;
  /** When a read last started, so a lookup on a host that is down asks at most once per poll interval. */
  pullStartedAt: number;
}

/**
 * How often, and how far apart, a write-back retries: a file a lock is
 * holding, or a remote project's host file it reads again first.
 */
const WRITE_BACK_RETRIES = 3;
const WRITE_BACK_LOCK_RETRY_MS = 500;
/** How long after its own write the watcher, or a remote project's poll, ignores a team-file change. */
const WRITE_SUPPRESSION_MS = 1000;

const NOT_AN_OBJECT_REASON = msg`The file is not a JSON object.`;

/** The board's line for a file whose automations this build cannot fully read (see `doWriteBack`). */
const UNREADABLE_AUTOMATIONS_REASON =
  msg`kangentic.json holds automations this build cannot read, so board edits are not saved to it until the file is fixed.`;

/**
 * Why a config file that exists cannot be used (see `readProblem`).
 * `newerFormat` marks a team file in a format newer than this build reads:
 * it still applies, as far as this build can read it, but nothing writes it.
 */
interface ReadProblem {
  /** Translated for the board's banner, English in the log and in a thrown refusal. */
  reason: LocalizedText;
  transient: boolean;
  newerFormat?: boolean;
}

/**
 * The user-facing reason for a failed read: the error code only. Node's
 * message carries the absolute path, and the reason reaches the board's
 * banner, a toast, and an MCP command's error.
 */
function readErrorReason(code: string | undefined): LocalizedText {
  return code === undefined ? msg`Reading it failed with an unknown error.` : msg`Reading it failed with ${{ code }}.`;
}

/**
 * Parse a config file for the loaders, throwing when it holds valid JSON that
 * is not an object (`[]`, `"x"`). The loaders turn the throw into null, so a
 * reader treats that file as missing, which is how `readProblem` classifies it.
 */
function parseConfigObject(raw: string): Record<string, unknown> {
  const parsed = parseConfigJson(raw);
  if (!isJsonObject(parsed)) throw new RefusalError(englishText(NOT_AN_OBJECT_REASON));
  return parsed;
}

/** What a settings save writes when kangentic.json does not exist yet. */
function emptyTeamConfig(): Partial<BoardConfig> {
  return { version: fileFormatVersionFor([]), columns: [], actions: [], transitions: [] };
}

/** The column keys a removal from kangentic.local.json resets (see `localFieldResets`). */
const RESETTABLE_COLUMN_KEYS = new Set<keyof BoardColumnConfig>([
  ...(Object.keys(COLUMN_FIELD_DEFAULTS) as (keyof BoardColumnConfig)[]),
  'planExitTarget',
  'automations',
]);

/**
 * A config file's column entries by id, every board's. For the local file, an entry with no
 * id cannot be tracked, and a local-only one has no team column to fall back to.
 */
function localColumnsById(config: Partial<BoardConfig> | null): Map<string, BoardColumnConfig> {
  const byId = new Map<string, BoardColumnConfig>();
  for (const column of allFileColumns(config)) {
    if (typeof column.id === 'string') byId.set(column.id, column);
  }
  return byId;
}

/**
 * The fields to reset because `kangentic.local.json` stopped setting them
 * since the last apply: a key removed from a column's entry, an entry removed,
 * or the whole file deleted. Apply reads an absent key as "keep what the
 * database has", so without this the personal value would stay on the lane
 * and the next write-back would put it in `kangentic.json`. A key the team
 * column sets needs no reset: the merge already carries the team value.
 */
function localFieldResets(
  previousOverrides: Partial<BoardConfig> | null,
  currentOverrides: Partial<BoardConfig> | null,
  team: BoardConfig | null,
): ColumnFieldResets {
  const resets: ColumnFieldResets = new Map();
  const teamColumns = localColumnsById(team);
  const currentById = localColumnsById(currentOverrides);
  for (const [columnId, previousEntry] of localColumnsById(previousOverrides)) {
    const teamColumn = teamColumns.get(columnId);
    if (!teamColumn) continue;
    const currentEntry = currentById.get(columnId);
    const removedKeys = new Set<keyof BoardColumnConfig>();
    for (const rawKey of Object.keys(previousEntry)) {
      // Every key that owns the automations list stands for that list, as in the split.
      const key = (AUTOMATION_OWNERSHIP_KEYS.has(rawKey) ? 'automations' : rawKey) as keyof BoardColumnConfig;
      if (!RESETTABLE_COLUMN_KEYS.has(key)) continue;
      const stillSet = currentEntry !== undefined && (key === 'automations'
        ? ownsColumnAutomations(currentEntry)
        : key in currentEntry);
      if (stillSet) continue;
      // The merge carries the team's list when the team column has one to carry.
      const teamSets = key === 'automations'
        ? teamColumn.automations !== undefined || teamColumn.autoCommand !== undefined
        : teamColumn[key] !== undefined;
      if (!teamSets) removedKeys.add(key);
    }
    if (removedKeys.size > 0) resets.set(columnId, removedKeys);
  }
  return resets;
}

/**
 * The fields a local entry sets to null: an explicit clear, which is also how
 * the write-back saves a value cleared in the Column Manager. Apply reads a
 * null like an absent key, "keep what the database has", so without this a
 * value cleared by hand stays on the lane and the next write-back copies it
 * back into the file. Needs no snapshot, so it holds on the first open too.
 */
function localNullResets(overrides: Partial<BoardConfig> | null): ColumnFieldResets {
  const resets: ColumnFieldResets = new Map();
  for (const [columnId, entry] of localColumnsById(overrides)) {
    const clearedKeys = new Set<keyof BoardColumnConfig>();
    for (const [rawKey, value] of Object.entries(entry)) {
      const key = rawKey as keyof BoardColumnConfig;
      if (value === null && key !== 'automations' && RESETTABLE_COLUMN_KEYS.has(key)) clearedKeys.add(key);
    }
    if (clearedKeys.size > 0) resets.set(columnId, clearedKeys);
  }
  return resets;
}

/** Both reset lists for one apply, merged per column. */
function mergeResets(first: ColumnFieldResets, second: ColumnFieldResets): ColumnFieldResets {
  const merged: ColumnFieldResets = new Map(first);
  for (const [columnId, keys] of second) {
    merged.set(columnId, new Set([...(merged.get(columnId) ?? []), ...keys]));
  }
  return merged;
}

/**
 * Central orchestrator for shareable board configuration via kangentic.json.
 * Handles file watching, applying file state to the DB, write-back (DB -> file),
 * and ghost column lifecycle.
 *
 * The heavy lifting lives in:
 *   - `board-config/config-helpers.ts` - constants, migration, validation, merging
 *   - `board-config/apply-config.ts`   - BoardConfig -> DB (applyBoardConfigToDb)
 *   - `board-config/build-config.ts`   - DB -> BoardConfig (serializeColumn, buildBoardConfigFromDb)
 *   - `board-config/split-config.ts`   - DB -> kangentic.json + kangentic.local.json (buildSplitBoardConfigFromDb)
 *   - `board-config/column-field-defaults.ts` - a column field's value when no file sets it
 *   - `board-config/atomic-write.ts`   - hash + atomic-rename helpers
 *
 * Only watches the active (viewed) project. When the user switches projects,
 * attach() runs applyConfigOnOpen() which picks up any changes that happened
 * while the project was inactive. No background watchers for inactive projects.
 * A remote project's `kangentic.json` is its host's: the active one is polled
 * every `HOST_TEAM_POLL_MS` instead of watched, and writes are pushed to the
 * host (see `RemoteTeamState`). Its `kangentic.local.json` stays here.
 *
 * Reads of the ACTIVE project's two files are memoized: getDefaultBaseBranch()
 * fires on every task finalization and every renderer CONFIG_GET, and used to
 * re-read + re-parse both files each time. The cache is invalidated by every
 * write path in this class and by the FileWatchers on external edits, so at
 * worst a read within the watcher's 300ms debounce window after an external
 * edit serves the previous content - acceptable, since the DB reconcile flow
 * is itself watcher-driven. Non-active paths (the MCP writeBackForProject
 * route) always bypass the cache: they have no watcher to invalidate it.
 */
export class BoardConfigManager {
  private readonly isEphemeral: boolean;
  private readonly fingerprint: string;
  private activeProjectId: string | null = null;
  private activeProjectPath: string | null = null;
  private mainWindow: BrowserWindow | null = null;
  private teamWatcher: FileWatcher | null = null;
  private localWatcher: FileWatcher | null = null;
  private isWritingBack = false;
  private writeBackDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTeamContentHash: string | null = null;
  private lastLocalContentHash: string | null = null;
  /** Memoized parse of the ACTIVE project's kangentic.json / kangentic.local.json.
   *  `undefined` = not cached; `null` = file missing or unparseable. Both store
   *  and serve go through structuredClone: consumers mutate their copies
   *  (applyBoardConfigToDb renames/splices in place, mergeBoardConfigs aliases
   *  team column objects), so the cached instance must never leak. */
  private cachedTeamConfig: BoardConfig | null | undefined = undefined;
  private cachedLocalOverrides: Partial<BoardConfig> | null | undefined = undefined;
  /** The warnings of each project's last apply, kept so the renderer can fetch
   *  them. The open-time push can land before the renderer has made that project
   *  current (a launch restore, an open by folder path), and is dropped then. */
  private readonly lastWarningsByProject = new Map<string, string[]>();
  /** Each project's kangentic.local.json as it was last applied or written,
   *  so the next apply can tell which keys were removed since (see
   *  `localFieldResets`). In memory only: a key removed while the app is
   *  closed is not seen, and the docs say so. */
  private readonly appliedLocalByProject = new Map<string, Partial<BoardConfig> | null>();

  private readonly appliedListeners: Array<(projectId: string) => void> = [];
  /**
   * Last known host team file, by this computer's shell folder for that
   * project. Never pruned: an entry may hold an unsaved edit, and there is
   * one per remote project.
   */
  private readonly remoteTeamByPath = new Map<string, RemoteTeamState>();
  /** The active project is local, as looked up once at attach (see `remoteTeamOf`). */
  private activeTeamIsLocal = false;
  private activeRemotePoll: ReturnType<typeof setInterval> | null = null;

  constructor(options?: { ephemeral?: boolean }) {
    this.isEphemeral = options?.ephemeral ?? false;
    this.fingerprint = computeFingerprint();
  }

  /**
   * Set the active project (for write-back and file watching) and start watchers.
   * Detaches the previous project first.
   */
  attach(projectId: string, projectPath: string, mainWindow: BrowserWindow): void {
    this.detach();
    this.activeProjectId = projectId;
    this.activeProjectPath = projectPath;
    this.mainWindow = mainWindow;
    // New active project = unknown files. (applyConfigOnOpen runs right after
    // attach and only writes the DB, so it needs no invalidation of its own.)
    this.invalidateConfigCache();

    const localFilePath = path.join(projectPath, LOCAL_FILE);
    this.localWatcher = new FileWatcher({
      filePath: localFilePath,
      onChange: () => this.onFileChanged(projectId, 'local'),
      debounceMs: 300,
    });

    // A remote project's team file is the host's: it is polled, never watched
    // here, since the shell folder holds no copy of it.
    const remote = this.remoteTeamOf(projectPath);
    this.activeTeamIsLocal = remote === null;
    if (remote) {
      // Each open applies the host's file again, at once or when the host answers.
      remote.applied = false;
      void this.pullRemoteTeam(projectPath);
      this.activeRemotePoll = setInterval(() => {
        void this.pollRemoteTeam(projectPath);
      }, HOST_TEAM_POLL_MS);
      this.activeRemotePoll.unref?.();
      return;
    }

    this.teamWatcher = new FileWatcher({
      filePath: path.join(projectPath, TEAM_FILE),
      onChange: () => this.onFileChanged(projectId, 'team'),
      debounceMs: 300,
    });
  }

  /**
   * Clear active project state, close file watchers and the host poll, and
   * cancel the write-back timer.
   */
  detach(): void {
    if (this.writeBackDebounceTimer) {
      clearTimeout(this.writeBackDebounceTimer);
      this.writeBackDebounceTimer = null;
    }
    if (this.teamWatcher) {
      this.teamWatcher.close();
      this.teamWatcher = null;
    }
    if (this.localWatcher) {
      this.localWatcher.close();
      this.localWatcher = null;
    }
    if (this.activeRemotePoll) {
      clearInterval(this.activeRemotePoll);
      this.activeRemotePoll = null;
    }
    this.activeProjectId = null;
    this.activeProjectPath = null;
    this.activeTeamIsLocal = false;
    this.isWritingBack = false;
    this.lastTeamContentHash = null;
    this.lastLocalContentHash = null;
    this.invalidateConfigCache();
  }

  private invalidateConfigCache(): void {
    this.cachedTeamConfig = undefined;
    this.cachedLocalOverrides = undefined;
  }

  /**
   * The host team-file record for a remote project, created on first look.
   * Null for a local project, and for an ephemeral manager (it must not reach
   * a host).
   *
   * The lookup is a query of the projects table, and this runs several times
   * per settings save and write-back, so its answer is kept: a remote
   * project's record by path, and the active project's "local" from attach.
   * A project's host and its folder there are fixed when it is created.
   */
  private remoteTeamOf(projectPath: string): RemoteTeamState | null {
    if (this.isEphemeral) return null;
    const known = this.remoteTeamByPath.get(projectPath);
    if (known) return known;
    if (projectPath === this.activeProjectPath && this.activeTeamIsLocal) return null;
    const paths = agentPathsForProjectPath(projectPath);
    if (paths.location !== 'host' || !paths.hostId) return null;
    const state: RemoteTeamState = {
      hostId: paths.hostId,
      hostPath: hostTeamFilePath(paths.projectFolder),
      content: undefined,
      confirmed: undefined,
      unreachableReason: null,
      tooLarge: false,
      applied: false,
      unsavedEdit: false,
      boardsSent: null,
      writeFailures: 0,
      resendAt: 0,
      writeGeneration: 0,
      pushEpoch: 0,
      pushesInFlight: 0,
      pushQueue: Promise.resolve(),
      pullInFlight: null,
      readAt: 0,
      pullStartedAt: 0,
    };
    this.remoteTeamByPath.set(projectPath, state);
    return state;
  }

  /**
   * Why a remote team file cannot be used, the host text, or `undefined` to
   * read this disk.
   */
  private remoteTeamReadOutcome(projectPath: string):
    | { kind: 'problem'; problem: ReadProblem }
    | { kind: 'missing' }
    | { kind: 'raw'; raw: string }
    | undefined {
    const state = this.remoteTeamOf(projectPath);
    if (!state) return undefined;
    this.requestUnreadHostFile(state, projectPath);
    if (state.tooLarge) return { kind: 'problem', problem: { reason: HOST_TEAM_TOO_LARGE_REASON, transient: false } };
    if (state.unreachableReason) return { kind: 'problem', problem: { reason: state.unreachableReason, transient: false } };
    if (state.content === undefined) return { kind: 'problem', problem: { reason: HOST_TEAM_PENDING_REASON, transient: true } };
    if (state.content === null || state.content.trim() === '') return { kind: 'missing' };
    return { kind: 'raw', raw: state.content };
  }

  /**
   * Host team-file text for a loader. `undefined` means this is not a remote
   * project (read this disk). `null` means missing, too large, or not fetched.
   */
  private readRemoteTeamRawForLoad(projectPath: string): string | null | undefined {
    const state = this.remoteTeamOf(projectPath);
    if (!state) return undefined;
    this.requestUnreadHostFile(state, projectPath);
    if (state.tooLarge || state.content === undefined) return null;
    return state.content;
  }

  /**
   * Start a read of a host file this session has not read: a remote project
   * that is not open, such as a Stop script lookup or a settings save after a
   * restart. Nothing else reads it until the project opens. The caller answers
   * from what is held now, and a later call has the host's text. A host that
   * is down is asked at most once per poll interval.
   */
  private requestUnreadHostFile(state: RemoteTeamState, projectPath: string): void {
    if (state.content !== undefined || state.pullInFlight) return;
    if (Date.now() - state.pullStartedAt < HOST_TEAM_POLL_MS) return;
    this.pullRemoteTeam(projectPath).catch((error: unknown) => {
      boardConfigReporter.report(error, { tags: { stage: 'host_read' } });
    });
  }

  private pullRemoteTeam(projectPath: string): Promise<void> {
    const state = this.remoteTeamOf(projectPath);
    if (!state) return Promise.resolve();
    if (state.pullInFlight) return state.pullInFlight;
    state.pullStartedAt = Date.now();
    const work = this.doPullRemoteTeam(state, projectPath);
    state.pullInFlight = work;
    return work.finally(() => {
      if (state.pullInFlight === work) state.pullInFlight = null;
    });
  }

  private async doPullRemoteTeam(state: RemoteTeamState, projectPath: string): Promise<void> {
    const generation = state.writeGeneration;
    const snapshot = await readHostTeamFile(state.hostId, state.hostPath);
    // A write here since the read started, or one still on its way: the host's
    // answer is older than what the board holds, and would undo it.
    if (state.writeGeneration !== generation || state.pushesInFlight > 0) return;
    if (snapshot.status === 'unreachable') {
      if (snapshot.error !== undefined) boardConfigReporter.report(snapshot.error, { tags: { stage: 'host_read' } });
      state.unreachableReason = HOST_TEAM_UNREACHABLE_REASON;
      return;
    }
    state.readAt = Date.now();
    state.unreachableReason = null;
    if (snapshot.status === 'too-large') {
      state.tooLarge = true;
      return;
    }
    state.tooLarge = false;
    const next = snapshot.status === 'missing' ? null : snapshot.content;
    // A teammate changed the file while an edit here waited for the host. Both
    // cannot be in it: the teammate's stays and the board offers it as a change.
    // A board edit is still in this database. A setting the database does not
    // hold (the Stop script, profiles, shortcuts, prompts) goes with the text.
    if (state.unsavedEdit && next !== state.confirmed) state.unsavedEdit = false;
    state.confirmed = next;
    // The host still holds the text an unsent edit was made on, so the edited
    // text stays the board's copy and the resend carries all of it.
    if (state.unsavedEdit) return;
    if (state.content === next) return;
    state.content = next;
    if (projectPath === this.activeProjectPath) this.invalidateConfigCache();
  }

  private async pollRemoteTeam(projectPath: string): Promise<void> {
    if (this.isWritingBack) return;
    const state = this.remoteTeamOf(projectPath);
    if (!state || state.pushesInFlight > 0) return;
    if (state.tooLarge && Date.now() - state.pullStartedAt < HOST_TEAM_TOO_LARGE_POLL_MS) return;
    const previous = state.content;
    const previouslyUnreachable = state.unreachableReason !== null;
    await this.pullRemoteTeam(projectPath);
    if (projectPath !== this.activeProjectPath || !this.activeProjectId) return;
    if (state.unreachableReason !== null || state.tooLarge || state.content === undefined) return;
    if (!state.applied) {
      this.applyRemoteTeamOnOpen(this.activeProjectId, projectPath);
      return;
    }
    if (state.unsavedEdit) {
      if (Date.now() < state.resendAt) return;
      // The host is back and still holds the text the edit was made on: send
      // it, with the board as it is now. A push that fails marks it unsaved
      // once more. An export that is refused still sends the settings.
      state.unsavedEdit = false;
      this.exportFromDb();
      this.sendUnsentText(projectPath, state);
      return;
    }
    if (state.content === previous && !previouslyUnreachable) return;
    this.invalidateConfigCache();
    this.offerHostTextAsChange(this.activeProjectId, state.content);
  }

  /**
   * Tell the open board the host holds a file it has not seen. A missing file
   * is not offered, and neither is text the board already has.
   */
  private offerHostTextAsChange(projectId: string, content: string | null | undefined): void {
    if (typeof content !== 'string') return;
    const hash = hashString(content);
    if (hash === this.lastTeamContentHash) return;
    this.lastTeamContentHash = hash;
    this.sendChangedEvent(projectId);
  }

  /**
   * The delayed first apply when the host was down at open and came back.
   * Same work as the deferred open reconcile: apply if the file is there,
   * then export, then the board's warnings.
   */
  private applyRemoteTeamOnOpen(projectId: string, projectPath: string): void {
    let warnings: string[] = [];
    try {
      if (this.existsForPath(projectPath)) {
        warnings = this.applyConfigOnOpen();
      }
      this.exportFromDb();
    } catch (error) {
      console.warn('[BOARD_CONFIG] Applying the host team file failed:', error);
      boardConfigReporter.report(error, { tags: { stage: 'host_poll' } });
      warnings = [...warnings, translateText(teamNotAppliedWarning(translateText(LOG_HAS_DETAILS_REASON)))];
    }
    // Applied or not, this open has had its answer. An apply that threw, or an
    // export that was skipped (an unreadable local file, with no team file to
    // apply), would otherwise run again, and replace the banner, every 2 seconds.
    this.markRemoteTeamApplied(projectPath);
    this.sendOpenWarnings(projectId, warnings);
  }

  private matchTeamContent(
    projectPath: string,
    newConfig: Partial<BoardConfig>,
  ): { matches: boolean; contentHash: string | null } {
    const state = this.remoteTeamOf(projectPath);
    if (state) {
      const raw = state.content === undefined ? null : state.content;
      return contentMatchesRaw(raw, newConfig);
    }
    return contentMatchesFile(path.join(projectPath, TEAM_FILE), newConfig);
  }

  private hashTeamContent(projectPath: string): string | null {
    const state = this.remoteTeamOf(projectPath);
    if (state) return state.content ? hashString(state.content) : null;
    return hashFilePath(path.join(projectPath, TEAM_FILE));
  }

  private markRemoteTeamApplied(projectPath: string): void {
    const state = this.remoteTeamByPath.get(projectPath);
    if (state) state.applied = true;
  }

  /**
   * Write `kangentic.json`. A remote project updates the cache and queues the
   * bytes for the host, so the caller returns before the host has them. A
   * local project writes this disk.
   */
  private writeTeamConfig(projectPath: string, value: unknown, isActive: boolean): string {
    const state = this.remoteTeamOf(projectPath);
    if (!state) {
      const hash = atomicWriteJson(path.join(projectPath, TEAM_FILE), value);
      if (isActive) this.lastTeamContentHash = hash;
      return hash;
    }
    const serialized = serializeBoardJson(value);
    const hash = hashString(serialized);
    state.content = serialized;
    state.writeGeneration += 1;
    if (isActive) this.lastTeamContentHash = hash;
    this.queueRemotePush(projectPath, state, serialized);
    return hash;
  }

  /** Send a text the host never got, unless a push is already on its way. */
  private sendUnsentText(projectPath: string, state: RemoteTeamState): void {
    if (state.pushesInFlight > 0 || typeof state.content !== 'string' || state.content === state.confirmed) return;
    this.queueRemotePush(projectPath, state, state.content);
  }

  /**
   * Push after the pushes already queued, so each one expects the text the
   * one before it wrote. Two at once would both expect the same text, and the
   * second would read as a teammate's conflict.
   */
  private queueRemotePush(projectPath: string, state: RemoteTeamState, content: string): void {
    const epoch = state.pushEpoch;
    state.pushesInFlight += 1;
    state.pushQueue = state.pushQueue
      .then(() => this.pushRemoteTeam(projectPath, state, content, epoch))
      .then(
        () => { state.pushesInFlight -= 1; },
        (error: unknown) => {
          state.pushesInFlight -= 1;
          boardConfigReporter.report(error, { tags: { stage: 'host_write' } });
        },
      );
  }

  private async pushRemoteTeam(projectPath: string, state: RemoteTeamState, content: string, epoch: number): Promise<void> {
    // A conflict or a failed push ahead of this one. The next read of the host
    // decides where this edit goes.
    if (state.pushEpoch !== epoch) return;
    const expectedHostText = state.confirmed === undefined ? null : state.confirmed;
    const result = await writeHostTeamFile(state.hostId, state.hostPath, content, expectedHostText);
    if (result === 'written') {
      state.confirmed = content;
      state.writeFailures = 0;
      if (state.content !== content) return;
      state.unsavedEdit = false;
      const sent = state.boardsSent;
      state.boardsSent = null;
      if (sent) noteBoardsWritten(sent.projectId, sent.boardIds);
      return;
    }
    if (result === 'conflict') {
      await this.adoptHostTextAfterConflict(projectPath, state);
      return;
    }
    if (result.error !== undefined) boardConfigReporter.report(result.error, { tags: { stage: 'host_write' } });
    console.warn(`[BOARD_CONFIG] ${englishText(HOST_TEAM_WRITE_FAILED_REASON)}`, result.error ?? '');
    // The pushes queued behind this one are dropped. `content` already holds
    // their text, and the poll or the next open sends it once the host answers
    // with the text it was made on. It is kept, not reverted: the Stop script,
    // profiles, shortcuts and prompts are only in it, not in the database.
    state.pushEpoch += 1;
    state.unreachableReason = HOST_TEAM_WRITE_FAILED_REASON;
    state.unsavedEdit = true;
    state.writeFailures += 1;
    // The first resend goes on the next poll. A write that keeps failing (a
    // read-only file) is then asked for less and less often.
    state.resendAt = state.writeFailures < 2
      ? 0
      : Date.now() + Math.min(HOST_TEAM_POLL_MS * 2 ** (state.writeFailures - 1), HOST_TEAM_RESEND_MAX_MS);
  }

  /**
   * A teammate's edit reached the host first. Their file stays, the pushes
   * queued behind this one are dropped, and the open board is offered their
   * change. A board edit here stays in this database. A setting only the file
   * holds gives way to their file.
   */
  private async adoptHostTextAfterConflict(projectPath: string, state: RemoteTeamState): Promise<void> {
    state.pushEpoch += 1;
    state.unsavedEdit = false;
    state.boardsSent = null;
    // A pull would drop its answer while this push counts as in flight, so
    // the host is read here directly.
    const snapshot = await readHostTeamFile(state.hostId, state.hostPath);
    // An edit made while the read was out was built on the text that lost. Its
    // push would expect the teammate's text and replace their file, so it is
    // dropped too.
    state.pushEpoch += 1;
    state.writeGeneration += 1;
    if (snapshot.status === 'present' || snapshot.status === 'missing') {
      const hostText = snapshot.status === 'missing' ? null : snapshot.content;
      state.confirmed = hostText;
      state.content = hostText;
      state.readAt = Date.now();
    } else {
      if (snapshot.status === 'unreachable' && snapshot.error !== undefined) {
        boardConfigReporter.report(snapshot.error, { tags: { stage: 'host_read' } });
      }
      // What the host holds is unknown, so nothing writes over it until a read answers.
      state.confirmed = undefined;
      state.content = undefined;
    }
    if (projectPath !== this.activeProjectPath || !this.activeProjectId) return;
    this.invalidateConfigCache();
    this.offerHostTextAsChange(this.activeProjectId, state.content);
  }

  /**
   * Run a write-back again once the host has answered a fresh read: the first
   * read of an open, or a project with no poll whose copy may be stale.
   */
  private retryWriteBackAfterPull(projectId: string, projectPath: string, attempt: number): void {
    void this.pullRemoteTeam(projectPath).then(
      () => { this.doWriteBack(projectId, projectPath, attempt + 1); },
      (error: unknown) => { boardConfigReporter.report(error, { tags: { stage: 'host_read' } }); },
    );
  }

  /** Check if kangentic.json exists for a given project path. */
  existsForPath(projectPath: string): boolean {
    const state = this.remoteTeamOf(projectPath);
    if (state) {
      if (state.tooLarge) return true;
      if (state.content === undefined) return false;
      return state.content !== null && state.content.trim() !== '';
    }
    return fs.existsSync(path.join(projectPath, TEAM_FILE));
  }

  /**
   * Wait for a remote project's first host read before the open-time apply and
   * export. A local project returns at once. A failed ask is not treated as a
   * missing file: the caller must not write over a team file it has not seen.
   */
  readyForReconcile(): Promise<void> | void {
    if (!this.activeProjectPath) return;
    const state = this.remoteTeamOf(this.activeProjectPath);
    if (!state) return;
    return this.pullRemoteTeam(this.activeProjectPath);
  }

  /**
   * Why the open-time apply/export must not run, or null when it can.
   * A remote project whose host has not answered, or whose ask failed, must
   * not treat the team file as missing and write over it.
   */
  teamReconcileBlockedReason(): LocalizedText | null {
    if (!this.activeProjectPath) return null;
    const state = this.remoteTeamOf(this.activeProjectPath);
    if (!state) return null;
    if (state.tooLarge) return HOST_TEAM_TOO_LARGE_REASON;
    if (state.unreachableReason) return state.unreachableReason;
    if (state.content === undefined) return HOST_TEAM_PENDING_REASON;
    return null;
  }

  /**
   * Seed the host team-file cache from a read that already happened (MCP
   * `kangentic_register_project`), so a later write has an `expect` without
   * waiting for the first open.
   */
  rememberHostTeamFile(projectPath: string, raw: string | null): void {
    const state = this.remoteTeamOf(projectPath);
    if (!state) return;
    // Kept as the host holds it, blank included: a push expects these exact
    // bytes, and a blank file is still a file. Readers treat blank as missing.
    state.content = raw;
    state.confirmed = raw;
    state.readAt = Date.now();
    state.unreachableReason = null;
    state.tooLarge = false;
  }

  /** Check if kangentic.json exists for the active project. */
  exists(): boolean {
    if (!this.activeProjectPath) return false;
    return this.existsForPath(this.activeProjectPath);
  }

  // --- File Reading ---

  /**
   * Shared read path for both config files: serve the memo for the ACTIVE
   * project, otherwise read + parse from disk and (when active) store back.
   * Both store and serve go through structuredClone so the cached instance
   * never leaks to mutating consumers (see the cache fields' JSDoc).
   * `undefined` from `readCache` = not cached; `null` = file missing or
   * unparseable (also cached, so a missing file is not re-stat'd every read).
   */
  private readConfigFileMemoized<ConfigShape>(
    projectPath: string,
    fileName: string,
    readCache: () => ConfigShape | null | undefined,
    writeCache: (value: ConfigShape | null) => void,
    parse: (raw: string) => ConfigShape,
  ): ConfigShape | null {
    const isActivePath = projectPath === this.activeProjectPath;
    if (isActivePath) {
      const cached = readCache();
      if (cached !== undefined) {
        return cached === null ? null : structuredClone(cached);
      }
    }
    let config: ConfigShape | null;
    const hostRaw = fileName === TEAM_FILE ? this.readRemoteTeamRawForLoad(projectPath) : undefined;
    try {
      if (hostRaw !== undefined) {
        config = hostRaw === null || hostRaw.trim() === '' ? null : parse(hostRaw);
      } else {
        config = parse(fs.readFileSync(path.join(projectPath, fileName), 'utf-8'));
      }
    } catch {
      config = null;
    }
    if (isActivePath) {
      writeCache(config === null ? null : structuredClone(config));
    }
    return config;
  }

  private loadTeamConfigForPath(projectPath: string): BoardConfig | null {
    return this.readConfigFileMemoized(
      projectPath,
      TEAM_FILE,
      () => this.cachedTeamConfig,
      (value) => { this.cachedTeamConfig = value; },
      (raw) => {
        const config = parseConfigObject(raw) as unknown as BoardConfig;
        migrateBoardColumnFields(config);
        return config;
      },
    );
  }

  loadTeamConfig(): BoardConfig | null {
    if (!this.activeProjectPath) return null;
    return this.loadTeamConfigForPath(this.activeProjectPath);
  }

  private loadLocalOverridesForPath(projectPath: string): Partial<BoardConfig> | null {
    return this.readConfigFileMemoized(
      projectPath,
      LOCAL_FILE,
      () => this.cachedLocalOverrides,
      (value) => { this.cachedLocalOverrides = value; },
      (raw) => {
        const config = parseConfigObject(raw) as Partial<BoardConfig>;
        migrateBoardColumnFields(config as BoardConfig);
        return config;
      },
    );
  }

  loadLocalOverrides(): Partial<BoardConfig> | null {
    if (!this.activeProjectPath) return null;
    return this.loadLocalOverridesForPath(this.activeProjectPath);
  }

  private getEffectiveConfigForPath(projectPath: string): BoardConfig | null {
    const team = this.loadTeamConfigForPath(projectPath);
    if (!team) return null;
    const local = this.loadLocalOverridesForPath(projectPath);
    if (!local) return team;
    return mergeBoardConfigs(team, local);
  }

  getEffectiveConfig(): BoardConfig | null {
    if (!this.activeProjectPath) return null;
    return this.getEffectiveConfigForPath(this.activeProjectPath);
  }

  /**
   * Why a config file that exists cannot be used, or null when it is missing
   * or reads as a JSON object.
   *
   * The loaders above return null for both "missing" and "unreadable", which is
   * right for a reader and wrong for a writer. A git merge conflict leaves
   * markers in kangentic.json, and every write path here treated the file as
   * absent and replaced it: the open-time export with the local database's
   * state, a settings save with a near-empty config. The merge the user was in
   * the middle of was gone, with nothing said. Every write path checks this
   * first and refuses, and the apply path turns it into a warning the board
   * shows.
   *
   * Not memoized: it runs on an apply, a write-back, or a settings save, never
   * on a hot read path.
   *
   * A read error reports its code, never its message. Node's message carries
   * the absolute path, and the reason reaches the board's banner and a toast.
   * `transient` marks the codes a Windows lock produces (antivirus, an editor
   * mid-save, a sync client), which the write-back retries instead of dropping.
   */
  private readProblem(projectPath: string, fileName: string): ReadProblem | null {
    let raw: string;
    const remoteProblem = fileName === TEAM_FILE ? this.remoteTeamReadOutcome(projectPath) : undefined;
    if (remoteProblem !== undefined) {
      if (remoteProblem.kind === 'problem') return remoteProblem.problem;
      if (remoteProblem.kind === 'missing') return null;
      raw = remoteProblem.raw;
    } else {
      try {
        raw = fs.readFileSync(path.join(projectPath, fileName), 'utf-8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return null;
        return {
          reason: readErrorReason(code),
          transient: code === 'EBUSY' || code === 'EPERM' || code === 'EAGAIN',
        };
      }
    }
    // An empty file (an interrupted write, or `touch`) holds nothing to lose,
    // so it reads as missing and the next write re-creates it, as before.
    if (raw.trim() === '') return null;
    let parsed: unknown;
    try {
      parsed = parseConfigJson(raw);
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error), transient: false };
    }
    if (!isJsonObject(parsed)) return { reason: NOT_AN_OBJECT_REASON, transient: false };
    // A team file in a format newer than this build reads it as far as it
    // can, and never writes it: a key it cannot read is a key it would drop.
    if (fileName === TEAM_FILE && isNewerFileFormat(parsed.version)) {
      return { reason: newerFormatReason(parsed.version), transient: false, newerFormat: true };
    }
    return null;
  }

  /**
   * Throw before a settings save would replace a file that cannot be read.
   * It throws rather than skips. The IPC caller toasts the message and an MCP
   * command returns it as its error, where a silent skip reported success for
   * a change that never reached the file.
   */
  private assertWritable(projectPath: string, fileName: string, operation: string): void {
    const problem = this.readProblem(projectPath, fileName);
    if (problem === null) return;
    const reason = englishText(problem.reason);
    console.warn(`[BOARD_CONFIG] ${operation} refused: ${fileName} was left as it is. ${reason}`);
    throw new BoardConfigUnreadableError(fileName, reason, { newerFormat: problem.newerFormat });
  }

  /**
   * Read the file a settings save is about to rewrite, or `fallback` when it
   * does not exist. Callers run `assertWritable` first, so a failure here means
   * the file changed or was locked in between. It throws the same
   * `BoardConfigUnreadableError` as `assertWritable`, never the raw error: a
   * Node read error's message carries the absolute path, and the profile prune
   * on column delete swallows only this error type.
   */
  private readExistingForWrite(projectPath: string, fileName: string, fallback: Partial<BoardConfig>): Partial<BoardConfig> {
    let raw: string;
    const remoteProblem = fileName === TEAM_FILE ? this.remoteTeamReadOutcome(projectPath) : undefined;
    if (remoteProblem !== undefined) {
      if (remoteProblem.kind === 'problem') {
        throw new BoardConfigUnreadableError(fileName, englishText(remoteProblem.problem.reason), { newerFormat: remoteProblem.problem.newerFormat });
      }
      if (remoteProblem.kind === 'missing') return fallback;
      raw = remoteProblem.raw;
    } else {
      try {
        raw = fs.readFileSync(path.join(projectPath, fileName), 'utf-8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return fallback;
        throw new BoardConfigUnreadableError(fileName, englishText(readErrorReason(code)));
      }
    }
    if (raw.trim() === '') return fallback;
    let parsed: unknown;
    try {
      parsed = parseConfigJson(raw);
    } catch (error) {
      throw new BoardConfigUnreadableError(fileName, error instanceof Error ? error.message : String(error));
    }
    if (!isJsonObject(parsed)) throw new BoardConfigUnreadableError(fileName, englishText(NOT_AN_OBJECT_REASON));
    return parsed as Partial<BoardConfig>;
  }

  // --- Reconciliation (file -> DB) ---

  /**
   * Apply a specific project's kangentic.json (+ local overrides) to its
   * database. Accepts explicit projectId and projectPath so it can work
   * for any project, not just the active one.
   *
   * The warnings come back in the UI language, for the board's banner. A caller
   * that hands them to an agent passes `englishText`.
   */
  applyConfig(
    projectId: string,
    projectPath: string,
    translate: TextTranslator = translateText,
  ): { warnings: string[]; applied: boolean } {
    const teamProblem = this.readProblem(projectPath, TEAM_FILE);
    // A newer file still applies, as far as this build can read it, and the
    // apply says why board edits stop reaching it.
    if (teamProblem !== null && !teamProblem.newerFormat) {
      const reason = translate(teamProblem.reason);
      return {
        warnings: [translate(msg`kangentic.json could not be read, so board edits are not saved to it until it is fixed. ${{ reason }}`)],
        applied: false,
      };
    }
    // An unreadable local file is dropped by the loader and the team file
    // applies on its own, as before. The warning is what is new.
    const warnings: string[] = [];
    const localProblem = this.readProblem(projectPath, LOCAL_FILE);
    if (localProblem !== null) {
      const reason = translate(localProblem.reason);
      warnings.push(translate(msg`kangentic.local.json could not be read, so its overrides were not applied. ${{ reason }}`));
    }
    const config = this.getEffectiveConfigForPath(projectPath);
    // The write-back refuses a file whose automations this build cannot fully
    // read (`doWriteBack`), and the board is the only place that can say so.
    // A newer file's own warning already says it.
    if (config && !teamProblem?.newerFormat && fileHoldsUnreadableAutomations(allFileColumns(config), config.version, boardPriorityLevels(projectId))) {
      warnings.push(translate(UNREADABLE_AUTOMATIONS_REASON));
    }
    // Resets only against a local file that was read. One caught mid-save
    // reads as missing, and resetting every override for it would apply team
    // values the user never chose.
    const currentLocal = localProblem === null ? this.loadLocalOverridesForPath(projectPath) : null;
    const removedKeyResets: ColumnFieldResets = localProblem === null && this.appliedLocalByProject.has(projectId)
      ? localFieldResets(this.appliedLocalByProject.get(projectId) ?? null, currentLocal, this.loadTeamConfigForPath(projectPath))
      : new Map();
    const resetFields = mergeResets(removedKeyResets, localNullResets(currentLocal));
    const result = applyBoardConfigToDb(projectId, config, {
      resetFields,
      translate,
      teamConfig: this.loadTeamConfigForPath(projectPath),
    });
    // Only an apply that reached the database moves the snapshot. One the
    // validator rejected used none of the resets, and moving it anyway would
    // lose them for good.
    if (localProblem === null && result.applied) {
      this.appliedLocalByProject.set(projectId, currentLocal);
      this.keepLocalColumnsOfDroppedBoards(projectId, projectPath, currentLocal, result.droppedBoards ?? []);
    }
    this.announceApplied(projectId);
    return { warnings: [...warnings, ...result.warnings], applied: result.applied };
  }

  /**
   * Apply a board config read from somewhere other than this computer's disk,
   * once: a remote project's `kangentic.json` when `kangentic_register_project`
   * registers it. The text is parsed by the same rules as a file here. After
   * that, attach/poll and write-back keep the host file in step. A new project
   * has no `kangentic.local.json`: personal overrides stay on this computer,
   * and none exist yet.
   *
   * `teamRaw` null or blank is no team file: nothing is applied. A team file
   * that cannot be read is a warning and nothing is applied. Returns the
   * file's `defaultBaseBranch` so the caller can report it.
   * Its one caller answers an agent, so its warnings are English.
   */
  applyConfigFromContent(
    projectId: string,
    teamRaw: string | null,
  ): { warnings: string[]; applied: boolean; defaultBaseBranch: string | undefined } {
    if (teamRaw === null || teamRaw.trim() === '') return { warnings: [], applied: false, defaultBaseBranch: undefined };
    let team: BoardConfig;
    try {
      team = parseConfigObject(teamRaw) as unknown as BoardConfig;
    } catch (error) {
      // report-ok: a file the user's host holds that does not parse is the user's file to fix, said in the warning.
      const reason = error instanceof Error ? error.message : String(error);
      return { warnings: [`${TEAM_FILE} could not be read, so the default columns were kept. ${reason}`], applied: false, defaultBaseBranch: undefined };
    }
    migrateBoardColumnFields(team);
    const defaultBaseBranch = typeof team.defaultBaseBranch === 'string' && team.defaultBaseBranch.trim() !== ''
      ? team.defaultBaseBranch
      : undefined;
    const result = applyBoardConfigToDb(projectId, team, { translate: englishText });
    this.announceApplied(projectId);
    return { warnings: result.warnings, applied: result.applied, defaultBaseBranch };
  }

  /**
   * Take a closed project's files into its database, as opening it does, before
   * a board is changed there. A pull since it was last open is otherwise only in
   * the files, and the export after the change would write the older database
   * over it. The open project needs none: its watchers bring each file change to
   * the board.
   *
   * Refuses nothing. A file that cannot be read or applied is one the write-back
   * leaves alone too. A host's text from before an edit that never reached it is
   * not applied: it would undo the edit, and the write-back sends it now.
   */
  async catchUpWithFiles(projectId: string, projectPath: string): Promise<void> {
    if (this.isEphemeral || projectId === this.activeProjectId) return;
    // A remote project's file is on its host, and nothing here has read it yet.
    await this.pullRemoteTeam(projectPath);
    // Opened while the host answered, which applied the file.
    if (projectId === this.activeProjectId) return;
    if (this.remoteTeamOf(projectPath)?.unsavedEdit) return;
    this.applyConfig(projectId, projectPath);
  }

  /** Called after a config reaches a database, with the project it was for: its columns and their agent limits may have changed. */
  onApplied(listener: (projectId: string) => void): void {
    this.appliedListeners.push(listener);
  }

  private announceApplied(projectId: string): void {

    for (const listener of this.appliedListeners) listener(projectId);
  }

  // --- Default Base Branch ---

  getDefaultBaseBranch(): string | undefined {
    const config = this.getEffectiveConfig();
    return config?.defaultBaseBranch;
  }

  /**
   * The team-shared default base branch of a project that is NOT the active one,
   * for the Agent Monitor's cross-project task detail (its branch picker must
   * offer that project's default, not the open board's).
   */
  getDefaultBaseBranchForPath(projectPath: string): string | undefined {
    return this.getEffectiveConfigForPath(projectPath)?.defaultBaseBranch;
  }

  setDefaultBaseBranch(value: string): void {
    if (!this.activeProjectPath) return;
    // Invalidate up front so every exit path below (content-match early
    // return, write, write failure) serves fresh reads afterwards.
    this.invalidateConfigCache();
    this.assertWritable(this.activeProjectPath, TEAM_FILE, 'setDefaultBaseBranch');

    const existing = this.readExistingForWrite(this.activeProjectPath, TEAM_FILE, emptyTeamConfig());

    existing.defaultBaseBranch = value;
    (existing as BoardConfig)._modifiedBy = this.fingerprint;

    const fileCheck = this.matchTeamContent(this.activeProjectPath, existing);
    if (fileCheck.matches) {
      this.lastTeamContentHash = fileCheck.contentHash;
      return;
    }

    this.isWritingBack = true;
    try {
      this.writeTeamConfig(this.activeProjectPath, existing, true);
    } catch (error) {
      console.warn('[BOARD_CONFIG] setDefaultBaseBranch failed:', error);
    } finally {
      setTimeout(() => {
        this.isWritingBack = false;
      }, 1000);
    }
  }

  // --- Stop Script ---

  /**
   * The project's Stop script, team config merged with local overrides, or null
   * when there is none. Takes a path because a pause and a recheck can be in a
   * project that is not the active one. Both files come from JSON.parse, so
   * anything that is not a non-empty string reads as none: an empty local value
   * is how one machine turns a team's script off. A local script counts with no
   * `kangentic.json` too, which the effective config reads as no config at all.
   */
  getStopScriptForPath(projectPath: string): string | null {
    const config = this.getEffectiveConfigForPath(projectPath) ?? this.loadLocalOverridesForPath(projectPath);
    const script: unknown = config?.stopScript;
    if (typeof script !== 'string') return null;
    const trimmed = script.trim();
    return trimmed === '' ? null : trimmed;
  }

  // --- Serve command ---

  /**
   * The project's serve command (`serve` in kangentic.json, which
   * `kangentic.local.json` replaces whole), or null when there is none. Read like
   * the Stop script, by path, since a Design agent can start in a project that is
   * not the active one. Anything but an object with a non-empty `command` and
   * `url` reads as none.
   */
  getServeForPath(projectPath: string): BoardServeConfig | null {
    const config = this.getEffectiveConfigForPath(projectPath) ?? this.loadLocalOverridesForPath(projectPath);
    return readServeConfig(config?.serve);
  }

  /**
   * Set a project's Stop script. The project need not be the active one, since the
   * Settings panel's switcher can name another. The write goes where the value is
   * read from: `kangentic.local.json` when that holds the key, because a team-file
   * write would change nothing on this machine, else `kangentic.json`. Null or blank
   * removes the team key, or leaves an empty local value, which keeps it off here.
   * Throws when the write fails, so the row can say so.
   */
  setStopScript(projectPath: string, script: string | null): void {
    const isActive = projectPath === this.activeProjectPath;
    // As `setDefaultBaseBranch`: every exit path below serves fresh reads.
    this.invalidateConfigCache();
    this.assertWritable(projectPath, LOCAL_FILE, 'setStopScript');
    const localConfig = this.readExistingForWrite(projectPath, LOCAL_FILE, {});
    const writesLocal = 'stopScript' in localConfig;
    if (!writesLocal) this.assertWritable(projectPath, TEAM_FILE, 'setStopScript');

    const existing = writesLocal ? localConfig : this.readExistingForWrite(projectPath, TEAM_FILE, emptyTeamConfig());

    const trimmed = script?.trim() ?? '';
    if (writesLocal) {
      existing.stopScript = trimmed;
    } else {
      if (trimmed === '') delete existing.stopScript;
      else existing.stopScript = trimmed;
      (existing as BoardConfig)._modifiedBy = this.fingerprint;
    }

    const rememberWrittenHash = (contentHash: string | null): void => {
      if (!isActive) return;
      if (writesLocal) this.lastLocalContentHash = contentHash;
      else this.lastTeamContentHash = contentHash;
    };

    const fileCheck = writesLocal
      ? contentMatchesFile(path.join(projectPath, LOCAL_FILE), existing)
      : this.matchTeamContent(projectPath, existing);
    if (fileCheck.matches) {
      // Not the local hash: a matching local file may hold a hand edit the
      // watcher has yet to deliver (see `writeLocalOverrides`).
      if (!writesLocal) rememberWrittenHash(fileCheck.contentHash);
      return;
    }

    if (isActive) this.isWritingBack = true;
    try {
      rememberWrittenHash(
        writesLocal
          ? atomicWriteJson(path.join(projectPath, LOCAL_FILE), existing)
          : this.writeTeamConfig(projectPath, existing, isActive),
      );
    } catch (error) {
      console.warn('[BOARD_CONFIG] setStopScript failed:', error);
      throw error;
    } finally {
      if (isActive) {
        setTimeout(() => {
          this.isWritingBack = false;
        }, 1000);
      }
    }
  }

  // --- Board Profiles ---

  /**
   * The board's named Board Profiles (see `BoardProfile`), team config merged
   * with local overrides.
   *
   * Takes an explicit `projectPath` because spawns are not limited to the active
   * project - startup recovery resumes sessions across every open project, and
   * resolving a task's profile against the wrong board would silently hand it
   * another project's ladder. Falls back to the active project for call sites
   * that genuinely mean "the board on screen".
   *
   * Returns `[]` rather than throwing when there is no config: a board with no
   * profiles is the normal state, and every consumer treats it as "everything
   * runs the columns' own settings".
   */
  getBoardProfiles(projectPath?: string): BoardProfile[] {
    const targetPath = projectPath ?? this.activeProjectPath;
    if (!targetPath) return [];
    // Read as a list of objects: every spawn resolves its profile through here,
    // so a hand-edited `"profiles": {}` must read as none rather than throw.
    return readObjectList<BoardProfile>(this.getEffectiveConfigForPath(targetPath)?.profiles);
  }

  /**
   * Persist the board's Board Profiles to the team file, assigning a uuid to
   * any profile that lacks one (mirrors `setShortcuts`).
   *
   * Team-only, deliberately: a profile is referenced by `tasks.profile_id` on
   * every machine that opens the board, so a personal-only profile would leave
   * teammates with tasks pointing at an id they cannot resolve. Shortcuts can be
   * local because nothing else references them.
   *
   * Like `setShortcuts`, this does NOT emit BOARD_CONFIG_CHANGED: profiles do
   * not alter board structure (columns, actions, transitions), so raising the
   * reconciliation dialog would be noise.
   *
   * `projectPath` mirrors `getBoardProfiles`. An agent syncing profiles across
   * projects ("copy this board's Heavy profile into project X") targets a board
   * that is not the one on screen, and without the parameter that write would
   * either no-op or land on the wrong board. Watcher-suppression bookkeeping is
   * gated on the target actually being the active project, exactly as
   * `doWriteBack` does - an inactive project has no watcher here, so touching
   * `isWritingBack` / `lastTeamContentHash` would corrupt the active project's
   * state.
   */
  setBoardProfiles(profiles: BoardProfile[], projectPath?: string): void {
    const targetPath = projectPath ?? this.activeProjectPath;
    if (!targetPath) return;
    const isActive = targetPath === this.activeProjectPath;
    if (isActive) this.invalidateConfigCache();
    this.assertWritable(targetPath, TEAM_FILE, 'setBoardProfiles');

    const profilesWithIds = profiles.map((profile) => ({
      ...profile,
      id: profile.id || crypto.randomUUID(),
    }));

    const existing = this.readExistingForWrite(targetPath, TEAM_FILE, emptyTeamConfig());

    // Drop the key entirely when empty rather than writing `"profiles": []`, so
    // a board that has never used the feature stays byte-identical to before.
    if (profilesWithIds.length > 0) {
      existing.profiles = profilesWithIds;
    } else {
      delete existing.profiles;
    }
    (existing as BoardConfig)._modifiedBy = this.fingerprint;

    const fileCheck = this.matchTeamContent(targetPath, existing);
    if (fileCheck.matches) {
      if (isActive) this.lastTeamContentHash = fileCheck.contentHash;
      return;
    }

    if (isActive) this.isWritingBack = true;
    try {
      this.writeTeamConfig(targetPath, existing, isActive);
    } catch (error) {
      // Rethrown, or the Column Manager and the MCP profile tools say the
      // profiles were saved when the file never changed.
      console.warn('[BOARD_CONFIG] setBoardProfiles failed:', error);
      throw error;
    } finally {
      if (isActive) {
        setTimeout(() => {
          this.isWritingBack = false;
        }, 1000);
      }
    }
  }

  // --- Shortcuts ---

  getShortcuts(): (ShortcutConfig & { source: 'team' | 'local' })[] {
    if (!this.activeProjectPath) return [];
    return this.getShortcutsForPath(this.activeProjectPath);
  }

  /**
   * The same merge for a project that is NOT the active one, mirroring the
   * `*ForPath` reads above. Needed by the Agent Monitor, which hosts a task
   * detail (and therefore its header's custom shortcut pills) for a project
   * whose board is not open. Parameterised rather than copied so the team/local
   * precedence has exactly one implementation.
   */
  getShortcutsForPath(projectPath: string): (ShortcutConfig & { source: 'team' | 'local' })[] {
    // Read as lists of objects: a hand-edited `"shortcuts": {}` in either file
    // used to throw "is not iterable" out of every board load.
    const teamShortcuts = readObjectList<ShortcutConfig>(this.loadTeamConfigForPath(projectPath)?.shortcuts);
    const localShortcuts = readObjectList<ShortcutConfig>(this.loadLocalOverridesForPath(projectPath)?.shortcuts);

    const result: (ShortcutConfig & { source: 'team' | 'local' })[] = [];
    const localOverrideIds = new Set<string>();

    for (const action of localShortcuts) {
      if (action.id) localOverrideIds.add(action.id);
    }

    // Team actions first (original order), skipping those overridden by local
    for (const action of teamShortcuts) {
      if (action.id && localOverrideIds.has(action.id)) {
        const localVersion = localShortcuts.find((localAction) => localAction.id === action.id)!;
        result.push({ ...localVersion, source: 'local' });
      } else {
        result.push({ ...action, source: 'team' });
      }
    }

    // Append local-only actions (those without a matching team ID)
    for (const action of localShortcuts) {
      if (!action.id || !teamShortcuts.some((teamAction) => teamAction.id === action.id)) {
        result.push({ ...action, source: 'local' });
      }
    }

    return result;
  }

  setShortcuts(actions: ShortcutConfig[], target: 'team' | 'local'): void {
    if (!this.activeProjectPath) return;
    this.invalidateConfigCache();

    const fileName = target === 'team' ? TEAM_FILE : LOCAL_FILE;
    this.assertWritable(this.activeProjectPath, fileName, `setShortcuts(${target})`);

    // Ensure all actions have an id. A `display` key an older build wrote is
    // dropped: every shortcut shows in the header and the menu (#1403).
    const actionsWithIds = actions.map(({ id, label, icon, command }) => ({
      id: id || crypto.randomUUID(),
      label,
      ...(icon !== undefined ? { icon } : {}),
      command,
    }));

    const existing = this.readExistingForWrite(this.activeProjectPath, fileName, target === 'team' ? emptyTeamConfig() : {});

    // An empty list drops the key, so a board with no shortcuts has none.
    if (actionsWithIds.length > 0) {
      existing.shortcuts = actionsWithIds;
    } else {
      delete existing.shortcuts;
    }
    if (target === 'team') {
      (existing as BoardConfig)._modifiedBy = this.fingerprint;
    }

    const fileCheck = target === 'team'
      ? this.matchTeamContent(this.activeProjectPath, existing)
      : contentMatchesFile(path.join(this.activeProjectPath, LOCAL_FILE), existing);
    if (fileCheck.matches) {
      // Not the local hash: a matching local file may hold a hand edit the
      // watcher has yet to deliver (see `writeLocalOverrides`).
      if (target === 'team') this.lastTeamContentHash = fileCheck.contentHash;
      return;
    }

    this.isWritingBack = true;
    try {
      if (target === 'team') {
        this.writeTeamConfig(this.activeProjectPath, existing, true);
      } else {
        this.lastLocalContentHash = atomicWriteJson(path.join(this.activeProjectPath, LOCAL_FILE), existing);
      }
    } catch (error) {
      console.warn(`[BOARD_CONFIG] setShortcuts(${target}) failed:`, error);
    } finally {
      setTimeout(() => {
        this.isWritingBack = false;
      }, 1000);
    }

    // No sendChangedEvent here: shortcut changes don't affect board structure
    // (columns, actions, transitions). The ShortcutsTab reloads directly via
    // loadShortcuts() after saving. Sending BOARD_CONFIG_CHANGED would trigger
    // the "Board configuration changed" reconciliation dialog unnecessarily.
  }

  // --- Prompts ---

  /**
   * The raw `prompts` list of each board file, for a project that need not be
   * the active one: a task header or Command Terminal menu can belong to a
   * project whose board is not open. `src/shared/board/board-prompts.ts` resolves them.
   * `local` is undefined when `kangentic.local.json` has no `prompts` key, which
   * is how the prompt store knows to fall back to prompts saved before #1403.
   */
  getPromptEntriesForPath(projectPath: string): { team: unknown[]; local: unknown[] | undefined } {
    const localPrompts = this.loadLocalOverridesForPath(projectPath)?.prompts;
    return {
      team: readObjectList<unknown>(this.loadTeamConfigForPath(projectPath)?.prompts),
      local: localPrompts === undefined ? undefined : readObjectList<unknown>(localPrompts),
    };
  }

  /**
   * Write one board file's `prompts` list. An empty list drops the key, so a
   * board that never touched a prompt stays byte-identical. Like `setShortcuts`
   * it sends no BOARD_CONFIG_CHANGED: prompts do not change the board, and the
   * prompt store pushes its own change. A failed write throws to the caller.
   */
  setPrompts(entries: BoardPromptEntry[], target: 'team' | 'local', projectPath: string): void {
    const isActive = projectPath === this.activeProjectPath;
    if (isActive) this.invalidateConfigCache();
    const fileName = target === 'team' ? TEAM_FILE : LOCAL_FILE;
    this.assertWritable(projectPath, fileName, `setPrompts(${target})`);
    const filePath = path.join(projectPath, fileName);

    const existing = this.readExistingForWrite(projectPath, fileName, target === 'team' ? emptyTeamConfig() : {});
    if (entries.length > 0) {
      existing.prompts = entries;
    } else if (target === 'local') {
      // Personal keeps an empty list: it says the prompts saved before #1403
      // were moved here, so they are not read again.
      existing.prompts = [];
    } else {
      delete existing.prompts;
    }
    if (target === 'team') {
      const teamConfig = existing as BoardConfig;
      // A prompt needs format 5, or a format 4 build would rebuild the file
      // without it. Never lowered: the columns may need what the file says.
      if (entries.length > 0 && !(typeof teamConfig.version === 'number' && teamConfig.version >= FORMAT_WITH_PROMPTS)) {
        teamConfig.version = FORMAT_WITH_PROMPTS;
      }
      teamConfig._modifiedBy = this.fingerprint;
    }

    // A remote project's team file is on its host, so it is never compared with
    // or written to this disk.
    const fileCheck = target === 'team'
      ? this.matchTeamContent(projectPath, existing)
      : contentMatchesFile(filePath, existing);
    if (fileCheck.matches) {
      if (isActive && target === 'team') this.lastTeamContentHash = fileCheck.contentHash;
      return;
    }
    if (isActive) this.isWritingBack = true;
    try {
      if (target === 'team') {
        this.writeTeamConfig(projectPath, existing, isActive);
      } else {
        const contentHash = atomicWriteJson(filePath, existing);
        if (isActive) this.lastLocalContentHash = contentHash;
      }
    } finally {
      if (isActive) {
        setTimeout(() => {
          this.isWritingBack = false;
        }, 1000);
      }
    }
  }

  // --- Write-back (DB -> file) ---

  writeBack(): void {
    if (this.isEphemeral) return;
    if (!this.activeProjectId || !this.activeProjectPath) return;

    if (this.writeBackDebounceTimer) {
      clearTimeout(this.writeBackDebounceTimer);
    }

    this.writeBackDebounceTimer = setTimeout(() => {
      this.writeBackDebounceTimer = null;
      this.doWriteBack();
    }, 500);
  }

  /**
   * Write a specific project's current DB state to its kangentic.json,
   * regardless of which project is currently attached/active. Used by the MCP
   * command path, where a tool call can target a project other than the one
   * open in the UI (see mcp-http/project-resolver). Best-effort: never throws.
   * Writes immediately (no debounce) because MCP tool calls are discrete, not
   * the rapid successive edits a UI drag produces.
   *
   * Returns why the file was not written, or null when it was (or a lock that
   * clears on its own is being retried). The MCP tools put the reason in their
   * reply: the change is in the database, and an agent told only "updated"
   * would report a save that never reached the file the team shares.
   *
   * For a remote project, null means the bytes are queued for the host. A
   * push that fails after this returns keeps the edit in the database, and
   * the open project's poll sends it once the host answers with the text it
   * was made on.
   */
  writeBackForProject(projectId: string, projectPath: string): string | null {
    if (this.isEphemeral) return null;
    return this.doWriteBack(projectId, projectPath);
  }

  private doWriteBack(
    projectId: string | null = this.activeProjectId,
    projectPath: string | null = this.activeProjectPath,
    attempt = 0,
  ): string | null {
    if (!projectId || !projectPath) return null;

    // The watcher-suppression bookkeeping (isWritingBack / lastTeamContentHash)
    // only applies to the active project, which is the one with live file
    // watchers. A cross-project write (an MCP tool call against a non-active
    // project) has no watcher attached here, so it must not set or clobber the
    // active project's suppression state.
    const isActive =
      projectId === this.activeProjectId && projectPath === this.activeProjectPath;

    // The export runs on every project open and after every board edit, so
    // this is the path that most often met a conflicted file and replaced it.
    // Never throws, because its callers are a debounce timer and the open path. A lock
    // that clears on its own is retried a bounded number of times instead of
    // dropping the edit until the next one.
    // The local file is checked too: it is what says which fields and columns
    // are personal, so a write-back that cannot read it would put them all in
    // kangentic.json (GitHub #806).
    const remote = this.remoteTeamOf(projectPath);
    // A remote project with no poll here may hold a stale copy of the host's
    // file. Read it again first, so the export builds on what the host holds
    // and its push does not meet a conflict of this computer's own making.
    if (remote && !isActive && attempt < WRITE_BACK_RETRIES && Date.now() - remote.readAt > HOST_TEAM_POLL_MS) {
      this.retryWriteBackAfterPull(projectId, projectPath, attempt);
      // When the last ask already failed, the caller hears that now, not "saved".
      // The read above still sends the edit if the host is back.
      if (remote.unreachableReason === null) return null;
    }
    for (const fileName of [TEAM_FILE, LOCAL_FILE]) {
      const problem = this.readProblem(projectPath, fileName);
      if (problem === null) continue;
      const isRemoteTeam = remote !== null && fileName === TEAM_FILE;
      if (problem.transient && attempt < WRITE_BACK_RETRIES) {
        // The host's file has not been read yet: read it, rather than wait
        // for a read nothing else may start (a project that is not open).
        if (isRemoteTeam) this.retryWriteBackAfterPull(projectId, projectPath, attempt);
        else setTimeout(() => this.doWriteBack(projectId, projectPath, attempt + 1), WRITE_BACK_LOCK_RETRY_MS);
        return null;
      }
      // The host cannot be reached, and its text before the edit is known:
      // the edit waits in the database, and the poll sends it once the host
      // answers with that text.
      if (isRemoteTeam && remote.unreachableReason !== null && remote.confirmed !== undefined) remote.unsavedEdit = true;
      const reason = englishText(problem.reason);
      // A failed write or a read still to come is not an unreadable file, and these reasons name the file.
      const namesItself = problem.newerFormat || problem.reason === HOST_TEAM_WRITE_FAILED_REASON
        || problem.reason === HOST_TEAM_PENDING_REASON || problem.reason === HOST_TEAM_TOO_LARGE_REASON;
      const skipped = namesItself ? reason : `${fileName} could not be read. ${reason}`;
      console.warn(`[BOARD_CONFIG] Write-back skipped: ${skipped}`);
      return skipped;
    }

    try {
      const existingTeam = this.loadTeamConfigForPath(projectPath);
      // A file the validator rejects left the board on the database. Writing
      // the database back would replace the edit the user has to fix. Before
      // the validator reported wrong-shape lists, they threw out of the apply,
      // and the open path's catch skipped this export by accident.
      //
      // Except a file with no columns at all. A settings save on a project with
      // no kangentic.json writes a stub with `"columns": []`, which the validator
      // rejects as "no columns defined"; refusing it would block every
      // write-back from then on, and there is no board in it to lose.
      const rejection = existingTeam && carriesColumns(existingTeam) ? validateBoardConfig(existingTeam) : null;
      if (rejection !== null) {
        console.warn(`[BOARD_CONFIG] Write-back skipped: ${TEAM_FILE} was left as it is. ${rejection}`);
        return rejection;
      }
      // The apply left this file alone for the same reason: it is another
      // board's, and the home board's columns would replace them.
      if (isUnknownBoardFile(projectId, existingTeam)) {
        const unknownBoard = englishText(UNKNOWN_BOARD_REASON);
        console.warn(`[BOARD_CONFIG] Write-back skipped: ${unknownBoard}`);
        return unknownBoard;
      }
      // Automations this build cannot fully read (a guard of a shape it does
      // not know, a retired key) were never applied: their columns kept the
      // database's rows. Writing the database back would replace what the file
      // says with what this machine had, so nothing is written until the file
      // reads. The apply's warning on the board says why.
      const effective = this.getEffectiveConfigForPath(projectPath);
      if (effective && fileHoldsUnreadableAutomations(allFileColumns(effective), effective.version, boardPriorityLevels(projectId))) {
        const unreadable = englishText(UNREADABLE_AUTOMATIONS_REASON);
        console.warn(`[BOARD_CONFIG] Write-back skipped: ${unreadable}`);
        return unreadable;
      }
      const existingLocal = this.loadLocalOverridesForPath(projectPath);
      // The database holds the personal values of the local file it last
      // applied. When the file's columns changed since and were not applied
      // (an apply the validator rejected, or a hand edit the watcher has yet to
      // deliver), routing by the file on disk would send a value it no longer
      // claims into kangentic.json. So route by the applied version, and leave
      // the local file alone until the next apply catches up with it.
      const localApplied = this.isLocalFileApplied(projectId, existingLocal);
      const split = buildSplitBoardConfigFromDb({
        projectId,
        existingTeamConfig: withUnwrittenTeamBoards(projectId, existingTeam),
        existingLocalOverrides: localApplied ? existingLocal : (this.appliedLocalByProject.get(projectId) ?? null),
        fingerprint: this.fingerprint,
      });

      // The board is back to what the host holds, so an unsent text has nothing
      // left to send.
      if (remote && remote.pushesInFlight === 0 && typeof remote.confirmed === 'string'
        && contentMatchesRaw(remote.confirmed, split.team).matches) {
        remote.content = remote.confirmed;
        remote.unsavedEdit = false;
      }
      const fileCheck = this.matchTeamContent(projectPath, split.team);
      if (fileCheck.matches) {
        if (isActive) this.lastTeamContentHash = fileCheck.contentHash;
        // The board matches a text the host never got: send that text.
        if (remote) this.sendUnsentText(projectPath, remote);
      } else {
        if (isActive) this.isWritingBack = true;
        this.writeTeamConfig(projectPath, split.team, isActive);
      }
      this.markRemoteTeamApplied(projectPath);
      // A remote project's text has landed only once its host confirmed it, so
      // the push clears the note when it is still going (`pushRemoteTeam`).
      if (split.team.boards) {
        if (!remote || (remote.pushesInFlight === 0 && remote.confirmed === remote.content)) noteBoardsWritten(projectId);
        else remote.boardsSent = { projectId, boardIds: boardsNotWritten(projectId) };
      }

      // Only an existing local file is rewritten: the split returns columns
      // for it only when it was read, and never creates one.
      if (localApplied && existingLocal && (split.localColumns || split.localBoards)) {
        this.writeLocalOverrides(projectId, projectPath, {
          ...existingLocal,
          ...(split.localColumns ? { columns: split.localColumns } : {}),
          ...(split.localBoards ? { boards: split.localBoards } : {}),
        });
      }
      return null;
    } catch (error) {
      console.warn('[BOARD_CONFIG] Write-back failed:', error);
      // The debounce timer and the open path drop the returned line, so without
      // this a board edit that never reached the shared file told nobody.
      boardConfigReporter.report(error, { tags: { stage: 'write_back' } });
      return `Writing ${TEAM_FILE} failed. The log has the details.`;
    } finally {
      // The active project's file just changed under the read memo.
      if (isActive) this.invalidateConfigCache();
      if (isActive && this.isWritingBack) this.releaseWriteSuppressionSoon();
    }
  }

  /** Keep isWritingBack true for a bit to suppress watcher re-entry, then clear it. */
  private releaseWriteSuppressionSoon(): void {
    setTimeout(() => {
      this.isWritingBack = false;
    }, WRITE_SUPPRESSION_MS);
  }

  /**
   * Write kangentic.local.json for a write-back or a column delete. Throws on
   * an I/O error, like `atomicWriteJson`; both callers catch. The watcher
   * bookkeeping is the active project's only, as in `doWriteBack`. Content the
   * app wrote also becomes the apply snapshot, so a key the app wrote is one a
   * later hand edit can remove.
   *
   * A file that already matches is NOT adopted as the snapshot or the echo
   * hash. It may hold a hand edit the watcher has not delivered yet, and
   * adopting it would filter that event as an echo and lose its resets.
   */
  private writeLocalOverrides(projectId: string, projectPath: string, content: Partial<BoardConfig>): void {
    const isActive = projectId === this.activeProjectId && projectPath === this.activeProjectPath;
    const localFilePath = path.join(projectPath, LOCAL_FILE);
    if (contentMatchesFile(localFilePath, content).matches) return;
    if (isActive) this.isWritingBack = true;
    const contentHash = atomicWriteJson(localFilePath, content);
    // After the write, so a failed one leaves the snapshot describing the disk.
    if (this.appliedLocalByProject.has(projectId)) this.appliedLocalByProject.set(projectId, structuredClone(content));
    if (isActive) this.lastLocalContentHash = contentHash;
  }

  /** Does the database hold what this local file says about columns, as far as this run knows? */
  private isLocalFileApplied(projectId: string, local: Partial<BoardConfig> | null): boolean {
    if (!this.appliedLocalByProject.has(projectId)) return true;
    const applied = this.appliedLocalByProject.get(projectId);
    return jsonEqual(applied?.columns, local?.columns) && jsonEqual(applied?.boards, local?.boards);
  }

  /**
   * The local file, for a board copy that has to tell personal settings from
   * the team's. Throws when it cannot be read, or holds an edit the database
   * has not taken: the copy would then put a personal value in the team file.
   */
  private readAppliedLocalFile(projectId: string, projectPath: string, operation: string): Partial<BoardConfig> | null {
    if (this.isEphemeral) return null;
    // The open project's reads are kept until its watcher speaks, which is
    // after a hand edit. This one writes the file, so it reads what is there now.
    if (projectId === this.activeProjectId) this.invalidateConfigCache();
    this.assertWritable(projectPath, LOCAL_FILE, operation);
    const local = this.loadLocalOverridesForPath(projectPath);
    if (!this.isLocalFileApplied(projectId, local)) {
      throw new RefusalError(`${LOCAL_FILE} has changes that are not on the board yet. Apply or undo them, then copy the board.`);
    }
    return local;
  }

  /** Throw when `kangentic.json` cannot be read. One a newer build wrote can. */
  assertTeamFileReadable(projectPath: string): void {
    const problem = this.readProblem(projectPath, TEAM_FILE);
    if (problem !== null && !problem.newerFormat) throw new BoardConfigUnreadableError(TEAM_FILE, englishText(problem.reason));
  }

  /** A board's columns as its team has them, with this computer's own settings left out. */
  teamColumnsOfBoard(projectId: string, projectPath: string, board: ProjectBoard): TeamBoardColumns {
    this.assertTeamFileReadable(projectPath);
    return readTeamBoardColumns({
      projectId,
      board,
      existingTeamConfig: withUnwrittenTeamBoards(projectId, this.loadTeamConfigForPath(projectPath)),
      existingLocalOverrides: this.readAppliedLocalFile(projectId, projectPath, 'teamColumnsOfBoard'),
    });
  }

  /** Throw when `copyLocalColumns` could not run, before anything is changed. */
  assertLocalColumnsCopyable(projectId: string, projectPath: string): void {
    this.readAppliedLocalFile(projectId, projectPath, 'copyLocalColumns');
  }

  /**
   * Give a duplicated board its own copy of each personal setting the source
   * has in kangentic.local.json. Without it the next write-back finds no local
   * entry for the new columns and saves those values to kangentic.json. Throws
   * when it cannot write, so the caller drops the duplicate.
   */
  copyLocalColumns(
    projectId: string,
    projectPath: string,
    source: ProjectBoard,
    copy: { boardId: string; columns: ReadonlyArray<{ sourceId: string; sourceName: string; id: string }> },
  ): void {
    const local = this.readAppliedLocalFile(projectId, projectPath, 'copyLocalColumns');
    const sourceColumnIds = new Set(copy.columns.map((column) => column.sourceId));
    const entries = readObjectList<BoardColumnConfig>(localEntriesOf(local, source.id, source.is_home, sourceColumnIds));
    const copied = entries.flatMap((entry) => {
      const column = copy.columns.find((candidate) => (entry.id ? candidate.sourceId === entry.id : candidate.sourceName === entry.name));
      return column ? [{ ...structuredClone(entry), id: column.id }] : [];
    });
    if (local === null || copied.length === 0) return;
    const newIdOf = new Map(copy.columns.map((column) => [column.sourceId, column.id]));
    const teamColumns = this.teamColumnsOfBoard(projectId, projectPath, source).columns
      .map((column) => ({ ...structuredClone(column), id: column.id && newIdOf.get(column.id) }));
    new BoardRepository(getProjectDb(projectId)).setUnwrittenTeamColumns(copy.boardId, teamColumns);
    const isActive = projectId === this.activeProjectId && projectPath === this.activeProjectPath;
    try {
      this.writeLocalOverrides(projectId, projectPath, {
        ...local,
        boards: [...(Array.isArray(local.boards) ? local.boards : []), { id: copy.boardId, columns: copied }],
      });
    } finally {
      if (isActive) {
        this.invalidateConfigCache();
        if (this.isWritingBack) this.releaseWriteSuppressionSoon();
      }
    }
  }

  /**
   * Put this computer's settings for a board `kangentic.json` no longer lists
   * under that board's own id. The local file's top-level columns name no board,
   * so left there the next open would add them to the board now at the top. Kept,
   * not removed: another branch may still have the board. Best-effort, as
   * `removeLocalColumns` is, because the apply already happened.
   */
  private keepLocalColumnsOfDroppedBoards(
    projectId: string,
    projectPath: string,
    local: Partial<BoardConfig> | null,
    droppedBoards: readonly DroppedBoard[],
  ): void {
    if (this.isEphemeral || local === null || !Array.isArray(local.columns)) return;
    let columns = local.columns;
    let boards: BoardSectionConfig[] = Array.isArray(local.boards) ? local.boards : [];
    for (const dropped of droppedBoards) {
      const isDropped = (entry: BoardColumnConfig): boolean =>
        isJsonObject(entry) && entry.id !== undefined && dropped.columnIds.includes(entry.id);
      const moved = columns.filter(isDropped);
      if (moved.length === 0) continue;
      columns = columns.filter((entry) => !isDropped(entry));
      const section = boards.find((candidate) => isJsonObject(candidate) && candidate.id === dropped.id);
      boards = section
        ? boards.map((candidate) => (candidate === section ? { ...section, columns: [...readObjectList<BoardColumnConfig>(section.columns), ...moved] } : candidate))
        : [...boards, { id: dropped.id, columns: moved }];
    }
    if (columns === local.columns) return;
    try {
      this.writeLocalOverrides(projectId, projectPath, { ...local, columns, boards });
    } catch (error) {
      console.warn('[BOARD_CONFIG] Moving a dropped board\'s settings in the local file failed:', error);
      boardConfigReporter.report(error, { tags: { stage: 'local_dropped_board' } });
    } finally {
      if (projectId === this.activeProjectId && projectPath === this.activeProjectPath) {
        this.invalidateConfigCache();
        if (this.isWritingBack) this.releaseWriteSuppressionSoon();
      }
    }
  }

  /**
   * Drop a deleted column's entry from kangentic.local.json: a local-only
   * column, or a team column's personal override. Run by both delete paths
   * (the Column Manager and `kangentic_delete_column`) before their
   * write-back. The write-back never drops an entry because its lane is gone,
   * since a local file the last open could not read holds lanes the database
   * never got. A stale override left behind would read as a local-only column
   * on the next open. Best-effort: never throws, because the delete already
   * happened. A lock that clears on its own is retried like the write-back's.
   */
  removeLocalColumn(projectId: string, projectPath: string, columnId: string): void {
    this.removeLocalColumns(projectId, projectPath, [columnId]);
  }

  /** `removeLocalColumn` for every column of a deleted board, in one write. */
  removeLocalColumns(projectId: string, projectPath: string, columnIds: readonly string[], attempt = 0): void {
    if (this.isEphemeral) return;
    const removed = new Set(columnIds);
    const isActive = projectId === this.activeProjectId && projectPath === this.activeProjectPath;
    const problem = this.readProblem(projectPath, LOCAL_FILE);
    if (problem !== null) {
      if (problem.transient && attempt < WRITE_BACK_RETRIES) {
        setTimeout(() => this.removeLocalColumns(projectId, projectPath, columnIds, attempt + 1), WRITE_BACK_LOCK_RETRY_MS);
        return;
      }
      console.warn(`[BOARD_CONFIG] ${LOCAL_FILE} could not be read, so the deleted column's entry was left in it. ${englishText(problem.reason)}`);
      return;
    }
    try {
      const existing = this.readExistingForWrite(projectPath, LOCAL_FILE, {});
      const isRemoved = (column: BoardColumnConfig): boolean => typeof column.id === 'string' && removed.has(column.id);
      if (!allFileColumns(existing).some(isRemoved)) return;
      const withoutColumn = (columns: BoardColumnConfig[]): BoardColumnConfig[] =>
        Array.isArray(columns) ? columns.filter((column) => !(isJsonObject(column) && isRemoved(column))) : columns;
      this.writeLocalOverrides(projectId, projectPath, {
        ...existing,
        ...(existing.columns ? { columns: withoutColumn(existing.columns) } : {}),
        ...(Array.isArray(existing.boards)
          ? { boards: existing.boards.map((section) => (isJsonObject(section) ? { ...section, columns: withoutColumn(section.columns) } : section)) }
          : {}),
      });
    } catch (error) {
      console.warn('[BOARD_CONFIG] Removing a deleted column from the local file failed:', error);
    } finally {
      if (isActive) {
        this.invalidateConfigCache();
        if (this.isWritingBack) this.releaseWriteSuppressionSoon();
      }
    }
  }

  // --- Export (bootstrap kangentic.json from existing DB) ---

  exportFromDb(): void {
    if (this.isEphemeral) return;
    if (!this.activeProjectId || !this.activeProjectPath) return;
    this.doWriteBack();
  }

  // --- Apply pending file change (called from renderer after user confirms) ---

  applyFileChange(projectId: string, projectPath: string): { warnings: string[] } {
    // The user confirmed an external edit: drop the memo before applyConfig
    // re-reads the files.
    this.invalidateConfigCache();
    const result = this.applyConfig(projectId, projectPath);
    this.lastTeamContentHash = this.hashTeamContent(projectPath);
    this.lastLocalContentHash = hashFilePath(path.join(projectPath, LOCAL_FILE));
    // A fixed file clears what the last open reported, so a later fetch does
    // not bring back a banner for a problem that is gone.
    this.lastWarningsByProject.set(projectId, result.warnings);
    return result;
  }

  // --- File change handler ---

  private onFileChanged(projectId: string, source: 'team' | 'local'): void {
    // FIRST, before any suppression fast-path can return: the file on disk
    // changed, so the read memo is stale regardless of who changed it.
    this.invalidateConfigCache();
    if (!this.activeProjectPath) return;

    // Local overrides are personal and gitignored, so a change applies at once,
    // with no reconciliation banner: there is no teammate's edit to review.
    // Only the content hash filters the echo of the app's own local writes:
    // every one records the hash it wrote. Checked before the write-back
    // window below, which would drop a hand edit made within a second of any
    // board edit, and with it the resets that keep personal values out of
    // kangentic.json.
    if (source === 'local') {
      const currentLocalHash = hashFilePath(path.join(this.activeProjectPath, LOCAL_FILE));
      if (currentLocalHash === this.lastLocalContentHash) return;
      this.lastLocalContentHash = currentLocalHash;
      this.applyLocalFileChange(projectId, this.activeProjectPath);
      return;
    }

    // Fast path: suppress during active write-back
    if (this.isWritingBack && projectId === this.activeProjectId) return;

    // --- Team file (kangentic.json) ---
    const filePath = path.join(this.activeProjectPath, TEAM_FILE);

    // Content hash: fast path for no-change (watcher echo). Together with the
    // isWritingBack window above, this fully suppresses the app's own write-backs.
    // Anything that gets past both filters is a genuine external edit - a teammate's
    // commit OR our own commit pulled back on this same machine - and must reconcile
    // live, so always send BOARD_CONFIG_CHANGED. The renderer's apply path re-reads
    // the file, and loadBoard() also reloads shortcuts, so the team-file shortcuts
    // case is covered here too.
    const currentHash = hashFilePath(filePath);
    if (currentHash === null) return;
    if (currentHash === this.lastTeamContentHash) return;
    this.lastTeamContentHash = currentHash;

    this.sendChangedEvent(projectId);
  }

  /**
   * Apply a kangentic.local.json change to the open board. The warnings go to
   * the banner as an open's do, and the renderer reloads the board and the
   * shortcuts on BOARD_CONFIG_LOCAL_APPLIED. A write-back follows, which
   * writes a new local-only column's id into the file so the next open
   * matches it instead of creating it again; its own write is filtered above.
   */
  private applyLocalFileChange(projectId: string, projectPath: string): void {
    let warnings: string[];
    try {
      warnings = this.applyConfig(projectId, projectPath).warnings;
    } catch (error) {
      console.warn(`[BOARD_CONFIG] Applying a ${LOCAL_FILE} change failed:`, error);
      return;
    }
    this.sendOpenWarnings(projectId, warnings);
    this.sendLocalAppliedEvent(projectId);
    if (this.existsForPath(projectPath)) this.writeBack();
  }

  /**
   * Send BOARD_CONFIG_LOCAL_APPLIED so the renderer reloads the board, its
   * shortcuts and prompts: after a `kangentic.local.json` change, and after a
   * remote project's open-time apply.
   */
  private sendLocalAppliedEvent(projectId: string): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(IPC.BOARD_CONFIG_LOCAL_APPLIED, projectId);
  }

  /**
   * Record the project-open reconcile's warnings and push them to the renderer,
   * which shows them in the board's warning banner. Sent on every open,
   * including an empty list, so the banner a previous project raised does not
   * stay up.
   *
   * Stored BEFORE the push, and that order is why the pair cannot lose a warning. The
   * renderer drops a push for a project that is not yet current, and fetches
   * (`getLastWarnings`) each time a project becomes current. A push it dropped
   * was stored first, so the later fetch finds it; a fetch that ran before the
   * reconcile is followed by a push that arrives once the project is current.
   */
  sendOpenWarnings(projectId: string, warnings: string[]): void {
    this.lastWarningsByProject.set(projectId, warnings);
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(IPC.BOARD_CONFIG_WARNINGS, projectId, warnings);
  }

  /** The warnings of a project's last apply, or none. See `sendOpenWarnings`. */
  getLastWarnings(projectId: string): string[] {
    return this.lastWarningsByProject.get(projectId) ?? [];
  }

  /** Send BOARD_CONFIG_CHANGED event to renderer with projectId. */
  private sendChangedEvent(projectId: string): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(IPC.BOARD_CONFIG_CHANGED, projectId);
  }

  /**
   * Apply the active project's config to its DB on project open. A remote
   * project with an edit the host never got skips the apply: the host still
   * holds the text that edit was made on (`doPullRemoteTeam` clears the mark
   * otherwise), so applying it would undo the edit, and the export that
   * follows sends it.
   *
   * A remote apply runs after the host answered, which can be after the
   * renderer loaded the board, so it is told to load the board again.
   */
  applyConfigOnOpen(): string[] {
    if (!this.activeProjectId || !this.activeProjectPath) return [];
    const remote = this.remoteTeamOf(this.activeProjectPath);
    const result = remote?.unsavedEdit
      ? { warnings: [] }
      : this.applyConfig(this.activeProjectId, this.activeProjectPath);
    this.lastTeamContentHash = this.hashTeamContent(this.activeProjectPath);
    this.lastLocalContentHash = hashFilePath(path.join(this.activeProjectPath, LOCAL_FILE));
    this.markRemoteTeamApplied(this.activeProjectPath);
    if (remote) this.sendLocalAppliedEvent(this.activeProjectId);
    return result.warnings;
  }
}
