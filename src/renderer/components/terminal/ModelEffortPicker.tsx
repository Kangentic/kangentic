import { useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../stores/board-store';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useKnownModels, useModelAliases, useModelContextWindows, useModelDisplayNames } from '../../hooks/useKnownModels';
import { planModelPickerRows, type ModelDisplayGroup } from '../../../shared/agent/model-id';
import { sessionEffortLevels } from '../../../shared/agent/effort-levels';
import { aliasRowView, modelContextBadgeLabel, modelRowLabel } from '../../utils/format-tokens';
import { resolveEffortDisplay, resolveModelDisplay } from '../../utils/pill-provenance';
import { ContextBarPopover } from './ContextBarPopover';
import { pillForProvenance } from './context-bar-pill';
import { Tooltip } from '../Tooltip';

/**
 * Where a model/effort selection is applied:
 * - `task`: persisted per-task override via `setTaskRuntimeOverride` (board
 *   tasks - live, prespawn, and default-agent tasks).
 * - `session`: best-effort live inject into a transient (command-terminal)
 *   session via `onInject`. No task row, no DB persistence, no swimlane
 *   fallback.
 */
export type ModelEffortTarget =
  | { kind: 'task'; taskId: string }
  | {
      kind: 'session';
      sessionId: string;
      onInject: (patch: { model?: string | null; effort?: string | null }) => void;
    };

interface ModelEffortPickerProps {
  target: ModelEffortTarget;
  /** Agent name used to resolve `AgentCapabilities` (models / effortLevels / supportsModelOverride). */
  agent: string | null;
  /** Live model display name when the agent is running. Pre-spawn callers pass null. */
  liveModelName?: string | null;
  /** Live model ID for option matching (the canonical CLI value, e.g. `claude-opus-4-7`). */
  liveModelId?: string | null;
  /** Live effort tier when reported by the agent. Pre-spawn callers pass null. */
  liveEffort?: string | null;
  /**
   * True once a live telemetry snapshot has been parsed for this session. A
   * spawn seeds `liveModelName` from the `--model` flag before any telemetry
   * arrives, so this is what separates a confirmed model from a configured one.
   * Pre-spawn callers leave it false: nothing is running, so nothing is live.
   */
  telemetryLanded?: boolean;
  /**
   * `live`: hide the effort pill when no current value (matches today's
   * ContextBar behaviour - hiding agent state we don't have).
   * `prespawn`: always show pills when their capability is supported, with
   * `Default` placeholders so the user can pick before first spawn.
   */
  mode: 'live' | 'prespawn';
}

/**
 * Capability-gated model + effort pill row used by the ContextBar (live,
 * task + transient session) and PreSpawnContextBar (pre-spawn). All gating is
 * via `AgentCapabilities` flags exposed by the adapter - no agent-name
 * branching in the renderer.
 *
 * Task targets call the existing `setTaskRuntimeOverride` store action (the
 * IPC handler short-circuits to `mode: 'persisted'` when there's no live
 * session, so the same path works for live and pre-spawn writes). Session
 * targets call `onInject`, which best-effort injects the slash command into a
 * transient PTY with no persistence.
 */
export function ModelEffortPicker({
  target,
  agent,
  liveModelName = null,
  liveModelId = null,
  liveEffort = null,
  telemetryLanded = false,
  mode,
}: ModelEffortPickerProps) {
  const { t } = useLingui();
  const taskId = target.kind === 'task' ? target.taskId : null;
  const task = useBoardStore((s) => (taskId ? s.tasks.find((t) => t.id === taskId) ?? null : null));
  const swimlaneModelOverride = useBoardStore((s) =>
    task ? s.swimlanes.find((lane) => lane.id === task.swimlane_id)?.model_override ?? null : null,
  );
  const swimlaneEffortOverride = useBoardStore((s) =>
    task ? s.swimlanes.find((lane) => lane.id === task.swimlane_id)?.effort_override ?? null : null,
  );
  const setTaskRuntimeOverride = useBoardStore((s) => s.setTaskRuntimeOverride);
  // Project-level default: the tier below the swimlane and above the CLI
  // default. Falls through into the pill display and the popover's
  // clear-to-default row so the picker never shows the generic "Default"
  // placeholder when the project actually has a preferred model/effort.
  const currentProject = useProjectStore((s) => s.currentProject);
  const projectDefaultModel = currentProject?.default_model ?? null;
  const projectDefaultEffort = currentProject?.default_effort ?? null;
  const agentCapabilities = useConfigStore(
    (s) => s.agentList.find((a) => a.name === agent)?.capabilities,
  );
  // Pull the model list from the shared cache so the popover stays in sync
  // with the New Task Advanced section + column manager, and learns any model
  // the user invokes live.
  const modelOptions = useKnownModels(agent);
  const modelAliases = useModelAliases(agent);
  const modelContextWindows = useModelContextWindows(agent);
  const modelDisplayNames = useModelDisplayNames(agent);

  // The same layout the model combobox uses (planModelPickerRows): floating
  // aliases first, then any current version no alias covers, then one
  // collapsed section with every specific version - [1m] variants as a 1M
  // chip, dated pins and superseded generations, and (with aliases) the
  // current versions an alias already runs. Every selectable value stays the
  // exact discovered string. Memoized so a later React.memo on
  // ContextBarPopover would see stable option identities.
  const { aliasOptionsForPopover, modelOptionsForPopover, pinnedModelOptions } = useMemo(() => {
    const pickerRows = planModelPickerRows(modelOptions, modelAliases);
    const toOption = (group: ModelDisplayGroup) => ({
      value: group.primaryId,
      label: modelRowLabel(group.primaryId, modelDisplayNames),
      oneMillionValue: group.oneMillionId,
      // Context-size badge (shared rule with ModelCombobox): "1M" for a
      // `[1m]`-only row, suppressed behind a selectable `[1m]` chip, else
      // the telemetry-learned window for the base id.
      contextLabel: modelContextBadgeLabel(group, modelContextWindows),
    });
    return {
      aliasOptionsForPopover: pickerRows.aliasRows.map((alias) => ({
        value: alias.id,
        ...aliasRowView(alias, modelAliases, modelDisplayNames),
      })),
      modelOptionsForPopover: pickerRows.topGroups.map(toOption),
      pinnedModelOptions: pickerRows.versionRows.map((row) =>
        row.kind === 'group' ? toOption(row.group) : { value: row.id, label: modelRowLabel(row.id, modelDisplayNames) },
      ),
    };
  }, [modelOptions, modelAliases, modelDisplayNames, modelContextWindows]);

  const [openPopover, setOpenPopover] = useState<'model' | 'effort' | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);

  // Task targets need a resolved task row; session targets never have one.
  if (target.kind === 'task' && !task) return null;

  // Apply a selection to whichever target this picker is bound to. Task targets
  // persist via the runtime-override store action; session targets inject live.
  const applyModel = (value: string | null) => {
    setOpenPopover(null);
    if (target.kind === 'task') {
      setTaskRuntimeOverride(target.taskId, { model: value });
    } else {
      target.onInject({ model: value });
    }
  };
  const applyEffort = (value: string | null) => {
    setOpenPopover(null);
    if (target.kind === 'task') {
      setTaskRuntimeOverride(target.taskId, { effort: value });
    } else {
      target.onInject({ effort: value });
    }
  };

  const taskModelOverride = task?.model_override ?? null;
  const taskEffortOverride = task?.effort_override ?? null;
  // An agent whose session takes the model's own levels offers the levels of
  // the model the session runs on (or would run on), not an agent-wide list.
  const sessionModel = liveModelId ?? taskModelOverride ?? swimlaneModelOverride ?? projectDefaultModel;
  const effortOptions = sessionEffortLevels(agentCapabilities, sessionModel);
  const supportsModel = !!agentCapabilities?.supportsModelOverride
    && (modelOptions.length > 0 || modelAliases.length > 0);
  const supportsEffort = effortOptions.length > 0;
  // Effort fallback chain: live status (truth) -> task override -> swimlane
  // override -> project default. It covers the window before the agent's first
  // status write, where a configured tier is the best answer available. What it
  // lacked was any way to say WHICH tier answered, so a configured value
  // rendered as confidently as telemetry. `isLive` below carries that and drives
  // the pill styling. (A model with no effort levels is handled separately, by
  // hiding the pill outright - see `agentReportsNoEffort`.)
  const effortDisplay = resolveEffortDisplay({
    liveEffort,
    taskEffortOverride,
    swimlaneEffortOverride,
    projectDefaultEffort,
  });
  const effectiveEffort = effortDisplay.value;

  // Display labels:
  // - live mode: existing behavior (live > overrides; effort pill suppressed when null)
  // - prespawn: show overrides falling through to "Default" so users can click to pick
  // An override is humanized the same way as the popover rows for
  // consistency; the live telemetry name is already human-readable and wins.
  const modelDisplay = resolveModelDisplay({
    liveModelName,
    telemetryLanded,
    taskModelOverride,
    swimlaneModelOverride,
    projectDefaultModel,
  });
  const modelLabel = modelDisplay.value === null
    ? t({ message: 'Default', context: 'Default value' })
    : liveModelName != null
      ? modelDisplay.value
      : modelRowLabel(modelDisplay.value, modelDisplayNames);
  // A snapshot arrived and carried no effort: this model has no effort levels at
  // all (Claude Code omits the field per-model), so there is nothing to report
  // and nothing the picker could apply to THIS session. Hide it rather than
  // offer a control that cannot act, or print a configured tier that has no
  // meaning here. Derived from telemetry, never from a model list of our own.
  const agentReportsNoEffort = mode === 'live' && telemetryLanded && liveEffort == null;
  const showModelTrigger = supportsModel;
  const showEffortTrigger = supportsEffort && !agentReportsNoEffort
    && (mode === 'prespawn' || effectiveEffort != null);
  const effortLabel = effectiveEffort ?? t({ message: 'Default', context: 'Default value' });

  // Marking provenance is a LIVE-bar concern: the defect is a running agent's
  // bar reading as telemetry when it is not. PreSpawnContextBar has no session,
  // no cost, no tokens and no context meter, so nothing there can be mistaken
  // for telemetry - marking its pills would be noise on a surface with no bug
  // (and would sit oddly beside its solid agent and profile pills). In prespawn
  // both pills render exactly as they always have.
  const markProvenance = mode === 'live';
  const modelConfirmed = !markProvenance || modelDisplay.isLive;
  const effortConfirmed = !markProvenance || effortDisplay.isLive;
  const modelSource = markProvenance ? (modelDisplay.isLive ? 'live' : 'configured') : undefined;
  const effortSource = markProvenance ? (effortDisplay.isLive ? 'live' : 'configured') : undefined;

  // Copy for an unconfirmed value. Only one case reaches here now: no snapshot
  // has arrived yet, which is transient and resolves on its own. A model with no
  // effort levels hides the pill entirely (`agentReportsNoEffort`) rather than
  // explaining a value that does not apply. Each tip is one whole message, the
  // provisional sentences included, so no translation joins pieces. A confirmed
  // trigger has no tip: the pill shows its value and its chevron says it opens.
  const modelTriggerTip = modelConfirmed
    ? ''
    : t`Waiting for the agent to report. Showing the model this session was started with. Click to change.`;
  const modelStaticTip = modelConfirmed
    ? t`This agent does not support changing the model from Kangentic`
    : t`Waiting for the agent to report. Showing the model this session was started with. This agent does not support changing it from Kangentic.`;
  const effortTriggerTip = effortConfirmed
    ? ''
    : t`Waiting for the agent to report. Showing your configured default. Click to change.`;
  const effortStaticTip = effortConfirmed
    ? t`This agent does not support changing the effort level from Kangentic`
    : t`Waiting for the agent to report. Showing your configured default. This agent does not support changing it from Kangentic.`;

  // The column/project default the "Use column default" row reverts to, in the
  // same humanized form the option rows use.
  const swimlaneDefaultModelId = swimlaneModelOverride ?? projectDefaultModel;
  const swimlaneDefaultModelLabel = swimlaneDefaultModelId
    ? modelRowLabel(swimlaneDefaultModelId, modelDisplayNames)
    : null;

  // The checkmark shows what the user picked; the pill already shows what is
  // running. So the task's own override wins (an `opus` override checks the
  // Opus alias row even while Opus 5.5 runs); a task following its column or
  // project default checks the "Use column default" row; only when nothing is
  // configured does the live model get the check. A Command Terminal session
  // has no column, so it never checks the footer. The live id may be an alias
  // too: the spawn seeds it from `--model` before telemetry lands.
  const liveModelIsOffered = liveModelId !== null
    && (modelOptions.includes(liveModelId) || modelAliases.some((alias) => alias.id === liveModelId));
  const liveModelMatch = liveModelIsOffered ? liveModelId : null;
  const followsConfiguredDefault = target.kind === 'task' && swimlaneDefaultModelId !== null;
  const currentModelValue = taskModelOverride ?? (followsConfiguredDefault ? null : liveModelMatch);
  // Only a choice the user made opens the collapsed versions section to show
  // its check; a live-only match leaves it collapsed.
  const currentModelIsConfigured = taskModelOverride !== null;
  const currentEffortValue = effectiveEffort ?? null;

  // Pill variant is chosen per-trigger from provenance, so `triggerBase` no
  // longer carries it. Both variants have a border (transparent when live), so
  // a pill flipping provisional -> live on a status update only repaints.
  const triggerBase = 'text-fg-muted inline-flex items-center gap-1';
  const interactiveBase = 'cursor-pointer hover:bg-surface-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-fg-faint';

  return (
    <>
      {showModelTrigger ? (
        <span className="relative inline-flex">
          <Tooltip
            label={modelTriggerTip}
            enabled={openPopover !== 'model'}
          >
            <button
              ref={modelTriggerRef}
              type="button"
              onClick={() => {
                const opening = openPopover !== 'model';
                setOpenPopover(opening ? 'model' : null);
                // Opening: kick off an on-demand rescan so a newly shipped model
                // appears without a restart (non-blocking, throttled in the store).
                if (opening) useConfigStore.getState().rescanModels();
              }}
              className={`${pillForProvenance(modelConfirmed)} ${triggerBase} ${interactiveBase}`}
              data-testid="context-bar-model-trigger"
              data-model-source={modelSource}
            >
              {modelLabel}
              <ChevronDown size={11} className="text-fg-faint flex-shrink-0" />
            </button>
          </Tooltip>
          {openPopover === 'model' && (
            <ContextBarPopover
              triggerRef={modelTriggerRef}
              title={t`Model`}
              aliasOptions={aliasOptionsForPopover}
              options={modelOptionsForPopover}
              pinnedOptions={pinnedModelOptions}
              currentValue={currentModelValue}
              expandToCurrent={currentModelIsConfigured}
              swimlaneDefault={swimlaneModelOverride ?? projectDefaultModel}
              // Humanized the same way as the rows above, so the footer reads
              // "Use column default (Sonnet 5)" rather than the raw CLI id.
              swimlaneDefaultLabel={swimlaneDefaultModelLabel}
              onSelect={applyModel}
              onClose={() => setOpenPopover(null)}
              testId="context-bar-model-popover"
            />
          )}
        </span>
      ) : (
        liveModelName && (
          <Tooltip label={modelStaticTip}>
            <span
              className={`${pillForProvenance(modelConfirmed)} text-fg-muted`}
              data-testid="context-bar-model-static"
              data-model-source={modelSource}
            >
              {liveModelName}
            </span>
          </Tooltip>
        )
      )}
      {showEffortTrigger ? (
        <span className="relative inline-flex">
          <Tooltip
            label={effortTriggerTip}
            enabled={openPopover !== 'effort'}
          >
            <button
              ref={effortTriggerRef}
              type="button"
              onClick={() => setOpenPopover((previous) => (previous === 'effort' ? null : 'effort'))}
              className={`${pillForProvenance(effortConfirmed)} ${triggerBase} ${interactiveBase} text-fg-faint`}
              data-testid="context-bar-effort-trigger"
              data-effort-source={effortSource}
            >
              {effortLabel}
              <ChevronDown size={11} className="flex-shrink-0" />
            </button>
          </Tooltip>
          {openPopover === 'effort' && (
            <ContextBarPopover
              triggerRef={effortTriggerRef}
              title={t`Effort`}
              options={effortOptions.map((value) => ({ value, label: value }))}
              currentValue={currentEffortValue}
              swimlaneDefault={swimlaneEffortOverride ?? projectDefaultEffort}
              onSelect={applyEffort}
              onClose={() => setOpenPopover(null)}
              testId="context-bar-effort-popover"
            />
          )}
        </span>
      ) : (
        !agentReportsNoEffort && effectiveEffort && (
          <Tooltip label={effortStaticTip}>
            <span
              className={`${pillForProvenance(effortConfirmed)} text-fg-faint`}
              data-testid="context-bar-effort-static"
              data-effort-source={effortSource}
            >
              {effectiveEffort}
            </span>
          </Tooltip>
        )
      )}
    </>
  );
}
