import { Wallpaper } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { HeaderActionButton } from '../../HeaderActionButton';

/**
 * The Artifacts view's button (#1370), in a task's session title bar and in its
 * edit form's: every task has it, and one still in To Do opens on the form.
 */
export function ArtifactsHeaderButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useLingui();
  return (
    <HeaderActionButton
      icon={Wallpaper}
      onClick={onToggle}
      active={open}
      tip={open ? t`Hide artifacts` : t`Show artifacts`}
      keys="taskDetail.toggleArtifacts"
      ariaLabel={t`Toggle artifacts`}
      testId="artifacts-view-toggle"
    />
  );
}
