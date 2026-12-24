import { Wallpaper } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useDesignerState, type DesignerState } from '../../artifacts/artifact-agent-state';
import { HeaderActionButton } from '../../HeaderActionButton';
import { IconBadge, type IconBadgeKind } from '../../IconBadge';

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
 * With the view closed, its badge is the task window's sign of the Designer (#1509): a green Play
 * that pulses while it works, a still amber clock while it waits on you. The Browser button's badge
 * follows the same rule (#1518). With the view open there is no badge, since the canvas and the
 * Designer's bar say it (#1526). The tip does not explain it, by the owner's decision, so the
 * button's name says it instead, open or closed.
 */
export function ArtifactsHeaderButton({ open, onToggle, designerState }: ArtifactsHeaderButtonProps) {
  const { t } = useLingui();
  const designerBadges: Record<DesignerState, { kind: IconBadgeKind; buttonName: string }> = {
    working: { kind: 'running', buttonName: t`Toggle artifacts, Designer working` },
    asking: { kind: 'attention', buttonName: t`Toggle artifacts, Designer waiting` },
    waiting: { kind: 'attention', buttonName: t`Toggle artifacts, Designer waiting` },
  };
  const badge = designerState === null ? null : designerBadges[designerState];
  return (
    <div className="relative flex-shrink-0">
      <HeaderActionButton
        icon={Wallpaper}
        onClick={onToggle}
        active={open}
        tip={open ? t`Hide artifacts` : t`Show artifacts`}
        keys="taskDetail.toggleArtifacts"
        ariaLabel={badge ? badge.buttonName : t`Toggle artifacts`}
        testId="artifacts-view-toggle"
      />
      {badge && !open && <IconBadge kind={badge.kind} testId="artifacts-designer-state" />}
    </div>
  );
}

/** The same button for a bar that does not read the Designer itself, so only the button re-renders with it. */
export function TaskArtifactsButton({ projectId, taskId, ...button }: Omit<ArtifactsHeaderButtonProps, 'designerState'> & { projectId: string; taskId: string }) {
  return <ArtifactsHeaderButton {...button} designerState={useDesignerState(projectId, taskId)} />;
}
