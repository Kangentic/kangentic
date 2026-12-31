import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type {
  BoardActionConfig,
  BoardAutomationFilter,
  BoardConfig,
  BoardColumnConfig,
  BoardSectionConfig,
  BoardServeConfig,
  BoardTransitionConfig,
  PermissionMode,
  ShortcutConfig,
} from '../../../shared/types';
import { AUTOMATION_TRIGGER_FILE_KEYS } from '../../../shared/automations/automation-manifest';
import { FIRST_BOARD_NAME } from '../../../shared/board/project-boards';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { boardFilterUsesModes } from '../../../shared/automations/automation-filter';
import { englishText } from '../../../shared/i18n/english';
import type { TextTranslator } from '../../../shared/i18n/text';

/**
 * The warnings one apply collects, each turned into text as it is added. The
 * board's banner reads them in the UI language and an agent registering a
 * project reads them in English, so the caller says which `translate` to use.
 * `push` takes a message, never a plain string, so a warning cannot skip translation.
 */
export interface BoardWarnings {
  lines: string[];
  translate: TextTranslator;
  push: (warning: MessageDescriptor) => void;
}

export function collectBoardWarnings(translate: TextTranslator): BoardWarnings {
  const lines: string[] = [];
  return { lines, translate, push: (warning) => { lines.push(translate(warning)); } };
}

/**
 * The `kangentic.json` file format this build reads and writes. Bump it on any
 * change to what the serializer can write, so an older build that meets the
 * file knows it cannot read all of it (`isNewerFileFormat`) and never writes
 * it back. `tests/unit/board-config-format-version.test.ts` fails when the
 * written shape changes without a bump. A key the new format replaces joins
 * `LEGACY_FILE_KEYS` with the old version as its `lastVersion`.
 *
 * Format 2 (#872) added a row's `filter` (the Condition's Task lines) and a
 * `condition` holding both `text` and `agent`. The export stamps 2 only on a
 * file that uses one of them (`fileFormatVersionFor`), so a board without them
 * stays format 1 and a teammate on an older build keeps saving it.
 *
 * Format 3 (#965) added a column's `automations.firstMessage`, the built-in
 * "Send first message" row. Stamped only on a file where some column changed
 * it from the default, for the same reason.
 *
 * Format 4 (#1303) added the first message's Condition (`filter`, `condition`)
 * and a filter kind's `{ "with", "without" }` form. Stamped only on a file that
 * uses one: a format 3 build would send that first message to every task, and
 * read a two-list kind as a guard it does not know.
 *
 * Format 5 (#1403) added the top-level `prompts` list and retired a shortcut's
 * `display`. Stamped only on a file that holds a prompt: a format 4 build
 * rebuilds the file without a key it does not know, so it would delete every
 * Team prompt on its first column edit.
 *
 * Format 6 (#1495) added the top-level `serve` (the command a task's Design
 * agent captures the app from). Stamped only on a file that names one, for
 * format 5's reason: an older build rebuilds the file without it.
 *
 * Format 7 (#1075) added `board` and `boards`, a project's other boards.
 * Stamped only on a file that lists its boards, an empty list included: an
 * older build would rebuild the file without them.
 */
export const CURRENT_VERSION = 7;

/** The last format that wrote none of format 2's keys. */
const FORMAT_WITHOUT_CONDITION_LINES = 1;

/** The format that added the Condition's Task lines and its two kinds. */
const FORMAT_WITH_CONDITION_LINES = 2;

/** The format that added `automations.firstMessage`. */
const FORMAT_WITH_FIRST_MESSAGE = 3;

/** The format that added the first message's Condition and a kind's Without list. */
const FORMAT_WITH_WITHOUT_LISTS = 4;

/** The format that added the top-level `prompts` list. */
export const FORMAT_WITH_PROMPTS = 5;

/** The format that added the top-level `serve`. */
export const FORMAT_WITH_SERVE = 6;

/** The format that added `board` and `boards`. */
const FORMAT_WITH_BOARDS = 7;

/**
 * A file's `serve`, trimmed, or null when it is none: anything but an object with a non-empty
 * `command` and `url` starts nothing, so it also moves no file to format 6.
 */
export function readServeConfig(serve: unknown): BoardServeConfig | null {
  if (!isJsonObject(serve)) return null;
  const { command, url } = serve;
  if (typeof command !== 'string' || typeof url !== 'string') return null;
  const trimmedCommand = command.trim();
  const trimmedUrl = url.trim();
  if (trimmedCommand === '' || trimmedUrl === '') return null;
  return { command: trimmedCommand, url: trimmedUrl };
}

/** A column's first message, under its `automations` (see `BoardFirstMessageConfig`). */
export const FIRST_MESSAGE_FILE_KEY = 'firstMessage';

/**
 * The format a file of these columns needs: the oldest one that can hold
 * everything in them. Format 7 when the file lists its boards. Format 6 when
 * the file names a serve command. Format 5
 * when the file holds a prompt. Format 4 when some
 * column's first message has a Condition, or some filter kind is written in its
 * two-list form. Format 3 when some column carries a first message. Format 2
 * when some row has a `filter`, or a `condition` with both kinds, since an older
 * build reads either one as a guard it does not know and keeps its column instead.
 */
export function fileFormatVersionFor(columns: readonly BoardColumnConfig[], prompts?: unknown, serve?: unknown, boards?: unknown): number {
  if (Array.isArray(boards)) return FORMAT_WITH_BOARDS;
  if (readServeConfig(serve) !== null) return FORMAT_WITH_SERVE;
  if (Array.isArray(prompts) && prompts.length > 0) return FORMAT_WITH_PROMPTS;
  let version = FORMAT_WITHOUT_CONDITION_LINES;
  for (const column of columns) {
    const automations: unknown = column.automations;
    if (!isJsonObject(automations)) continue;
    const firstMessage: unknown = automations[FIRST_MESSAGE_FILE_KEY];
    if (isJsonObject(firstMessage) && (firstMessage.filter !== undefined || firstMessage.condition !== undefined)) {
      return FORMAT_WITH_WITHOUT_LISTS;
    }
    if (firstMessage !== undefined) version = Math.max(version, FORMAT_WITH_FIRST_MESSAGE);
    for (const fileKey of Object.values(AUTOMATION_TRIGGER_FILE_KEYS)) {
      const group: unknown = automations[fileKey];
      if (!Array.isArray(group)) continue;
      for (const row of group) {
        if (!isJsonObject(row)) continue;
        if (isJsonObject(row.filter) && boardFilterUsesModes(row.filter as BoardAutomationFilter)) return FORMAT_WITH_WITHOUT_LISTS;
        if (row.filter !== undefined) version = Math.max(version, FORMAT_WITH_CONDITION_LINES);
        const condition: unknown = row.condition;
        if (isJsonObject(condition) && 'text' in condition && 'agent' in condition) {
          version = Math.max(version, FORMAT_WITH_CONDITION_LINES);
        }
      }
    }
  }
  return version;
}
export const TEAM_FILE = 'kangentic.json';
export const LOCAL_FILE = 'kangentic.local.json';

/**
 * Was this file written in a format newer than this build reads? A missing
 * version is not newer: the validator already rejects it. Anything else that
 * is not a whole number this build knows counts as newer, because nothing here
 * can vouch for what it holds.
 */
export function isNewerFileFormat(version: unknown): boolean {
  if (version === undefined || version === null) return false;
  return !(typeof version === 'number' && Number.isInteger(version) && version <= CURRENT_VERSION);
}

/** The file's `version` as it reads in a message. */
export function describeVersion(version: unknown): string {
  return typeof version === 'number' || typeof version === 'string' ? String(version) : JSON.stringify(version);
}

/**
 * What the board says about a newer file. The apply reads what it can of it,
 * and every write to kangentic.json refuses until this build is updated: a
 * build that cannot read a key cannot write it back either.
 */
export function newerFormatReason(version: unknown): MessageDescriptor {
  const fileFormat = describeVersion(version);
  const readableFormat = CURRENT_VERSION;
  return msg`kangentic.json was saved by a newer version of Kangentic (file format ${{ fileFormat }}, this build reads format ${{ readableFormat }}). The board shows what this build can read, and board edits are not saved to the file until you update.`;
}

/**
 * Keys an older file format wrote and the newest one replaced. Each is read
 * and converted in a file at or below its `lastVersion`, and is retired in a
 * newer one. A retired key is never silently ignored: the reader warns, and
 * where the key was a guard or a message it keeps what the column already has.
 * Ignoring a guard key would run its row unguarded.
 *
 * The open-time export writes none of them, so the first open by a build that
 * reads them migrates the file to the newest format.
 */
export const LEGACY_FILE_KEYS = {
  /** A row's Text match before `condition.text`. */
  finalLine: { lastVersion: 1 },
  /** A row's Agent evaluation as a plain string, before `condition.agent`. */
  textCondition: { lastVersion: 1 },
  /** The `send_command` row type, before `send_message`. */
  sendCommandType: { lastVersion: 1 },
  /** A Send message row's `command` key, before `message`. */
  commandField: { lastVersion: 1 },
  /** A column's `autoCommand` and `autoCommandMode`, before automations. */
  autoCommand: { lastVersion: 1 },
  /** A column's `permissionStrategy`, before `permissionMode`. */
  permissionStrategy: { lastVersion: 1 },
  /** A `permissionMode` value from before the rename (`bypass-permissions`, ...). */
  legacyPermissionValue: { lastVersion: 1 },
  /** The top-level `actions` list, before column automations. */
  actions: { lastVersion: 1 },
  /** The top-level `transitions` list, before column automations. */
  transitions: { lastVersion: 1 },
  /** A shortcut's `display` (header, menu or both), before every shortcut showed in both. */
  shortcutDisplay: { lastVersion: 4 },
} as const satisfies Record<string, { lastVersion: number }>;

export type LegacyFileKey = keyof typeof LEGACY_FILE_KEYS;

/**
 * May a file of `formatVersion` still carry this legacy key? A file with no
 * version is `kangentic.local.json`, which this machine's own build writes and
 * which carries no version, so its legacy keys still read.
 */
export function legacyKeyReadable(key: LegacyFileKey, formatVersion: unknown): boolean {
  if (formatVersion === undefined || formatVersion === null) return true;
  return typeof formatVersion === 'number' && formatVersion <= LEGACY_FILE_KEYS[key].lastVersion;
}

/**
 * Backward-compat migration for old kangentic.json permission values.
 * Applied in-place to BoardColumnConfig.permissionMode.
 */
const PERMISSION_VALUE_MIGRATION: Record<string, PermissionMode> = {
  'bypass-permissions': 'bypassPermissions',
  'manual': 'default',
  'dangerously-skip': 'bypassPermissions',
};

/**
 * Migrate old field names in BoardColumnConfig in-place:
 *   - `permissionStrategy` → `permissionMode` (renamed field)
 *   - Old permission mode values (e.g. 'bypass-permissions') → new values
 *
 * Exported so the loaders and the reconciler can share migration.
 *
 * Runs while the file is parsed, where a throw makes the loader treat the
 * whole file as missing. So it touches only the object entries of a real list,
 * and leaves a malformed `columns` for the validator to report.
 *
 * Only in a file whose format still carries them (`LEGACY_FILE_KEYS`). In a
 * newer one they are left as they are, and the apply warns and keeps the
 * column's current permission mode.
 */
export function migrateBoardColumnFields(config: BoardConfig): void {
  const migrateStrategy = legacyKeyReadable('permissionStrategy', config.version);
  const migrateValues = legacyKeyReadable('legacyPermissionValue', config.version);
  for (const column of allFileColumns(config)) {
    const legacy = column as unknown as Record<string, unknown>;
    if (migrateStrategy && !column.permissionMode && legacy.permissionStrategy) {
      column.permissionMode = legacy.permissionStrategy as PermissionMode;
      delete legacy.permissionStrategy;
    }
    if (migrateValues && isLegacyPermissionValue(column.permissionMode)) {
      column.permissionMode = PERMISSION_VALUE_MIGRATION[column.permissionMode];
    }
  }
}

/** A `permissionMode` value from before the rename (`bypass-permissions`, `manual`, ...). */
export function isLegacyPermissionValue(value: unknown): value is keyof typeof PERMISSION_VALUE_MIGRATION {
  return typeof value === 'string' && Object.hasOwn(PERMISSION_VALUE_MIGRATION, value);
}

/**
 * Parse one of the config files. Strips a leading UTF-8 byte order mark first:
 * editors on Windows save one, JSON.parse rejects it, and a file read as
 * unreadable is one the app refuses to write. Every reader and writer of the
 * two files parses through here, so they agree on what the file holds.
 */
export function parseConfigJson(raw: string): unknown {
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

/**
 * A write to kangentic.json or kangentic.local.json was refused because the
 * file exists and cannot be read, typically git merge conflict markers. The
 * message is written for the user: an IPC caller toasts it, and an MCP command
 * returns it as its error, so an agent can tell the user what to fix.
 *
 * A file in a newer format (`isNewerFileFormat`) is refused the same way, with
 * its own message: there is nothing to fix in it, only this build to update.
 * One class for both, because the profile prune on column delete swallows only
 * this type.
 *
 * A refusal, not a defect: the file is the user's to fix or their build to
 * update, so the IPC wrap and the MCP tool proxy never report it to Sentry.
 */
export class BoardConfigUnreadableError extends RefusalError {
  constructor(fileName: string, reason: string, options: { newerFormat?: boolean } = {}) {
    super(options.newerFormat
      ? `${fileName} was saved by a newer version of Kangentic, so this change was not saved to it. Update Kangentic and try again.`
      : `${fileName} could not be read, so this change was not saved to it. Fix the file and try again. ${reason}`);
    this.name = 'BoardConfigUnreadableError';
  }
}

/** A JSON object, as opposed to null, an array, or a primitive. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The object entries of a list read from one of the config files, or `[]` when
 * the value is not a list. For the readers that run outside the reconcile
 * (shortcuts, profiles), where there is no fatal path to fall back on and a
 * malformed list must read as an empty one rather than throw.
 */
export function readObjectList<Entry>(value: unknown): Entry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isJsonObject) as Entry[];
}

/** A project's boards other than its home board, as the file has them. */
export function otherBoardSections(config: Partial<BoardConfig> | null | undefined): BoardSectionConfig[] {
  return readObjectList<BoardSectionConfig>(config?.boards);
}

/** Does the file list the project's boards? An empty list does: it says there are no others. */
export function fileNamesBoards(config: Partial<BoardConfig> | null | undefined): boolean {
  return Array.isArray(config?.boards);
}

/** The column entries of every board in the file, the home board's first. */
export function allFileColumns(config: Partial<BoardConfig> | null | undefined): BoardColumnConfig[] {
  return [config?.columns, ...otherBoardSections(config).map((section) => section.columns)]
    .flatMap((columns) => readObjectList<BoardColumnConfig>(columns));
}

/** Does this file hold a board, as opposed to a settings-save stub with no columns? */
export function carriesColumns(config: BoardConfig): boolean {
  const columns: unknown = config.columns;
  if (columns === undefined || columns === null) return false;
  return !Array.isArray(columns) || columns.length > 0;
}

/** Present, and not a list. Null and absent both read as none. */
export function isMalformedList(value: unknown): boolean {
  return value !== undefined && value !== null && !Array.isArray(value);
}

/** A team list the merge can read: absent, or a list of objects. */
function isMergeableTeamList(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.every(isJsonObject));
}

/**
 * Validate the shape of a BoardConfig loaded from kangentic.json.
 *
 * Returns a human-readable error string if the config is fatally bad
 * (the caller should abandon reconciliation and fall back to DB), or
 * null if the config passes the structural checks.
 *
 * Non-fatal concerns (e.g. version > CURRENT_VERSION) are NOT reported
 * here - the reconciler emits them as warnings so the board still loads.
 *
 * The lists are checked for shape before anything iterates them. The config
 * came from JSON.parse, so `"actions": {}` or `"columns": ["Planning"]` is a
 * real input, and each used to throw out of this function or out of the
 * reconcile transaction it guards (the same class as Sentry DESKTOP-1H)
 * instead of falling back to the database with a message. Automations are not
 * checked here: a bad one is a warning in `apply-automations.ts`, never a
 * reason to reject the whole file.
 *
 * English by default, for the log and an agent; the board's banner passes the
 * UI's translator.
 */
export function validateBoardConfig(config: BoardConfig, translate: TextTranslator = englishText): string | null {
  const found = boardConfigProblem(config);
  if (found === null) return null;
  const problem = translate(found);
  return translate(msg`${{ problem }} Board loaded from local database.`);
}

function boardConfigProblem(config: BoardConfig): MessageDescriptor | null {
  if (!config.version) {
    return msg`kangentic.json is missing the version field.`;
  }

  const problem = columnListProblem(config.columns) ?? boardListProblem(config);
  if (problem !== null) return problem;

  const actions: unknown = config.actions;
  if (isMalformedList(actions)) {
    return msg`kangentic.json has an actions value that is not a list.`;
  }
  if (Array.isArray(actions) && !actions.every(isJsonObject)) {
    return msg`kangentic.json has an action that is not an object.`;
  }

  const transitions: unknown = config.transitions;
  if (isMalformedList(transitions)) {
    return msg`kangentic.json has a transitions value that is not a list.`;
  }
  if (Array.isArray(transitions)) {
    for (const transition of transitions) {
      if (!isJsonObject(transition)) {
        return msg`kangentic.json has a transition that is not an object.`;
      }
      if (!Array.isArray(transition.actions)) {
        return msg`kangentic.json has a transition whose actions is not a list.`;
      }
    }
  }

  for (const boardColumns of [config.columns, ...otherBoardSections(config).map((section) => section.columns)]) {
    const columnNames = new Set<string>();
    for (const column of boardColumns) {
      if (columnNames.has(column.name)) {
        const columnName = column.name;
        return msg`kangentic.json has duplicate column name "${{ columnName }}".`;
      }
      columnNames.add(column.name);
    }
  }

  if (config.actions) {
    const actionNames = new Set<string>();
    for (const action of config.actions) {
      if (actionNames.has(action.name)) {
        const actionName = action.name;
        return msg`kangentic.json has duplicate action name "${{ actionName }}".`;
      }
      actionNames.add(action.name);
    }
  }

  return null;
}

/** What is wrong with one board's `columns`, or null. */
function columnListProblem(columns: unknown): MessageDescriptor | null {
  if (isMalformedList(columns)) {
    return msg`kangentic.json has a columns value that is not a list.`;
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    return msg`kangentic.json has no columns defined.`;
  }
  for (const column of columns) {
    if (!isJsonObject(column)) {
      return msg`kangentic.json has a column that is not an object.`;
    }
    if (typeof column.name !== 'string') {
      return msg`kangentic.json has a column with no name.`;
    }
  }
  return null;
}

/** Are a board's `name` and `id`, each optional here, text? */
function hasTextIdentity(board: Record<string, unknown>): boolean {
  return [board.name, board.id].every((value) => value === undefined || value === null || typeof value === 'string');
}

/**
 * What is wrong with the file's `board` and `boards`, or null. One bad board
 * rejects the whole file: skipping only that one would read as its delete.
 */
function boardListProblem(config: BoardConfig): MessageDescriptor | null {
  const home: unknown = config.board;
  const boards: unknown = config.boards;
  if (home !== undefined && home !== null && !isJsonObject(home)) {
    return msg`kangentic.json has a board value that is not an object.`;
  }
  if (isJsonObject(home) && !hasTextIdentity(home)) {
    return msg`kangentic.json has a board whose name or id is not text.`;
  }
  if (isMalformedList(boards)) {
    return msg`kangentic.json has a boards value that is not a list.`;
  }
  if (!Array.isArray(boards)) return null;

  const boardNames = new Set<string>();
  const boardIds = new Set<string>();
  const boardByColumnId = new Map<string, number>();
  const entries: unknown[] = [{ ...(home as Record<string, unknown> | undefined), columns: config.columns }, ...boards];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!isJsonObject(entry)) return msg`kangentic.json has a board that is not an object.`;
    if (!hasTextIdentity(entry)) return msg`kangentic.json has a board whose name or id is not text.`;
    const writtenName = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (writtenName === '' && index > 0) return msg`kangentic.json has a board with no name.`;
    // The home board may have no name yet, and is given this one.
    const boardName = writtenName || FIRST_BOARD_NAME;
    if (boardNames.has(boardName.toLowerCase())) return msg`kangentic.json has duplicate board name "${{ boardName }}".`;
    boardNames.add(boardName.toLowerCase());
    if (typeof entry.id === 'string') {
      if (boardIds.has(entry.id)) return msg`kangentic.json has two boards with the same id.`;
      boardIds.add(entry.id);
    }
    const problem = columnListProblem(entry.columns);
    if (problem !== null) return problem;
    for (const column of entry.columns as BoardColumnConfig[]) {
      if (typeof column.id !== 'string') continue;
      if ((boardByColumnId.get(column.id) ?? index) !== index) {
        const columnName = column.name;
        return msg`kangentic.json uses one column id for "${{ columnName }}" on two boards. Remove the id from the copy.`;
      }
      boardByColumnId.set(column.id, index);
    }
  }
  return null;
}

/**
 * The column keys that say a local entry owns its column's automations. A
 * legacy `autoCommand` is converted into automations on apply, so a local
 * entry that carries one owns the list as surely as one with `automations`.
 */
export const AUTOMATION_OWNERSHIP_KEYS: ReadonlySet<string> = new Set(['automations', 'autoCommand', 'autoCommandMode']);

/** Does this local entry own its column's automations? */
export function ownsColumnAutomations(entry: BoardColumnConfig): boolean {
  const fields = entry as unknown as Record<string, unknown>;
  return [...AUTOMATION_OWNERSHIP_KEYS].some((key) => fields[key] !== undefined);
}

/**
 * A merged team column with its team-file pointers (`planExitTarget`, a Move
 * to column row's `targetColumn`) renamed to the local names. Returns the
 * column itself when nothing changes, and a copy otherwise, so the team
 * file's objects are never written to.
 */
function renameTeamPointers(
  column: BoardColumnConfig,
  localEntry: BoardColumnConfig | undefined,
  localNameByTeamName: Map<string, string>,
): BoardColumnConfig {
  let renamed = column;
  const pointerIsTeams = localEntry === undefined || !('planExitTarget' in localEntry);
  if (pointerIsTeams && typeof column.planExitTarget === 'string' && localNameByTeamName.has(column.planExitTarget)) {
    renamed = { ...renamed, planExitTarget: localNameByTeamName.get(column.planExitTarget) };
  }
  const automations: unknown = column.automations;
  if ((localEntry === undefined || !ownsColumnAutomations(localEntry)) && isJsonObject(automations)) {
    let renamedAutomations: Record<string, unknown> | null = null;
    for (const fileKey of Object.values(AUTOMATION_TRIGGER_FILE_KEYS)) {
      const group: unknown = automations[fileKey];
      if (!Array.isArray(group)) continue;
      let changed = false;
      const renamedGroup = group.map((row: unknown) => {
        if (!isJsonObject(row) || typeof row.targetColumn !== 'string') return row;
        const localName = localNameByTeamName.get(row.targetColumn);
        if (localName === undefined) return row;
        changed = true;
        return { ...row, targetColumn: localName };
      });
      if (!changed) continue;
      renamedAutomations ??= { ...automations };
      renamedAutomations[fileKey] = renamedGroup;
    }
    if (renamedAutomations) renamed = { ...renamed, automations: renamedAutomations as BoardColumnConfig['automations'] };
  }
  return renamed;
}

/**
 * The local file's entries for one board, as written. The home board's are the
 * top-level `columns`, plus any still under `boards` from before it was home.
 * Another board's are its section's, plus any still at the top level from when
 * it was home: those of `columnIds`, the columns the board has.
 */
export function localEntriesOf(
  local: Partial<BoardConfig> | null,
  boardId: string | undefined,
  isTop: boolean,
  columnIds: ReadonlySet<string | undefined>,
): BoardColumnConfig[] {
  const own = isTop
    ? local?.columns
    : readObjectList<BoardColumnConfig>(local?.columns).filter((entry) => entry.id !== undefined && columnIds.has(entry.id));
  const section = boardId === undefined ? undefined : otherBoardSections(local).find((candidate) => candidate.id === boardId);
  return [own, section?.columns].flatMap((entries) => (Array.isArray(entries) ? entries : []));
}

/** One board's team columns with the developer's own entries merged in. */
function mergeColumns(teamColumns: BoardColumnConfig[], localEntries: BoardColumnConfig[]): BoardColumnConfig[] {
  const localColumns = readObjectList<BoardColumnConfig>(localEntries);
  if (localColumns.length === 0 || !Array.isArray(teamColumns) || !teamColumns.every(isJsonObject)) return teamColumns;
  const mergedColumns: BoardColumnConfig[] = [];
  const usedIds = new Set<string>();
  const localEntryByTeamIndex: (BoardColumnConfig | undefined)[] = [];
  const localNameByTeamName = new Map<string, string>();

  for (const teamColumn of teamColumns) {
    if (teamColumn.id) usedIds.add(teamColumn.id);
    const localColumn = localColumns.find((candidate) => candidate.id && candidate.id === teamColumn.id);
    localEntryByTeamIndex.push(localColumn);
    if (localColumn) {
      mergedColumns.push({ ...teamColumn, ...localColumn });
      if (typeof localColumn.name === 'string' && localColumn.name !== teamColumn.name) {
        localNameByTeamName.set(teamColumn.name, localColumn.name);
      }
    } else {
      mergedColumns.push(teamColumn);
    }
  }

  // A local name for a team column renames the team file's pointers at it
  // too, or they would name a column this board does not have. A pointer the
  // local entry sets is already in local names. The write-back turns them
  // back into team names (split-config.ts).
  if (localNameByTeamName.size > 0) {
    for (let index = 0; index < mergedColumns.length; index++) {
      mergedColumns[index] = renameTeamPointers(mergedColumns[index], localEntryByTeamIndex[index], localNameByTeamName);
    }
  }

  // An unmatched entry with no name is an override of a column the team
  // file no longer has (a teammate removed it). It is not a column, and
  // merged as one it would fail validation and stop the whole apply.
  const localOnlyColumns = localColumns.filter(
    (candidate) => (!candidate.id || !usedIds.has(candidate.id)) && typeof candidate.name === 'string',
  );
  if (localOnlyColumns.length > 0) {
    const doneIndex = mergedColumns.findIndex((column) => column.role === 'done');
    const insertIndex = doneIndex >= 0 ? doneIndex : mergedColumns.length;
    mergedColumns.splice(insertIndex, 0, ...localOnlyColumns);
  }
  return mergedColumns;
}

/**
 * Merge team-shared BoardConfig with the developer's local overrides.
 *
 * Merge strategy per field:
 *   - columns, and each board's under `boards`: matched by id. Local override replaces team entry in-place;
 *     local-only columns are inserted before the 'done' column (or appended
 *     if no done column exists) so they don't disturb the terminal column.
 *     An unmatched local entry with no name is skipped: it overrides a
 *     column the team file no longer has. A local name for a team column
 *     renames the team file's pointers at it (`renameTeamPointers`).
 *   - actions: matched by id. Local overrides team; local-only actions
 *     are appended.
 *   - transitions: matched by (from, to). Local replaces team; local-only
 *     transitions are appended.
 *   - defaultBaseBranch: scalar - local wins when defined.
 *   - stopScript: scalar - local wins when defined, so an empty local value
 *     turns a team's script off on one machine.
 *   - serve: replaced whole - local wins when defined.
 *   - shortcuts: matched by id, same rules as actions.
 *
 * Both files came from JSON.parse, and this runs before the validator for
 * every reader of the effective config, including the default base branch on
 * each task finalization. So a list is merged only when both sides can be
 * read. A local value that is not a list is ignored, along with any local
 * entry that is not an object. A team value that is not a list of objects is
 * left as it is, for the validator to reject with a message instead of a throw.
 *
 * Pure: does not mutate inputs, returns a fresh BoardConfig.
 */
export function mergeBoardConfigs(team: BoardConfig, local: Partial<BoardConfig>): BoardConfig {
  const result: BoardConfig = { ...team };

  const columnIdsOf = (columns: unknown): Set<string | undefined> =>
    new Set(readObjectList<BoardColumnConfig>(columns).map((column) => column.id).filter((id) => id !== undefined));
  const otherBoardColumnIds = columnIdsOf(otherBoardSections(team).flatMap((section) => readObjectList(section.columns)));
  result.columns = mergeColumns(
    team.columns,
    localEntriesOf(local, team.board?.id, true, columnIdsOf(team.columns))
      .filter((entry) => !isJsonObject(entry) || !otherBoardColumnIds.has(entry.id)),
  );
  if (Array.isArray(team.boards)) {
    result.boards = team.boards.map((section) => (
      isJsonObject(section)
        ? { ...section, columns: mergeColumns(section.columns, localEntriesOf(local, section.id, false, columnIdsOf(section.columns))) }
        : section
    ));
  }

  if (Array.isArray(local.actions) && isMergeableTeamList(team.actions)) {
    const mergedActions = [...(team.actions || [])];
    for (const localAction of readObjectList<BoardActionConfig>(local.actions)) {
      const existingIndex = mergedActions.findIndex((candidate) => candidate.id && candidate.id === localAction.id);
      if (existingIndex >= 0) {
        mergedActions[existingIndex] = localAction;
      } else {
        mergedActions.push(localAction);
      }
    }
    result.actions = mergedActions;
  }

  if (Array.isArray(local.transitions) && isMergeableTeamList(team.transitions)) {
    const mergedTransitions = [...(team.transitions || [])];
    for (const localTransition of readObjectList<BoardTransitionConfig>(local.transitions)) {
      const existingIndex = mergedTransitions.findIndex(
        (candidate) => candidate.from === localTransition.from && candidate.to === localTransition.to,
      );
      if (existingIndex >= 0) {
        mergedTransitions[existingIndex] = localTransition;
      } else {
        mergedTransitions.push(localTransition);
      }
    }
    result.transitions = mergedTransitions;
  }

  if (local.defaultBaseBranch !== undefined) {
    result.defaultBaseBranch = local.defaultBaseBranch;
  }

  if (local.stopScript !== undefined) {
    result.stopScript = local.stopScript;
  }

  if (local.serve !== undefined) {
    result.serve = local.serve;
  }

  if (Array.isArray(local.shortcuts) && isMergeableTeamList(team.shortcuts)) {
    const mergedShortcuts = [...(team.shortcuts || [])];
    for (const localAction of readObjectList<ShortcutConfig>(local.shortcuts)) {
      const existingIndex = mergedShortcuts.findIndex(
        (candidate) => candidate.id && candidate.id === localAction.id,
      );
      if (existingIndex >= 0) {
        mergedShortcuts[existingIndex] = localAction;
      } else {
        mergedShortcuts.push(localAction);
      }
    }
    result.shortcuts = mergedShortcuts;
  }

  return result;
}
