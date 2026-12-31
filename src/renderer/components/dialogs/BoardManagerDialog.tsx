import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Settings2, SlidersVertical, Bot, MessageSquare,
  RotateCcw, Palette, ChevronRight, Trash2, X,
} from 'lucide-react';
import { HexColorPicker } from 'react-colorful';
import { i18n } from '@lingui/core';
import { plural } from '@lingui/core/macro';
import { msg } from '@lingui/core/runtime-macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../stores/board-store';
import { openBoardIdOf } from '../../stores/board-store/open-board-slice';
import { Tooltip } from '../Tooltip';
import { IsolatedIcon } from '../IsolatedBadge';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useToastStore } from '../../stores/toast-store';
import { BaseDialog, DialogFooterActions } from './BaseDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { SectionCard } from './board-manager/form-layout';
import { AutomationsPane } from './board-manager/AutomationsPane';
import { AddAutomationPicker } from './board-manager/AddAutomationPicker';
import { EditAutomationDialog, FirstMessageDialog, type AutomationTemplatePickerProps } from './board-manager/EditAutomationDialog';
import {
  appendRow,
  columnFacts,
  copyAutomation,
  describeAutomationChanges,
  dirtyColumnIds,
  draftsByColumn,
  findEmptyName,
  isColumnDirty,
  makeNewAutomation,
  moveRow,
  planAutomationSave,
  pruneColumnRows,
  remapDraftIds,
  removeRow,
  renameColumnsInDrafts,
  replaceRow,
  runnableAutomationCounts,
  runnableRows,
  setEnabled as setRowEnabled,
  takenNamesFor,
  type AutomationDraft,
  type AutomationDraftsByColumn,
} from './board-manager/automation-drafts';
import type { AutomationTrigger, AutomationType } from '../../../shared/types';
import { agentCannotApprovePlans } from '../../../shared/workflows/plan-approval';
import { canTriggerRun } from '../../../shared/automations/automation-manifest';
import { normalizeFirstMessage, normalizeFirstMessageCondition } from '../../../shared/automations/first-message';
import { normalizeTaskFilter, taskFilterToJson } from '../../../shared/automations/automation-filter';
import { translateText } from '../../i18n/translate';
import { automationAgentReady } from '../../../shared/retrieval/answer-agent';
import { IconPickerDialog } from './IconPickerDialog';
import { ModelCombobox } from './ModelCombobox';
import { Combobox } from './Combobox';
import { maximizedDialogLayout, MaximizeToggleButton } from './dialog-maximize';
import { ColumnRail, ALL_COLUMNS_ID, type RailRow } from './board-manager/ColumnRail';
import { ColumnsOverview, type OverviewRow, type OverviewValue } from './board-manager/ColumnsOverview';
import { Pill } from '../Pill';
import { RegistryIcon, SwimlaneIcon, getUsedIcons, useSwimlaneIconName } from '../../utils/swimlane-icons';
import { warmIconCatalog } from '../../utils/icon-registry';
import { ToggleCard } from '../ToggleCard';
import { ChoiceCard } from '../ChoiceCard';
import { SegmentedControl, type SegmentedControlOption } from '../SegmentedControl';
import { InfoTip } from '../settings/settings-card';
import { ColumnPicker, type ColumnPickerChoice } from '../ColumnPicker';
import { SETTING_LABEL_CLASS, SETTING_DESCRIPTION_CLASS } from '../SettingText';
import { useAgentCapabilityResolution } from '../../hooks/useAgentCapabilityResolution';
import { unionKnownModels, useModelAliases, useModelContextWindows, useModelDisplayNames } from '../../hooks/useKnownModels';
import { useKeybinding } from '../../hooks/useKeybinding';
import { buildOfferedIdsByDisplayName, modelAliasTitle, modelRowLabel } from '../../utils/format-tokens';
import { newerModelFor } from '../../../shared/agent/model-id';
import {
  getPermissionLabel,
  DEFAULT_PERMISSIONS,
  DEFAULT_AGENT,
  getAgentDefaultPermission,
  resolvePermissionForAgent,
  type Swimlane,
  type SwimlaneRole,
  type PermissionMode,
  type SessionTarget,
  type PlanApproval,
  type AgentDetectionInfo,
  type SwimlaneCreateInput,
  type SwimlaneUpdateInput,
  type BoardProfile,
  type BoardProfileEntry,
} from '../../../shared/types';
import { ProfileBar } from './board-manager/ProfileBar';
import { ProfileNameDialog } from './board-manager/ProfileNameDialog';
import { TemplateVariablePicker } from '../TemplateVariablePicker';
import { pruneProfileReferencesForColumn } from '../../../shared/board/board-profile-references';
import { columnsOnSameBoard } from '../../../shared/board/columns-on-board';
import { snapSpawnStrategyToTarget } from '../../../shared/sessions/session-track';
import { asSentence, describeIpcError, ipcErrorWasReported, ipcFailureToastFields, rejectionMessage } from '../../lib/ipc-error';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { cachePerCatalog } from '../../i18n/catalog-cache';
import type { LocalizedText } from '../../../shared/i18n/text';

/** Sentinel entity id keying this dialog's maximize flag in the session store. */
const BOARD_MANAGER_ENTITY_ID = 'board-manager-dialog';

const PRESET_COLORS = [
  '#6b7280', '#ef4444', '#f43f5e', '#f97316',
  '#f59e0b', '#10b981', '#06b6d4', '#3b82f6',
  '#8b5cf6', '#ec4899',
];

const DEFAULT_COLOR = '#3b82f6';
const NEW_DRAFT_PREFIX = 'new:';

type SectionId = 'general' | 'agent' | 'auto';

/**
 * Handoff is deliberately NOT a section. It was one row - a single toggle - so
 * it cost a sticky heading, a rule, and a section's worth of vertical space to
 * present one boolean. It now sits at the end of Automation, which is what it
 * is: something that happens on its own when a task enters the column.
 *
 * The third card is SESSIONS, not Automation: "automation" is the word for the
 * per-column list on the right, so a settings card cannot also hold it. Its
 * controls say how sessions behave in this column: what the agent arrives with,
 * which conversation it continues, and how many run at once. `Columns3Cog` stays
 * free for the automations card.
 */
const SECTIONS: { id: SectionId; label: LocalizedText; icon: typeof SlidersVertical }[] = [
  { id: 'general', label: msg`General`, icon: SlidersVertical },
  { id: 'agent', label: msg`Agent`, icon: Bot },
  { id: 'auto', label: msg`Sessions`, icon: MessageSquare },
];

/** To Do and Done by role, as the overview, the disabled-section reasons and the Icon field name them. */
const COLUMN_ROLE_NAMES: Record<SwimlaneRole, LocalizedText> = {
  todo: msg({ message: 'To Do', context: 'column role' }),
  done: msg({ message: 'Done', context: 'column role' }),
};

/** The Main and Isolated session names, shared by the Session control and the overview's Session cell. */
const SESSION_TARGET_LABELS = {
  main: msg({ message: 'Main', context: 'session target' }),
  isolated: msg({ message: 'Isolated', context: 'session target' }),
};

/**
 * A session is a CHANNEL the board owns, not something a task owns: a task rides
 * whichever channel the column it lands in selects, so an option can never be
 * "the task's session". These are the channels, in the app's own words, the same
 * ones `session_target`, the docs and the MCP column tools use.
 *
 * Cached until the catalog changes (`cachePerCatalog`), because this dialog
 * re-renders on every keystroke in Name and `SegmentedControl` keys its measuring
 * effect on the `options` array. Built at render, after the catalog loads.
 */
const sessionTargetOptions = cachePerCatalog((): readonly SegmentedControlOption<SessionTarget>[] => [
  {
    value: 'main',
    label: translateText(SESSION_TARGET_LABELS.main),
    tip: translateText(msg`Share the task's conversation with the other columns.`),
    testId: 'column-session-target-main',
  },
  {
    value: 'isolated',
    label: translateText(SESSION_TARGET_LABELS.isolated),
    icon: <IsolatedIcon size={12} />,
    tip: translateText(msg`Start a new conversation on every entry.`),
    testId: 'column-session-target-isolated',
  },
]);

/** Automatic first, the order the design settled on; Manual stays the default. Cached for the reason above. */
const planApprovalBaseOptions = cachePerCatalog((): readonly SegmentedControlOption<PlanApproval>[] => [
  {
    value: 'automatic',
    label: translateText(msg({ message: 'Automatic', context: 'plan approval' })),
    tip: translateText(msg`Approve each plan for you. Questions the agent asks still wait.`),
    testId: 'column-plan-approval-automatic',
  },
  {
    value: 'manual',
    label: translateText(msg({ message: 'Manual', context: 'plan approval' })),
    tip: translateText(msg`You approve each plan in the agent's terminal.`),
    testId: 'column-plan-approval-manual',
  },
]);

/**
 * The Plan approval options for the column's agent. Automatic is offered only
 * where the agent declares `supportsPlanAutoApproval` (read as a capability,
 * never by name), and nowhere under a Board Profile, since the value is the
 * column's own and every profile shares it.
 */
function planApprovalOptionsFor({ agentCanApprove, agentDisplayName, underProfile }: {
  agentCanApprove: boolean;
  agentDisplayName: string;
  underProfile: boolean;
}): readonly SegmentedControlOption<PlanApproval>[] {
  const baseOptions = planApprovalBaseOptions();
  if (underProfile) {
    const profileReason = translateText(msg`Plan approval is shared by every profile. Switch to Default to change it.`);
    return baseOptions.map((option) => ({
      ...option,
      disabled: true,
      disabledReason: profileReason,
    }));
  }
  if (agentCanApprove) return baseOptions;
  return baseOptions.map((option) => (option.value === 'automatic'
    ? { ...option, disabled: true, disabledReason: translateText(agentCannotApprovePlans(agentDisplayName)) }
    : option));
}

/**
 * After Plan Mode's columns, in board order: every saved column but To Do and
 * Done, plus the column itself, which keeps the task where it is. A saved target
 * the list would leave out (Done, set over MCP) stays listed, so opening the
 * dialog never re-points it. Valued by column id.
 */
export function planExitChoices(
  laneOrder: readonly string[],
  drafts: Readonly<Record<string, Swimlane>>,
  column: Swimlane,
  newDraftIds: ReadonlySet<string>,
): ColumnPickerChoice[] {
  return laneOrder
    .map((id) => drafts[id])
    .filter((lane): lane is Swimlane => !!lane && (
      lane.id === column.id
      || lane.id === column.plan_exit_target_id
      || (lane.role !== 'todo' && lane.role !== 'done' && !newDraftIds.has(lane.id))
    ))
    .map((lane) => ({ value: lane.id, name: lane.name, color: lane.color, icon: lane.icon, role: lane.role }));
}

/**
 * Whether Kangentic can approve this agent's plans. An agent the list has not
 * reported reads as able, so a slow or failed detection never disables the
 * control: main still refuses an agent that cannot (`resolve-decision.ts`).
 */
function agentApprovesPlans(agentList: readonly AgentDetectionInfo[], agentName: string): boolean {
  const entry = agentList.find((candidate) => candidate.name === agentName);
  return entry ? entry.supportsPlanAutoApproval === true : true;
}

/** A column's Plan approval as its agent honours it: an agent that cannot approve plans leaves them to the user. */
function planApprovalForAgent(agentList: readonly AgentDetectionInfo[], agentName: string, planApproval: PlanApproval): PlanApproval {
  return agentApprovesPlans(agentList, agentName) ? planApproval : 'manual';
}

// ────────────────────────────────────────────────────────────────────────
// Pure helpers (exported for unit tests)
// ────────────────────────────────────────────────────────────────────────

export function isNewDraftId(id: string): boolean {
  return id.startsWith(NEW_DRAFT_PREFIX);
}

/**
 * The strategy fields a Board Profile can re-point, paired with their
 * camelCase key in `BoardProfileEntry`. Column identity (name, role, position,
 * color, icon) is deliberately absent: it is singular across profiles.
 */
const PROFILE_FIELD_MAP = [
  ['agent_override', 'agentOverride'],
  ['model_override', 'modelOverride'],
  ['effort_override', 'effortOverride'],
  ['permission_mode', 'permissionMode'],
  ['auto_command', 'autoCommand'],
  ['auto_command_mode', 'autoCommandMode'],
  ['auto_spawn', 'autoSpawn'],
  ['handoff_context', 'handoffContext'],
  ['session_target', 'sessionTarget'],
  ['session_spawn_strategy', 'sessionSpawnStrategy'],
] as const satisfies ReadonlyArray<readonly [keyof Swimlane, keyof BoardProfileEntry]>;

/**
 * Apply a profile's delta for one column on top of that column's base settings,
 * producing the lane the form should display and edit.
 *
 * Mirrors `applyProfileToLane` in the main process (column-strategy.ts) so what
 * the Column Manager shows is what a spawn will actually resolve. Key PRESENCE
 * is what matters, never `??`: a profile stores `null` to mean "clear this
 * column's pin to the agent default", which is indistinguishable from "inherit"
 * under a nullish coalesce.
 */
export function foldProfileOverDraft(
  base: Swimlane | undefined,
  profile: BoardProfile | null,
): Swimlane | undefined {
  if (!base || !profile) return base;
  const entry = profile.columns[base.id];
  if (!entry) return base;
  const folded: Swimlane = { ...base };
  for (const [laneKey, profileKey] of PROFILE_FIELD_MAP) {
    if (profileSetsField(profile, base.id, profileKey)) {
      // Safe by construction: PROFILE_FIELD_MAP pairs each lane field with the
      // profile key that carries the same value type.
      (folded as unknown as Record<string, unknown>)[laneKey] = entry[profileKey] ?? null;
    }
  }
  return folded;
}

/**
 * Whether a profile sets one strategy field on a column, as opposed to the
 * column's own value showing through. Key PRESENCE, which `foldProfileOverDraft`
 * also decides through this function: a stored `null` is the profile clearing
 * the column's pin, which is a change.
 */
export function profileSetsField(
  profile: BoardProfile | null,
  columnId: string,
  profileKey: keyof BoardProfileEntry,
): boolean {
  const entry = profile?.columns[columnId];
  return !!entry && Object.prototype.hasOwnProperty.call(entry, profileKey);
}

/**
 * Whether an "All columns" value cell gets its chip. With a profile selected the
 * chip marks what the profile sets on that column; with none it marks what the
 * column itself pins.
 */
export function overviewValueChanged(
  profile: BoardProfile | null,
  columnId: string,
  profileKey: keyof BoardProfileEntry,
  columnPins: boolean,
): boolean {
  return profile ? profileSetsField(profile, columnId, profileKey) : columnPins;
}

/**
 * Reduce an edited lane to the delta that differs from its base column.
 *
 * A field equal to the base is OMITTED (inherit), so the profile keeps tracking
 * the column when the column later changes. A field that differs is stored -
 * including an explicit `null`, which is how a profile says "run the agent
 * default here" against a base column that pins a value.
 */
export function diffStrategyAgainstBase(edited: Swimlane, base: Swimlane): BoardProfileEntry {
  const entry: BoardProfileEntry = {};
  for (const [laneKey, profileKey] of PROFILE_FIELD_MAP) {
    const editedValue = (edited as unknown as Record<string, unknown>)[laneKey] ?? null;
    const baseValue = (base as unknown as Record<string, unknown>)[laneKey] ?? null;
    if (editedValue !== baseValue) {
      (entry as Record<string, unknown>)[profileKey] = editedValue;
    }
  }
  return entry;
}

/**
 * The `BoardProfileEntry` keys `PROFILE_FIELD_MAP` covers. Anything outside this
 * set must survive a Board Manager save untouched (see `carryUnmappedEntryKeys`).
 */
const MAPPED_PROFILE_ENTRY_KEYS = new Set<string>(
  PROFILE_FIELD_MAP.map(([, profileKey]) => profileKey),
);

/**
 * Pull forward the entry keys this form does not edit.
 *
 * `diffStrategyAgainstBase` rebuilds an entry from scratch over
 * `PROFILE_FIELD_MAP` only, and the caller replaces the stored entry wholesale,
 * so without this any key the map does not cover is silently DESTROYED by an
 * unrelated edit to the same column.
 *
 * `planExitTarget` is that key today: it is carried by column NAME (matching
 * `BoardColumnConfig.planExitTarget`) while this form edits a swimlane uuid, so
 * it cannot be a straight map entry, but it is fully settable through
 * `kangentic_update_board_profile`. Keying off the map rather than a hardcoded
 * list means a future entry field is preserved by default instead of being lost
 * until someone remembers to add it here.
 */
export function carryUnmappedEntryKeys(existing: BoardProfileEntry | undefined): BoardProfileEntry {
  if (!existing) return {};
  const carried: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (!MAPPED_PROFILE_ENTRY_KEYS.has(key)) carried[key] = value;
  }
  return carried as BoardProfileEntry;
}

/**
 * Shared empty set backing the three predicates' optional `pendingDeleteIds`
 * argument, so the default is one allocation rather than a fresh set per call.
 * Every call site inside this component passes the real set explicitly, so no
 * `useMemo` dependency array relies on this identity today; the default exists
 * for the exported predicates' other callers and their tests.
 */
const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();

export function isDirty(draft: Swimlane, original: Swimlane | undefined): boolean {
  if (!original) return true;
  return JSON.stringify(draft) !== JSON.stringify(original);
}

// Reserved for future use. The V3 spec called for an "override dot" in
// the section nav, but the semantics ended up too fuzzy ("override
// relative to what?") and the per-field Reset buttons inside each
// section already convey the same information unambiguously. Tab strip
// dirty dots are the single visual signal we surface in the nav now.
//
// Kept exported (always returns false) so the unit-test contract stays
// stable if we want to revive a meaningful override indicator later
// (e.g. for Agent only).
export function hasOverride(_draft: Swimlane, _section: SectionId): boolean {
  return false;
}

/**
 * Reconcile the local `laneOrder` against a fresh store snapshot when the store
 * changes. When no local drag is in flight (`hasLocalReorder` false) the dialog
 * adopts the store's position order, re-inserting any unsaved `new:` drafts just
 * before Done (the historical behavior). When a local drag IS in flight it
 * PRESERVES the user's order: it drops ids the store no longer has, keeps `new:`
 * drafts in place, and appends any never-seen store ids (created elsewhere) just
 * before Done. This is the risk-7 guard: without it, a store refresh (loadBoard
 * HMR re-sync, config-watcher apply, another surface's reorder, or the save
 * flow's own createSwimlane push) would re-sort by position and clobber the
 * unsaved reorder.
 */
export function reconcileLaneOrder(
  previousOrder: string[],
  swimlanes: Swimlane[],
  hasLocalReorder: boolean,
  pendingDeleteIds: ReadonlySet<string> = EMPTY_ID_SET,
): string[] {
  // Staged deletions are filtered out of the STORE snapshot, not just the
  // previous order: a column pending deletion is still in `swimlanes` (nothing
  // has been persisted yet), so both branches below would otherwise re-insert
  // it on the next store update and silently undo the removal.
  const sorted = [...swimlanes]
    .filter((lane) => !pendingDeleteIds.has(lane.id))
    .sort((a, b) => a.position - b.position)
    .map((lane) => lane.id);
  if (!hasLocalReorder) {
    const newIds = previousOrder.filter((id) => id.startsWith(NEW_DRAFT_PREFIX));
    if (newIds.length === 0) return sorted;
    const result = [...sorted];
    const doneIndex = result.findIndex((id) => swimlanes.find((lane) => lane.id === id)?.role === 'done');
    const insertAt = doneIndex >= 0 ? doneIndex : result.length;
    // Insert all drafts in one splice so their relative order is preserved. A
    // per-draft splice at the fixed `insertAt` would land each one before the
    // previous, silently reversing two or more newly-added columns.
    const missingNewIds = newIds.filter((id) => !result.includes(id));
    result.splice(insertAt, 0, ...missingNewIds);
    return result;
  }
  const storeIds = new Set(sorted);
  const kept = previousOrder.filter((id) => id.startsWith(NEW_DRAFT_PREFIX) || storeIds.has(id));
  const known = new Set(kept);
  const incoming = sorted.filter((id) => !known.has(id));
  if (incoming.length === 0) return kept;
  const result = [...kept];
  const doneIndex = result.findIndex((id) => swimlanes.find((lane) => lane.id === id)?.role === 'done');
  const insertAt = doneIndex >= 0 ? doneIndex : result.length;
  result.splice(insertAt, 0, ...incoming);
  return result;
}

/**
 * The persisted column ids whose position differs from the store's
 * position-sorted order. Empty when the order is unchanged, or when a
 * create/delete is pending (a length mismatch, which carries its own dirty
 * state). Unsaved `new:` drafts are ignored. Shared by `isOrderChanged` (the
 * dirty gate) and the footer's affected-column summary so the two never drift.
 */
export function getReorderedColumnIds(
  laneOrder: string[],
  originals: Record<string, Swimlane>,
  pendingDeleteIds: ReadonlySet<string> = EMPTY_ID_SET,
): Set<string> {
  const moved = new Set<string>();
  const persistedOrder = laneOrder.filter((id) => !isNewDraftId(id));
  // Staged deletions are dropped from the baseline too, so the length check
  // below still lines up and a genuine reorder is still detected while a delete
  // is pending. Without this the bailout swallows both.
  const originalOrder = Object.values(originals)
    .filter((lane) => !pendingDeleteIds.has(lane.id))
    .sort((a, b) => a.position - b.position)
    .map((lane) => lane.id);
  if (persistedOrder.length !== originalOrder.length) return moved;
  persistedOrder.forEach((id, index) => {
    if (originalOrder[index] !== id) moved.add(id);
  });
  return moved;
}

/**
 * True when the persisted columns' order in `laneOrder` differs from the store's
 * position-sorted order. Unsaved `new:` drafts are ignored (their placement is
 * handled by the create-then-reorder path on save). Gates the reorder IPC call
 * in handleSave and the footer's modified-column summary.
 */
export function isOrderChanged(
  laneOrder: string[],
  originals: Record<string, Swimlane>,
  pendingDeleteIds: ReadonlySet<string> = EMPTY_ID_SET,
): boolean {
  return getReorderedColumnIds(laneOrder, originals, pendingDeleteIds).size > 0;
}

export function buildUpdateInput(draft: Swimlane, original: Swimlane): SwimlaneUpdateInput {
  const isTodoOrDone = original.role === 'todo' || original.role === 'done';
  const isPlanMode = draft.permission_mode === 'plan';
  return {
    id: draft.id,
    name: draft.name.trim(),
    description: draft.description?.trim() || null,
    color: draft.color,
    icon: draft.icon,
    permission_mode: isTodoOrDone ? undefined : draft.permission_mode,
    auto_spawn: isTodoOrDone ? undefined : draft.auto_spawn,
    auto_command: isTodoOrDone ? undefined : (draft.auto_command?.trim() || null),
    auto_command_mode: isTodoOrDone ? undefined : draft.auto_command_mode,
    first_message_enabled: isTodoOrDone ? undefined : draft.first_message_enabled,
    first_message: isTodoOrDone ? undefined : normalizeFirstMessage(draft.first_message),
    first_message_filter: isTodoOrDone ? undefined : normalizeTaskFilter(draft.first_message_filter),
    first_message_condition: isTodoOrDone ? undefined : normalizeFirstMessageCondition(draft.first_message_condition),
    plan_exit_target_id: isPlanMode ? (draft.plan_exit_target_id || null) : undefined,
    plan_approval: isPlanMode ? draft.plan_approval : undefined,
    agent_override: isTodoOrDone ? undefined : (draft.agent_override || null),
    model_override: isTodoOrDone ? undefined : (draft.model_override?.trim() || null),
    effort_override: isTodoOrDone ? undefined : (draft.effort_override || null),
    handoff_context: isTodoOrDone ? undefined : draft.handoff_context,
    session_target: isTodoOrDone ? undefined : draft.session_target,
    session_spawn_strategy: isTodoOrDone ? undefined : draft.session_spawn_strategy,
    max_agents: isTodoOrDone ? undefined : draft.max_agents,
  };
}

export function buildCreateInput(draft: Swimlane): SwimlaneCreateInput {
  const isPlanMode = draft.permission_mode === 'plan';
  return {
    board_id: draft.board_id || undefined,
    name: draft.name.trim(),
    description: draft.description?.trim() || null,
    color: draft.color,
    icon: draft.icon,
    permission_mode: draft.permission_mode,
    auto_spawn: draft.auto_spawn,
    auto_command: draft.auto_command?.trim() || null,
    auto_command_mode: draft.auto_command_mode,
    first_message_enabled: draft.first_message_enabled,
    first_message: normalizeFirstMessage(draft.first_message),
    first_message_filter: normalizeTaskFilter(draft.first_message_filter),
    first_message_condition: normalizeFirstMessageCondition(draft.first_message_condition),
    plan_exit_target_id: isPlanMode ? (draft.plan_exit_target_id || null) : undefined,
    plan_approval: isPlanMode ? draft.plan_approval : undefined,
    agent_override: draft.agent_override || null,
    model_override: draft.model_override?.trim() || null,
    effort_override: draft.effort_override || null,
    handoff_context: draft.handoff_context,
    session_target: draft.session_target,
    session_spawn_strategy: draft.session_spawn_strategy,
    max_agents: draft.max_agents,
  };
}

function makeNewDraft(boardId: string): Swimlane {
  const id = `${NEW_DRAFT_PREFIX}${crypto.randomUUID()}`;
  return {
    id,
    board_id: boardId,
    // Persisted and shared through kangentic.json: English, never translated.
    // Column names are matched by name in search-commands.ts and apply-config.ts.
    name: 'New column',
    description: null,
    role: null,
    position: 0,
    color: DEFAULT_COLOR,
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: false,
    auto_command: '',
    auto_command_mode: 'immediate',
    first_message_enabled: true,
    first_message: null,
    first_message_filter: null,
    first_message_condition: null,
    plan_exit_target_id: null,
    plan_approval: 'manual',
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    max_agents: null,
    created_at: new Date().toISOString(),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Local presentation helpers
// ────────────────────────────────────────────────────────────────────────

function SettingField({ label, description, info, hint, children, className = '' }: {
  label: string;
  description?: string;
  /** The field's explanation behind an info icon beside the label, in place of a description line. */
  info?: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
  /** Extra classes on the field wrapper (e.g. a grid col-span for full-width fields). */
  className?: string;
}) {
  // Field block fills its grid cell. `flex flex-col h-full` + `mt-auto` keeps
  // inputs aligned to the bottom of their cell when two fields in the same row
  // have descriptions of differing line count.
  return (
    <div className={`flex flex-col h-full ${className}`}>
      <div className="flex items-center justify-between gap-2">
        {/* Raw classes rather than <SettingText>: this row right-aligns `hint`
            (the Reset control) against the LABEL line, a layout the shared
            component does not own. The values still come from one place. */}
        <span className="flex min-w-0 items-center gap-1.5">
          <label className={SETTING_LABEL_CLASS}>{label}</label>
          {info && <InfoTip label={label} text={info} />}
        </span>
        {hint}
      </div>
      {description && (
        <p className={`${SETTING_DESCRIPTION_CLASS} mt-0.5`}>{description}</p>
      )}
      <div className={description ? 'mt-auto pt-1.5' : 'mt-1.5'}>{children}</div>
    </div>
  );
}

function ResetHint({ onClick, tip }: { onClick: () => void; tip: string }) {
  return (
    <Tooltip label={tip}>
      <button
        type="button"
        onClick={onClick}
        className="flex flex-shrink-0 items-center gap-1 text-xs text-fg-faint hover:text-fg-tertiary transition-colors"
      >
        <RotateCcw size={11} />
        <Trans>Reset</Trans>
      </button>
    </Tooltip>
  );
}

/**
 * Sticky section header inside the scrollable detail form. Sections are
 * delineated softly: generous top spacing plus a single faint theme-aware
 * hairline (`border-edge/50`), no filled band. The sticky background matches the
 * dialog surface (`bg-surface-raised`, opaque so fields slide cleanly under when
 * scrolling); `-mx-7 px-7` full-bleeds it and the hairline across the scroll
 * container's padding. `first:` zeroes the rule/margin for General, which sits
 * flush under the identity header. Keeps the `board-manager-section-<id>` testid.
 */
function SettingsSection({ section, children, className }: {
  section: typeof SECTIONS[number];
  children: React.ReactNode;
  /** Grid placement from the column page. See the settings grid's own comment. */
  className?: string;
}) {
  return (
    <SectionCard id={section.id} label={translateText(section.label)} icon={section.icon} className={className}>
      {children}
    </SectionCard>
  );
}

/** One-line inline explanation shown in place of a section's fields when it does not apply. */
function DisabledSectionNotice({ reason }: { reason: string }) {
  return <p className={`${SETTING_DESCRIPTION_CLASS} pt-3 pb-1 max-w-2xl`}>{reason}</p>;
}

/** The automation fields' Template variable menu: the shared picker, on the automation context. */
function AutomationTemplateVariablePicker({ onInsert, exclude, disabled, testId }: AutomationTemplatePickerProps) {
  return <TemplateVariablePicker context="automation" onInsert={onInsert} exclude={exclude} disabled={disabled} testId={testId} />;
}

/**
 * Pinned identity header for the detail pane: tinted column icon, name, role
 * badge, board position, and the active profile.
 */
function DetailIdentityHeader({ draft, position, total, profileName }: {
  draft: Swimlane;
  position: number;
  total: number;
  /**
   * Name of the Board Profile currently being edited, or null for Default.
   * The switcher lives in the rail, so without this the detail form gives no
   * indication whose settings it is showing - and editing a profile while
   * believing you are on Default is the one mistake this UI must not allow.
   */
  profileName?: string | null;
}) {
  const { t } = useLingui();
  const iconName = useSwimlaneIconName(draft);
  // Identity only: small tinted icon + name + role badge + position + the
  // active profile. Removal is the dialog footer's leading control, so the
  // header carries no action and stays a plain statement of what is open.
  return (
    <div className="flex items-center gap-2.5 px-7 py-2.5 border-b border-edge/60 flex-shrink-0">
      {iconName ? (
        <RegistryIcon name={iconName} size={18} strokeWidth={1.75} style={{ color: draft.color }} className="flex-shrink-0" />
      ) : (
        <span className="block w-4 h-4 rounded-full flex-shrink-0" style={{ backgroundColor: draft.color }} />
      )}
      <span className="text-sm font-semibold text-fg truncate">{draft.name || t`Untitled`}</span>
      {draft.role && (
        <Pill size="sm" className="bg-surface-control/60 text-fg-faint flex-shrink-0">
          {draft.role === 'todo' ? t({ message: 'To Do', context: 'column role' }) : t({ message: 'Done', context: 'column role' })}
        </Pill>
      )}
      <Pill size="sm" className="bg-surface-control/60 text-fg-faint flex-shrink-0"><Trans>{position} of {total}</Trans></Pill>
      {profileName && (
        <Pill
          size="sm"
          className="bg-accent/15 text-accent flex-shrink-0"
          data-testid="board-manager-active-profile-pill"
        >
          {profileName}
        </Pill>
      )}
      <div className="flex-1" />
    </div>
  );
}

/**
 * The one line in the Remove column confirmation: the column drawn the way its
 * rail row and the identity header draw it (tinted icon, name, position), so
 * what is about to be removed needs no cross-referencing.
 */
function RemoveColumnTarget({ column, position, total }: {
  column: Swimlane;
  position: number;
  total: number;
}) {
  const { t } = useLingui();
  const iconName = useSwimlaneIconName(column);
  const name = column.name.trim() || t`Untitled`;
  return (
    <div className="flex items-center gap-2.5 rounded bg-surface px-3 py-2 text-sm font-medium text-fg">
      {iconName ? (
        <RegistryIcon name={iconName} size={16} strokeWidth={1.75} style={{ color: column.color }} className="flex-shrink-0" />
      ) : (
        <span className="block w-3.5 h-3.5 rounded-full flex-shrink-0" style={{ backgroundColor: column.color }} />
      )}
      <Tooltip label={name}>
        <span className="min-w-0 truncate" data-testid="board-manager-remove-target">{name}</span>
      </Tooltip>
      <Pill size="sm" className="ml-auto bg-surface-control/60 text-fg-faint flex-shrink-0"><Trans>{position} of {total}</Trans></Pill>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────
// Main dialog
// ────────────────────────────────────────────────────────────────────────

// Responsive two-column form grid. Driven by a container query on the scroll
// region (`@container`), so it lays out by the DETAIL PANE's width, not the
// viewport: two columns when the pane is wide enough (maximized, even on a small
// monitor), one column when it is narrow (windowed). Columns auto-size via 1fr.
// Short single-line controls pair up; full-width fields carry `SECTION_FULL_SPAN`.

const SECTION_GRID_CLASS = 'grid grid-cols-1 @[720px]:grid-cols-2 gap-x-6 gap-y-3 pt-2';
const SECTION_FULL_SPAN = '@[720px]:col-span-2';

interface BoardManagerDialogProps {
  initialColumnId: string | null;
  onClose: () => void;
}

export function BoardManagerDialog({ initialColumnId, onClose }: BoardManagerDialogProps) {
  const { t } = useLingui();
  const projectLanes = useBoardStore((state) => state.swimlanes);
  // One board's columns: the asked-for column's board, else the open one. Fixed
  // while the dialog is open, so opening another board under it (an agent's
  // move, a notification) cannot swap the columns out from under its drafts.
  const [boardId] = useState(() => {
    const state = useBoardStore.getState();
    return state.swimlanes.find((lane) => lane.id === initialColumnId)?.board_id ?? openBoardIdOf(state);
  });
  const swimlanes = useMemo(() => projectLanes.filter((lane) => lane.board_id === boardId), [projectLanes, boardId]);
  const tasks = useBoardStore((s) => s.tasks);
  const updateSwimlane = useBoardStore((s) => s.updateSwimlane);
  const createSwimlane = useBoardStore((s) => s.createSwimlane);
  const reorderSwimlanes = useBoardStore((s) => s.reorderSwimlanes);
  const deleteSwimlane = useBoardStore((s) => s.deleteSwimlane);

  const globalPermissionMode = useConfigStore((s) => s.config.agent.permissionMode);
  const currentProject = useProjectStore((state) => state.currentProject);

  // Maximize parity with the create dialogs: the flag lives in the session
  // store's `maximizedTasks` set (keyed by a sentinel id) so it survives HMR.
  const isMaximized = useSessionStore((s) => s.maximizedTasks.has(BOARD_MANAGER_ENTITY_ID));
  const toggleMaximized = useSessionStore((s) => s.toggleMaximized);
  const handleToggleMaximized = useCallback(() => toggleMaximized(BOARD_MANAGER_ENTITY_ID), [toggleMaximized]);

  // Live subscription to the store's agentList so the dialog stays in sync
  // with `useAgentCapabilityResolution` (which also reads from the store).
  // The dialog used to keep a local snapshot here, but that meant the hook
  // and the dropdown / permission resolution could see different data if
  // detection re-ran. The mount effect below refreshes the store, which now
  // implicitly updates this subscription too.
  const agentList = useConfigStore((state) => state.agentList);
  const loadAgentList = useConfigStore((state) => state.loadAgentList);
  // The Automation agent's choice, which decides whether an automation's
  // Condition can be switched on in the edit dialog.
  const globalConfig = useConfigStore((state) => state.globalConfig);
  // The overview's "newer version available" mark reads the same model union
  // the Model combobox lists (useKnownModels), so the two never disagree.
  const discoveredModelsByAgent = useConfigStore((state) => state.config.discoveredModelsByAgent);

  // Snapshot originals + drafts at mount.
  //
  // Re-syncs from store happen below for non-dirty rows so live changes
  // from other tabs do not get clobbered by the dialog (and vice-versa).
  const initialState = useMemo(() => {
    const baseOriginals: Record<string, Swimlane> = {};
    for (const lane of swimlanes) baseOriginals[lane.id] = lane;
    const baseOrder = [...swimlanes].sort((a, b) => a.position - b.position).map((lane) => lane.id);

    // Land on the requested column, or the "All columns" overview when none was
    // specified (the toolbar's Column Manager button opens it with no column).
    const fallbackActiveId = initialColumnId && swimlanes.some((lane) => lane.id === initialColumnId)
      ? initialColumnId
      : ALL_COLUMNS_ID;
    return {
      originals: baseOriginals,
      drafts: { ...baseOriginals },
      newDraftIds: new Set<string>(),
      laneOrder: baseOrder,
      activeId: fallbackActiveId,
      autoFocusNameId: null as string | null,
    };
    // Mount-only: this initializer must capture the props/store at first
    // render and not recompute on later renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [originals, setOriginals] = useState<Record<string, Swimlane>>(initialState.originals);
  const [drafts, setDrafts] = useState<Record<string, Swimlane>>(initialState.drafts);
  const [newDraftIds, setNewDraftIds] = useState<Set<string>>(initialState.newDraftIds);
  const [laneOrder, setLaneOrder] = useState<string[]>(initialState.laneOrder);
  const [activeId, setActiveId] = useState<string>(initialState.activeId);
  // Persisted columns the user removed but has not saved yet. Deletion used to
  // fire its IPC immediately, which made it the one structural edit in this
  // dialog that Save and Cancel did not govern - the form never went dirty, and
  // Cancel could not undo it. Staging it here puts it on the same footing as an
  // add, a reorder, or any field edit. Their `originals` entries are KEPT so the
  // save path can still name them and a discard restores them for free.
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(() => new Set<string>());

  // Set once the user drags a rail row. Tells the store sync to preserve the
  // local order instead of re-sorting from store positions. Never cleared
  // while open (once local order equals store order, "preserve" is a no-op).
  // State, not a ref, because the sync runs during render and may not read a
  // ref there.
  const [hasLocalReorder, setHasLocalReorder] = useState(false);

  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [showCustomPicker, setShowCustomPicker] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [hexInput, setHexInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [autoFocusNameId, setAutoFocusNameId] = useState<string | null>(initialState.autoFocusNameId);

  const nameInputRef = useRef<HTMLInputElement>(null);

  const projectDefaultAgent = currentProject?.default_agent ?? DEFAULT_AGENT;
  const projectDefaultAgentLabel = agentList.find((agent) => agent.name === projectDefaultAgent)?.displayName ?? projectDefaultAgent;

  // ── Sync from store ────────────────────────────────────────────────
  // When the store updates (other UI edits a column, or a column is created
  // by another flow), refresh the matching original/draft IFF the user has
  // not modified it locally. New (unsaved) drafts are local-only and ignored
  // by this sync. After save, the store update flows back through here so
  // dirty dots clear without us re-creating the dialog state.
  //
  // This runs DURING RENDER, on the render where `swimlanes` first differs
  // from the array last synced (React's "adjusting state when a prop changes"
  // pattern), rather than in an effect. It used to be an effect reading the
  // committed originals/drafts through mirror refs to avoid a dependency loop;
  // in render the current state IS the committed state, so it reads it
  // directly, and React re-renders immediately with the adjusted values
  // before anything paints. The initial state is already derived from the
  // mount-time `swimlanes`, so the first render never syncs.
  const [syncedSwimlanes, setSyncedSwimlanes] = useState(swimlanes);
  if (swimlanes !== syncedSwimlanes) {
    setSyncedSwimlanes(swimlanes);

    const nextOriginals: Record<string, Swimlane> = {};
    for (const lane of swimlanes) nextOriginals[lane.id] = lane;
    setOriginals(nextOriginals);

    const nextDrafts: Record<string, Swimlane> = { ...drafts };
    for (const lane of swimlanes) {
      // A staged delete removed this lane's draft, but the row is still in the
      // store (nothing is persisted until Save), so `!previousDraft` below would
      // read as "never seen" and re-add it, resurrecting the removal.
      if (pendingDeleteIds.has(lane.id)) continue;
      const previousDraft = drafts[lane.id];
      const wasDirty = previousDraft ? isDirty(previousDraft, originals[lane.id]) : false;
      if (!previousDraft || !wasDirty) {
        nextDrafts[lane.id] = lane;
      }
    }
    // Drop entries for lanes that no longer exist (deleted) unless they are unsaved new drafts.
    for (const id of Object.keys(nextDrafts)) {
      if (id.startsWith(NEW_DRAFT_PREFIX)) continue;
      if (!swimlanes.some((lane) => lane.id === id)) delete nextDrafts[id];
    }
    setDrafts(nextDrafts);

    setLaneOrder(reconcileLaneOrder(laneOrder, swimlanes, hasLocalReorder, pendingDeleteIds));
  }

  // ── Refresh agent capabilities ─────────────────────────────────────
  // The agent inventory is loaded once at app bootstrap (App.tsx) and cached in
  // the main process, so the column manager reads the existing snapshot instead
  // of re-probing every open; only fetch when the store is empty. Any component
  // reading `useConfigStore.agentList` (e.g. the New Task dialog's
  // `useAgentCapabilityResolution`) sees the same snapshot.
  useEffect(() => {
    if (useConfigStore.getState().agentList.length === 0) void loadAgentList();
  }, [loadAgentList]);

  // ── Add-new-draft side effect ─────────────────────────────────────
  // Originals are intentionally not touched here - unsaved drafts have no
  // "original" entry, which is how `isDirty` returns true for them.
  const addNewDraft = useCallback(() => {
    const draft = makeNewDraft(boardId ?? '');
    setDrafts((previous) => ({ ...previous, [draft.id]: draft }));
    setNewDraftIds((previous) => new Set(previous).add(draft.id));
    setLaneOrder((previous) => {
      const result = [...previous];
      const doneIndex = result.findIndex((id) => {
        const lane = swimlanes.find((swimlane) => swimlane.id === id);
        return lane?.role === 'done';
      });
      const insertAt = doneIndex >= 0 ? doneIndex : result.length;
      result.splice(insertAt, 0, draft.id);
      return result;
    });
    setActiveId(draft.id);
    setAutoFocusNameId(draft.id);
  }, [swimlanes, boardId]);

  // Focus the name input when a new draft becomes active.
  useEffect(() => {
    if (!autoFocusNameId) return;
    if (activeId !== autoFocusNameId) return;
    const handle = window.requestAnimationFrame(() => {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
      setAutoFocusNameId(null);
    });
    return () => window.cancelAnimationFrame(handle);
  }, [autoFocusNameId, activeId]);

  // ── Board Profiles ────────────────────────────────────────────────
  // A profile is a named alternate ladder of the per-column STRATEGY fields, so
  // one task can run Planning in Opus xhigh and Merge in Sonnet high while
  // another rides a cheaper ladder over the same board. Column IDENTITY (which
  // columns exist, their name, order, role, color, icon) is singular across
  // profiles - only strategy is profile-scoped.
  //
  // Editing works by folding: `draft` below becomes the base column with the
  // active profile's delta applied, and `updateDraft` diffs writes back into the
  // profile instead of the lane. That is why every field in this form works
  // under a profile without being individually rewired.
  const storeBoardProfiles = useBoardStore((state) => state.boardProfiles);
  const boardProfilesLoaded = useBoardStore((state) => state.boardProfilesLoaded);
  const loadBoardProfiles = useBoardStore((state) => state.loadBoardProfiles);
  const saveBoardProfiles = useBoardStore((state) => state.saveBoardProfiles);
  // The project these edits belong to, fixed for the life of the dialog. Save
  // awaits its writes one after another, long enough for a switch. Main refuses
  // the column writes left after one, and the automations and the profiles still
  // go to this project.
  const [editedProjectId] = useState(currentProject?.id ?? null);
  // Whether this dialog is still on screen when its Save ends. A switch closes
  // it, and by then the user can have the next board's Column Manager open.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Deep-cloned so edits stay local until Save, matching how column drafts
  // work. Hand-written profiles in kangentic.json load here like any other, so
  // they round-trip through an edit rather than being clobbered by it.
  const [profileDrafts, setProfileDrafts] = useState<BoardProfile[]>(
    () => structuredClone(storeBoardProfiles) as BoardProfile[],
  );
  const [profileOriginals, setProfileOriginals] = useState<BoardProfile[]>(
    () => structuredClone(storeBoardProfiles) as BoardProfile[],
  );
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const [profileNameDialog, setProfileNameDialog] = useState<
    { mode: 'new' | 'duplicate' | 'rename'; value: string } | null
  >(null);
  // Whole-object compare, matching how column dirtiness is tracked. Covers
  // create, rename, duplicate, delete, and any per-column delta edit in one go.
  const profilesDirty = useMemo(
    () => JSON.stringify(profileDrafts) !== JSON.stringify(profileOriginals),
    [profileDrafts, profileOriginals],
  );
  // The store refresh, during render like the column sync above. Save writes the
  // whole list, so drafts taken before the profiles loaded have to follow the
  // store. Edited drafts are left alone, so a refresh never clobbers an edit.
  const [syncedBoardProfiles, setSyncedBoardProfiles] = useState(storeBoardProfiles);
  if (storeBoardProfiles !== syncedBoardProfiles) {
    setSyncedBoardProfiles(storeBoardProfiles);
    if (!profilesDirty) {
      setProfileDrafts(structuredClone(storeBoardProfiles) as BoardProfile[]);
      setProfileOriginals(structuredClone(storeBoardProfiles) as BoardProfile[]);
      if (!storeBoardProfiles.some((profile) => profile.id === activeProfileId)) setActiveProfileId(null);
    }
  }

  const activeProfile = activeProfileId
    ? profileDrafts.find((profile) => profile.id === activeProfileId) ?? null
    : null;

  // ── Derived ────────────────────────────────────────────────────────
  const baseDraft = drafts[activeId];
  // The base column with the active profile's delta folded over it. Identical to
  // the base column when no profile is selected, so the form is unchanged.
  const draft = useMemo(
    () => foldProfileOverDraft(baseDraft, activeProfile),
    [baseDraft, activeProfile],
  );
  const isNewDraft = newDraftIds.has(activeId);
  const draftRole: SwimlaneRole | null = draft?.role ?? null;
  const isTodoOrDone = draftRole === 'todo' || draftRole === 'done';

  // Automation / Handoff only apply when sessions actually run in the column, so
  // they collapse to a one-line inline explanation for role-pinned To Do / Done
  // columns and when Auto-spawn is off. (The Agent section stays visible for a
  // custom column even with Auto-spawn off; only its dependent fields hide.)
  const sessionsRunHere = !isTodoOrDone && draft?.auto_spawn === true;

  // Gates the timing control. Trimmed, so a field holding only whitespace is
  // still "no command" - the injection plan treats it that way too.

  const isOverview = activeId === ALL_COLUMNS_ID;

  // ── Automations ────────────────────────────────────────────────────────
  //
  // A draft per column, snapshotted on mount and again while UNTOUCHED, so a
  // board reload behind an open dialog refreshes what the user has not edited
  // without clobbering what they have.
  const automations = useBoardStore((s) => s.automations);
  const [automationOriginals, setAutomationOriginals] = useState<AutomationDraftsByColumn>(() => draftsByColumn(automations));
  const [automationDrafts, setAutomationDrafts] = useState<AutomationDraftsByColumn>(() => draftsByColumn(automations));
  const [editing, setEditing] = useState<{ columnId: string; rowId: string; isNew: boolean } | null>(null);
  // The column whose built-in "Send first message" row is open in its dialog.
  const [editingFirstMessageFor, setEditingFirstMessageFor] = useState<string | null>(null);
  const [pickerOpenFor, setPickerOpenFor] = useState<{ columnId: string; trigger: AutomationTrigger; anchor: HTMLElement } | null>(null);
  const [automationsTouched, setAutomationsTouched] = useState(false);
  // The store refresh, during render on the render where `automations` first
  // differs from the array last synced (the same pattern as the column sync
  // above). The originals always follow the store; the drafts only while
  // untouched, so a store refresh never overwrites the user's edits.
  const [syncedAutomations, setSyncedAutomations] = useState(automations);
  if (automations !== syncedAutomations) {
    setSyncedAutomations(automations);
    const next = draftsByColumn(automations);
    setAutomationOriginals(next);
    if (!automationsTouched) setAutomationDrafts(next);
  }
  const loadAutomations = useBoardStore((s) => s.loadAutomations);
  const replaceAutomationsForColumn = useBoardStore((s) => s.replaceAutomationsForColumn);

  // The list only. Run history is not fetched here: the row used to print its
  // last run under the description, which made rows in one list differ in
  // height by history, and a failure already reaches the user as the toast
  // with Run again.
  useEffect(() => {
    void loadAutomations();
  }, [loadAutomations]);

  // Also the retry after a read that failed, which leaves the profile controls
  // disabled.
  useEffect(() => {
    void loadBoardProfiles();
  }, [loadBoardProfiles]);

  const rowsForColumn = useCallback(
    (columnId: string): AutomationDraft[] => automationDrafts[columnId] ?? [],
    [automationDrafts],
  );

  const mutateRows = useCallback((columnId: string, next: (rows: AutomationDraft[]) => AutomationDraft[]) => {
    setAutomationsTouched(true);
    setAutomationDrafts((previous) => ({ ...previous, [columnId]: next(previous[columnId] ?? []) }));
  }, []);

  const automationDirtyColumnIds = useMemo(
    () => dirtyColumnIds(automationOriginals, automationDrafts),
    [automationOriginals, automationDrafts],
  );
  const automationsDirty = automationDirtyColumnIds.length > 0;

  const automationChangeLines = useMemo(
    () => describeAutomationChanges(
      automationOriginals,
      automationDrafts,
      (columnId) => drafts[columnId]?.name?.trim() || t`Untitled column`,
    ),
    [automationOriginals, automationDrafts, drafts, t],
  );

  const dirtyIds = useMemo(
    () => laneOrder.filter((id) => newDraftIds.has(id) || isDirty(drafts[id], originals[id])),
    [drafts, originals, laneOrder, newDraftIds],
  );
  const orderDirty = useMemo(
    () => isOrderChanged(laneOrder, originals, pendingDeleteIds),
    [laneOrder, originals, pendingDeleteIds],
  );
  // `automationsDirty` is load-bearing here, for the same reason
  // `profilesDirty` is: automation edits live in `automationDrafts`, never in
  // `drafts`, so an automation-only change leaves every column check false.
  // Without it the Save button stays disabled and the edit cannot be saved at all.
  const hasDirty = dirtyIds.length > 0 || orderDirty || profilesDirty || automationsDirty || pendingDeleteIds.size > 0;

  // Rows for the left rail. The inline override hints (agent / isolated) are
  // suppressed for role-pinned To Do / Done columns, where they never apply. With a
  // profile selected the hints read the profile folded over the column, like the
  // column page and a spawn do; `dirty` stays the column's own.
  const railRows: RailRow[] = useMemo(() => {
    return laneOrder.flatMap((id) => {
      const baseLane = drafts[id];
      const laneDraft = foldProfileOverDraft(baseLane, activeProfile);
      if (!baseLane || !laneDraft) return [];
      const applies = laneDraft.role !== 'todo' && laneDraft.role !== 'done';
      const overrideName = laneDraft.agent_override;
      const agentOverrideLabel = applies && overrideName
        ? (agentList.find((agent) => agent.name === overrideName)?.displayName ?? overrideName)
        : null;
      return [{
        id,
        name: laneDraft.name,
        tabName: originals[id]?.name ?? laneDraft.name,
        color: laneDraft.color,
        icon: laneDraft.icon,
        role: laneDraft.role,
        dirty: newDraftIds.has(id) || isDirty(baseLane, originals[id]),
        agentOverrideLabel,
        isolated: applies && laneDraft.session_target === 'isolated',
        // The DRAFT's counts, not the saved ones, so switching a row off
        // updates the rail before Save, like every other number on this
        // surface. Every group together: the rail says how much happens here,
        // and the groups on the column page say when.
        automationCount: (() => {
          const laneAgent = agentList.find((agent) => agent.name === (overrideName ?? projectDefaultAgent));
          const counts = runnableAutomationCounts(automationDrafts[id] ?? [], {
            ...laneDraft,
            reportsTurnEnd: laneAgent?.reportsTurnEnd,
            reportsUserMessages: laneAgent?.reportsUserMessages,
          });
          return counts.enter + counts.turn_end + counts.exit;
        })(),
      }];
    });
  }, [laneOrder, drafts, activeProfile, originals, newDraftIds, agentList, automationDrafts, projectDefaultAgent]);

  // Rows for the "All columns" overview grid, read from drafts so unsaved edits show.
  // With a profile selected, each row shows the profile folded over its column, the
  // same lane the column page and a spawn resolve, and a chip marks what the
  // profile sets rather than what the column pins.
  const overviewRows: OverviewRow[] = useMemo(() => {
    return laneOrder.flatMap((id) => {
      // `baseLane` is the column's own draft and decides `dirty`. `laneDraft` is
      // that draft with the profile folded over it and decides every cell.
      const baseLane = drafts[id];
      const laneDraft = foldProfileOverDraft(baseLane, activeProfile);
      if (!baseLane || !laneDraft) return [];
      const chipped = (profileKey: keyof BoardProfileEntry, columnPins: boolean): boolean =>
        overviewValueChanged(activeProfile, id, profileKey, columnPins);

      // Two reasons a cell can be inapplicable, and they are different facts.
      // To Do and Done never run an agent at all; a column whose "Start an agent
      // here" is off has no agent or session settings to inherit. Both dash, and
      // the `title` says which.
      const isTerminal = laneDraft.role === 'todo' || laneDraft.role === 'done';
      const terminalName = translateText(COLUMN_ROLE_NAMES[laneDraft.role === 'todo' ? 'todo' : 'done']);
      const defaultLabel = t({ message: 'Default', context: 'board overview value' });
      const startAgentLabel = t`Start an agent here`;
      const handoffLabel = t`Hand off context when the agent changes`;
      const oneAtATimeLabel = t`Run one agent in this column at a time`;
      const agentReason = isTerminal
        ? t`Sessions don't run in ${terminalName} columns.`
        : t`Start an agent here is off.`;
      const agentApplies = !isTerminal && laneDraft.auto_spawn;

      // A value cell: the real wording, and whether anyone chose it.
      const value = (label: string, changed: boolean): OverviewValue =>
        agentApplies
          ? { label, changed, applicable: true }
          : { label, changed: false, applicable: false, reason: agentReason };

      const overrideName = laneDraft.agent_override;
      // The EFFECTIVE agent, so it reads "Claude Code" rather than "Default":
      // that is the option the select actually sits on.
      const agentLabel = overrideName
        ? (agentList.find((agent) => agent.name === overrideName)?.displayName ?? overrideName)
        : projectDefaultAgentLabel;
      // Model and Permissions are worded by the column's OWN agent, from the
      // same sources its form fields read, so a row never names a value the
      // column page spells differently (a Codex column's acceptEdits is "Auto
      // (Preset)", not Claude's "Accept Edits").
      const laneAgentName = overrideName ?? projectDefaultAgent;
      const laneAgentInfo = agentList.find((agent) => agent.name === laneAgentName);
      const modelOverride = laneDraft.model_override?.trim();
      const laneDisplayNames = laneAgentInfo?.capabilities?.modelDisplayNames ?? {};
      const laneAliases = laneAgentInfo?.capabilities?.modelAliases ?? [];
      const laneKnownModels = unionKnownModels(
        laneAgentInfo?.capabilities?.models,
        laneAgentName ? discoveredModelsByAgent?.[laneAgentName] : undefined,
      );
      const newerModel = modelOverride ? newerModelFor(modelOverride, laneKnownModels) : null;

      const rows = automationDrafts[id] ?? [];
      const columnInput = {
        ...laneDraft,
        reportsTurnEnd: laneAgentInfo?.reportsTurnEnd,
        reportsUserMessages: laneAgentInfo?.reportsUserMessages,
      };
      const counts = runnableAutomationCounts(rows, columnInput);
      // The tooltip names exactly the rows the number counts.
      const nameRows = (trigger: AutomationTrigger): string =>
        runnableRows(rows, columnInput, trigger).map((row) => row.name).join(', ');
      const turnEndGroup = canTriggerRun(columnFacts(columnInput), 'turn_end');

      return [{
        id,
        name: laneDraft.name,
        color: laneDraft.color,
        icon: laneDraft.icon,
        role: laneDraft.role,
        dirty:
          newDraftIds.has(id)
          || isDirty(baseLane, originals[id])
          || isColumnDirty(rows, automationOriginals[id] ?? []),
        // A terminal column has no "Start an agent here" at all, so it dashes
        // rather than showing a ghost switch in the off position, which would
        // claim the setting exists. A normal column always has it.
        autoSpawn: isTerminal
          ? { on: false, applicable: false, reason: agentReason, ariaLabel: startAgentLabel }
          : { on: laneDraft.auto_spawn, applicable: true, ariaLabel: startAgentLabel },
        agent: value(agentLabel, chipped('agentOverride', !!overrideName)),
        model: {
          ...value(
            modelOverride ? modelRowLabel(modelOverride, laneDisplayNames) : defaultLabel,
            chipped('modelOverride', !!modelOverride),
          ),
          ...(agentApplies && modelOverride
            ? {
                tip: modelAliasTitle(modelOverride, laneAliases, laneDisplayNames) ?? undefined,
                newer: newerModel ? modelRowLabel(newerModel, laneDisplayNames) : undefined,
              }
            : {}),
        },
        effort: value(
          laneDraft.effort_override || defaultLabel,
          chipped('effortOverride', !!laneDraft.effort_override),
        ),
        permission: value(
          laneDraft.permission_mode
            ? getPermissionLabel(laneAgentInfo?.permissions ?? DEFAULT_PERMISSIONS, laneDraft.permission_mode)
            : defaultLabel,
          chipped('permissionMode', !!laneDraft.permission_mode),
        ),
        handoff: agentApplies
          ? { on: laneDraft.handoff_context, applicable: true, ariaLabel: handoffLabel }
          : { on: false, applicable: false, reason: agentReason, ariaLabel: handoffLabel },
        session: laneDraft.session_target === 'isolated'
          ? {
              ...value(translateText(SESSION_TARGET_LABELS.isolated), chipped('sessionTarget', true)),
              icon: <IsolatedIcon size={14} />,
            }
          : value(translateText(SESSION_TARGET_LABELS.main), chipped('sessionTarget', false)),
        oneAtATime: agentApplies
          ? { on: laneDraft.max_agents !== null, applicable: true, ariaLabel: oneAtATimeLabel }
          : { on: false, applicable: false, reason: agentReason, ariaLabel: oneAtATimeLabel },
        // The counts are what will RUN: a switched-off or blocked row is not
        // counted and not named. This view answers "what happens when a task
        // moves", and an off row is visible and fixable one click away.
        //
        // To Do and Done count their enter rows too: Notify and Webhook run
        // in both, Run script in Done, and a refused type is not counted
        // (`canColumnRun`).
        onEnter: { label: String(counts.enter), changed: counts.enter > 0, applicable: true, reason: nameRows('enter') },
        // No agent works in To Do or Done, so no turn ends there either; nor in
        // a column with no agent, or one whose agent reports no turn end.
        onTurnEnd: isTerminal
          ? { label: '0', changed: false, applicable: false, reason: t`Nothing runs at a turn end in ${terminalName}.` }
          : !turnEndGroup.ok
            ? { label: '0', changed: false, applicable: false, reason: translateText(turnEndGroup.reason) }
            : { label: String(counts.turn_end), changed: counts.turn_end > 0, applicable: true, reason: nameRows('turn_end') },
        onExit: { label: String(counts.exit), changed: counts.exit > 0, applicable: true, reason: nameRows('exit') },
      }];
    });
  }, [
    laneOrder, drafts, activeProfile, originals, newDraftIds, agentList, projectDefaultAgent,
    projectDefaultAgentLabel, automationDrafts, automationOriginals, discoveredModelsByAgent, t,
  ]);

  // Effective-agent resolution for the column manager: column draft's
  // override wins over the project default. (Tasks add a fourth tier in
  // their own dialog; this surface intentionally doesn't.)
  const effectiveAgent = draft?.agent_override ?? projectDefaultAgent;
  const {
    info: effectiveAgentInfo,
    models: knownModels,
    effortLevels,
    supportsModelOverride,
  } = useAgentCapabilityResolution(effectiveAgent, draft?.model_override ?? currentProject?.default_model ?? null);
  const modelContextWindows = useModelContextWindows(effectiveAgent);
  const modelDisplayNames = useModelDisplayNames(effectiveAgent);
  const modelAliases = useModelAliases(effectiveAgent);
  const agentPermissions = effectiveAgentInfo?.permissions ?? DEFAULT_PERMISSIONS;
  const columnAgentApprovesPlans = agentApprovesPlans(agentList, effectiveAgent);
  const planApprovalOptions = useMemo(
    () => planApprovalOptionsFor({
      agentCanApprove: columnAgentApprovesPlans,
      agentDisplayName: effectiveAgentInfo?.displayName ?? effectiveAgent,
      underProfile: activeProfileId !== null,
    }),
    [columnAgentApprovesPlans, effectiveAgentInfo?.displayName, effectiveAgent, activeProfileId],
  );

  // Project-level model/effort defaults (mirrors projectDefaultAgent above).
  // Surfaced directly as the inherit option's label/placeholder - no bare
  // "Default" placeholder - so a new column shows what it will actually run
  // with, the same pattern the New Task Advanced section uses.
  const projectDefaultModel = currentProject?.default_model ?? null;
  const projectDefaultModelLabel = projectDefaultModel ? modelRowLabel(projectDefaultModel, modelDisplayNames) : null;
  const projectDefaultEffort = currentProject?.default_effort ?? null;

  // Merge in in-flight lane drafts so the dropdown reflects model picks
  // that other columns set in this same edit session but haven't been
  // saved yet. The hook returns the globally-known set; this adds the
  // local-only context.
  const discoveredModels = useMemo(() => {
    const merged = new Set(knownModels);
    // A value written the way the app displays it ("Opus", from a hand-edited
    // kangentic.json or an MCP call) names a row the picker already lists, so
    // it is not added as a version of its own. Only values nothing offered
    // recognizes (another column's custom model) get a row.
    const offeredIdsByName = buildOfferedIdsByDisplayName(
      [...knownModels, ...modelAliases.map((alias) => alias.id)],
      modelDisplayNames,
    );
    for (const lane of Object.values(drafts)) {
      if (!lane.model_override) continue;
      const laneAgent = lane.agent_override ?? projectDefaultAgent;
      if (laneAgent !== effectiveAgent) continue;
      if (offeredIdsByName.has(lane.model_override.trim().toLowerCase())) continue;
      merged.add(lane.model_override);
    }
    return Array.from(merged).sort((a, b) => a.localeCompare(b));
  }, [knownModels, drafts, projectDefaultAgent, effectiveAgent, modelAliases, modelDisplayNames]);

  const usedIcons = useMemo(() => {
    return getUsedIcons(
      Object.values(drafts).filter((lane) => !newDraftIds.has(lane.id)),
      activeId,
    );
  }, [drafts, newDraftIds, activeId]);

  // Sync hexInput when the active draft's color changes, and only then:
  // editing other fields must not clobber in-progress hex input. Done during
  // render against the last color synced, so the field re-renders with the new
  // value before anything paints.
  const draftColor = draft?.color;
  // Starts unsynced so the first render with a draft seeds the field, as the
  // mount run of the old effect did.
  const [syncedDraftColor, setSyncedDraftColor] = useState<string | undefined>(undefined);
  if (draftColor !== syncedDraftColor) {
    setSyncedDraftColor(draftColor);
    if (draftColor !== undefined) setHexInput(draftColor.toLowerCase());
  }

  // ── Mutators ───────────────────────────────────────────────────────
  // The built-in first message is the column's own field, never a profile's
  // (the pane is read-only under a profile), so it writes the column draft.
  const setColumnFirstMessage = useCallback((columnId: string, patch: Partial<Pick<Swimlane, 'first_message_enabled' | 'first_message' | 'first_message_filter' | 'first_message_condition'>>) => {
    setDrafts((previous) => {
      const current = previous[columnId];
      if (!current) return previous;
      return { ...previous, [columnId]: { ...current, ...patch } };
    });
  }, []);
  const updateDraft = useCallback((updater: (current: Swimlane) => Swimlane) => {
    // Default profile: edit the column itself, exactly as before.
    if (!activeProfileId) {
      setDrafts((previous) => {
        const current = previous[activeId];
        if (!current) return previous;
        return { ...previous, [activeId]: updater(current) };
      });
      return;
    }
    // A profile is selected: run the updater against the FOLDED view the user
    // sees, then diff the result against the base column and store only the
    // differences. Storing a diff (rather than a copy) is what keeps a profile
    // from rotting when the base column later changes.
    setProfileDrafts((previous) => {
      const base = drafts[activeId];
      if (!base) return previous;
      const folded = foldProfileOverDraft(base, previous.find((p) => p.id === activeProfileId) ?? null);
      if (!folded) return previous;
      const nextEntry = diffStrategyAgainstBase(updater(folded), base);
      return previous.map((profile) => {
        if (profile.id !== activeProfileId) return profile;
        const nextColumns = { ...profile.columns };
        // Layer the recomputed delta over the keys this form does not edit, so
        // an entry field set elsewhere (an MCP-authored `planExitTarget`) is not
        // destroyed by an unrelated edit to the same column.
        const mergedEntry = { ...carryUnmappedEntryKeys(profile.columns[activeId]), ...nextEntry };
        // An empty delta means "this column matches the base in every field",
        // so drop the key entirely rather than persisting an empty object.
        if (Object.keys(mergedEntry).length === 0) delete nextColumns[activeId];
        else nextColumns[activeId] = mergedEntry;
        return { ...profile, columns: nextColumns };
      });
    });
  }, [activeId, activeProfileId, drafts]);

  
  // ── Save / cancel / delete ────────────────────────────────────────
  const requestCancel = useCallback(() => {
    if (saving) return;
    if (hasDirty) {
      setShowCancelConfirm(true);
    } else {
      onClose();
    }
  }, [saving, hasDirty, onClose]);

  const handleSave = useCallback(async () => {
    if (saving) return;

    // Validation: every new draft must have a non-empty name.
    const invalid = laneOrder.find((id) => {
      const candidate = drafts[id];
      if (!candidate) return false;
      return candidate.name.trim() === '';
    });
    if (invalid) {
      setActiveId(invalid);
      setAutoFocusNameId(invalid);
      useToastStore.getState().addToast({
        title: t`Column needs a name`,
        message: t`Name it before saving.`,
        variant: 'error',
      });
      return;
    }

    // The backstop for a row that never went through the Edit dialog, which is
    // the one path that can reach Save unnamed: a copy of a copy. The dialog
    // itself holds Done disabled on an empty name.
    for (const columnId of Object.keys(automationDrafts)) {
      const unnamed = findEmptyName(automationDrafts[columnId] ?? []);
      if (!unnamed) continue;
      setActiveId(columnId);
      setEditing({ columnId, rowId: unnamed.id, isNew: false });
      useToastStore.getState().addToast({ title: t`Automation needs a name`, message: t`Name it before saving.`, variant: 'error' });
      return;
    }

    const creates: string[] = [];
    const updates: string[] = [];
    for (const id of laneOrder) {
      if (newDraftIds.has(id)) {
        creates.push(id);
      } else if (isDirty(drafts[id], originals[id])) {
        updates.push(id);
      }
    }

    // `profilesDirty` is load-bearing here: profile edits live in
    // `profileDrafts`, never in `drafts`, so a profile-only change leaves the
    // three column checks false. Without it this early return closed the dialog
    // before the profile write below ever ran, silently discarding the edit.
    if (creates.length === 0 && updates.length === 0 && !orderDirty && !profilesDirty && !automationsDirty && pendingDeleteIds.size === 0) {
      onClose();
      return;
    }

    setSaving(true);

    // Per-row tracking so that on partial failure the user can retry and
    // only the still-failed rows go through the IPC again. After each
    // success we update local state (originals/drafts/newDraftIds/laneOrder)
    // so isDirty returns false for that row and newDraftIds no longer
    // contains the migrated temp id.
    let savedUpdates = 0;
    let savedCreates = 0;
    let savedDeletes = 0;
    let firstError: Error | null = null;
    // The profile list the trailing whole-array write will send. Tracked as a
    // local, not read off `profileDrafts`, because the delete loop below prunes
    // it and a setState is not visible to this same closure.
    let profilesToSave = profileDrafts;

    // Deletes run FIRST, and before the reorder below, so the final order we
    // send contains only ids the DB still has. Each id that succeeds leaves
    // `pendingDeleteIds`; ones that fail stay staged so the user can fix the
    // cause (a task moved in behind them) and re-save just those.
    for (const id of pendingDeleteIds) {
      // Also the key `pruneProfileReferencesForColumn` matches by name, so the
      // 'column' fallback is data, not copy, and stays English.
      const deletedColumnName = originals[id]?.name ?? 'column';
      const boardColumnIds = new Set(columnsOnSameBoard(Object.values(originals), id).map((column) => column.id));
      try {
        await deleteSwimlane(id, editedProjectId);
        setPendingDeleteIds((previous) => {
          if (!previous.has(id)) return previous;
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
        setOriginals((previous) => {
          const next = { ...previous };
          delete next[id];
          return next;
        });
        // The main process prunes the ON-DISK profiles as part of the delete,
        // but `profileDrafts` is the dialog's own copy and gets written back
        // WHOLE below. Without pruning it too, saving a delete together with any
        // profile edit re-writes the stale entry straight over that pruning and
        // the dangling reference survives. The local drives this save; the two
        // setStates keep the dialog honest if a later step fails and it stays
        // open for a retry.
        const prune = (list: BoardProfile[]) => pruneProfileReferencesForColumn(
          list,
          { columnId: id, columnName: deletedColumnName, boardColumnIds },
        ).profiles;
        profilesToSave = prune(profilesToSave);
        setProfileDrafts(prune);
        setProfileOriginals(prune);
        savedDeletes += 1;
      } catch (error) {
        // report-ok: main's IPC wrap reports a handler's rejection, and the Save toast below
        // shows the first failure's reason.
        if (!firstError) {
          const reasonText = error instanceof Error ? rejectionMessage(error) : '';
          firstError = error instanceof Error
            ? new Error(t`Couldn't delete "${deletedColumnName}": ${reasonText}`)
            : new Error(t`Couldn't delete "${deletedColumnName}"`);
        }
      }
    }

    // Updates run in parallel; we materialise each result into local state
    // regardless of which other updates fail, via Promise.allSettled. We
    // pre-build the inputs with explicit narrowing so the IPC call never
    // sees an undefined draft/original even though the laneOrder filter
    // already guarantees presence.
    const updateInputs = updates.flatMap((id) => {
      const draft = drafts[id];
      const original = originals[id];
      if (!draft || !original) return [];
      return [{ id, input: buildUpdateInput(draft, original) }];
    });
    const updateResults = await Promise.allSettled(
      updateInputs.map((entry) => updateSwimlane(entry.input, editedProjectId)),
    );
    updateInputs.forEach((entry, index) => {
      const result = updateResults[index];
      if (result.status === 'fulfilled') {
        const saved = result.value;
        setOriginals((previous) => ({ ...previous, [entry.id]: saved }));
        setDrafts((previous) => ({ ...previous, [entry.id]: saved }));
        savedUpdates += 1;
      } else if (!firstError) {
        firstError = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
      }
    });

    // Creates run sequentially because we need to remap temp ids -> real ids
    // and the IPC handler appends to the end of the lane list, so a parallel
    // burst would hand us non-deterministic positions.
    const idMap = new Map<string, string>();
    for (const tempId of creates) {
      const draftToCreate = drafts[tempId];
      if (!draftToCreate) continue;
      try {
        const created = await createSwimlane(buildCreateInput(draftToCreate), editedProjectId);
        idMap.set(tempId, created.id);
        // Migrate temp id -> real id atomically across drafts/originals/order/newDraftIds.
        setDrafts((previous) => {
          const nextDrafts = { ...previous };
          delete nextDrafts[tempId];
          nextDrafts[created.id] = created;
          return nextDrafts;
        });
        setOriginals((previous) => ({ ...previous, [created.id]: created }));
        setNewDraftIds((previous) => {
          if (!previous.has(tempId)) return previous;
          const nextSet = new Set(previous);
          nextSet.delete(tempId);
          return nextSet;
        });
        // Map tempId -> real id and dedupe: the store-sync effect can fire
        // between createSwimlane resolving (which updates swimlanes) and this
        // migration, inserting `created.id` into laneOrder. If we don't filter,
        // we'd end up with the real id in two slots after the map.
        setLaneOrder((previous) => {
          const seen = new Set<string>();
          const result: string[] = [];
          for (const id of previous) {
            const mapped = id === tempId ? created.id : id;
            if (seen.has(mapped)) continue;
            seen.add(mapped);
            result.push(mapped);
          }
          return result;
        });
        setActiveId((previous) => (previous === tempId ? created.id : previous));
        savedCreates += 1;
      } catch (error) {
        // report-ok: main's IPC wrap reports a handler's rejection, and the Save toast below
        // shows the first failure's reason.
        if (!firstError) {
          firstError = error instanceof Error ? error : new Error(String(error));
        }
        // Stop attempting further creates so we don't fan-out errors. The
        // user can fix the failing row and re-save; already-migrated rows
        // are no longer in newDraftIds, so they will not be re-created.
        break;
      }
    }

    // Reorder to honour the rail order when the user created columns or dragged
    // to reorder, but only for ids that exist in the DB now. Temp ids of creates
    // that failed (or were skipped after a failure above) are filtered out so we
    // don't ask the IPC to reorder ids it has never seen.
    // `savedDeletes` is in the gate so a delete-only save still renumbers: the
    // survivors would otherwise keep their old positions and read 0,1,3,4.
    //
    // This still runs when a delete FAILED above, and `finalOrder` omits that
    // lane (staging pulled it from laneOrder), so the lane keeps a stale
    // position. Left alone deliberately: render sorts by position, the next
    // successful save or config apply renumbers everything by index, and the
    // dialog stays open on the error path with the delete still staged.
    if (savedCreates > 0 || savedDeletes > 0 || orderDirty) {
      try {
        const finalOrder = laneOrder
          .map((id) => idMap.get(id) ?? id)
          .filter((id) => !id.startsWith(NEW_DRAFT_PREFIX));
        await reorderSwimlanes(finalOrder, editedProjectId);
      } catch (error) {
        // reorderSwimlanes toasts a rejected reorder itself and does not throw, so what lands
        // here is the renderer's own. The Save toast shows it, and the order is not saved.
        reportRendererFailure('board_manager', 'reorder', error);
        if (!firstError) {
          firstError = error instanceof Error ? error : new Error(String(error));
        }
      }
    }

    // Automations save LAST of the column writes, so a column created in this
    // same Save already has its real id to hang them on.
    let savedAutomationColumns = 0;
    if (!firstError) {
      // Re-point any rows that were drafted against a placeholder column id.
      let plannedDrafts = automationDrafts;
      for (const [tempId, realId] of idMap) plannedDrafts = remapDraftIds(plannedDrafts, tempId, realId);
      // A column staged for deletion takes its rows with it; writing them back
      // would recreate rows for a column that is gone.
      for (const deletedId of pendingDeleteIds) plannedDrafts = pruneColumnRows(plannedDrafts, deletedId);
      // A row that names a column renamed in this same Save (Move to column's
      // Column) follows the new name. Main renames saved rows on its own; this
      // covers the drafts about to overwrite them. All renames in one pass, so a
      // chain of renames moves each row once.
      const renames = Object.entries(drafts).flatMap(([id, laneDraft]) => {
        const before = originals[id]?.name;
        return before && laneDraft.name.trim() && before !== laneDraft.name
          ? [{ oldName: before, newName: laneDraft.name }]
          : [];
      });
      plannedDrafts = renameColumnsInDrafts(plannedDrafts, renames);

      for (const entry of planAutomationSave(automationOriginals, plannedDrafts)) {
        try {
          await replaceAutomationsForColumn(entry.columnId, entry.automations, editedProjectId);
          savedAutomationColumns += 1;
          setAutomationOriginals((previous) => ({
            ...previous,
            [entry.columnId]: plannedDrafts[entry.columnId] ?? [],
          }));
        } catch (error) {
          // report-ok: main's IPC wrap reports a handler's rejection, and the Save toast below
          // shows the first failure's reason.
          if (!firstError) {
            const columnName = drafts[entry.columnId]?.name ?? t({ message: 'column', context: 'column name fallback' });
            const reasonText = error instanceof Error ? rejectionMessage(error) : '';
            firstError = error instanceof Error
              ? new Error(t`Couldn't save automations on "${columnName}": ${reasonText}`)
              : new Error(t`Couldn't save automations on "${columnName}"`);
          }
        }
      }
    }

    // Profiles persist AFTER the column creates above, so an entry can reference
    // a newly-created column's real uuid (the create path assigns it server-side).
    // Written whole rather than diffed: profiles live in kangentic.json with no
    // DB representation, so this array IS the source of truth. A hand-written
    // profile the user never touched round-trips unchanged, and one keyed to a
    // column this machine does not have is preserved rather than dropped.
    // `profilesToSave` rather than `profileDrafts`: a staged column delete prunes
    // that column out of the list above, and this whole-array write would
    // otherwise restore it. When nothing here is dirty we do not write at all,
    // which is correct - the delete path already pruned the on-disk copy.
    //
    // Guarded and folded into `firstError` like the five steps above it, and
    // placed BEFORE the error check rather than after so that branch owns the
    // toast, the setSaving(false) and the return. `saveBoardProfiles` reports a
    // failed write as `false` (it raises its own toast and reloads); before
    // that, a failed profile write fell through to the success toast below, so
    // the user got "saved profiles" next to "Failed to save profiles" and the
    // dialog closed on the lie. The try/catch also covers the structuredClone.
    if (!firstError && profilesDirty) {
      try {
        if (await saveBoardProfiles(profilesToSave, editedProjectId)) {
          setProfileOriginals(structuredClone(profilesToSave) as BoardProfile[]);
        } else {
          firstError = new Error(t`Couldn't save profiles`);
        }
      } catch (error) {
        // saveBoardProfiles answers false for a rejected write, so what lands here is the
        // renderer's own (the clone of the list). The Save toast shows it.
        reportRendererFailure('board_manager', 'profiles', error);
        firstError = error instanceof Error ? error : new Error(String(error));
      }
    }

    // Parts joined into one clause: "a, b and c". The leading parts join with the
    // language's own list separator, and the last is one message, so a language
    // can order them and pick its conjunction.
    const joinParts = (parts: string[]): string => {
      if (parts.length < 2) return parts[0] ?? '';
      const leadingParts = new Intl.ListFormat(i18n.locale, { type: 'unit', style: 'short' }).format(parts.slice(0, -1));
      const lastPart = parts[parts.length - 1];
      return t`${leadingParts} and ${lastPart}`;
    };

    if (firstError) {
      const savedTotal = savedUpdates + savedCreates + savedDeletes;
      const partialParts: string[] = [];
      if (savedTotal > 0) partialParts.push(t`${plural(savedTotal, { one: '# column', other: '# columns' })}`);
      if (savedAutomationColumns > 0) partialParts.push(t`automations on ${plural(savedAutomationColumns, { one: '# column', other: '# columns' })}`);
      // `firstError` is either a rejected IPC call as it arrived or a sentence
      // built here around one; `describeIpcError` reads both, dropping Electron's
      // channel prefix and main's reported marker from the first.
      const reason = asSentence(describeIpcError(firstError, ''));
      const reported = ipcErrorWasReported(firstError);
      const savedBeforeFailing = joinParts(partialParts);
      // "Stopped partway" only when something did land; a save that failed on
      // its first write is the plain "Couldn't save".
      useToastStore.getState().addToast(partialParts.length > 0
        ? {
          title: t`Save stopped partway`,
          message: t`${reason} Saved ${savedBeforeFailing} before failing.`,
          reported,
          variant: 'error',
        }
        : { title: t`Couldn't save`, message: reason, reported, variant: 'error' });
      setSaving(false);
      return;
    }

    const parts: string[] = [];
    if (savedUpdates > 0) parts.push(t`saved ${plural(savedUpdates, { one: '# column', other: '# columns' })}`);
    if (savedCreates > 0) parts.push(t`created ${plural(savedCreates, { one: '# column', other: '# columns' })}`);
    if (savedDeletes > 0) parts.push(t`deleted ${plural(savedDeletes, { one: '# column', other: '# columns' })}`);
    if (orderDirty) parts.push(t`updated the column order`);
    if (profilesDirty) parts.push(t`saved profiles`);
    if (savedAutomationColumns > 0) parts.push(t`saved automations`);
    // One sentence: "Saved 2 columns, created 1 column and updated the column order."
    const summary = parts.length > 1 ? joinParts(parts) : (parts[0] ?? t`no changes to save`);
    // The clause opens the sentence, so its first letter is capitalized in the
    // session's language; the closing punctuation is the translator's.
    const sentence = `${summary.charAt(0).toLocaleUpperCase(i18n.locale)}${summary.slice(1)}`;
    useToastStore.getState().addToast({
      title: t`Board saved`,
      message: t({ message: `${sentence}.`, comment: 'The Board saved toast: the saved changes as one clause, ended as a sentence.' }),
      variant: 'info',
    });
    // Defensive, not a fix for a reachable path: every failure above returns
    // through the firstError branch, so reaching here means the save landed and
    // onClose() unmounts us. See requestSave below for what a stranded
    // `saving === true` costs, which is why the line is worth keeping.
    setSaving(false);
    if (mountedRef.current) onClose();
  }, [saving, laneOrder, drafts, originals, newDraftIds, pendingDeleteIds, orderDirty, profilesDirty, profileDrafts, saveBoardProfiles, editedProjectId, updateSwimlane, createSwimlane, deleteSwimlane, reorderSwimlanes, onClose,
    automationsDirty, automationOriginals, automationDrafts, replaceAutomationsForColumn, t]);

  /**
   * The only way handleSave is invoked, so a throw escaping it cannot strand
   * `saving === true`.
   *
   * Every failure INSIDE handleSave returns through its firstError branch, so
   * this is a backstop rather than a live path. It is worth having because the
   * consequence is out of all proportion to the cause: `requestCancel` bails
   * while `saving`, so a stranded flag deadens Cancel, Escape, the header X and
   * the backdrop as well as Save, and handleSave's own re-entrancy guard means
   * Ctrl+S is no escape hatch either. The dialog would need a reload to close.
   *
   * A bare `void handleSave()` turned that into an unhandled rejection the user
   * never saw. Catching releases the flag AND says what happened.
   */
  const requestSave = useCallback(() => {
    handleSave().catch((error) => {
      // Every failure inside handleSave returns through its firstError branch, so a throw
      // that reaches here is a defect in the save itself, and part of the board may be unsaved.
      reportRendererFailure('board_manager', 'save', error);
      setSaving(false);
      useToastStore.getState().addToast({
        title: t`Couldn't save`,
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    });
  }, [handleSave, t]);

  // Reorder handler for the rail: local-only until Save. Flags the store-sync
  // effect to preserve this order (see hasLocalReorderRef above).
  const handleRailReorder = useCallback((nextOrder: string[]) => {
    setHasLocalReorder(true);
    setLaneOrder(nextOrder);
  }, []);

  // Cycle the selection across [overview, ...columns] with wraparound. Bound to
  // Mod+PageDown / Mod+PageUp so it works regardless of where focus sits.
  const cycleColumn = useCallback((delta: number) => {
    setActiveId((current) => {
      const navIds = [ALL_COLUMNS_ID, ...laneOrder];
      const index = navIds.indexOf(current);
      if (index < 0) return current;
      return navIds[(index + delta + navIds.length) % navIds.length];
    });
  }, [laneOrder]);

  useKeybinding('panel.maximize', handleToggleMaximized, { capture: true });
  // Every modal this dialog layers over itself. Each is a BaseDialog with its
  // own bubble-phase Escape listener on `document`, and this dialog's Escape
  // listener below is on `document` too, so one Escape aimed at the modal on
  // top would ALSO reach this one and cancel the whole Column Manager. The
  // Add automation picker is absent deliberately: it stops Escape at the
  // capture phase itself, so nothing here ever sees that press.
  //
  // The same set gates column cycling: a cycle behind a modal changes activeId
  // under it, and since the remove confirm names drafts[confirmDeleteId] while
  // handleDeletePersisted deletes activeId, the confirmation could name one
  // column and delete another.
  //
  // The remove confirm's term matches its render gate exactly: the store sync
  // above drops a draft whose lane vanished from the store, and the confirm
  // stops rendering with it, so counting `confirmDeleteId` alone would leave
  // Escape and cycling suppressed with no modal on screen.
  const removeConfirmOpen = confirmDeleteId !== null && drafts[confirmDeleteId] !== undefined;
  const nestedModalOpen = showCancelConfirm || removeConfirmOpen || showIconPicker
    || profileNameDialog !== null || editing !== null;
  const columnCycleEnabled = !nestedModalOpen;
  useKeybinding('boardManager.nextColumn', () => cycleColumn(1), { target: 'document', stopPropagation: false, enabled: columnCycleEnabled });
  useKeybinding('boardManager.prevColumn', () => cycleColumn(-1), { target: 'document', stopPropagation: false, enabled: columnCycleEnabled });

  // Escape-to-cancel stays a hand-written listener: it is a structural dialog
  // key with conditional dismissal (suppressed while a nested modal is open)
  // and is not rebindable. See .claude/rules/keybindings-registry.md.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !nestedModalOpen) {
        event.preventDefault();
        requestCancel();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [requestCancel, nestedModalOpen]);

  const removeDraftLocally = useCallback((id: string) => {
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    setNewDraftIds((previous) => {
      if (!previous.has(id)) return previous;
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
    setLaneOrder((previous) => previous.filter((entry) => entry !== id));
    setActiveId((previous) => {
      if (previous !== id) return previous;
      // Land on the neighbour: the column that takes the removed one's place,
      // or the one before it when the last column goes. Selection used to fall
      // to the first remaining column, which is To Do, so removing the fifth
      // of seven columns jumped the user to the top of the rail. Falls back to
      // the overview so an emptied selection degrades gracefully.
      const removedIndex = laneOrder.indexOf(id);
      const remaining = laneOrder.filter((entry) => entry !== id);
      const neighbourIndex = Math.min(Math.max(removedIndex, 0), remaining.length - 1);
      return remaining[neighbourIndex] ?? ALL_COLUMNS_ID;
    });
  }, [laneOrder]);

  const handleDiscardNewDraft = useCallback(() => {
    if (!isNewDraft) return;
    removeDraftLocally(activeId);
  }, [isNewDraft, activeId, removeDraftLocally]);

  // A column that still has tasks cannot be removed. Answered from the store's
  // task list so the refusal is immediate; the repository re-checks at save
  // time, so this is feedback, not the authority. Returns the refusal toast's
  // title and body, or null when the removal can go ahead.
  const removalRefusal = useCallback((id: string): { title: string; message: string } | null => {
    const name = drafts[id]?.name.trim() || t`Untitled`;
    const taskCount = tasks.filter((task) => task.swimlane_id === id).length;
    if (taskCount === 0) return null;
    return {
      title: t`Can't remove "${name}"`,
      message: t`${plural(taskCount, { one: 'Move or delete its task first.', other: 'Move or delete all # tasks first.' })}`,
    };
  }, [drafts, tasks, t]);

  // The footer's Remove column. An unsaved draft is simply discarded: it has
  // never existed. A persisted column is checked for tasks BEFORE the confirm
  // opens, so a column that cannot be removed refuses on the click rather than
  // making the user confirm first and refusing after.
  const requestRemoveColumn = useCallback(() => {
    if (isNewDraft) {
      handleDiscardNewDraft();
      return;
    }
    const refusal = removalRefusal(activeId);
    if (refusal) {
      useToastStore.getState().addToast({ ...refusal, variant: 'error' });
      return;
    }
    setConfirmDeleteId(activeId);
  }, [isNewDraft, handleDiscardNewDraft, removalRefusal, activeId]);

  // Stages the removal; the IPC runs in handleSave alongside the creates and
  // updates. The task check runs again here because the store's task list can
  // change while the confirm is open. `originals[id]` is deliberately left in
  // place - the save path reads the name from it, and Cancel restores the column
  // by simply dropping the staged id.
  const handleDeletePersisted = useCallback(() => {
    setConfirmDeleteId(null);
    const id = activeId;
    if (!id || newDraftIds.has(id)) return;
    const refusal = removalRefusal(id);
    if (refusal) {
      useToastStore.getState().addToast({ ...refusal, variant: 'error' });
      return;
    }
    const name = drafts[id]?.name.trim() || t`Untitled`;
    removeDraftLocally(id);
    setPendingDeleteIds((previous) => new Set(previous).add(id));
    useToastStore.getState().addToast({
      title: t`Removal staged`,
      message: t`"${name}" will be removed when you save.`,
      variant: 'info',
    });
  }, [activeId, newDraftIds, drafts, removalRefusal, removeDraftLocally, t]);

  // ── Rendering ─────────────────────────────────────────────────────
  if (!isOverview && !draft) {
    // Defensive: store had no swimlanes at mount. Render nothing rather than crash.
    return null;
  }

  // WIDE and SHORT, which is the shape the content actually wants. The column
  // page is three columns (two of settings cards, then automations), so width is
  // what buys layout while height only buys empty space: the tallest settings
  // column is about 400px. The old 1180 x 1236 was the opposite of both, and on a
  // desktop it stacked the columns while most of the screen sat empty.
  //
  // Height is capped rather than filled so the automations column can grow
  // DOWNWARD into its own scroll (see the column page below) instead of making
  // the whole modal taller as rows are added. A FIXED height also keeps the
  // modal stable as the user navigates between columns of differing content
  // height, rather than resizing and re-centering on every rail click.
  //
  // The maximize toggle STAYS, against the design's "always full window". That
  // decision was reasoned from a one-column settings pane needing about 814px of
  // the 919px the strip gives; the page is three columns now and its tallest
  // settings column is about 400px, so filling the strip buys empty space. The
  // toggle is how someone gets the full strip when they want it.
  // Height is sized to the TALLEST column page so nothing scrolls by default,
  // and so the space above the first card matches the space below the last.
  //
  // The tallest page is a PLAN-permission column with Start an agent on: its
  // Agent card carries the Plan approval and After Plan Mode row. Measured on
  // Planning at the 2000px width, where the px cap is the only one that can
  // bind (after that row moved its descriptions into info tips and the
  // conversation row became one line): General 250 + Agent 317 + Sessions 243,
  // plus the two 24px gaps, is 858px of settings content, which with the body's
  // own 28px top and bottom needs a 914px scroll area. At 1120 the scroll area
  // was 917px, so 1117 fits exactly, and 1160 keeps headroom for a theme with
  // taller type or wider fonts (Linux CI's are wider than Segoe UI at the same
  // width). Leftover slack lands BELOW the cards, so any excess shows up as a
  // bottom gap wider than the top one.
  //
  // Re-measure this when a settings card gains a field, and measure a
  // plan-permission column, not the first one to hand. A description can
  // wrap by width, but the px cap only binds at viewports over 1227px tall,
  // and every such viewport is wide enough for the 2000px cap, so the width it
  // was measured at is the width it runs at. `88vh` still wins on a short
  // display, where a modal taller than the viewport is the wrong answer
  // whatever the content wants. `tests/ui/board-manager-dialog.spec.ts` pins
  // both halves: no overflow on a tall display, overflow on a short one.
  //
  // FIXED rather than `h-auto` + `max-h`, which is the original decision and
  // still holds: a height that tracks content makes the modal resize and
  // re-centre every time the rail moves between columns of different length.
  const windowedClass = 'w-[min(2000px,92vw)] max-w-[95vw] h-[min(1160px,88vh)]';
  const { dialogClassName, backdropPositionClass, backdropClassName, contentRadiusClass } =
    maximizedDialogLayout(isMaximized, windowedClass);

  const activePosition = laneOrder.indexOf(activeId) + 1;

  // Disabled-section explanation strings (preserve the exact wording the old
  // native tooltips used, now shown inline).
  const disabledReasonFor = (label: string): string => {
    if (!isTodoOrDone) return t`Turn on "Start an agent here" in the Agent section to enable ${label}.`;
    const roleName = translateText(COLUMN_ROLE_NAMES[draftRole === 'todo' ? 'todo' : 'done']);
    return t`Sessions don't run in ${roleName} columns, so ${label} doesn't apply.`;
  };
  // The Sessions card's own notice. On To Do and Done the section name would
  // only repeat the sentence's first word.
  const sessionsNotice = (): string => {
    if (!isTodoOrDone) return disabledReasonFor(t`Sessions`);
    const terminalName = translateText(COLUMN_ROLE_NAMES[draftRole === 'todo' ? 'todo' : 'done']);
    return t`Sessions don't run in ${terminalName} columns.`;
  };
  // Named once, for the footer's Remove column button.
  const removeTargetName = draft?.name.trim() || t`Untitled`;
  // The Icon field's accessible name, with the icon's name when one is chosen.
  const chosenIconName = draft?.icon ?? '';
  const chooseIconLabel = chosenIconName ? t`Choose icon: ${chosenIconName}` : t`Choose icon`;
  // What the Icon field shows: the chosen icon, else the role's default, else None.
  // A legacy role this build does not know shows as stored.
  const iconRole = draft?.role ?? null;
  const iconRoleName = iconRole === null ? null : Object.hasOwn(COLUMN_ROLE_NAMES, iconRole) ? translateText(COLUMN_ROLE_NAMES[iconRole]) : iconRole;
  const iconText = chosenIconName || (iconRoleName ? t`Default (${iconRoleName})` : t`None`);

  // The automation row being edited, resolved in plain render code rather than
  // an inline IIFE in the JSX: the compiler rules cannot see through an IIFE
  // to tell the dialog's event handlers apart from render.
  const editingColumn = editing ? drafts[editing.columnId] : undefined;
  // The agent the edited row's column runs, for the dialog's turn-end and
  // user-message facts and its name in a disabled reason.
  const editingAgentInfo = editingColumn
    ? agentList.find((agent) => agent.name === (editingColumn.agent_override ?? projectDefaultAgent))
    : undefined;
  const editingRow = editing
    ? rowsForColumn(editing.columnId).find((row) => row.id === editing.rowId)
    : undefined;

  return (
    <>
    <BaseDialog
      onClose={onClose}
      testId="board-manager-dialog"
      className={dialogClassName}
      backdropPositionClass={backdropPositionClass}
      backdropClassName={backdropClassName}
      contentRadiusClass={contentRadiusClass}
      onHeaderDoubleClick={handleToggleMaximized}
      preventBackdropClose
      onBackdropClick={requestCancel}
      // Ctrl+S is the footer's Save. The dialogs this one opens (Edit
      // automation, the profile name prompt, the confirms) are BaseDialogs on
      // top of it, so the key goes to them while they are open.
      save={{ onSave: requestSave, disabled: saving || !hasDirty }}
      header={
        <div className="flex items-center gap-3 px-4 py-2">
          <Settings2 size={14} className="text-fg-muted flex-shrink-0" />
          {/* "Column Manager", which is what the codebase has called this
              surface all along (profile-commands.ts, board-profile-references.ts,
              ProfileBar.tsx, swimlane-slice.ts). Everything in it is a column: a
              profile is a per-column override set, the overview is of columns,
              and an automation belongs to exactly one column. */}
          <h3 className="text-sm font-semibold text-fg flex-1 min-w-0"><Trans>Column Manager</Trans></h3>
          <MaximizeToggleButton isMaximized={isMaximized} onToggle={handleToggleMaximized} />
          <button
            type="button"
            onClick={requestCancel}
            aria-label={t({ message: 'Close', context: 'button' })}
            className="p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors flex-shrink-0"
          >
            <X size={16} />
          </button>
        </div>
      }
      rawBody
      footer={
        // The shared pair, so this dialog and the Edit automation dialog it
        // opens cannot drift apart again. No running unsaved count: Save
        // carries `disabled` until something is dirty, which is the same signal
        // in one fewer place, and the per-column and per-row dots already say
        // WHERE. The discard confirmation enumerates the changes.
        //
        // Save disables rather than relabels while saving, like every other
        // dialog footer: a control must not change shape when pressed.
        //
        // Remove column leads the footer, where the task window keeps its
        // Delete. It was a trash glyph on the selected rail row, too small to
        // read as a button; and the end of the settings column, the other
        // candidate, is out of sight for anyone whose display makes the form
        // scroll. The footer is on screen whatever the form does. Gated the
        // way the rail's structure actions are: never for To Do / Done, never
        // under a profile (structure is singular across profiles), and never
        // on the All columns page, which has no column to remove. `py-1.5`
        // matches Cancel and Save so the footer keeps its height.
        <DialogFooterActions
          onCancel={requestCancel}
          onConfirm={requestSave}
          confirmLabel={t({ message: 'Save', context: 'button' })}
          confirmDisabled={saving || !hasDirty}
          cancelTestId="board-manager-cancel"
          confirmTestId="board-manager-save"
          leading={!isOverview && draft && !isTodoOrDone && !activeProfileId ? (
            <Tooltip label={t`Remove column "${removeTargetName}"`}>
              <button
                type="button"
                onClick={requestRemoveColumn}
                data-testid="board-manager-delete"
                aria-label={t`Remove column "${removeTargetName}"`}
                className="inline-flex items-center gap-2 px-4 py-1.5 text-xs rounded border border-danger/40 text-danger hover:bg-danger/10 hover:border-danger/60 transition-colors"
              >
                <Trash2 size={14} />
                <Trans>Remove column</Trans>
              </button>
            </Tooltip>
          ) : undefined}
        />
      }
    >
      <div className="flex flex-1 min-h-[540px] overflow-hidden">
        <ColumnRail
          rows={railRows}
          activeId={activeId}
          onSelect={setActiveId}
          onSelectOverview={() => setActiveId(ALL_COLUMNS_ID)}
          onReorder={handleRailReorder}
          onAddColumn={addNewDraft}
          structureLocked={activeProfileId !== null}
          profileBar={(
            <ProfileBar
              profiles={profileDrafts}
              activeProfileId={activeProfileId}
              disabled={!boardProfilesLoaded}
              onSelect={setActiveProfileId}
              onNew={() => setProfileNameDialog({ mode: 'new', value: '' })}
              onDuplicate={() => setProfileNameDialog({
                mode: 'duplicate',
                // Persisted and shared through kangentic.json once the user keeps it: English, never translated.
                value: activeProfile ? `${activeProfile.name} copy` : '',
              })}
              onRename={() => setProfileNameDialog({ mode: 'rename', value: activeProfile?.name ?? '' })}
              onDelete={() => {
                if (!activeProfileId) return;
                setProfileDrafts((previous) => previous.filter((profile) => profile.id !== activeProfileId));
                setActiveProfileId(null);
              }}
            />
          )}
        />

        {isOverview || !draft ? (
          <ColumnsOverview rows={overviewRows} onSelect={setActiveId} />
        ) : (
          // `@container` HERE, not only on the scroller below, because a
          // container query resolves against an ANCESTOR container and never
          // against the element that declares one. The scroller declares
          // `@container` for its panes and also carries its own `@[1100px]:`
          // utilities; with no container above it those utilities matched
          // nothing, so `@[1100px]:overflow-hidden` never applied and the outer
          // stayed `overflow-y-auto` with a permanently reserved scrollbar
          // gutter - the 8px that made the page sit off-centre.
          <div className="flex-1 min-w-0 flex flex-col min-h-0 @container">
            <DetailIdentityHeader
              draft={draft}
              position={activePosition}
              total={laneOrder.length}
              profileName={activeProfile?.name ?? null}
            />

            {/* One scrollable form with sticky section headers. `@container`
                lets the section grids lay out by the pane width. A modest bottom
                pad keeps the content off the boundary so sub-pixel rounding does
                not summon a phantom 1px scrollbar. `scrollbar-gutter:stable`
                reserves the scrollbar's width always, so switching between a
                short column and a taller (scrolling) one never shifts the
                content horizontally. */}
            {/* `p-7` on all four sides, and the top inset lives HERE rather than
                on each pane, so the page has ONE number for its margin. It was
                28 left, 36 right, 16 top: the panes carried their own `pt-4`,
                and `scrollbar-gutter: stable` reserved 8px that only ever
                appeared on the right.

                The gutter is dropped from 1100px up. It exists so switching
                between a short column and a taller one cannot shift the content
                sideways, which is a real hazard while THIS element is the
                scroller. From 1100px it is `overflow-hidden` and the two panes
                scroll internally, so it reserved a gutter for a scrollbar that
                can never appear and made the page visibly off-centre. */}
            <div className="flex-1 min-h-0 min-w-0 overflow-y-auto @[1100px]:overflow-hidden p-7 @container [scrollbar-gutter:stable] @[1100px]:[scrollbar-gutter:auto]">
            <div className="flex w-full max-w-[2100px] mx-auto flex-col gap-6 @[1100px]:h-full @[1100px]:min-h-0 @[1100px]:flex-row">
            {/* One of the page's two even halves. It holds a single stacked
                column of cards, so an even split is all it needs - no internal
                gutter to compensate for. */}
            <div className="flex-1 min-w-0 @container @[1100px]:min-h-0 @[1100px]:overflow-y-auto">
            {/* All three settings cards in ONE column, which is what makes the
                page two columns rather than three.

                The width is what buys it: at two even columns a card is about
                835px, past the `@[720px]` its own field grid measures, so
                Agent pairs into Agent | Model and Effort | Permissions and
                General pairs Name | Description and Icon | Color. Three columns
                put a card at 554px, under that threshold, so every field
                stacked one per row and the Agent card ran 492px tall.

                Forcing the pair at 554px was measured and is worse than either:
                the Color swatches wrap to a second row, the "Start an agent
                here" toggle gets squeezed beside a select, and Permissions is
                left orphaned on its own row. That is the same failure design
                pass 13 recorded. */}
            {/* `gap-6` matches the gutter between this pane and the automations
                pane, so cards are separated by ONE distance whichever way they
                sit. At `gap-3` the three stacked cards read as one block with
                hairlines through it rather than as three peers. */}
            <div className="flex flex-col gap-6">
              {/* General is column IDENTITY (name, description, color, icon),
                  which is singular across profiles - editing it under a profile
                  would silently change it for every task on the board. Hidden
                  rather than disabled, so a profile view shows only what it can
                  actually change. */}
              {activeProfileId ? (
                <div className="pt-4">
                  <DisabledSectionNotice reason={t`Name, description, color, and icon are shared by every profile. Switch to Default to edit them.`} />
                </div>
              ) : (
              <SettingsSection section={SECTIONS[0]}>
              <div className={SECTION_GRID_CLASS}>
                <SettingField label={t`Name`} className={SECTION_FULL_SPAN}>
                  <input
                    ref={nameInputRef}
                    type="text"
                    value={draft.name}
                    placeholder={t`Column name`}
                    onChange={(event) => updateDraft((current) => ({ ...current, name: event.target.value }))}
                    onKeyDown={(event) => { if (event.key === 'Enter') requestSave(); }}
                    data-testid="board-manager-name"
                    className="w-full bg-surface-control border border-edge-input rounded px-3 py-1.5 text-sm text-fg-tertiary placeholder-fg-muted focus:outline-none focus:border-accent"
                  />
                </SettingField>

                <SettingField
                  label={t`Description`}
                  className={SECTION_FULL_SPAN}
                >
                  <textarea
                    value={draft.description ?? ''}
                    placeholder={t`What is this column for?`}
                    onChange={(event) => updateDraft((current) => ({ ...current, description: event.target.value }))}
                    rows={1}
                    maxLength={1000}
                    data-testid="board-manager-description"
                    // One row, or two when the text fills two; past that it
                    // scrolls. `field-sizing` sizes it to its text, and the
                    // cap is two lines plus the padding and border. No resize
                    // handle: a dragged height would override the sizing.
                    className="w-full bg-surface-control border border-edge-input rounded px-3 py-1.5 text-sm text-fg-tertiary placeholder-fg-muted focus:outline-none focus:border-accent resize-none [field-sizing:content] max-h-[calc(2lh+0.75rem+2px)]"
                  />
                </SettingField>

                {/* Icon and Color pair on one row (a vertical divider between)
                    when the pane is wide; they stack when it is narrow. `order`
                    puts the filled Icon control first so the divider spacing is
                    even (the color swatches under-fill their cell). */}
                <div className={`${SECTION_FULL_SPAN} flex flex-col @[720px]:flex-row @[720px]:items-start gap-3 @[720px]:gap-6`}>
                  <div className="@[720px]:flex-1 min-w-0 order-3">
                <SettingField label={t`Color`}>
                  <div className="flex gap-2 flex-wrap items-center">
                    {PRESET_COLORS.map((presetColor) => {
                      const selected = draft.color.toLowerCase() === presetColor;
                      return (
                        <button
                          key={presetColor}
                          type="button"
                          onClick={() => {
                            updateDraft((current) => ({ ...current, color: presetColor }));
                            setShowCustomPicker(false);
                          }}
                          aria-label={selected ? t`Color ${presetColor} (selected)` : t`Color ${presetColor}`}
                          className={`w-6 h-6 rounded-full border-2 transition-all duration-200 ${
                            selected ? 'border-white/60 scale-110' : 'border-transparent hover:border-fg-faint'
                          }`}
                          style={{ backgroundColor: presetColor }}
                        />
                      );
                    })}
                    <Tooltip label={t`Custom color`}>
                      <button
                        type="button"
                        onClick={() => setShowCustomPicker((open) => !open)}
                        className={`w-7 h-7 rounded-full border-2 flex items-center justify-center transition-all duration-200 ${
                          !PRESET_COLORS.includes(draft.color.toLowerCase())
                            ? 'border-white/60 scale-110'
                            : showCustomPicker
                              ? 'border-white/60 bg-surface-control'
                              : 'border-edge-input hover:border-fg-muted bg-surface'
                        }`}
                        style={!PRESET_COLORS.includes(draft.color.toLowerCase()) ? { backgroundColor: draft.color } : undefined}
                        aria-label={t`Custom color`}
                      >
                        <Palette size={12} className={!PRESET_COLORS.includes(draft.color.toLowerCase()) ? 'text-white' : 'text-fg-muted'} />
                      </button>
                    </Tooltip>
                  </div>
                  {showCustomPicker && (
                    <div className="mt-3 space-y-2">
                      <HexColorPicker
                        color={draft.color}
                        onChange={(nextColor) => {
                          updateDraft((current) => ({ ...current, color: nextColor }));
                          setHexInput(nextColor);
                        }}
                        className="!w-full"
                      />
                      <input
                        type="text"
                        value={hexInput}
                        onChange={(event) => {
                          const nextValue = event.target.value;
                          setHexInput(nextValue);
                          if (/^#[0-9a-fA-F]{6}$/.test(nextValue)) {
                            updateDraft((current) => ({ ...current, color: nextValue.toLowerCase() }));
                          }
                        }}
                        onBlur={() => {
                          if (!/^#[0-9a-fA-F]{6}$/.test(hexInput)) setHexInput(draft.color);
                        }}
                        aria-label={t`Hex color value`}
                        className="w-full bg-surface-control border border-edge-input rounded px-3 py-1.5 text-sm text-fg-tertiary font-mono focus:outline-none focus:border-accent"
                        placeholder="#000000"
                        maxLength={7}
                      />
                    </div>
                  )}
                </SettingField>
                  </div>
                  <div className="hidden @[720px]:block w-px self-stretch bg-edge/50 order-2" />
                  <div className="@[720px]:flex-1 min-w-0 order-1">
                <SettingField label={t`Icon`}>
                  <button
                    type="button"
                    onClick={() => setShowIconPicker(true)}
                    onPointerEnter={warmIconCatalog}
                    onFocus={warmIconCatalog}
                    data-testid="board-manager-icon"
                    aria-label={chooseIconLabel}
                    className="w-full flex items-center gap-2.5 bg-surface-control border border-edge-input hover:border-fg-faint rounded px-3 py-1.5 transition-colors group"
                  >
                    <div className="flex-shrink-0">
                      {/* SwimlaneIcon resolves the custom icon, then the role default,
                          then a dot, as the board's column header does. It never hands
                          createElement the undefined a two-key Record<SwimlaneRole, ...>
                          yields for a role outside the union, which is React error #130
                          and a blank board through the root ErrorBoundary. */}
                      <SwimlaneIcon swimlane={draft} size={14} dotClassName="w-2.5 h-2.5 rounded-full" />
                    </div>
                    <span className="text-xs text-fg-tertiary flex-1 text-left truncate">
                      {iconText}
                    </span>
                    <ChevronRight size={14} className="text-fg-faint group-hover:text-fg-muted flex-shrink-0" />
                  </button>
                </SettingField>
                  </div>
                </div>

              </div>
              </SettingsSection>
              )}

              <SettingsSection section={SECTIONS[1]}>
              {isTodoOrDone ? (
                <DisabledSectionNotice reason={disabledReasonFor(t`Agent`)} />
              ) : (
                <div className={SECTION_GRID_CLASS}>
                  {/* Auto-spawn leads the section: it gates whether the agent
                      config below is shown, so it comes first. Agent / Model and
                      Effort / Permissions then pair up as two-column rows. */}
                  <div className={SECTION_FULL_SPAN}>
                    <ToggleCard
                      label={t`Start an agent here`}
                      description={t`Start an agent automatically when a task enters this column.`}
                      checked={draft.auto_spawn}
                      onChange={(next) => updateDraft((current) => ({ ...current, auto_spawn: next }))}
                    />
                  </div>
                  {draft.auto_spawn && (<>
                  <SettingField
                    label={t`Agent`}
                    hint={draft.agent_override ? (
                      <ResetHint
                        tip={t`Reset to project setting`}
                        onClick={() => {
                          updateDraft((current) => {
                            let nextPermission = current.permission_mode;
                            if (current.permission_mode) {
                              const newDefault = getAgentDefaultPermission(agentList, projectDefaultAgent);
                              if (newDefault !== current.permission_mode) nextPermission = newDefault;
                            }
                            return {
                              ...current,
                              agent_override: null,
                              permission_mode: nextPermission,
                              plan_approval: planApprovalForAgent(agentList, projectDefaultAgent, current.plan_approval),
                            };
                          });
                        }}
                      />
                    ) : undefined}
                  >
                    <Combobox
                      value={draft.agent_override ?? ''}
                      onChange={(nextValue) => {
                        const nextAgent = nextValue || null;
                        updateDraft((current) => {
                          let nextPermission = current.permission_mode;
                          if (current.permission_mode) {
                            const resolved = resolvePermissionForAgent(agentList, nextAgent ?? projectDefaultAgent, current.permission_mode);
                            if (resolved !== current.permission_mode) nextPermission = resolved;
                          }
                          // An agent that cannot approve plans leaves them to
                          // the user, so the column's value follows.
                          return {
                            ...current,
                            agent_override: nextAgent,
                            permission_mode: nextPermission,
                            plan_approval: planApprovalForAgent(agentList, nextAgent ?? projectDefaultAgent, current.plan_approval),
                          };
                        });
                      }}
                      options={agentList
                        .filter((entry) => entry.found)
                        .map((entry) => ({ value: entry.name, label: entry.displayName ?? entry.name }))}
                      placeholder={projectDefaultAgentLabel}
                      testId="column-agent-override"
                    />
                  </SettingField>

                  {supportsModelOverride && (
                    <SettingField
                      label={t`Model`}
                      hint={draft.model_override ? (
                        <ResetHint
                          tip={projectDefaultModelLabel ? t`Reset to project default` : t`Reset to agent default`}
                          onClick={() => updateDraft((current) => ({ ...current, model_override: null }))}
                        />
                      ) : undefined}
                    >
                      <div>
                        <ModelCombobox
                          value={draft.model_override ?? ''}
                          onChange={(nextValue) => updateDraft((current) => ({ ...current, model_override: nextValue }))}
                          availableModels={discoveredModels}
                          placeholder={projectDefaultModelLabel ?? t`Agent default`}
                          placeholderVariant={projectDefaultModelLabel ? 'resolved' : 'muted'}
                          testId="column-model-override"
                          onOpen={() => useConfigStore.getState().rescanModels()}
                          contextWindows={modelContextWindows}
                          modelDisplayNames={modelDisplayNames}
                          modelAliases={modelAliases}
                        />
                      </div>
                    </SettingField>
                  )}

                  {effortLevels.length > 0 && (
                    <SettingField
                      label={t`Effort`}
                      hint={draft.effort_override ? (
                        <ResetHint
                          tip={projectDefaultEffort ? t`Reset to project default` : t`Reset to agent default`}
                          onClick={() => updateDraft((current) => ({ ...current, effort_override: null }))}
                        />
                      ) : undefined}
                    >
                      <Combobox
                        value={draft.effort_override ?? ''}
                        onChange={(nextValue) => updateDraft((current) => ({ ...current, effort_override: nextValue || null }))}
                        options={effortLevels.map((level) => ({ value: level, label: level }))}
                        placeholder={projectDefaultEffort ?? t`Agent default`}
                        placeholderVariant={projectDefaultEffort ? 'resolved' : 'muted'}
                        testId="column-effort-override"
                      />
                    </SettingField>
                  )}

                  <SettingField
                    label={t`Permissions`}
                    hint={draft.permission_mode ? (
                      <ResetHint
                        tip={t`Reset to project setting`}
                        onClick={() => updateDraft((current) => ({ ...current, permission_mode: null }))}
                      />
                    ) : undefined}
                  >
                    <Combobox
                      value={draft.permission_mode ?? ''}
                      onChange={(nextValue) => updateDraft((current) => ({
                        ...current,
                        permission_mode: nextValue ? (nextValue as PermissionMode) : null,
                      }))}
                      options={agentPermissions.map((entry) => ({ value: entry.mode, label: entry.label }))}
                      placeholder={getPermissionLabel(agentPermissions, globalPermissionMode)}
                      testId="column-permission-mode"
                    />
                  </SettingField>

                  {/* What happens when the agent exits plan mode, then where the
                      task goes. Both show only for a plan column; their
                      explanations sit behind the info icons, so the row stays
                      one line. */}
                  {draft.permission_mode === 'plan' && (<>
                    <SettingField label={t`Plan approval`} info={t`Whether you approve each plan or Kangentic does. A workflow task can override it for itself.`}>
                      <SegmentedControl
                        options={planApprovalOptions}
                        // An agent that cannot approve plans always waits for
                        // the user, whatever a teammate's kangentic.json says.
                        value={planApprovalForAgent(agentList, effectiveAgent, draft.plan_approval)}
                        onChange={(next) => updateDraft((current) => ({ ...current, plan_approval: next }))}
                        fullWidth
                        ariaLabel={t`Plan approval`}
                        testId="column-plan-approval"
                      />
                    </SettingField>
                    <SettingField label={t`After Plan Mode`} info={t`Where the task goes when the agent exits Plan mode.`}>
                      {/* The column itself means "stay", stored as no target,
                          so a column never points at itself. */}
                      <ColumnPicker
                        testId="plan-exit-target"
                        ariaLabel={t`After Plan Mode`}
                        value={draft.plan_exit_target_id ?? draft.id}
                        columns={planExitChoices(laneOrder, drafts, draft, newDraftIds)}
                        onChange={(next) => updateDraft((current) => ({
                          ...current,
                          plan_exit_target_id: next === current.id ? null : next,
                        }))}
                      />
                    </SettingField>
                  </>)}
                  </>)}
                </div>
              )}
              </SettingsSection>

              <SettingsSection section={SECTIONS[2]}>
              {sessionsRunHere ? (
                <div className={SECTION_GRID_CLASS}>
                    {/* Leads the card: what the agent ARRIVES with, then which
                        session it continues. The TITLE carries the condition,
                        because the setting does nothing at all unless a move
                        changes the agent, and a title that read as unconditional
                        was the whole confusion. The description then spends
                        itself on the example and on what OFF does, which is what
                        the reader is deciding between. */}
                    <div className={SECTION_FULL_SPAN}>
                      <ToggleCard
                        label={t`Hand off context when the agent changes`}
                        description={t`The new agent picks up the previous agent's conversation instead of starting from the task description.`}
                        checked={draft.handoff_context}
                        onChange={(next) => updateDraft((current) => ({ ...current, handoff_context: next }))}
                        info={`${t`When a task enters this column and the assigned agent differs from the one that ran in the previous column, Kangentic injects the previous session's transcript as the first message, so the new agent continues with full context instead of starting from the task description alone.`}\n\n${t`Same-agent moves (e.g. Claude to Claude) resume natively via the agent's own session id and ignore this setting.`}`}
                      />
                    </div>

                    {/* The same row shape as the switch above, so the card reads
                        as one list. The line says what each option does; why a
                        column would want its own conversation is in the info
                        tip, which names the default. */}
                    <div className={SECTION_FULL_SPAN}>
                      <ChoiceCard
                        label={t`Which conversation this column uses`}
                        description={t`Main continues the task's conversation, and Isolated starts a new one on every entry.`}
                        info={t`Columns share the task's main conversation unless you give this one its own. An isolated column starts a new conversation on every entry, which suits a code review or any pass that should not inherit the work before it.`}
                        options={sessionTargetOptions()}
                        value={draft.session_target ?? 'main'}
                        onChange={(next) => updateDraft((current) => ({
                          ...current,
                          session_target: next,
                          // Snap the spawn policy to the sensible default for the
                          // chosen track. The rule is shared with the MCP column
                          // handlers so the two writers cannot drift; see
                          // src/shared/sessions/session-track.ts for why it lives there.
                          //
                          // This control no longer OFFERS the spawn strategy, but it
                          // still has to write it. Both columns are NOT NULL with a
                          // literal DEFAULT, so a stored lane always carries a
                          // concrete strategy and `resolveForceFresh`'s fallback
                          // never evaluates: leaving it untouched would strand an
                          // isolated column on `create_or_resume`, which resumes the
                          // previous pass instead of starting a fresh one.
                          session_spawn_strategy: snapSpawnStrategyToTarget(
                            current.session_target,
                            next,
                            current.session_spawn_strategy,
                          ),
                        }))}
                        testId="column-session-target"
                      />
                    </div>

                    {/* On or off, not a number: a column either works one task at
                        a time or it does not. `max_agents` stays a number so a
                        later choice of limit needs no migration. Off is null.
                        Every profile shares it, as they share Plan approval, so
                        it cannot change while one is selected. */}
                    <div className={SECTION_FULL_SPAN}>
                      <ToggleCard
                        label={t`Run one agent in this column at a time`}
                        description={t`Other tasks wait below it and start from the top down.`}
                        info={t`Counts tasks whose agent is working or waiting on you. Max concurrent sessions in Settings still applies.`}
                        disabled={activeProfileId !== null}
                        checked={draft.max_agents !== null}
                        onChange={(next) => updateDraft((current) => ({ ...current, max_agents: next ? 1 : null }))}
                        testId="column-one-at-a-time"
                      />
                    </div>

                {/* Two controls are gone from this card, each for its own reason.
                    The message field is a `send_message` automation now, and the
                    migration moved every existing one across, so nobody arrives
                    at an empty field wondering where it went.
                    `session_spawn_strategy` is no longer OFFERED: `resolveForceFresh`
                    already derives it (isolated to fresh, main to resume), so the
                    override only reached two corners, and one of them
                    (main + always-spawn-new) RETIRES the task's session on entry,
                    losing everything the earlier columns did. The engine still
                    READS the column value, so a `kangentic.json` hand edit keeps
                    the persistent-isolated-track escape hatch. Neither leaves a
                    note in its place: standing copy explaining a one-time change
                    is paid on every open and learned once. */}
                </div>
              ) : <DisabledSectionNotice reason={sessionsNotice()} />}
              </SettingsSection>
            </div>
            </div>

            {/* The fourth section, on the right because a row carries a name, a
                type, a sentence and three controls and needs the width.

                SIDE BY SIDE (from 1100px) it is one of two EVEN halves, both
                `flex-1`. The width is not for the rows, which are a fixed
                amount of content: it is what puts the settings cards past the
                `@[720px]` their field grids measure, so Agent and General pair
                their fields instead of stacking them one per row.

                It used to clamp instead (`w-[clamp(340px,26%,520px)]`), which
                left it visibly narrower than the settings beside it for no gain
                the layout could show.

                STACKED (below 1100px) it takes the full width, because nothing
                is competing for it. It used to carry a `max-w-[680px]` that
                `@[1100px]:max-w-none` cleared, so that cap applied in the
                stacked case ALONE and left the card ending short of the
                settings cards above it, with dead space down its right edge. */}
            <div className="w-full shrink-0 @[1100px]:flex-1 @[1100px]:w-auto @[1100px]:min-w-0 @[1100px]:shrink @[1100px]:min-h-0 @[1100px]:overflow-y-auto">
              <AutomationsPane
                column={draft}
                reportsTurnEnd={effectiveAgentInfo?.reportsTurnEnd}
                reportsUserMessages={effectiveAgentInfo?.reportsUserMessages}
                drafts={rowsForColumn(draft.id)}
                readOnly={activeProfileId !== null}
                isDirty={(row) => {
                  const before = (automationOriginals[draft.id] ?? []).find((candidate) => candidate.id === row.id);
                  return !before || isColumnDirty([before], [row]);
                }}
                onAdd={(trigger, anchor) => setPickerOpenFor({ columnId: draft.id, trigger, anchor })}
                onEdit={(row) => setEditing({ columnId: draft.id, rowId: row.id, isNew: false })}
                onDelete={(row) => mutateRows(draft.id, (rows) => removeRow(rows, row.id))}
                onToggle={(row, enabled) => mutateRows(draft.id, (rows) => setRowEnabled(rows, row.id, enabled))}
                onReorder={(id, trigger, index) => mutateRows(draft.id, (rows) => moveRow(rows, id, trigger, index))}
                // Only where an agent starts: a first message needs a first agent.
                firstMessage={sessionsRunHere ? {
                  enabled: draft.first_message_enabled !== false,
                  message: draft.first_message ?? null,
                  filter: draft.first_message_filter ?? null,
                  condition: draft.first_message_condition ?? null,
                  dirty: (draft.first_message_enabled !== false) !== (originals[draft.id]?.first_message_enabled !== false)
                    || (draft.first_message ?? null) !== (originals[draft.id]?.first_message ?? null)
                    || taskFilterToJson(draft.first_message_filter) !== taskFilterToJson(originals[draft.id]?.first_message_filter)
                    || normalizeFirstMessageCondition(draft.first_message_condition) !== normalizeFirstMessageCondition(originals[draft.id]?.first_message_condition),
                  onEdit: () => setEditingFirstMessageFor(draft.id),
                  onToggle: (enabled) => setColumnFirstMessage(draft.id, { first_message_enabled: enabled }),
                  onReset: () => setColumnFirstMessage(draft.id, { first_message: null }),
                } : undefined}
              />
            </div>
            </div>
            </div>
          </div>
        )}
      </div>
    </BaseDialog>

      {pickerOpenFor && (
        <AddAutomationPicker
          anchor={pickerOpenFor.anchor}
          // The DRAFT, not the saved swimlane. Turning "Start an agent here"
          // off has to disable the Send message option in the same breath, the
          // way it disables the row's own switch: reading the saved row left
          // the picker offering a type the column could no longer run until
          // Save, which is the one moment the user is deciding what to add.
          column={drafts[pickerOpenFor.columnId] ?? draft!}
          trigger={pickerOpenFor.trigger}
          otherColumns={laneOrder
            .filter((id) => id !== pickerOpenFor.columnId && drafts[id])
            .map((id) => ({ column: drafts[id]!, drafts: rowsForColumn(id) }))
            .filter((entry) => entry.drafts.length > 0)}
          onPickType={(type: AutomationType) => {
            const created = makeNewAutomation(type, pickerOpenFor.trigger);
            mutateRows(pickerOpenFor.columnId, (rows) => appendRow(rows, created));
            // Opens straight into the dialog with the name selected: the picker
            // adds a row before it has a real name, and leaving one behind
            // called "New webhook" is the failure this avoids.
            setEditing({ columnId: pickerOpenFor.columnId, rowId: created.id, isNew: true });
            setPickerOpenFor(null);
          }}
          onPickCopy={(source: AutomationDraft) => {
            const copied = copyAutomation(
              source,
              // The group whose "Add automation" button opened this picker, NOT
              // the source row's own trigger. The copy list spans both groups
              // and labels each candidate with its trigger, so copying an
              // "On enter" row from the "On exit" Add button is a normal thing
              // to do; taking `source.trigger` landed it back in On enter.
              pickerOpenFor.trigger,
              takenNamesFor(rowsForColumn(pickerOpenFor.columnId)),
            );
            mutateRows(pickerOpenFor.columnId, (rows) => appendRow(rows, copied));
            setPickerOpenFor(null);
          }}
          onClose={() => setPickerOpenFor(null)}
        />
      )}

      {editing && editingColumn && editingRow && (
        <EditAutomationDialog
          key={editing.rowId}
          draft={editingRow}
          column={editingColumn}
          reportsTurnEnd={editingAgentInfo?.reportsTurnEnd}
          reportsUserMessages={editingAgentInfo?.reportsUserMessages}
          columns={laneOrder
            .filter((id) => id !== editing.columnId)
            .flatMap((id) => {
              const lane = drafts[id];
              return lane && lane.name.trim() !== ''
                ? [{ value: lane.name, name: lane.name, color: lane.color, icon: lane.icon, role: lane.role }]
                : [];
            })}
          automationAgentReady={automationAgentReady(agentList, globalConfig.automation, true)}
          onOpenAutomationSettings={() => {
            const store = useConfigStore.getState();
            store.setLastSettingsTab('workflows');
            store.setSettingsOpen(true);
          }}
          isNew={editing.isNew}
          takenNames={takenNamesFor(rowsForColumn(editing.columnId), editing.rowId)}
          templatePicker={AutomationTemplateVariablePicker}
          onDone={(next) => {
            mutateRows(editing.columnId, (rows) => replaceRow(rows, next));
            setEditing(null);
          }}
          onCancel={() => {
            // Cancelling a row the picker just added removes it, so a
            // half-built automation never survives the dialog.
            if (editing.isNew) mutateRows(editing.columnId, (rows) => removeRow(rows, editing.rowId));
            setEditing(null);
          }}
        />
      )}

      {editingFirstMessageFor !== null && drafts[editingFirstMessageFor] && (
        <FirstMessageDialog
          message={drafts[editingFirstMessageFor]?.first_message ?? null}
          filter={drafts[editingFirstMessageFor]?.first_message_filter ?? null}
          condition={drafts[editingFirstMessageFor]?.first_message_condition ?? null}
          automationAgentReady={automationAgentReady(agentList, globalConfig.automation, true)}
          onOpenAutomationSettings={() => {
            const store = useConfigStore.getState();
            store.setLastSettingsTab('workflows');
            store.setSettingsOpen(true);
          }}
          templatePicker={AutomationTemplateVariablePicker}
          onDone={(edit) => {
            setColumnFirstMessage(editingFirstMessageFor, { first_message: edit.message, first_message_filter: edit.filter, first_message_condition: edit.condition });
            setEditingFirstMessageFor(null);
          }}
          onCancel={() => setEditingFirstMessageFor(null)}
        />
      )}

      {showIconPicker && draft && (
        <IconPickerDialog
          selectedIcon={draft.icon}
          accentColor={draft.color}
          usedIcons={usedIcons}
          onSelect={(nextIcon) => {
            updateDraft((current) => ({ ...current, icon: nextIcon }));
            setShowIconPicker(false);
          }}
          onClose={() => setShowIconPicker(false)}
        />
      )}

      {profileNameDialog && (
        <ProfileNameDialog
          mode={profileNameDialog.mode}
          value={profileNameDialog.value}
          existingNames={profileDrafts
            .filter((profile) => profileNameDialog.mode !== 'rename' || profile.id !== activeProfileId)
            .map((profile) => profile.name)}
          // New starts with no overrides, so every column resolves to the
          // board's own settings - the synthetic "Default". Duplicate inherits
          // from the profile it is copying.
          sourceName={profileNameDialog.mode === 'duplicate' && activeProfile ? activeProfile.name : t({ message: 'Default', context: 'board profile' })}
          onChange={(value) => setProfileNameDialog((previous) => (previous ? { ...previous, value } : previous))}
          onCancel={() => setProfileNameDialog(null)}
          onConfirm={(name) => {
            const { mode } = profileNameDialog;
            if (mode === 'rename') {
              setProfileDrafts((previous) => previous.map((profile) => (
                profile.id === activeProfileId ? { ...profile, name } : profile
              )));
            } else {
              // Duplicate seeds from the active profile's deltas; New starts
              // empty, meaning every column inherits its own settings until the
              // user overrides one. Both get a fresh uuid so `tasks.profile_id`
              // on other machines keeps pointing at the original.
              const seed = mode === 'duplicate' && activeProfile
                ? (structuredClone(activeProfile.columns) as BoardProfile['columns'])
                : {};
              const created: BoardProfile = { id: crypto.randomUUID(), name, columns: seed };
              setProfileDrafts((previous) => [...previous, created]);
              setActiveProfileId(created.id);
            }
            setProfileNameDialog(null);
          }}
        />
      )}

      {confirmDeleteId && drafts[confirmDeleteId] && (
        <ConfirmDialog
          title={t`Remove column`}
          // The body is the column and nothing else. The footer button that
          // opened this says "Remove column" with no name, so this is where the
          // target is spelled out, and it is drawn the way its rail row is so
          // there is nothing to cross-reference. No lead-in, no "are you sure",
          // no consequences: the automations leaving with the column is a
          // kangentic.json change that gets committed and reviewed, and the
          // toast right after says the removal waits for Save. Read from
          // `confirmDeleteId`, never `activeId`, so the modal always names what
          // it deletes (the same concern that gates `columnCycleEnabled`).
          message={(
            <RemoveColumnTarget
              column={drafts[confirmDeleteId]}
              position={laneOrder.indexOf(confirmDeleteId) + 1}
              total={laneOrder.length}
            />
          )}
          confirmLabel={t`Remove`}
          variant="danger"
          onConfirm={handleDeletePersisted}
          onCancel={() => setConfirmDeleteId(null)}
        />
      )}

      {showCancelConfirm && (
        <ConfirmDialog
          title={t`Discard unsaved changes?`}
          variant="warning"
          confirmLabel={t`Discard`}
          cancelLabel={t`Keep editing`}
          message={
            <div className="space-y-2.5">
              {dirtyIds.length > 0 && (
                <>
                  <p><Trans>Closing now will discard unsaved changes in:</Trans></p>
                  <ul className="space-y-1">
                    {dirtyIds.map((id) => (
                      <li key={id} className="flex items-baseline gap-2">
                        <span className="text-fg-faint">•</span>
                        <span className="font-medium text-fg-secondary">{drafts[id]?.name?.trim() || t`Untitled column`}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {automationChangeLines.length > 0 && (
                <>
                  <p><Trans>Automations changed on:</Trans></p>
                  <ul className="space-y-1">
                    {automationChangeLines.map((line) => (
                      <li key={line} className="flex items-baseline gap-2">
                        <span className="text-fg-faint">•</span>
                        <span className="font-medium text-fg-secondary">{line}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {pendingDeleteIds.size > 0 && (
                <>
                  <p>{dirtyIds.length > 0 ? t`These columns are staged for removal and will be kept:` : t`These columns are staged for removal. Discarding keeps them:`}</p>
                  <ul className="space-y-1" data-testid="board-manager-staged-removals">
                    {[...pendingDeleteIds].map((id) => (
                      <li key={id} className="flex items-baseline gap-2">
                        <span className="text-fg-faint">•</span>
                        <span className="font-medium text-fg-secondary">{originals[id]?.name?.trim() || t`Untitled column`}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {orderDirty && (
                <p className="text-fg-secondary">
                  {dirtyIds.length > 0 ? t`Column order changes will also be discarded.` : t`Your column order changes will be discarded.`}
                </p>
              )}
              {/* Profile edits live in profileDrafts, never in `drafts`, so without
                  this line a profile-only cancel showed an empty confirm body. */}
              {profilesDirty && (
                <p className="text-fg-secondary">
                  {dirtyIds.length > 0 || pendingDeleteIds.size > 0 || orderDirty
                    ? t`Board Profile changes will also be discarded.`
                    : t`Your Board Profile changes will be discarded.`}
                </p>
              )}
            </div>
          }
          onConfirm={() => {
            setShowCancelConfirm(false);
            onClose();
          }}
          onCancel={() => setShowCancelConfirm(false)}
        />
      )}
    </>
  );
}
