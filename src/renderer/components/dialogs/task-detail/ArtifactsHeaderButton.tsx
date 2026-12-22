import { Wallpaper } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useDesignerState, type DesignerState } from '../../artifacts/artifact-agent-state';
import { HeaderActionButton } from '../../HeaderActionButton';
import { IconBadge } from '../../IconBadge';

interface ArtifactsHeaderButtonProps {
  open: boolean;
  onToggle: () => void;
  /** What the task's Designer is doing, or null with none running. */
  designerState: DesignerState | null;
}

/**
 * The Artifacts view's button (#1370), in a task's session title bar and in its
 * edit form's: every task has it, and one still in To Do opens on the form.
 *
 * Its badge is the one place the task's Designer shows its state, with the view open or
 * closed (#1509): green while it works, amber while it waits on you. It never moves, and the
 * tip does not explain it, both by the owner's decision, so the button's name says it instead.
 */
export function ArtifactsHeaderButton({ open, onToggle, designerState }: ArtifactsHeaderButtonProps) {
  const { t } = useLingui();
  return (
    <div className="relative flex-shrink-0">
      <HeaderActionButton
        icon={Wallpaper}
        onClick={onToggle}
        active={open}
        tip={open ? t`Hide artifacts` : t`Show artifacts`}
        keys="taskDetail.toggleArtifacts"
        ariaLabel={designerState === 'working'
          ? t`Toggle artifacts, Designer working`
          : designerState === 'waiting' ? t`Toggle artifacts, Designer waiting` : t`Toggle artifacts`}
        testId="artifacts-view-toggle"
      />
      {designerState !== null && (
        <IconBadge kind={designerState === 'working' ? 'running' : 'attention'} testId="artifacts-designer-state" />
      )}
    </div>
  );
}

/** The same button for a bar that does not read the Designer itself, so only the button re-renders with it. */
export function TaskArtifactsButton({ projectId, taskId, ...button }: Omit<ArtifactsHeaderButtonProps, 'designerState'> & { projectId: string; taskId: string }) {
  return <ArtifactsHeaderButton {...button} designerState={useDesignerState(projectId, taskId)} />;
}
