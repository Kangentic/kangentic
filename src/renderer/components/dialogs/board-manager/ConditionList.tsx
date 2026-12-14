import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Info, MessageSquareText, Plus, Settings, SignalHigh, Tag, TextSearch, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/translate';
import { OverlayPopover } from '../../OverlayPopover';
import { Tooltip } from '../../Tooltip';
import { LabelInput } from '../../LabelInput';
import { TemplateTextField, type TemplateTextFieldInsert } from '../../TemplateTextField';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { useAllExistingLabels } from '../../../hooks/useAllExistingLabels';
import { useConfigStore } from '../../../stores/config-store';
import { DEFAULT_PRIORITY_CONFIG } from '../../../../shared/types';
import type { AutomationTaskFilter, AutomationTrigger, TaskFilterList, TextMatchSource } from '../../../../shared/types';
import { emptyFilterList, normalizeTaskFilter, TASK_FILTER_MODES, type TaskFilterMode } from '../../../../shared/automations/automation-filter';
import { SegmentedControl, type SegmentedControlOption } from '../../SegmentedControl';
import { TEXT_MATCH_PLACEHOLDER, TEXT_MATCH_USER_PLACEHOLDER } from '../../../../shared/automations/final-line-match';
import { PriorityMeter } from '../../backlog/PriorityMeter';
import { displayPriorityLabel } from '../../backlog/priority-labels';
import { PatternLinesField } from './PatternLinesField';
import { TextMatchPatternsTip } from './TextMatchPatternsTip';

/**
 * The Edit automation dialog's Condition (#872, canvas board F1b): a list of
 * lines, every one of which must hold. Add condition opens one menu in three
 * groups, cheapest check first: Task (Priority, Labels), Text match (Reply,
 * Prompt) and Agent (Evaluation). Each pick adds one line labeled with the
 * menu item's own icon and one-word name.
 *
 * A Priority or Labels line says With (the task has any of these) or Without
 * (it has none of them), so each of those kinds may be on the list twice, once
 * per mode (#1303).
 *
 * The menu offers only what can still be added: a kind already on the list
 * is left out (a Task kind once both its modes are), Reply and Prompt share
 * one stored field so either leaves out both, and a kind the Trigger cannot
 * run (Text match off a turn end) is left out with its whole group. When
 * nothing is left, Add condition hides.
 */

export type ConditionLineKind = 'priority' | 'labels' | 'reply' | 'prompt' | 'evaluation';

/** One line on the list. */
export interface ConditionLineEntry {
  /** Stable for the line's life: its React key, so a mode switch never remounts it. */
  key: string;
  kind: ConditionLineKind;
  /** Which of the kind's lists the line edits. Always `with` for a kind without modes. */
  mode: TaskFilterMode;
}

/** The list as the dialog holds it, with each kind's value kept while its line is off. */
export interface ConditionLines {
  /** The lines in the order they were added. */
  entries: ConditionLineEntry[];
  priorities: TaskFilterList<number>;
  labels: TaskFilterList<string>;
  /** Reply's or Prompt's patterns, one per line. */
  textMatch: string;
  evaluation: string;
}

/** Whether a kind's line picks With or Without: the Task kinds. */
export function hasConditionModes(kind: ConditionLineKind): kind is 'priority' | 'labels' {
  return kind === 'priority' || kind === 'labels';
}

/** A line's name in test ids and its field marker: the kind, with `-without` for a Without line. */
export function conditionLineId(entry: Pick<ConditionLineEntry, 'kind' | 'mode'>): string {
  return entry.mode === 'without' ? `${entry.kind}-without` : entry.kind;
}

/** Whether a line of this kind and mode is on the list. */
export function hasConditionLine(lines: Pick<ConditionLines, 'entries'>, kind: ConditionLineKind, mode: TaskFilterMode = 'with'): boolean {
  return lines.entries.some((entry) => entry.kind === kind && entry.mode === mode);
}

/** The mode a new line of this kind opens in: With while free, else Without. */
function freeMode(entries: readonly ConditionLineEntry[], kind: ConditionLineKind): TaskFilterMode {
  if (!hasConditionModes(kind)) return 'with';
  return entries.some((entry) => entry.kind === kind && entry.mode === 'with') ? 'without' : 'with';
}

const OTHER_MODE: Record<TaskFilterMode, TaskFilterMode> = { with: 'without', without: 'with' };

/** Swap a filter kind's two lists, so a line switched to the other mode keeps its values. */
function swapModes<Value>(list: TaskFilterList<Value>): TaskFilterList<Value> {
  return { with: list.without, without: list.with };
}

interface ConditionKindInfo {
  kind: ConditionLineKind;
  icon: React.ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean | 'true' }>;
  name: MessageDescriptor;
  description: MessageDescriptor;
}

/** The menu's groups, in the order a row checks them: free first, then a paid check. */
const CONDITION_GROUPS: ReadonlyArray<{ id: 'task' | 'text' | 'agent'; heading: MessageDescriptor; kinds: ConditionKindInfo[] }> = [
  {
    id: 'task',
    heading: msg({ message: 'Task', context: 'condition group' }),
    kinds: [
      { kind: 'priority', icon: SignalHigh, name: msg({ message: 'Priority', context: 'condition kind' }), description: msg`The task's priority level` },
      { kind: 'labels', icon: Tag, name: msg({ message: 'Labels', context: 'condition kind' }), description: msg`The task's labels` },
    ],
  },
  {
    id: 'text',
    heading: msg({ message: 'Text match', context: 'condition group' }),
    kinds: [
      { kind: 'reply', icon: TextSearch, name: msg({ message: 'Reply', context: 'condition kind' }), description: msg`The agent's last line` },
      { kind: 'prompt', icon: MessageSquareText, name: msg({ message: 'Prompt', context: 'condition kind' }), description: msg`What you sent this turn` },
    ],
  },
  {
    id: 'agent',
    heading: msg({ message: 'Agent', context: 'condition group' }),
    kinds: [
      { kind: 'evaluation', icon: Bot, name: msg({ message: 'Evaluation', context: 'condition kind' }), description: msg`An agent checks your statement` },
    ],
  },
];

const KIND_INFO = new Map<ConditionLineKind, ConditionKindInfo>(
  CONDITION_GROUPS.flatMap((group) => group.kinds.map((info) => [info.kind, info] as const)),
);

/** The order a row's lines are listed in when the dialog opens on a saved row. */
const CANONICAL_ORDER: readonly ConditionLineKind[] = ['priority', 'labels', 'reply', 'prompt', 'evaluation'];

/** Reply and Prompt are one stored field, so a list holds at most one of them. */
function isTextKind(kind: ConditionLineKind): boolean {
  return kind === 'reply' || kind === 'prompt';
}

/**
 * The lines a saved row opens with, in canonical order: each Task kind's With
 * line before its Without line. The Text match fields are optional for the
 * built-in first message row, which has none.
 */
export function linesFromDraft(draft: {
  filter: AutomationTaskFilter | null;
  final_line?: string | null;
  text_match_source?: TextMatchSource;
  condition: string | null;
}): ConditionLines {
  const filter = normalizeTaskFilter(draft.filter);
  const priorities = filter?.priorities ?? emptyFilterList<number>();
  const labels = filter?.labels ?? emptyFilterList<string>();
  const entries: ConditionLineEntry[] = [];
  const add = (kind: ConditionLineKind, mode: TaskFilterMode = 'with'): void => {
    entries.push({ key: conditionLineId({ kind, mode }), kind, mode });
  };
  for (const kind of CANONICAL_ORDER) {
    if (hasConditionModes(kind)) {
      const list = kind === 'priority' ? priorities : labels;
      for (const mode of TASK_FILTER_MODES) if (list[mode].length > 0) add(kind, mode);
    } else if (isTextKind(kind)) {
      const finalLine = draft.final_line ?? null;
      if (finalLine !== null && kind === (draft.text_match_source === 'user' ? 'prompt' : 'reply')) add(kind);
    } else if (draft.condition !== null) {
      add(kind);
    }
  }
  return { entries, priorities, labels, textMatch: draft.final_line ?? '', evaluation: draft.condition ?? '' };
}

/**
 * The Task lines on the list as a filter, each list kept only while its line
 * is. Null when the list holds none.
 */
export function filterFromLines(lines: ConditionLines, on: boolean): AutomationTaskFilter | null {
  const keep = <Value,>(kind: 'priority' | 'labels', list: TaskFilterList<Value>): TaskFilterList<Value> => ({
    with: on && hasConditionLine(lines, kind, 'with') ? list.with : [],
    without: on && hasConditionLine(lines, kind, 'without') ? list.without : [],
  });
  return normalizeTaskFilter({ priorities: keep('priority', lines.priorities), labels: keep('labels', lines.labels) });
}

const TURN_END_ONLY = msg`Turn end only`;

/** Why a kind cannot run on this trigger, or null when it can. */
export function conditionKindUnavailable(kind: ConditionLineKind, trigger: AutomationTrigger): MessageDescriptor | null {
  return isTextKind(kind) && trigger !== 'turn_end' ? TURN_END_ONLY : null;
}

/** The kinds the menu offers for this list on this trigger. */
export function addableConditionKinds(
  entries: readonly Pick<ConditionLineEntry, 'kind'>[],
  trigger: AutomationTrigger,
  reportsUserMessages: boolean | undefined,
  /** Kinds this list never offers (the first message row has no Text match). */
  excluded: readonly ConditionLineKind[] = [],
): ConditionLineKind[] {
  const count = (kind: ConditionLineKind): number => entries.filter((entry) => entry.kind === kind).length;
  const textAdded = entries.some((entry) => isTextKind(entry.kind));
  return CANONICAL_ORDER.filter((kind) => {
    if (excluded.includes(kind)) return false;
    // A Task kind stays on the menu while one of its two modes is free.
    if (count(kind) >= (hasConditionModes(kind) ? TASK_FILTER_MODES.length : 1)) return false;
    if (isTextKind(kind) && (textAdded || trigger !== 'turn_end')) return false;
    if (kind === 'prompt' && reportsUserMessages === false) return false;
    return true;
  });
}

export interface ConditionListProps {
  lines: ConditionLines;
  onChange: (next: ConditionLines) => void;
  /** The Condition's switch is off: the lines dim and take no input, and Add condition stays live. */
  linesOff?: boolean;
  trigger: AutomationTrigger;
  reportsUserMessages?: boolean;
  automationAgentReady: boolean;
  onOpenAutomationSettings: () => void;
  /** The template-variable button, joined to each text line's field. */
  templatePicker: React.ComponentType<AutomationTemplatePickerProps>;
  /** Kinds the menu never offers here. */
  excludedKinds?: readonly ConditionLineKind[];
}

/** What the dialog's template-variable button takes. */
export interface AutomationTemplatePickerProps {
  onInsert: (variable: string) => void;
  /** Variables this field does not offer (a Text match leaves out agentReply). */
  exclude?: readonly string[];
  disabled?: boolean;
  testId?: string;
}

export function ConditionList(props: ConditionListProps) {
  const { t } = useLingui();
  const { lines, onChange, trigger } = props;
  const addable = addableConditionKinds(lines.entries, trigger, props.reportsUserMessages, props.excludedKinds);

  const listRef = useRef<HTMLDivElement>(null);
  const addLine = (kind: ConditionLineKind): void => {
    const mode = freeMode(lines.entries, kind);
    const key = `${conditionLineId({ kind, mode })}-${crypto.randomUUID()}`;
    onChange({ ...lines, entries: [...lines.entries, { key, kind, mode }] });
    // The new line's field takes the cursor, so picking a kind is the start of typing it.
    const fieldId = conditionLineId({ kind, mode });
    window.requestAnimationFrame(() => {
      const field = listRef.current?.querySelector<HTMLElement>(`[data-condition-field="${fieldId}"] input, [data-condition-field="${fieldId}"] textarea`);
      field?.focus();
    });
  };
  const removeLine = (key: string): void => {
    onChange({ ...lines, entries: lines.entries.filter((existing) => existing.key !== key) });
  };
  // The line edits the other list now, and takes its values there with it.
  const changeMode = (key: string, mode: TaskFilterMode): void => {
    const line = lines.entries.find((existing) => existing.key === key);
    if (!line || line.mode === mode || !hasConditionModes(line.kind)) return;
    onChange({
      ...lines,
      entries: lines.entries.map((existing) => (existing.key === key ? { ...existing, mode } : existing)),
      priorities: line.kind === 'priority' ? swapModes(lines.priorities) : lines.priorities,
      labels: line.kind === 'labels' ? swapModes(lines.labels) : lines.labels,
    });
  };

  return (
    <div ref={listRef} className="flex flex-col gap-2" data-testid="edit-automation-condition-list">
      {lines.entries.length === 0 ? (
        <p data-testid="edit-automation-condition-empty" className="text-xs text-fg-tertiary">
          <Trans>Runs for every task.</Trans>
        </p>
      ) : (
        // The label column is as wide as the longest label present, so the
        // fields start further right only once a longer label is a line.
        <div
          data-testid="edit-automation-condition-lines"
          inert={props.linesOff === true}
          className={`grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 ${props.linesOff ? 'opacity-50' : ''}`}
        >
          {lines.entries.map((entry) => (
            <ConditionLine
              key={entry.key}
              entry={entry}
              {...props}
              onRemove={() => removeLine(entry.key)}
              onModeChange={(mode) => changeMode(entry.key, mode)}
              removeLabel={t`Remove condition`}
            />
          ))}
        </div>
      )}
      {addable.length > 0 && <AddConditionButton addable={addable} onAdd={addLine} />}
    </div>
  );
}

interface ConditionLineProps extends ConditionListProps {
  entry: ConditionLineEntry;
  onRemove: () => void;
  onModeChange: (mode: TaskFilterMode) => void;
  removeLabel: string;
}

function ConditionLine(props: ConditionLineProps) {
  const { entry, trigger } = props;
  const { kind } = entry;
  const lineId = conditionLineId(entry);
  const info = KIND_INFO.get(kind);
  const unavailable = conditionKindUnavailable(kind, trigger);
  if (!info) return null;
  const Icon = info.icon;
  const name = translateText(info.name);
  return (
    <>
      {/* The menu item's icon and name, unchanged, so a picked kind reads the
          same in the menu and on the line. Its tip is the item's description. */}
      <Tooltip label={translateText(info.description)} describe={false}>
        <span
          data-testid={`edit-automation-condition-line-${lineId}`}
          className={`flex h-[34px] select-none items-center gap-2 text-[13px] text-fg-secondary ${unavailable ? 'opacity-50' : ''}`}
        >
          <Icon size={16} className="flex-shrink-0 text-fg-muted" aria-hidden="true" />
          {name}
        </span>
      </Tooltip>
      {hasConditionModes(kind) ? (
        <ConditionModeControl
          entry={entry}
          name={name}
          otherLineHasMode={props.lines.entries.some((other) => other.key !== entry.key && other.kind === kind)}
          onChange={props.onModeChange}
        />
      ) : (
        // An empty cell keeps every line's field starting at the same edge.
        <span aria-hidden="true" />
      )}
      <div data-condition-field={lineId} className={`flex min-w-0 flex-col gap-1 ${unavailable ? 'opacity-50' : ''}`}>
        <ConditionLineField {...props} kind={kind} mode={entry.mode} name={name} />
        {unavailable && (
          <span data-testid={`edit-automation-condition-line-${lineId}-unavailable`} className="text-[11px] text-fg-faint">
            {translateText(unavailable)}
          </span>
        )}
      </div>
      <Tooltip label={props.removeLabel}>
        <button
          type="button"
          onClick={props.onRemove}
          aria-label={props.removeLabel}
          data-testid={`edit-automation-condition-line-${lineId}-remove`}
          className="flex h-[34px] w-7 cursor-pointer items-center justify-center rounded text-fg-faint transition-colors hover:bg-surface-hover hover:text-fg"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </Tooltip>
    </>
  );
}

/**
 * With or Without, between a Task line's name and its field. On a kind's
 * second line the mode the other line uses is disabled, and says so.
 */
function ConditionModeControl({ entry, name, otherLineHasMode, onChange }: {
  entry: ConditionLineEntry;
  name: string;
  otherLineHasMode: boolean;
  onChange: (mode: TaskFilterMode) => void;
}) {
  const { t } = useLingui();
  const lineId = conditionLineId(entry);
  const takenMode = otherLineHasMode ? OTHER_MODE[entry.mode] : null;
  const takenReason = t({ message: `Used by the other ${name} line`, context: 'condition mode' });
  const withLabel = t({ message: 'With', context: 'condition mode' });
  const withoutLabel = t({ message: 'Without', context: 'condition mode' });
  const options = useMemo((): SegmentedControlOption<TaskFilterMode>[] => TASK_FILTER_MODES.map((mode) => ({
    value: mode,
    label: mode === 'with' ? withLabel : withoutLabel,
    testId: `edit-automation-condition-line-${lineId}-mode-${mode}`,
    ...(mode === takenMode ? { disabled: true, disabledReason: takenReason } : {}),
  })), [lineId, takenMode, takenReason, withLabel, withoutLabel]);
  return (
    <div className="flex h-[34px] items-center">
      <SegmentedControl
        options={options}
        value={entry.mode}
        onChange={onChange}
        quiet
        tight
        ariaLabel={t({ message: `${name} match`, context: 'condition mode' })}
        testId={`edit-automation-condition-line-${lineId}-mode`}
      />
    </div>
  );
}

function ConditionLineField(props: ConditionListProps & { kind: ConditionLineKind; mode: TaskFilterMode; name: string }) {
  const { t } = useLingui();
  const { kind, mode, lines, onChange, name } = props;
  const priorityLevels = useConfigStore((state) => state.config.backlog?.priorities) ?? DEFAULT_PRIORITY_CONFIG;
  const textInsertRef = useRef<((text: string) => void) | null>(null);
  const evaluationInsertRef = useRef<TemplateTextFieldInsert | null>(null);
  const TemplatePicker = props.templatePicker;

  if (kind === 'priority') {
    const levelOptions = priorityLevels.map((_level, index) => String(index));
    const levelName = (value: string): string => {
      const entry = priorityLevels[Number(value)];
      return entry ? displayPriorityLabel(entry.label) : value;
    };
    return (
      <LabelInput
        labels={lines.priorities[mode].map(String)}
        setLabels={(values) => onChange({
          ...lines,
          priorities: { ...lines.priorities, [mode]: values.map(Number).filter((level) => Number.isInteger(level)) },
        })}
        labelColors={Object.fromEntries(priorityLevels.map((level, index) => [String(index), level.color]))}
        allExistingLabels={levelOptions}
        displayValue={levelName}
        renderLeading={(value) => {
          const level = Number(value);
          const entry = priorityLevels[level];
          return <PriorityMeter level={level} levelCount={priorityLevels.length} color={entry?.color ?? '#6b7280'} />;
        }}
        allowCustom={false}
        placeholder={t`Pick levels...`}
        ariaLabel={name}
        testId={`edit-automation-condition-${conditionLineId({ kind, mode })}`}
      />
    );
  }

  if (kind === 'labels') return <LabelsLineField lines={lines} onChange={onChange} name={name} mode={mode} />;

  if (kind === 'reply' || kind === 'prompt') {
    return (
      <div className="flex items-stretch">
        <div className="min-w-0 flex-1">
          <PatternLinesField
            testId="edit-automation-final-line"
            ariaLabel={name}
            value={lines.textMatch}
            placeholder={kind === 'prompt' ? TEXT_MATCH_USER_PLACEHOLDER : TEXT_MATCH_PLACEHOLDER}
            disabled={false}
            onChange={(next) => onChange({ ...lines, textMatch: next })}
            joinedRight
            endAdornment={<TextMatchPatternsTip />}
            insertRef={textInsertRef}
          />
        </div>
        {/* A Text match is matched against the agent's reply, so it never
            offers the reply itself as a variable. */}
        <TemplatePicker
          onInsert={(variable) => textInsertRef.current?.(variable)}
          exclude={TEXT_MATCH_EXCLUDED_VARIABLES}
          testId="edit-automation-final-line-variable"
        />
      </div>
    );
  }

  // Evaluation. Pickable before an Automation agent exists: the line then
  // says so, the same size as the Labels field, with the way to set one up.
  if (!props.automationAgentReady) {
    return (
      <div
        data-testid="edit-automation-condition-setup"
        className="flex min-h-[34px] items-center gap-2 rounded border border-accent/40 bg-accent/10 py-1 pl-2.5 pr-1"
      >
        <span data-testid="edit-automation-condition-setup-text" className="min-w-0 flex-1 text-[13px] text-fg">
          <Trans>Needs an Automation agent.</Trans>
        </span>
        <button
          type="button"
          data-testid="edit-automation-open-settings"
          onClick={props.onOpenAutomationSettings}
          className="inline-flex flex-shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded border border-accent/50 px-2 py-0.5 text-xs font-medium text-accent-fg transition-colors hover:bg-accent/10"
        >
          <Settings size={13} aria-hidden="true" />
          <Trans>Set up</Trans>
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-stretch">
      <div className="min-w-0 flex-1">
        <TemplateTextField
          value={lines.evaluation}
          onChange={(next) => onChange({ ...lines, evaluation: next })}
          context="automation"
          testId="edit-automation-condition"
          placeholder={t`All tests pass`}
          ariaLabel={name}
          grow={{ maxRows: EVALUATION_MAX_ROWS }}
          insertRef={evaluationInsertRef}
          joinedRight
          endAdornment={(
            <Tooltip label={t`An Automation agent reads this statement against the turn and answers yes or no, after the variables are filled in.`}>
              <span
                tabIndex={0}
                role="img"
                aria-label={t`How Evaluation works`}
                data-testid="edit-automation-condition-info"
                className="inline-flex cursor-help text-fg-faint hover:text-fg-tertiary"
              >
                <Info size={13} aria-hidden="true" />
              </span>
            </Tooltip>
          )}
        />
      </div>
      <TemplatePicker
        onInsert={(variable) => evaluationInsertRef.current?.(variable)}
        testId="edit-automation-condition-variable"
      />
    </div>
  );
}

/**
 * The Labels line's field. Its own component so only a Labels line subscribes
 * to the board's and backlog's labels, which every task change rescans.
 */
function LabelsLineField({ lines, onChange, name, mode }: Pick<ConditionListProps, 'lines' | 'onChange'> & { name: string; mode: TaskFilterMode }) {
  const labelColors = useConfigStore((state) => state.config.backlog?.labelColors) ?? EMPTY_COLORS;
  const allLabels = useAllExistingLabels();
  return (
    <LabelInput
      labels={lines.labels[mode]}
      setLabels={(values) => onChange({ ...lines, labels: { ...lines.labels, [mode]: values } })}
      labelColors={labelColors}
      allExistingLabels={allLabels}
      ariaLabel={name}
      testId={`edit-automation-condition-${conditionLineId({ kind: 'labels', mode })}`}
    />
  );
}

const EMPTY_COLORS: Record<string, string> = {};
const TEXT_MATCH_EXCLUDED_VARIABLES = ['agentReply'] as const;
/** How tall an Evaluation statement may grow before it scrolls. */
const EVALUATION_MAX_ROWS = 6;

/** The dashed full-width Add condition button, the same as Column Manager's Add automation, and its menu. */
function AddConditionButton({ addable, onAdd }: { addable: ConditionLineKind[]; onAdd: (kind: ConditionLineKind) => void }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { style, placement } = usePopoverPosition(
    buttonRef as React.RefObject<HTMLElement>,
    menuRef as React.RefObject<HTMLElement>,
    open,
    { mode: 'dropdown', strategy: 'fixed', matchTriggerWidth: true },
  );

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown, true);
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKey, true);
    };
  }, [open]);

  const offered = new Set(addable);
  const groups = CONDITION_GROUPS
    .map((group) => ({ ...group, kinds: group.kinds.filter((info) => offered.has(info.kind)) }))
    .filter((group) => group.kinds.length > 0);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        data-testid="edit-automation-add-condition"
        className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-edge-input py-1.5 text-xs font-medium text-fg-tertiary transition-colors hover:border-edge hover:bg-surface-hover/40 hover:text-fg"
      >
        <Plus size={14} aria-hidden="true" />
        <Trans>Add condition</Trans>
      </button>
      <OverlayPopover
        open={open}
        popoverRef={menuRef}
        style={style}
        portal
        transformOrigin={placement.vertical === 'above' ? 'bottom center' : 'top center'}
        className="fixed z-[2147483646] max-h-80 overflow-y-auto rounded-lg border border-edge bg-surface py-1 shadow-xl"
        data-testid="edit-automation-add-condition-menu"
        role="menu"
        aria-label={t`Add condition`}
      >
        {groups.map((group, groupIndex) => (
          <div key={group.id} className={groupIndex > 0 ? 'mt-1 border-t border-edge/60 pt-1' : ''}>
            <div className="px-3 pb-0.5 pt-1 text-[11px] font-medium uppercase tracking-wide text-fg-faint">
              {translateText(group.heading)}
            </div>
            {group.kinds.map((info) => {
              const Icon = info.icon;
              return (
                <button
                  key={info.kind}
                  type="button"
                  role="menuitem"
                  data-testid={`edit-automation-add-condition-${info.kind}`}
                  onClick={() => {
                    onAdd(info.kind);
                    setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-surface-hover focus:outline-none focus-visible:bg-surface-hover"
                >
                  <Icon size={16} className="flex-shrink-0 text-fg-muted" aria-hidden="true" />
                  <span className="text-[13px] text-fg">{translateText(info.name)}</span>
                  <span className="min-w-0 truncate text-xs text-fg-faint">{translateText(info.description)}</span>
                </button>
              );
            })}
          </div>
        ))}
      </OverlayPopover>
    </>
  );
}
