import { useMemo, useState } from 'react';
import { NotebookPen } from 'lucide-react';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { ArtifactsConfig, DesignGuideEdit } from '../../../../shared/types';
import { DEFAULT_DESIGN_GUIDE_RULES } from '../../../../shared/artifacts/design-guide';
import { guideDiff, storedGuideChanges } from '../../../../shared/artifacts/design-guide-changes';
import { formatTimeAgo } from '../../../lib/datetime';
import { capitalizeFirstWord } from '../../../lib/ipc-error';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { CardTile, SettingsCard } from '../settings-card';
import { settingProps } from '../settings-registry';
import { DesignGuideDialog } from './DesignGuideDialog';
import { PromptExpandButton, ResetToDefaultPill } from './PromptSettingField';

/** Settings > Artifacts > Design guide (#1510): how far the guide is from the default, and the way into it. */
export function DesignGuideCard({ artifacts, onSave }: {
  artifacts: ArtifactsConfig | undefined;
  onSave: (edit: DesignGuideEdit) => void;
}) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const stored = useMemo(() => storedGuideChanges(artifacts), [artifacts]);
  // Counted as the dialog lists them: a change the default has caught up with is not one.
  const entries = useMemo(() => guideDiff(DEFAULT_DESIGN_GUIDE_RULES, stored), [stored]);
  const count = entries.length;
  const latest = entries.reduce<string | null>(
    (newest, entry) => (entry.at !== null && (newest === null || entry.at > newest) ? entry.at : newest),
    null,
  );

  return (
    <>
      <SettingsCard
        icon={<NotebookPen size={16} />}
        {...settingProps('artifacts.designGuide')}
        testId="settings-card-design-guide"
        headerAction={<PromptExpandButton testId="design-guide" onClick={() => setExpanded(true)} />}
      >
        <CardTile>
          <div className="flex min-h-[22px] items-baseline gap-2 leading-[22px]" data-testid="design-guide-summary">
            <span className="text-sm font-medium leading-[22px] text-fg">
              {count === 0 ? <Trans>No changes</Trans> : <Plural value={count} one="# change" other="# changes" />}
            </span>
            {latest !== null && <span className="text-xs leading-[22px] text-fg-muted">{capitalizeFirstWord(formatTimeAgo(latest))}</span>}
          </div>
          {count > 0 && (
            <div className="flex items-center justify-end">
              <ResetToDefaultPill onClick={() => setConfirmReset(true)} testId="design-guide-reset" />
            </div>
          )}
        </CardTile>
      </SettingsCard>
      {expanded && <DesignGuideDialog stored={stored} onSave={onSave} onClose={() => setExpanded(false)} />}
      {confirmReset && (
        <ConfirmDialog
          title={t`Reset the design guide?`}
          message={<Plural value={count} one="This removes your change to it." other="This removes your # changes to it." />}
          variant="danger"
          confirmLabel={t`Reset`}
          testId="design-guide-reset-confirm"
          onConfirm={() => {
            setConfirmReset(false);
            onSave({ opened: stored, changes: [] });
          }}
          onCancel={() => setConfirmReset(false)}
        />
      )}
    </>
  );
}
