/**
 * Pure draft helpers for the automations a column owns, with no React in them.
 *
 * Board setup edits a DRAFT and saves it, so every mutation here returns a new
 * list rather than touching one. Keeping it React-free is what lets the ordering,
 * naming, dirty-compare and save-planning rules be tested directly instead of
 * through a rendered dialog.
 *
 * Everything type-specific is read from `AUTOMATION_MANIFEST`, so adding an
 * automation type changes nothing in this file.
 */
import {
  AUTOMATION_MANIFEST,
  AUTOMATION_TRIGGERS,
  canColumnRun,
  stableAutomationTypes,
  type AutomationColumnFacts,
  type AutomationRunnability,
} from '../../../../shared/automations/automation-manifest';
import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import { describeAutomation } from '../../../../shared/automations/automation-describe';
import { englishText } from '../../../../shared/i18n/english';
import { translateText } from '../../../i18n/translate';
import { conditionKindsAsStored, textMatchSourceOf } from '../../../../shared/automations/final-line-match';
import { TEMPLATE_VARIABLE_PATTERN } from '../../../../shared/templates/task-template-vars';
import { normalizeTaskFilter } from '../../../../shared/automations/automation-filter';
import type {
  AutomationConfig,
  AutomationTaskFilter,
  AutomationTrigger,
  AutomationType,
  AutomationWriteInput,
  ColumnAutomation,
  Swimlane,
  TextMatchSource,
} from '../../../../shared/types';

/**
 * One automation in the draft. `id` carries a `new:` prefix until it is saved,
 * which is how the save planner tells an insert from an update without a
 * separate flag, and how a cancel can drop it with no trace.
 */
export interface AutomationDraft {
  id: string;
  name: string;
  type: AutomationType;
  trigger: AutomationTrigger;
  enabled: boolean;
  config: AutomationConfig;
  /** Condition, Agent evaluation: prose the Automation agent judges. Null: always runs. */
  condition: string | null;
  /**
   * Condition, Text match: the line the agent's final message must end on.
   * Null: none. A turn end only; the save (`toWriteInput`) holds that rule,
   * so a draft may carry one a moment longer while the dialog keeps it for a
   * Trigger switched back. It may sit beside an Agent evaluation (#872).
   */
  final_line: string | null;
  /**
   * Whose message the Text match reads (#1078): the agent's last line, or the
   * user's messages in the turn. Meaningless without a Text match; the
   * save forces it to `'agent'` then.
   */
  text_match_source: TextMatchSource;
  /** Condition, Task lines: the priority levels and labels a task must have (#872). Null: every task. */
  filter: AutomationTaskFilter | null;
  /** Frequency: the most runs on one task. Null: no limit. */
  max_runs: number | null;
}

export type AutomationDraftsByColumn = Record<string, AutomationDraft[]>;

/** The groups, in the order the pane stacks them and a task meets them. */
export const TRIGGERS: readonly AutomationTrigger[] = AUTOMATION_TRIGGERS;

/**
 * A draft id no saved row can hold and no other draft can collide with.
 *
 * A module-scope counter was the obvious thing and is the wrong thing here: this
 * file sits outside `stores/` and `utils/`, so `hmr-resync.test.ts`'s
 * module-state scan never sees it, and a hot update reset it to 0 while the
 * dialog's own `automationDrafts` state survived. The next Add minted an id a
 * live draft already had, and `replaceRow` / `removeRow` resolve rows by id.
 * `makeNewDraft` on the swimlane side already mints ids this way.
 */
function newDraftId(): string {
  return `new:${crypto.randomUUID()}`;
}

export function isUnsaved(draft: AutomationDraft): boolean {
  return draft.id.startsWith('new:');
}

export function toDraft(automation: ColumnAutomation): AutomationDraft {
  return {
    id: automation.id,
    name: automation.name,
    type: automation.type,
    trigger: automation.trigger,
    enabled: automation.enabled,
    config: { ...automation.config },
    condition: automation.condition,
    // `?? null`: a main process from before Text match sends rows with no
    // field at all, which the dialog would otherwise read as an empty Text
    // match switched on (it tests `!== null`). A dev renderer reloads ahead of
    // its main process, so that pairing is real for one restart.
    final_line: automation.final_line ?? null,
    // A main process from before #1078 sends no field, which is the agent's line.
    text_match_source: textMatchSourceOf(automation),
    // A main process from before #872 sends no field, which is every task.
    filter: normalizeTaskFilter(automation.filter ?? null),
    max_runs: automation.max_runs,
  };
}

export function draftsByColumn(automations: ColumnAutomation[]): AutomationDraftsByColumn {
  const byColumn: AutomationDraftsByColumn = {};
  for (const automation of automations) {
    const list = byColumn[automation.swimlane_id] ?? [];
    list.push(toDraft(automation));
    byColumn[automation.swimlane_id] = list;
  }
  for (const list of Object.values(byColumn)) sortDrafts(list);
  return byColumn;
}

/** Group order first (`TRIGGERS`), then the order within the group (a stable sort keeps it). */
function sortDrafts(drafts: AutomationDraft[]): AutomationDraft[] {
  return drafts.sort((left, right) => TRIGGERS.indexOf(left.trigger) - TRIGGERS.indexOf(right.trigger));
}

export function describeDraft(draft: AutomationDraft): string {
  return describeAutomation(draft.type, draft.config, i18n);
}

export function rowsFor(drafts: AutomationDraft[], trigger: AutomationTrigger): AutomationDraft[] {
  return drafts.filter((draft) => draft.trigger === trigger);
}

// --- creating ---------------------------------------------------------------

export function defaultConfigForType(type: AutomationType): AutomationConfig {
  const config: Record<string, unknown> = {};
  for (const field of AUTOMATION_MANIFEST[type].fields) {
    if (field.defaultValue !== undefined) config[field.key] = field.defaultValue;
  }
  return config as AutomationConfig;
}

export function makeNewAutomation(type: AutomationType, trigger: AutomationTrigger): AutomationDraft {
  return {
    id: newDraftId(),
    // Named for the type rather than left blank: a blank name blocks Save, and
    // the dialog opens with this selected, so the common case is to type over it.
    // English, like a seeded column name: it is persisted to the database and to
    // the committed kangentic.json, so englishText, never translateText.
    name: `New ${englishText(AUTOMATION_MANIFEST[type].label).toLowerCase()}`,
    type,
    trigger,
    enabled: true,
    config: defaultConfigForType(type),
    // Every guard starts off, so a new row runs the way every row did before they existed.
    condition: null,
    final_line: null,
    text_match_source: 'agent',
    filter: null,
    max_runs: null,
  };
}

/**
 * Copy a row from another column. The copy is INDEPENDENT: a fresh id, and no
 * link back. The picker says so, because "copy" and "share" are the two things a
 * user could reasonably expect and only one of them is true here.
 */
export function copyAutomation(source: AutomationDraft, trigger: AutomationTrigger, takenNames: string[]): AutomationDraft {
  return {
    id: newDraftId(),
    name: uniqueName(source.name, takenNames),
    type: source.type,
    trigger,
    enabled: source.enabled,
    config: { ...source.config },
    condition: source.condition,
    final_line: source.final_line,
    text_match_source: source.text_match_source,
    filter: source.filter,
    max_runs: source.max_runs,
  };
}

function uniqueName(wanted: string, taken: string[]): string {
  const lowered = new Set(taken.map((name) => name.trim().toLowerCase()));
  // Persisted and shared through kangentic.json: englishText, never translateText.
  const base = wanted.trim() || 'Automation';
  if (!lowered.has(base.toLowerCase())) return base;
  let suffix = 2;
  while (lowered.has(`${base} (${suffix})`.toLowerCase())) suffix += 1;
  return `${base} (${suffix})`;
}

// --- mutating ---------------------------------------------------------------

export function appendRow(drafts: AutomationDraft[], row: AutomationDraft): AutomationDraft[] {
  return [...drafts, row];
}

export function removeRow(drafts: AutomationDraft[], id: string): AutomationDraft[] {
  return drafts.filter((draft) => draft.id !== id);
}

export function replaceRow(drafts: AutomationDraft[], row: AutomationDraft): AutomationDraft[] {
  return drafts.map((draft) => (draft.id === row.id ? row : draft));
}

export function setEnabled(drafts: AutomationDraft[], id: string, enabled: boolean): AutomationDraft[] {
  return drafts.map((draft) => (draft.id === id ? { ...draft, enabled } : draft));
}

/**
 * Move a row to a new index WITHIN its group, or across into another group.
 *
 * Index is group-relative, because that is what the user is looking at: the
 * groups number from 1 independently, and a drag across a heading is a trigger
 * change plus a position. A type the destination trigger does not offer (Move to
 * column outside On agent turn end) stays where it is.
 */
export function moveRow(
  drafts: AutomationDraft[],
  id: string,
  trigger: AutomationTrigger,
  indexInGroup: number,
): AutomationDraft[] {
  const moving = drafts.find((draft) => draft.id === id);
  if (!moving) return drafts;
  const offered = AUTOMATION_MANIFEST[moving.type].triggers;
  if (offered && !offered.includes(trigger)) return drafts;

  const others = drafts.filter((draft) => draft.id !== id);
  const destination = others.filter((draft) => draft.trigger === trigger);
  const clamped = Math.max(0, Math.min(indexInGroup, destination.length));
  destination.splice(clamped, 0, { ...moving, trigger });

  return TRIGGERS.flatMap((group) => (group === trigger ? destination : others.filter((draft) => draft.trigger === group)));
}

/**
 * Where a dropped row lands, from the row it was dropped ON.
 *
 * Pure and here rather than inline in the pane because the arithmetic is the
 * kind that looks right and is wrong in one direction only. Taking the index
 * from the group with the ACTIVE row already filtered out gave 0 of `[Second]`
 * when First was dragged onto Second, which put First back in front of it: a
 * downward drag reordered nothing, while an upward one worked, so the bug hid
 * behind half the gesture. The fix is `arrayMove`'s own contract, the target's
 * index in the group as it stands.
 *
 * The same expression is right for a drop ACROSS the heading, where the
 * destination group never held the active row: the index is then the target's
 * own and the row lands in front of it.
 *
 * `overId` of null (dropped on a group rather than a row) appends.
 */
export function dropIndexFor(
  drafts: AutomationDraft[],
  trigger: AutomationTrigger,
  overId: string | null,
): number {
  const group = rowsFor(drafts, trigger);
  if (overId === null) return group.length;
  const index = group.findIndex((draft) => draft.id === overId);
  return index < 0 ? group.length : index;
}

// --- naming -----------------------------------------------------------------

/**
 * The name that collides with `name` on this column, or null.
 *
 * Trimmed and case-insensitive, matching the unique index the database now
 * carries. The dialog folds with JavaScript's `toLowerCase`, which is full
 * Unicode, while SQLite's NOCASE is ASCII only, so the dialog rejects a superset
 * of what the index would. That is the safe direction.
 */
export function findNameConflict(
  // Narrowed to what this reads, so the Edit dialog can hand it a bare list of
  // taken names without casting a two-key literal to a full draft.
  drafts: Pick<AutomationDraft, 'id' | 'name'>[],
  name: string,
  exceptId?: string,
): string | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  const clash = drafts.find((draft) => draft.id !== exceptId && draft.name.trim().toLowerCase() === wanted);
  return clash ? clash.name : null;
}

/** The first row with no name, for the Save-time backstop that opens the dialog on it. */
export function findEmptyName(drafts: AutomationDraft[]): AutomationDraft | null {
  return drafts.find((draft) => draft.name.trim() === '') ?? null;
}

export function takenNamesFor(drafts: AutomationDraft[], exceptId?: string): string[] {
  return drafts.filter((draft) => draft.id !== exceptId).map((draft) => draft.name);
}

// --- runnability and counts -------------------------------------------------

/**
 * What the runnability helpers read off a column: its draft, plus whether the
 * agent it runs reports a turn end (from the agent list). The flag is
 * optional, and absent means "cannot tell", which allows: the board glyph's
 * counts are computed in a store that does not resolve the column's agent.
 */
export type AutomationColumnInput = Pick<Swimlane, 'auto_spawn' | 'role'> & { reportsTurnEnd?: boolean; reportsUserMessages?: boolean };

export function columnFacts(column: AutomationColumnInput): AutomationColumnFacts {
  return {
    autoSpawn: column.auto_spawn,
    role: column.role,
    reportsTurnEnd: column.reportsTurnEnd,
    reportsUserMessages: column.reportsUserMessages,
  };
}

export function canRunRow(draft: AutomationDraft, column: AutomationColumnInput): AutomationRunnability {
  return canColumnRun(draft.type, columnFacts(column), draft.trigger, {
    textMatchSource: draftConditionKinds(draft).text_match_source,
  });
}

/** Every row, by group. What EXISTS. */
export function automationCounts(drafts: AutomationDraft[]): Record<AutomationTrigger, number> {
  return countByTrigger(drafts);
}

function countByTrigger(drafts: AutomationDraft[]): Record<AutomationTrigger, number> {
  return {
    enter: rowsFor(drafts, 'enter').length,
    turn_end: rowsFor(drafts, 'turn_end').length,
    exit: rowsFor(drafts, 'exit').length,
  };
}

/**
 * What will actually RUN, by group: enabled AND runnable on this column.
 *
 * This is the number the rail, the board glyph and the All columns table all
 * show, so a column can never read one thing in one place and another somewhere
 * else. A switched-off or blocked row is visible and fixable on the column page,
 * which is one click away; it does not belong in a count that answers "what
 * happens when a task moves".
 */
export function runnableAutomationCounts(
  drafts: AutomationDraft[],
  column: AutomationColumnInput,
): Record<AutomationTrigger, number> {
  return countByTrigger(drafts.filter((draft) => draft.enabled && canRunRow(draft, column).ok));
}

/** The rows a count covers, for the tooltip that names them. */
export function runnableRows(
  drafts: AutomationDraft[],
  column: AutomationColumnInput,
  trigger: AutomationTrigger,
): AutomationDraft[] {
  return rowsFor(drafts, trigger).filter((draft) => draft.enabled && canRunRow(draft, column).ok);
}

// --- dirty compare and saving -----------------------------------------------

/**
 * The comparable form of one row: sorted keys, and no key whose value carries no
 * meaning. Without the pruning, a draft that gained `url: ''` by being briefly a
 * webhook would read as dirty forever.
 */
export function serializeAutomation(draft: AutomationDraft): string {
  const declared = new Set(AUTOMATION_MANIFEST[draft.type].fields.map((field) => field.key));
  const config: Record<string, unknown> = {};
  for (const key of Object.keys(draft.config).sort()) {
    if (!declared.has(key)) continue;
    const value = (draft.config as Record<string, unknown>)[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'object' && Object.keys(value as object).length === 0) continue;
    config[key] = value;
  }
  return JSON.stringify({
    name: draft.name.trim(),
    type: draft.type,
    trigger: draft.trigger,
    enabled: draft.enabled,
    config,
    ...draftConditionKinds(draft),
    filter: normalizeTaskFilter(draft.filter),
    max_runs: normalizeDraftMaxRuns(draft.max_runs),
  });
}

/** A blank Condition is none, so clearing the field does not read as a change. */
export function normalizeDraftCondition(condition: string | null): string | null {
  const trimmed = condition?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/**
 * The Condition's text kinds as they are saved: an Agent evaluation on any
 * trigger, a Text match on a turn end only, and both together when both are
 * set (#872). Off a turn end a Text match is dropped, so a row moved to On
 * task enter saves without a check it could never run. The dialog keeps the
 * line in its own state until Done, which is what lets a Trigger switched back
 * restore it.
 */
export function draftConditionKinds(draft: Pick<AutomationDraft, 'condition' | 'final_line' | 'trigger'> & { text_match_source?: TextMatchSource }): {
  condition: string | null;
  final_line: string | null;
  text_match_source: TextMatchSource;
} {
  // The repository's own rule, so the saved draft is the row a read returns.
  return conditionKindsAsStored(draft);
}

/** A Frequency below 1, or not a whole number, is no limit. */
export function normalizeDraftMaxRuns(maxRuns: number | null): number | null {
  if (maxRuns === null || !Number.isFinite(maxRuns)) return null;
  const whole = Math.floor(maxRuns);
  return whole >= 1 ? whole : null;
}

function serializeList(drafts: AutomationDraft[]): string {
  return drafts.map(serializeAutomation).join('\n');
}

export function isColumnDirty(original: AutomationDraft[] | undefined, next: AutomationDraft[] | undefined): boolean {
  return serializeList(original ?? []) !== serializeList(next ?? []);
}

export function dirtyColumnIds(
  originals: AutomationDraftsByColumn,
  drafts: AutomationDraftsByColumn,
): string[] {
  const columnIds = new Set([...Object.keys(originals), ...Object.keys(drafts)]);
  return [...columnIds].filter((columnId) => isColumnDirty(originals[columnId], drafts[columnId]));
}

export function countAutomationChanges(
  originals: AutomationDraftsByColumn,
  drafts: AutomationDraftsByColumn,
): number {
  return dirtyColumnIds(originals, drafts).length;
}

/**
 * One line per changed column, for the discard confirmation. That dialog is the
 * ONE place changes are enumerated, which is why the footer carries no running
 * readout.
 */
export function describeAutomationChanges(
  originals: AutomationDraftsByColumn,
  drafts: AutomationDraftsByColumn,
  nameOfColumn: (columnId: string) => string,
): string[] {
  return dirtyColumnIds(originals, drafts).map((columnId) => {
    const before = originals[columnId] ?? [];
    const after = drafts[columnId] ?? [];
    const columnName = nameOfColumn(columnId);
    if (after.length > before.length) {
      const addedCount = after.length - before.length;
      return translateText(msg`${{ columnName }}: added ${plural({ addedCount }, { one: '# automation', other: '# automations' })}`);
    }
    if (after.length < before.length) {
      const removedCount = before.length - after.length;
      return translateText(msg`${{ columnName }}: removed ${plural({ removedCount }, { one: '# automation', other: '# automations' })}`);
    }
    return translateText(msg`${{ columnName }}: edited automations`);
  });
}

/**
 * Point every column-naming field (`kind: 'column'`) at its column's new name,
 * for every column renamed in one Save, across every column's drafts. One pass
 * over all the renames, so a chain (A renamed B, and B renamed C) moves a row
 * naming A to B, not on to C. Case-blind, as the engine reads the name; the new
 * name is written trimmed. Returns the same object when nothing changed, so a
 * Save with no rename plans nothing new.
 */
export function renameColumnsInDrafts(
  drafts: AutomationDraftsByColumn,
  renames: ReadonlyArray<{ oldName: string; newName: string }>,
): AutomationDraftsByColumn {
  const newNameByOld = new Map(renames.map((rename) => [rename.oldName.trim().toLowerCase(), rename.newName.trim()]));
  if (newNameByOld.size === 0) return drafts;
  let changed = false;
  const next: AutomationDraftsByColumn = {};
  for (const [columnId, rows] of Object.entries(drafts)) {
    next[columnId] = rows.map((row) => {
      const columnFields = AUTOMATION_MANIFEST[row.type].fields.filter((field) => field.kind === 'column');
      let config = row.config;
      for (const field of columnFields) {
        const value = (config as Record<string, unknown>)[field.key];
        const renamed = typeof value === 'string' ? newNameByOld.get(value.trim().toLowerCase()) : undefined;
        if (renamed !== undefined && renamed !== value) {
          config = { ...config, [field.key]: renamed };
          changed = true;
        }
      }
      return config === row.config ? row : { ...row, config };
    });
  }
  return changed ? next : drafts;
}

/** The whole-column writes a Save should send. Untouched columns are skipped. */
export function planAutomationSave(
  originals: AutomationDraftsByColumn,
  drafts: AutomationDraftsByColumn,
): Array<{ columnId: string; automations: AutomationWriteInput[] }> {
  return dirtyColumnIds(originals, drafts).map((columnId) => ({
    columnId,
    automations: (drafts[columnId] ?? []).map(toWriteInput),
  }));
}

export function toWriteInput(draft: AutomationDraft): AutomationWriteInput {
  const declared = new Set(AUTOMATION_MANIFEST[draft.type].fields.map((field) => field.key));
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft.config)) {
    // Only the chosen type's keys are saved, so switching type in the dialog and
    // back is lossless in the draft but never writes a stray key to the database
    // or the config file.
    if (declared.has(key) && value !== undefined) config[key] = value;
  }
  return {
    // A `new:` id is renderer-local and must not reach the database, which
    // mints a real one.
    id: isUnsaved(draft) ? undefined : draft.id,
    name: draft.name.trim(),
    type: draft.type,
    trigger: draft.trigger,
    enabled: draft.enabled,
    config: config as AutomationConfig,
    ...draftConditionKinds(draft),
    filter: normalizeTaskFilter(draft.filter),
    max_runs: normalizeDraftMaxRuns(draft.max_runs),
  };
}

/** Drop a column staged for deletion, so its rows are not saved back. */
export function pruneColumnRows(drafts: AutomationDraftsByColumn, columnId: string): AutomationDraftsByColumn {
  const next = { ...drafts };
  delete next[columnId];
  return next;
}

/**
 * Re-point drafts from a placeholder column id to the real one a create
 * returned. A column added in this same Save has a `new:` id until then.
 */
export function remapDraftIds(
  drafts: AutomationDraftsByColumn,
  fromColumnId: string,
  toColumnId: string,
): AutomationDraftsByColumn {
  if (!(fromColumnId in drafts) || fromColumnId === toColumnId) return drafts;
  const next = { ...drafts };
  next[toColumnId] = next[fromColumnId];
  delete next[fromColumnId];
  return next;
}

// --- field value helpers ----------------------------------------------------

/** Replace a selection inside a text value, returning the text and the new caret. */
export function spliceAtRange(value: string, start: number, end: number, inserted: string): { text: string; cursor: number } {
  return {
    text: value.slice(0, start) + inserted + value.slice(end),
    cursor: start + inserted.length,
  };
}

/** One run of a field's value: either plain text, or a `{{variable}}`. */
export interface TemplateSegment {
  text: string;
  /** Null for plain text; the variable's name when this run is a `{{...}}`. */
  variable: string | null;
}

/**
 * Split a value into plain runs and `{{variable}}` runs, which is what the
 * painted field renders.
 *
 * Reads `TEMPLATE_VARIABLE_PATTERN`, the same regex the interpolators
 * substitute on, so what paints as a variable and what actually resolves cannot
 * drift.
 */
export function splitTemplateSegments(value: string): TemplateSegment[] {
  const segments: TemplateSegment[] = [];
  let lastIndex = 0;
  // `matchAll` resets `lastIndex` itself, which the shared pattern's own doc
  // comment calls out: it is global and stateful, so it must never be driven
  // with a bare `.test()` or `.exec()` loop from here.
  for (const match of value.matchAll(TEMPLATE_VARIABLE_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) segments.push({ text: value.slice(lastIndex, start), variable: null });
    segments.push({ text: match[0], variable: match[1] });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < value.length) segments.push({ text: value.slice(lastIndex), variable: null });
  return segments;
}

/** An open `{{` the caret sits inside, and the partial name typed so far. */
export interface TemplateVariableTrigger {
  /** What has been typed after the braces, which filters the picker. */
  query: string;
  /** Start of the `{{`, so an accepted variable replaces the braces too. */
  rangeStart: number;
  /**
   * The caret, EXTENDED through a closing `}}` when the caret sits inside a
   * variable that is already closed. Without that, picking a suggestion while
   * editing the middle of `{{title}}` writes the new name and leaves the tail
   * of the old one behind as `{{taskId}}tle}}`.
   */
  rangeEnd: number;
}

/**
 * Detect an open `{{` the caret is inside, so typing it can raise the picker.
 *
 * Deliberately NOT `detectDescriptionMentionTrigger`, which looks the same and
 * is not: that one walks back to the nearest WHITESPACE and requires the token
 * to start with `@`. Inside `echo "{{fromCol` the nearest whitespace is before
 * the quote, so it would hand back `"{{fromCol` and never match. This scans back
 * for the braces themselves, which is what makes it work mid-token, and every
 * character between them and the caret must be part of a legal name so a stray
 * `{{` earlier in the line cannot claim a caret that has since moved past
 * whitespace or a closing brace.
 *
 * Returns null for a COMPLETED `{{title}}`: the braces are closed, the variable
 * is written, and re-opening the picker there would fight the user.
 */
export function detectTemplateVariableTrigger(
  value: string,
  selectionStart: number,
  selectionEnd = selectionStart,
): TemplateVariableTrigger | null {
  if (selectionStart !== selectionEnd) return null;
  const caret = Math.max(0, Math.min(value.length, selectionStart));

  for (let index = caret - 1; index >= 1; index -= 1) {
    if (value[index] === '}') return null;
    if (value[index] === '{' && value[index - 1] === '{') {
      const query = value.slice(index + 1, caret);
      // `\w` is the same class `TEMPLATE_VARIABLE_PATTERN` substitutes on, so
      // the picker can only ever be open on something that could become a real
      // variable. Empty is legal: `{{` with nothing after it is the trigger.
      if (!/^\w*$/.test(query)) return null;
      const closing = /^(\w*)\}\}/.exec(value.slice(caret));
      return {
        query,
        rangeStart: index - 1,
        rangeEnd: closing ? caret + closing[0].length : caret,
      };
    }
    // A name cannot contain whitespace, so anything before this is a different
    // token and the caret is not inside a variable at all.
    if (/\s/.test(value[index] ?? '')) return null;
  }
  return null;
}

/** Shared by `parseHeaderLines`. No field declares `kind: 'lines'` today. */
export function parseLineList(value: string): string[] {
  return value.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

/** `Name: Value` per line, which is the format the webhook Headers hint promises. */
export function parseHeaderLines(value: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of parseLineList(value)) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim();
    const headerValue = line.slice(separator + 1).trim();
    if (name) headers[name] = headerValue;
  }
  return headers;
}

export function formatHeaderLines(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`).join('\n');
}

/** The types the picker offers, with the reason each disabled one cannot run here. */
export function pickerTypes(
  column: AutomationColumnInput,
  trigger: AutomationTrigger,
): Array<{ type: AutomationType; runnable: AutomationRunnability }> {
  // Only the types this trigger offers: Move to column is not a choice under
  // On task enter at all, rather than a choice that is always disabled.
  return stableAutomationTypes()
    .filter((type) => {
      const offered = AUTOMATION_MANIFEST[type].triggers;
      return offered === undefined || offered.includes(trigger);
    })
    .map((type) => ({
      type,
      runnable: canColumnRun(type, columnFacts(column), trigger),
    }));
}
