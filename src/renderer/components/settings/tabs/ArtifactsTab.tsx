import { GalleryVerticalEnd } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import type { AppConfig, ArtifactsOnDone } from '../../../../shared/types';
import { useScopedUpdate } from '../shared';
import { SettingsCard, CardChoiceRow } from '../settings-card';
import { settingProps } from '../settings-registry';

/** Settings > Artifacts: what Kangentic keeps of the pages and canvases agents save (#1370). */
export function ArtifactsTab({ globalConfig }: { globalConfig: AppConfig }) {
  const { t } = useLingui();
  const updateGlobal = useScopedUpdate('global');
  // The tab carries the feature's Wallpaper glyph. This card's icon names what it keeps, a stack of versions.
  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<GalleryVerticalEnd size={16} />}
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
    </div>
  );
}
