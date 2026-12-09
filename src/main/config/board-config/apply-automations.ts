import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type {
  AutomationConfig,
  AutomationTrigger,
  AutomationType,
  BoardAutomationConfig,
  BoardColumnConfig,
  SwimlaneRole,
  TextMatchSource,
} from '../../../shared/types';
import { DEFAULT_PRIORITY_CONFIG } from '../../../shared/types';
import { BOARD_FILTER_SHAPE, taskFilterFromBoard } from '../../../shared/automations/automation-filter';
import { readFirstMessageConfig } from '../../../shared/automations/first-message';
import type { PriorityLevelName } from './priority-levels';
import type { AutomationWriteInput } from '../../db/repositories/automation-repository';
import { isWholeMaxRuns, normalizeCondition, normalizeMaxRuns } from '../../db/repositories/automation-repository';
import {
  AUTOMATION_MANIFEST,
  AUTOMATION_TRIGGERS,
  AUTOMATION_TRIGGER_FILE_KEYS,
  RESERVED_AUTOMATION_KEYS,
  isAutomationType,
  isRetiredActionType,
  isTypeOfferedOnTrigger,
  systemColumnNeverRuns,
} from '../../../shared/automations/automation-manifest';
import { englishText } from '../../../shared/i18n/english';
import type { TextTranslator } from '../../../shared/i18n/text';
import { legacyTextMatch, normalizeTextMatch, textMatchCanMatch, unmatchablePattern } from '../../../shared/automations/final-line-match';
import { uniqueName } from '../../automations/column-message';
import {
  collectBoardWarnings,
  describeVersion,
  isJsonObject,
  isMalformedList,
  isNewerFileFormat,
  legacyKeyReadable,
  type BoardWarnings,
} from './config-helpers';

/**
 * Convert one column's `kangentic.json` entry into the automations it should
 * have, reading the new shape and the legacy one it replaced.
 *
 * This is the half of the migration the DB pass cannot do. `apply-config` runs
 * on EVERY project open, after the schema migration, and it writes whatever the
 * file says onto the lane. So a file still carrying `columns[].autoCommand`
 * would put the message back on `swimlanes.auto_command` immediately after the
 * migration cleared it, and the column would go quiet: nothing reads that field
 * any more. Converting on read is what makes a `git pull` from a teammate on an
 * older build, or simply a file that has not been rewritten yet, behave.
 */

export interface ColumnAutomationPlan {
  rows: AutomationWriteInput[];
  warnings: string[];
  /**
   * The file holds something about this column's automations that this build
   * cannot read: a container or group of the wrong shape, or a row whose guard
   * (its Condition or its `maxRuns`) it cannot read. The caller must leave the
   * column's rows alone rather than replace them with `rows`, and the
   * write-back must not overwrite the file (`fileHoldsUnreadableAutomations`).
   *
   * A row whose guard is unreadable is never planned without it. That is how a
   * build from before the nested `condition` ran guarded Move to column rows as
   * unguarded moves for four days, and then committed the loss.
   */
  keepExisting: boolean;
}

/** What the file's format lets the reader convert. `formatVersion` is the team file's `version`. */
export interface ColumnAutomationReadOptions {
  formatVersion?: unknown;
  /** The project's priority levels, which a row's `filter` names. Defaults to the default levels. */
  priorityLevels?: readonly PriorityLevelName[];
  /** The language the warnings come back in. Defaults to English. */
  translate?: TextTranslator;
}

/**
 * Is this `automations` value present but not an object? Null is not
 * malformed. It reads as a column that declares none, as it always has.
 */
function isMalformedAutomations(value: unknown): boolean {
  return value !== undefined && value !== null && !isJsonObject(value);
}

/**
 * Does this config declare automations anywhere? Decides whether a column with
 * no `automations` key means "none" or "leave what the database has".
 *
 * Same additive-vs-destructive rule the file already uses for columns and
 * actions: a hand-written config that has never mentioned automations must not
 * silently delete the ones a user built in the app.
 */
export function configDeclaresAutomations(columns: BoardColumnConfig[]): boolean {
  return columns.some((column) => column.automations !== undefined || column.autoCommand !== undefined);
}

/**
 * Does this file know the `automations` key at all?
 *
 * The rule above answers "is there anything to apply". This one answers a
 * different question: what an ABSENT key on a column MEANS. In a file the app
 * has written, absent means none, and clearing the column is the whole point of
 * deleting the key. In a file written by a build that predated automations,
 * absent means the writer had never heard of them, and clearing would delete
 * whatever the schema migration had just rescued from that board's transitions.
 *
 * `autoCommand` cannot be the signal, which is the bug this separates out: a
 * legacy board with three messages and one transition-borne script flipped the
 * whole config to "automation-aware" on the strength of the messages, and the
 * script's column, silent in the file, was emptied on the first open after the
 * upgrade. The script was gone before anyone opened the Column Manager.
 *
 * A malformed value does not count either. `"automations": "x"` on one column
 * says nothing about the others, and counting it would clear every column the
 * file is silent about.
 */
export function configIsAutomationAware(columns: BoardColumnConfig[]): boolean {
  return columns.some((column) => column.automations !== undefined && !isMalformedAutomations(column.automations));
}

/**
 * Does this file hold automations this build cannot fully read? True when any
 * column's plan keeps the column's current rows (`keepExisting`). The
 * write-back rebuilds a column's automations from the database, so writing
 * such a file would replace what it could not read with what the database had,
 * and the commit after that would take it from the whole team.
 *
 * Pure, and run on the files as they are on disk at the time of the write, not
 * on a flag from the last apply: a hand edit may have landed since.
 */
export function fileHoldsUnreadableAutomations(
  columns: unknown,
  formatVersion: unknown,
  priorityLevels?: readonly PriorityLevelName[],
): boolean {
  if (!Array.isArray(columns)) return false;
  return columns.some((column: unknown) => {
    if (!isJsonObject(column)) return false;
    const columnConfig = column as unknown as BoardColumnConfig;
    if (planColumnAutomations(columnConfig, { formatVersion, priorityLevels }).keepExisting) return true;
    // The first message's Condition (#1303): the apply kept the column's own,
    // so writing the file back would replace what it could not read.
    const role = columnConfig.role;
    if (role === 'todo' || role === 'done') return false;
    return readFirstMessageConfig(columnConfig.automations, priorityLevels ?? DEFAULT_PRIORITY_CONFIG).conditionProblem !== null;
  });
}

export function planColumnAutomations(column: BoardColumnConfig, options: ColumnAutomationReadOptions = {}): ColumnAutomationPlan {
  const warnings = collectBoardWarnings(options.translate ?? englishText);
  const rows: AutomationWriteInput[] = [];
  const columnName = column.name;
  const formatVersion = options.formatVersion;
  const priorityLevels = options.priorityLevels ?? DEFAULT_PRIORITY_CONFIG;

  // Read the containers through `unknown`. The declared types are what the app
  // writes, but this came from JSON.parse. A group that is truthy and not a list
  // (`"onEnter": {}`, or one row written without brackets) threw "is not
  // iterable" out of the reconcile transaction (Sentry DESKTOP-1H), rolling back
  // the whole board apply. It is reported instead, and the column keeps what it
  // has. Planning it as empty would delete its rows, and on project open the
  // export that follows would write that deletion into the committed file.
  const automations: unknown = column.automations;
  if (isMalformedAutomations(automations)) {
    const keys = AUTOMATION_TRIGGERS.map((trigger) => AUTOMATION_TRIGGER_FILE_KEYS[trigger]).join(', ');
    warnings.push(msg`In "${{ columnName }}", automations must be an object with ${{ keys }} lists. Kept the column's current automations.`);
    return { rows, warnings: warnings.lines, keepExisting: true };
  }

  if (column.automations) {
    const fileAutomations = column.automations;
    const groups = Object.fromEntries(
      AUTOMATION_TRIGGERS.map((trigger) => [trigger, fileAutomations[AUTOMATION_TRIGGER_FILE_KEYS[trigger]]]),
    ) as Record<AutomationTrigger, unknown>;
    const malformedKeys = AUTOMATION_TRIGGERS
      .filter((trigger) => isMalformedList(groups[trigger]))
      .map((trigger) => AUTOMATION_TRIGGER_FILE_KEYS[trigger]);
    if (malformedKeys.length > 0) {
      const keys = malformedKeys.join(', ');
      warnings.push(malformedKeys.length === 1
        ? msg`In "${{ columnName }}", ${{ keys }} must be a list. Kept the column's current automations.`
        : msg`In "${{ columnName }}", ${{ keys }} must be lists. Kept the column's current automations.`);
      return { rows, warnings: warnings.lines, keepExisting: true };
    }

    // Names are unique PER COLUMN, across both groups, because that is what
    // `idx_column_automations_name` enforces. A hand-written or teammate-authored
    // file can easily carry "Notify" on enter and "Notify" on exit; left alone
    // that throws inside `applyBoardConfigToDb`'s transaction and fails the
    // WHOLE board reconcile on project open, not just this column. Renamed with
    // a warning instead, matching how every other malformed row in `readRow` is
    // handled: the file is reported, never allowed to take the board down.
    const takenNames: string[] = [];
    let unreadable = false;
    for (const trigger of AUTOMATION_TRIGGERS) {
      const group = groups[trigger];
      if (!Array.isArray(group)) continue;
      for (const entry of group as unknown[]) {
        const read = readRow(entry, trigger, columnName, column.role ?? null, formatVersion, priorityLevels, warnings);
        if (read.kind === 'unreadable') unreadable = true;
        if (read.kind !== 'row') continue;
        const row = read.row;
        const name = row.name;
        const newName = uniqueName(name, takenNames);
        if (newName !== name) {
          warnings.push(msg`"${{ columnName }}" has more than one automation named "${{ name }}". Renamed the later one to "${{ newName }}".`);
          row.name = newName;
        }
        takenNames.push(row.name);
        rows.push(row);
      }
    }
    // One row the reader could not fully read keeps the whole column, because
    // the rows' order is their run order and a partial list would reorder it.
    if (unreadable) {
      warnings.push(msg`"${{ columnName }}" has an automation this build cannot read. Kept the column's current automations.`);
      return { rows: [], warnings: warnings.lines, keepExisting: true };
    }
  }

  // A retired `autoCommand` that carries a message keeps the column. A null or
  // blank one carries none, so it reads as absent, as a blank Condition does.
  const rawAutoCommand: unknown = column.autoCommand;
  const autoCommandCarriesValue = typeof rawAutoCommand === 'string'
    ? rawAutoCommand.trim() !== ''
    : rawAutoCommand !== undefined && rawAutoCommand !== null;
  if (autoCommandCarriesValue && !legacyKeyReadable('autoCommand', formatVersion)) {
    const version = describeVersion(formatVersion);
    warnings.push(msg`"${{ columnName }}" uses autoCommand, which file format ${{ version }} no longer reads. Kept the column's current automations.`);
    return { rows: [], warnings: warnings.lines, keepExisting: true };
  }

  // The legacy message. Applied only when the column declares no automations of
  // its own, so a file carrying BOTH (mid-upgrade, or a hand edit) does not end
  // up with the message twice.
  // A non-string `autoCommand` (`5`, `{}`) threw "trim is not a function" out
  // of the reconcile transaction, the same class as the containers above.
  const legacyMessage = typeof rawAutoCommand === 'string' ? rawAutoCommand.trim() : undefined;
  // To Do and Done can never run it, so it is skipped there like a listed row.
  if (legacyMessage && rows.length === 0 && systemColumnNeverRuns('send_message', column.role ?? null, 'enter') === null) {
    rows.push({
      name: 'Message',
      type: 'send_message',
      trigger: 'enter',
      enabled: true,
      config: { message: legacyMessage, mode: column.autoCommandMode ?? 'immediate' },
      final_line: null,
      text_match_source: 'agent',
      filter: null,
    });
  }

  return { rows, warnings: warnings.lines, keepExisting: false };
}

/**
 * One row of the file: planned, skipped (a row the reader drops with a
 * warning, as it always has), or unreadable (a row whose guard or key this
 * build cannot read, which keeps the whole column; see `keepExisting`).
 */
type RowRead =
  | { kind: 'row'; row: AutomationWriteInput }
  | { kind: 'skipped' }
  | { kind: 'unreadable' };

const SKIPPED: RowRead = { kind: 'skipped' };

function readRow(
  rawEntry: unknown,
  trigger: AutomationTrigger,
  columnName: string,
  columnRole: SwimlaneRole | null,
  formatVersion: unknown,
  priorityLevels: readonly PriorityLevelName[],
  warnings: BoardWarnings,
): RowRead {
  // `"onEnter": [null]` used to throw reading `.name` off null.
  if (!isJsonObject(rawEntry)) {
    warnings.push(msg`An automation on "${{ columnName }}" is not an object. Skipped.`);
    return SKIPPED;
  }
  const entry = rawEntry as BoardAutomationConfig;

  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!name) {
    warnings.push(msg`An automation on "${{ columnName }}" has no name. Skipped.`);
    return SKIPPED;
  }
  const rowPlace: RowPlace = { name, columnName };
  const version = describeVersion(formatVersion);

  const rawType = typeof entry.type === 'string' ? entry.type : '';

  // A retired type is WARNED and skipped, never a validation error. That
  // matches what this file already does with an unknown action, and what the
  // database migration does to the same row: each of the three was a no-op or a
  // duplicate of the move path, so dropping it changes no behavior. Failing the
  // whole config over one would take the board down with it.
  if (isRetiredActionType(rawType)) {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" uses the retired type "${{ rawType }}". Skipped.`);
    return SKIPPED;
  }

  // The one type rename. `send_command` was wrong the moment its field became
  // `message`. A file format past it no longer carries it, and a row that
  // still does is not one this build can vouch for.
  if (rawType === 'send_command' && !legacyKeyReadable('sendCommandType', formatVersion)) {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" uses the send_command type, which file format ${{ version }} no longer reads.`);
    return { kind: 'unreadable' };
  }
  const type = rawType === 'send_command' ? 'send_message' : rawType;
  if (!isAutomationType(type)) {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has an unknown type "${{ rawType }}". Skipped.`);
    return SKIPPED;
  }

  // A type filed under a trigger it is not offered on (a Move to column row in
  // onEnter, written by hand) would run inside the move that triggered it.
  if (!isTypeOfferedOnTrigger(type, trigger)) {
    const typeLabel = warnings.translate(AUTOMATION_MANIFEST[type].label);
    const offeredKeys = offeredFileKeys(type);
    const fileKey = AUTOMATION_TRIGGER_FILE_KEYS[trigger];
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" is a ${{ typeLabel }} row, which runs only in ${{ offeredKeys }}, not ${{ fileKey }}. Skipped.`);
    return SKIPPED;
  }

  // A row To Do or Done can never run (a Send message on Done's onEnter, any
  // onTurnEnd row there) is skipped with no warning (#1388). Neither the Column
  // Manager nor kangentic_set_automations adds one now, so it is a hand edit or
  // a row an older build saved. The open's write-back then drops it from the file.
  if (systemColumnNeverRuns(type, columnRole, trigger) !== null) return SKIPPED;

  let unreadable = false;

  // In a newer file, a key this build does not know on a row it does know may
  // be a guard it has never heard of. Running the row without it is the
  // failure this reader exists to prevent, so the column keeps what it has.
  // In a file of this build's own format the export carries such a key back
  // as it found it, and the format test keeps the serializer from writing one.
  if (isNewerFileFormat(formatVersion)) {
    const understood = understoodRowKeys(type);
    const unknownKeys = Object.keys(entry).filter((key) => !understood.has(key));
    if (unknownKeys.length > 0) {
      const keys = unknownKeys.map((key) => `"${key}"`).join(', ');
      warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has ${{ keys }}, which this build cannot read.`);
      unreadable = true;
    }
  }

  // A limit this build cannot read is never read as no limit: an unlimited
  // review loop is the worst outcome a bad edit can have here.
  const rawMaxRuns: unknown = entry.maxRuns;
  if (rawMaxRuns !== undefined && rawMaxRuns !== null && typeof rawMaxRuns !== 'number') {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a maxRuns that is not a number.`);
    unreadable = true;
  } else if (typeof rawMaxRuns === 'number' && !isWholeMaxRuns(rawMaxRuns)) {
    // A number the MCP writer refuses (0, -1, 2.5) is read, not refused, and said so.
    const readAs = normalizeMaxRuns(rawMaxRuns);
    // As text: a number placeholder would format in the reader's locale, and this
    // quotes what the file says.
    const maxRuns = String(rawMaxRuns);
    warnings.push(readAs === null
      ? msg`Automation "${{ name }}" on "${{ columnName }}" has a maxRuns of ${{ maxRuns }}, which is not a whole number of at least 1. It runs without a limit.`
      : msg`Automation "${{ name }}" on "${{ columnName }}" has a maxRuns of ${{ maxRuns }}, which is not a whole number of at least 1. Its limit is read as ${{ readAs }}.`);
  }

  if (type === 'send_message' && entry.message === undefined && entry.command !== undefined
    && !legacyKeyReadable('commandField', formatVersion)) {
    warnings.push(retiredRowKey(rowPlace, 'command', version));
    unreadable = true;
  }

  // The Condition's Task lines (#872). A level name this project's list does
  // not have is never dropped: the row would then run for tasks it was written
  // to skip, so the column keeps what it has, as for any guard it cannot read.
  const filterRead = taskFilterFromBoard(entry.filter, priorityLevels);
  if (filterRead.malformed) {
    const shape = BOARD_FILTER_SHAPE;
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a filter that is not ${{ shape }}.`);
    unreadable = true;
  } else if (filterRead.unknownPriorities.length > 0) {
    const priorities = filterRead.unknownPriorities.map((priorityName) => `"${priorityName}"`).join(', ');
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a filter priority ${{ priorities }} that is not one of this project's priority levels.`);
    unreadable = true;
  }

  const read = readCondition(entry, trigger, rowPlace, formatVersion, warnings);
  if (read.unreadable || unreadable) return { kind: 'unreadable' };
  const { condition, finalLine, source } = read;
  return {
    kind: 'row',
    row: {
      name,
      type: type as AutomationType,
      trigger,
      enabled: entry.enabled !== false,
      config: readConfig(entry, type as AutomationType),
      condition,
      final_line: finalLine,
      text_match_source: finalLine === null ? 'agent' : source,
      filter: filterRead.filter,
      max_runs: normalizeMaxRuns(typeof rawMaxRuns === 'number' ? rawMaxRuns : null),
    },
  };
}

/** Which row a warning is about. */
interface RowPlace {
  name: string;
  columnName: string;
}

/** A row's key an older file format wrote, in a file past it. `key` is as the file spells it. */
function retiredRowKey({ name, columnName }: RowPlace, key: string, version: string): MessageDescriptor {
  return msg`Automation "${{ name }}" on "${{ columnName }}" uses ${{ key }}, which file format ${{ version }} no longer reads.`;
}

/**
 * The keys this build reads off a row of `type`: the row's own, the type's
 * fields, and legacy keys. The reader treats any other key in a newer file as
 * one it cannot read, and the export carries any other key back as it found
 * it. One list for both, so they cannot disagree about what is known.
 */
export function understoodRowKeys(type: string): Set<string> {
  const keys = new Set<string>([...RESERVED_AUTOMATION_KEYS, 'command', 'workingDir']);
  if (isAutomationType(type)) {
    for (const field of AUTOMATION_MANIFEST[type].fields) keys.add(field.key);
  }
  return keys;
}

/**
 * A row's Condition, one kind of two:
 *
 * - `"condition": { "text": "..." | ["...", ...] }`, a Text match, one pattern
 *   per item, on a turn end only (the one trigger with a final message).
 * - `"condition": { "agent": "..." }`, an Agent evaluation.
 *
 * What older formats wrote still reads, in a file of a format that carries it
 * (`LEGACY_FILE_KEYS`): a plain string under `condition` is an Agent
 * evaluation, and `finalLine` is a Text match whose leading `!` meant nothing
 * then and is taken off (`legacyTextMatch`).
 *
 * Anything else is a Condition this build cannot read: the wrong shape, a kind
 * it does not know (a newer build's, or a hand edit), a Text match off a turn
 * end, or a legacy key past its format. Each is said, and makes the row
 * `unreadable`, which keeps the column's current automations. A row is never
 * planned without a Condition the file gave it. A blank one reads as none, and
 * a pattern no line can match is kept: without it the row would run at every
 * turn end.
 */
function readCondition(
  entry: BoardAutomationConfig,
  trigger: AutomationTrigger,
  rowPlace: RowPlace,
  formatVersion: unknown,
  warnings: BoardWarnings,
): { condition: string | null; finalLine: string | null; source: TextMatchSource; unreadable: boolean } {
  const { name, columnName } = rowPlace;
  const version = describeVersion(formatVersion);
  const rawCondition: unknown = entry.condition;
  const rawFinalLine: unknown = entry.finalLine;
  let condition: string | null = null;
  let objectText: string | null = null;
  let source: TextMatchSource = 'agent';
  let unreadable = false;
  const conditionIsObject = isJsonObject(rawCondition);

  if (typeof rawCondition === 'string') {
    if (legacyKeyReadable('textCondition', formatVersion)) {
      condition = normalizeCondition(rawCondition);
    } else if (rawCondition.trim() !== '') {
      warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" uses a condition written as text, which file format ${{ version }} no longer reads.`);
      unreadable = true;
    }
  } else if (conditionIsObject) {
    // `text`, `agent`, or both (format 2, #872): every kind written must hold.
    const kinds = Object.keys(rawCondition);
    const knownKinds = kinds.length > 0 && kinds.every((kind) => kind === 'text' || kind === 'agent');
    if (knownKinds && kinds.includes('agent')) {
      const agentValue: unknown = rawCondition.agent;
      if (typeof agentValue === 'string') {
        condition = normalizeCondition(agentValue);
      } else {
        warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a condition.agent that is not text.`);
        unreadable = true;
      }
    }
    const value: unknown = rawCondition.text;
    // An Agent evaluation alone was read above; only a `text` kind reads on here.
    if (knownKinds && kinds.includes('text')) {
      // The long form says whose message it reads (#1078):
      // `{ "from": "user" | "agent", "patterns": "..." | [...] }`.
      const longForm = isJsonObject(value) ? readTextMatchLongForm(value) : null;
      const lines = isJsonObject(value) ? longForm?.lines ?? null : textMatchValueLines(value);
      if (lines === null) {
        const shape = TEXT_MATCH_LONG_FORM_SHAPE;
        warnings.push(isJsonObject(value)
          ? msg`Automation "${{ name }}" on "${{ columnName }}" has a condition.text that is not ${{ shape }}.`
          : msg`Automation "${{ name }}" on "${{ columnName }}" has a condition.text that is not text or a list of text.`);
        unreadable = true;
      } else {
        const textMatch = readTextMatch(lines.join('\n'), 'condition.text', trigger, rowPlace, warnings);
        if (textMatch.misplaced) unreadable = true;
        objectText = textMatch.text;
        if (objectText !== null) source = longForm?.source ?? 'agent';
      }
    } else if (!knownKinds) {
      const textShape = '{ "text": ... }';
      const agentShape = '{ "agent": ... }';
      warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a condition that is not ${{ textShape }}, ${{ agentShape }} or both.`);
      unreadable = true;
    }
  } else if (rawCondition !== undefined && rawCondition !== null) {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a condition that is not text or an object.`);
    unreadable = true;
  }

  let legacyText: string | null = null;
  const finalLineBlank = rawFinalLine === undefined || rawFinalLine === null
    || (typeof rawFinalLine === 'string' && rawFinalLine.trim() === '');
  if (!finalLineBlank && !legacyKeyReadable('finalLine', formatVersion)) {
    warnings.push(retiredRowKey(rowPlace, 'finalLine', version));
    unreadable = true;
  } else if (!finalLineBlank && typeof rawFinalLine !== 'string') {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a finalLine that is not text.`);
    unreadable = true;
  } else if (typeof rawFinalLine === 'string' && !finalLineBlank) {
    const textMatch = readTextMatch(legacyTextMatch(rawFinalLine), 'finalLine', trigger, rowPlace, warnings);
    if (textMatch.misplaced) unreadable = true;
    legacyText = textMatch.text;
  }

  if (unreadable) return { condition: null, finalLine: null, source: 'agent', unreadable: true };

  // The written object holds both kinds when it names both (#872). The old
  // keys still hold one kind between them: a written shape that gave a
  // Condition wins over the old `finalLine`, and between the two old keys the
  // Text match wins, as it always did. A blank object leaves the finalLine in
  // charge, so an emptied edit never unguards the row.
  const objectGaveCondition = objectText !== null || (conditionIsObject && condition !== null);
  if (legacyText !== null && (objectGaveCondition || condition !== null)) {
    warnings.push(objectGaveCondition
      ? msg`Automation "${{ name }}" on "${{ columnName }}" has both a condition and a finalLine. It keeps the condition.`
      : msg`Automation "${{ name }}" on "${{ columnName }}" has both a condition and a finalLine. It keeps the finalLine.`);
  }
  const finalLine = objectText ?? (objectGaveCondition ? null : legacyText);
  // A legacy string condition next to a legacy finalLine gives way to it.
  const keepsAgent = conditionIsObject || finalLine === null;
  // A legacy finalLine is always the agent's line.
  return {
    condition: keepsAgent ? condition : null,
    finalLine,
    source: objectText !== null ? source : 'agent',
    unreadable: false,
  };
}

/** The long form's shape, as a warning about one that does not have it quotes it. */
const TEXT_MATCH_LONG_FORM_SHAPE = '{ "from": "agent" | "user", "patterns": ... }';

/**
 * The long form of `condition.text`: whose message it reads and its patterns.
 * Null when `from` is missing or unknown, a key is extra, or `patterns` is not
 * text or a list of text: a Condition this build cannot read, as any other
 * malformed one is.
 */
function readTextMatchLongForm(value: Record<string, unknown>): { source: TextMatchSource; lines: string[] } | null {
  const keys = Object.keys(value);
  if (keys.some((key) => key !== 'from' && key !== 'patterns')) return null;
  const from: unknown = value.from;
  if (from !== 'agent' && from !== 'user') return null;
  const lines = textMatchValueLines(value.patterns);
  return lines === null ? null : { source: from, lines };
}

/** A `condition.text` value as pattern lines: a string, or a list of strings, else null. */
function textMatchValueLines(value: unknown): string[] | null {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) return value;
  return null;
}

/**
 * A Text match read from the file, normalized, or null when blank. Off a turn
 * end there is no last message to read it against, so it is `misplaced`, said
 * so, and the caller treats the row as one it cannot read. A pattern no line
 * can match is kept and said so.
 */
function readTextMatch(
  text: string,
  key: 'finalLine' | 'condition.text',
  trigger: AutomationTrigger,
  { name, columnName }: RowPlace,
  warnings: BoardWarnings,
): { text: string | null; misplaced: boolean } {
  const normalized = normalizeTextMatch(text);
  if (normalized === null) return { text: null, misplaced: false };
  if (trigger !== 'turn_end') {
    const fileKey = AUTOMATION_TRIGGER_FILE_KEYS[trigger];
    const turnEndKey = AUTOMATION_TRIGGER_FILE_KEYS.turn_end;
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a ${{ key }} in ${{ fileKey }}. A text match reads the agent's last message, so it works in ${{ turnEndKey }} only.`);
    return { text: null, misplaced: true };
  }
  const unmatchable = unmatchablePattern(normalized);
  if (!textMatchCanMatch(normalized)) {
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a ${{ key }} with no letter, number or *, so no last line can match it and the row never runs.`);
  } else if (unmatchable !== null) {
    const pattern = unmatchable;
    warnings.push(msg`Automation "${{ name }}" on "${{ columnName }}" has a ${{ key }} pattern "${{ pattern }}" with no letter, number or *, so it can never match.`);
  }
  return { text: normalized, misplaced: false };
}

/** The file keys a type may be filed under. */
function offeredFileKeys(type: AutomationType): string {
  return AUTOMATION_TRIGGERS
    .filter((trigger) => isTypeOfferedOnTrigger(type, trigger))
    .map((trigger) => AUTOMATION_TRIGGER_FILE_KEYS[trigger])
    .join(', ');
}

/** Read only the keys the type declares, so a stray key in a hand-edited file is dropped. */
function readConfig(entry: BoardAutomationConfig, type: AutomationType): AutomationConfig {
  const config: Record<string, unknown> = {};
  for (const field of AUTOMATION_MANIFEST[type].fields) {
    const value = entry[field.key];
    if (value !== undefined) config[field.key] = value;
  }
  // The legacy `send_command` payload key, so a hand-written file that predates
  // the rename still carries its message across.
  if (type === 'send_message' && config.message === undefined && typeof entry.command === 'string') {
    config.message = entry.command;
  }
  return config as AutomationConfig;
}
