import { useCallback, useMemo, useState } from 'react';
import { Bot, History, NotebookPen } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import type { AppConfig, ArtifactsOnDone, PermissionMode } from '../../../../shared/types';
import { DEFAULT_PERMISSIONS } from '../../../../shared/types';
import { designAgentChoice, designAgentPermission } from '../../../../shared/artifacts/design-agent-choice';
import { DEFAULT_DESIGN_GUIDE, designGuideText, storedDesignGuide } from '../../../../shared/artifacts/design-guide';
import { useScopedUpdate } from '../shared';
import { SettingsCard, CardChoiceRow, CardRow, CardTile } from '../settings-card';
import { PromptEditorDialog, PromptExpandButton, PromptSetting, type PromptSettingSpec } from './PromptSettingField';
import { settingProps } from '../settings-registry';
import { useConfigStore } from '../../../stores/config-store';
import { Combobox } from '../../dialogs/Combobox';
import { AnswerAgentRows, type AnswerAgentPatch } from './answer-agent-rows';

/**
 * Settings > Artifacts: who designs from the Artifacts view, and what Kangentic keeps of the
 * pages and canvases agents save (#1370).
 *
 * The Design agent card is Agent, Model and Effort like the Workflow agent card, plus
 * Permissions: its session runs in the background, its terminal one click away in the Artifacts
 * view's drawer, and the mode defaults to Bypass (`DESIGN_AGENT_DEFAULT_PERMISSION`) so it rarely
 * stops there to ask. Unset, the task's own agent designs, so the Agent row clears back to that.
 */
export function ArtifactsTab({ globalConfig }: { globalConfig: AppConfig }) {
  const { t } = useLingui();
  const updateGlobal = useScopedUpdate('global');
  const agentList = useConfigStore((state) => state.agentList);
  // Installed agents that reach Kangentic's MCP server, so they can save with kangentic_artifact_save.
  const designCapableAgents = useMemo(
    () => agentList.filter((agent) => agent.found && agent.kangenticMcp !== undefined),
    [agentList],
  );
  const choice = designAgentChoice(globalConfig.artifacts);
  const chosen = designCapableAgents.find((agent) => agent.name === choice.agent) ?? null;
  const permissions = chosen?.permissions ?? DEFAULT_PERMISSIONS;
  const permissionMode = chosen
    ? designAgentPermission(choice.permissionMode, permissions, chosen.defaultPermission)
    : null;
  const updateDesignAgent = useCallback(
    (patch: AnswerAgentPatch & { permissionMode?: PermissionMode | null }) => updateGlobal({ artifacts: { designAgent: patch } }),
    [updateGlobal],
  );

  // The guide as an agent would get it, stored only when it differs from the default.
  const storedGuide = designGuideText(globalConfig.artifacts?.designGuide);
  const saveGuide = useCallback(
    (next: string) => updateGlobal({ artifacts: { designGuide: storedDesignGuide(next) } }),
    [updateGlobal],
  );
  const [guideExpanded, setGuideExpanded] = useState(false);
  const guideSpec: PromptSettingSpec = {
    defaultText: DEFAULT_DESIGN_GUIDE,
    label: t`Design guide`,
    discardMessage: t`Closing now will discard your edits to the design guide.`,
    icon: <NotebookPen size={16} className="text-fg-muted" />,
    testId: 'design-guide',
  };

  // The tab carries the feature's Wallpaper glyph. The Design agent card is Bot, as every agent
  // card is, the guide a notebook and pen (written rules you edit), and the version card is
  // History, as a file's past versions are in Changes.
  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<Bot size={16} />}
        {...settingProps('artifacts.designAgentCard')}
        searchIds={['artifacts.designAgent', 'artifacts.designModel', 'artifacts.designEffort', 'artifacts.designPermission']}
        testId="settings-card-design-agent"
      >
        <AnswerAgentRows
          choice={choice}
          capability="interactive"
          capableAgents={designCapableAgents}
          // A new agent's own permission list decides the mode, so the stored one goes with the old agent.
          onChange={(patch) => updateDesignAgent(patch.agent !== undefined ? { ...patch, permissionMode: null } : patch)}
          settingIds={{ agent: 'artifacts.designAgent', model: 'artifacts.designModel', effort: 'artifacts.designEffort' }}
          testIdPrefix="design-agent-setting"
          unsetLabel={t`Task's agent`}
          defaultModel={chosen?.designModel ?? null}
          defaultEffort={chosen?.designEffort ?? null}
        />
        {chosen && permissionMode ? (
          <CardRow {...settingProps('artifacts.designPermission')}>
            <Combobox
              value={permissionMode}
              onChange={(next) => updateDesignAgent({ permissionMode: next as PermissionMode })}
              options={permissions.map((entry) => ({ value: entry.mode, label: entry.label }))}
              allowClear={false}
              testId="design-agent-setting-permission"
            />
          </CardRow>
        ) : null}
      </SettingsCard>
      <SettingsCard
        icon={<NotebookPen size={16} />}
        {...settingProps('artifacts.designGuide')}
        testId="settings-card-design-guide"
        headerAction={<PromptExpandButton testId={guideSpec.testId} onClick={() => setGuideExpanded(true)} />}
      >
        <CardTile>
          <PromptSetting key={storedGuide} spec={guideSpec} stored={storedGuide} onSave={saveGuide} />
        </CardTile>
      </SettingsCard>
      <SettingsCard
        icon={<History size={16} />}
        label={t`Artifact versions`}
        description={t`The original and every saved version of a task's artifacts.`}
        searchIds={['artifacts.onDone']}
      >
        <CardChoiceRow<ArtifactsOnDone>
          {...settingProps('artifacts.onDone')}
          options={[
            { value: 'keep', label: t({ message: 'Keep', context: 'artifacts on done' }), tip: t`The task's artifacts stay after it is done` },
            { value: 'delete', label: t({ message: 'Delete', context: 'artifacts on done' }), tip: t`Deletes the task's artifacts when it reaches Done` },
          ]}
          value={globalConfig.artifacts?.onDone ?? 'keep'}
          onChange={(value) => updateGlobal({ artifacts: { onDone: value } })}
          testId="artifacts-on-done-choice"
        />
      </SettingsCard>
      {guideExpanded && (
        <PromptEditorDialog
          spec={guideSpec}
          initial={storedGuide}
          onSave={saveGuide}
          onClose={() => setGuideExpanded(false)}
        />
      )}
    </div>
  );
}
