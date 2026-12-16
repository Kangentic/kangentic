import { useMemo } from 'react';
import { useLingui } from '@lingui/react/macro';
import { CardRow } from '../settings-card';
import { settingProps } from '../settings-registry';
import { useConfigStore } from '../../../stores/config-store';
import { useAgentCapabilityResolution } from '../../../hooks/useAgentCapabilityResolution';
import { useModelAliases, useModelContextWindows, useModelDisplayNames } from '../../../hooks/useKnownModels';
import { ModelCombobox } from '../../dialogs/ModelCombobox';
import { Combobox } from '../../dialogs/Combobox';
import type { AgentJobChoice } from '../../../../shared/retrieval/answer-agent';
import { effortLevelsForModel } from '../../../../shared/agent/effort-levels';
import { modelRowLabel } from '../../../utils/format-tokens';
import type { AgentDetectionInfo } from '../../../../shared/types';

/** What the rows write: any of the three, null clearing it. */
export interface AnswerAgentPatch {
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
}

export interface AnswerAgentRowsProps {
  /** The current choice (`agentJobChoice`, `automationAgentChoice`, `workflowAgentChoice`). */
  choice: AgentJobChoice;
  /**
   * Which run the choice is for, and so which capabilities decide the Model and
   * Effort rows. `'answer'` (the default): a background answer run, read from the
   * adapter's `answerCapabilities`. `'interactive'`: an agent in a terminal (the
   * Workflow agent), read from the CLI's own `--model` and effort support, as
   * Settings > Agent's Project defaults are.
   */
  capability?: 'answer' | 'interactive';
  /** Installed agents that can do the job (found, and capable of this run): the Agent row's options. */
  capableAgents: AgentDetectionInfo[];
  onChange: (patch: AnswerAgentPatch) => void;
  /** The registry ids the three rows read their label and description from. */
  settingIds: { agent: string; model: string; effort: string };
  /** The prefix of the three controls' test ids (`<prefix>-agent`, `-model`, `-effort`). */
  testIdPrefix: string;
  /**
   * What an unset Agent means, for a choice where unset is a real answer (the Design agent:
   * the task's own agent). Given, the Agent row shows it as its placeholder and can be
   * cleared back to it. Absent, the row asks for a choice and cannot be cleared.
   */
  unsetLabel?: string;
  /**
   * The model the run takes when none is chosen (the Design agent's adapter pick). Given, the
   * Model row shows it as its placeholder and is optional, like Effort's default.
   */
  defaultModel?: string | null;
  /**
   * The effort the run takes when none is chosen (the Design agent's adapter pick), shown as
   * the Effort row's placeholder while the chosen model offers it.
   */
  defaultEffort?: string | null;
}

/**
 * Agent, Model and Effort for an agent chosen once in Settings: the Knowledge
 * Graph's (questions and task summaries), the Automation agent (an automation's
 * Condition) and the Workflow agent (a workflow's planner). One component, so
 * the choices behave the same way: the same three controls as Settings > Agent's
 * Project Defaults and the column manager (Combobox, ModelCombobox, Combobox).
 * The name is from the first two, which are background answer runs; the
 * Workflow agent reuses the rows through `capability: 'interactive'`.
 *
 * No Permissions: the answer runs are read-only by construction, and the
 * Workflow agent launches read-only where its adapter can enforce it and in its
 * own default mode otherwise, so a permission choice would be one the run must
 * ignore. Agent and Model start EMPTY and,
 * where the run takes a model, are both required: nothing spends on an agent
 * nobody chose, and there is no project fallback.
 */
export function AnswerAgentRows({ choice, capability = 'answer', capableAgents, onChange, settingIds, testIdPrefix, unsetLabel, defaultModel = null, defaultEffort = null }: AnswerAgentRowsProps) {
  const { t } = useLingui();
  // The chosen agent: the configured one when it is installed and capable (the
  // caller's `capableAgents`), so a choice the picker cannot offer reads as
  // unset. There is no project fallback.
  const chosen = useMemo(
    () => capableAgents.find((agent) => agent.name === choice.agent) ?? null,
    [capableAgents, choice.agent],
  );
  const chosenName = chosen?.name ?? null;
  // Agents take seconds to detect after launch. Until then a stored choice has no row to show, and
  // the unset label would name the wrong agent.
  const choiceUnread = useConfigStore((state) => !state.agentListLoaded) && choice.agent !== null;
  const { info, models, supportsModelOverride } = useAgentCapabilityResolution(chosenName);
  // The chosen model's own levels when the CLI reports them per model (Droid),
  // else the agent's: the same rule the run applies before passing a level.
  const effortLevels = useMemo(
    () => effortLevelsForModel(info?.capabilities, choice.model),
    [info, choice.model],
  );
  const contextWindows = useModelContextWindows(chosenName);
  const displayNames = useModelDisplayNames(chosenName);
  // The floating aliases (Claude's `haiku`), listed as Latest like every other
  // model picker, so a run set to one follows each new release on its own.
  const modelAliases = useModelAliases(chosenName);
  const interactive = capability === 'interactive';
  // Whether this agent's run takes a model: as the adapter declares it for an
  // answer run, as the CLI reports it for an interactive one. When it does, the
  // model is required: nothing runs on a default nobody chose.
  const takesModel = chosen !== null && (interactive ? supportsModelOverride : chosen.answerCapabilities?.model === true);
  // Effort shows wherever the run passes it on AND the CLI reports levels.
  // Unset runs at the adapter's recommended level (an answer run), the caller's
  // default (the Design agent's) or the CLI's own (any other interactive one),
  // shown as the placeholder, so leaving it alone is a choice the user can see.
  const takesEffort = chosen !== null && (interactive || chosen.answerCapabilities?.effort === true) && effortLevels.length > 0;
  const recommendedEffort = interactive ? defaultEffort : chosen?.answerCapabilities?.defaultEffort;
  const effortDefault = recommendedEffort && effortLevels.includes(recommendedEffort) ? recommendedEffort : null;
  // The default model's name as the picker's row shows it ("Opus"), for the placeholder.
  // The version an alias runs today stays in the picker, so an unset field names
  // only the family and a pick of one version reads as a choice.
  const modelDefault = defaultModel ? modelRowLabel(defaultModel, displayNames) : null;

  return (
    <>
      <CardRow {...settingProps(settingIds.agent)}>
        <Combobox
          value={chosenName ?? ''}
          // A model id and an effort level belong to ONE CLI - Claude's `haiku`
          // means nothing to Codex - so changing the agent clears both rather
          // than carrying a flag the new agent will reject.
          onChange={(next) => onChange({ agent: next === '' ? null : next, model: null, effort: null })}
          options={capableAgents.map((agent) => ({ value: agent.name, label: agent.displayName }))}
          placeholder={choiceUnread ? t`Checking...` : unsetLabel ?? t`Choose an agent`}
          placeholderVariant="muted"
          allowClear={unsetLabel !== undefined}
          testId={`${testIdPrefix}-agent`}
        />
      </CardRow>

      {/* Rendered once the chosen agent's run takes a model, and REQUIRED then:
          there is no "agent default" to fall back on, for the same reason there
          is no default agent. Where unset is a real answer (the Design agent), the
          agent runs on its own model and the row says so. */}
      {takesModel ? (
        <CardRow {...settingProps(settingIds.model)}>
          <ModelCombobox
            value={choice.model ?? ''}
            onChange={(next) => onChange({ model: next === '' ? null : next })}
            availableModels={models}
            placeholder={modelDefault ?? (unsetLabel === undefined ? t`Choose a model` : t`Agent default`)}
            placeholderVariant={modelDefault ? 'resolved' : 'muted'}
            testId={`${testIdPrefix}-model`}
            onOpen={() => useConfigStore.getState().rescanModels()}
            contextWindows={contextWindows}
            modelDisplayNames={displayNames}
            modelAliases={modelAliases}
          />
        </CardRow>
      ) : null}

      {/* Optional, unlike the model: unset runs at the recommended level, shown
          as the placeholder, and clearing a pick returns to it. */}
      {takesEffort ? (
        <CardRow {...settingProps(settingIds.effort)}>
          <Combobox
            value={choice.effort ?? ''}
            onChange={(next) => onChange({ effort: next === '' ? null : next })}
            options={effortLevels.map((level) => ({ value: level, label: level }))}
            placeholder={effortDefault ?? t`Agent default`}
            placeholderVariant={effortDefault ? 'resolved' : 'muted'}
            testId={`${testIdPrefix}-effort`}
          />
        </CardRow>
      ) : null}
    </>
  );
}
