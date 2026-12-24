import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { artifactLinkCopyKey, useLocalArtifactsStore, type ArtifactLinkCopyState } from '../../../stores/local-artifacts-store';
import { useSessionStore } from '../../../stores/session-store';
import { focusIsInTypingSurface } from '../../../utils/terminal-arrival-focus';
import { CenteredSpinner } from '../../CenteredSpinner';
import { ArtifactSourceIcon } from './ArtifactCard';
import { ArtifactPill, FloatingRow } from './FloatingPill';
import { DesignerDots } from './DesignerSign';
import { LiveLinkPage } from './LiveLinkPage';
import { copyArtifactLink } from './open-artifact-link';

interface LinkOpeningViewProps {
  projectId: string;
  taskId: string;
  url: string;
  name: string;
  copy: ArtifactLinkCopyState;
  onBack: () => void;
  /** The way back to the task's agent, in the top-right pill. */
  agentButton: ReactNode;
  designerWorking: boolean;
  /** The sign that the Designer works, around the view. */
  designerEdge: ReactNode;
}

/**
 * A link between the click and its copy (#1470): its name and the way back, over a spinner
 * while its page is copied, the reason when the copy failed, or the live page when this
 * person can't open the link, where a sign-in or another account works. There is no artifact
 * yet, so nothing here edits, marks, sends, zooms or publishes.
 */
export function LinkOpeningView({ projectId, taskId, url, name, copy, onBack, agentButton, designerWorking, designerEdge }: LinkOpeningViewProps) {
  const { t } = useLingui();
  const rootRef = useRef<HTMLDivElement>(null);
  // Where the keyboard was once the click had landed. The card it was on is gone by then.
  const focusAtOpenRef = useRef<Element | null>(null);
  useEffect(() => {
    focusAtOpenRef.current = document.activeElement;
  }, [url]);

  // The live page comes seconds after the click, and by then the person may be typing somewhere else.
  const mayTakeFocus = useCallback(() => {
    if (focusIsInTypingSurface()) return false;
    const focused = document.activeElement;
    return focused === null || focused === document.body || focused === focusAtOpenRef.current || (rootRef.current?.contains(focused) ?? false);
  }, []);

  // A page that was only looked at is still one that can't be opened, so leaving it goes straight
  // to the overview. One that moved may have been signed in to, so the link is copied once more.
  // When it still can't be opened the view falls back to the overview, never to this page again.
  const leaveLive = useCallback((moved: boolean) => {
    if (moved) void copyArtifactLink(projectId, taskId, url, { showsLive: false });
    else useSessionStore.getState().setArtifactsLink(taskId, null);
  }, [projectId, taskId, url]);

  // The page went with its window or its project, not by a way of leaving it: the view opens on
  // the overview next time, so no page loads by itself.
  const onLiveClosed = useCallback(() => {
    if (useLocalArtifactsStore.getState().linkCopies[artifactLinkCopyKey(projectId, taskId, url)]?.status !== 'unopened') return;
    const session = useSessionStore.getState();
    if (session.artifactsLink[taskId] === url) session.setArtifactsLink(taskId, null);
  }, [projectId, taskId, url]);

  return (
    <div ref={rootRef} className="relative flex min-h-0 flex-1 flex-col" data-testid="artifact-link-opening" data-artifact-url={url}>
      {/* Over the view's own dots, which show here until a live page covers them. */}
      <DesignerDots working={designerWorking} />
      {designerEdge}
      <FloatingRow
        left={(
          <ArtifactPill onBack={onBack}>
            <span className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-xs font-medium text-fg">
              <ArtifactSourceIcon url={url} />
              <span className="truncate" data-testid="artifact-link-opening-name">{name}</span>
            </span>
          </ArtifactPill>
        )}
        right={agentButton}
      />
      {copy.status === 'failed' ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="flex max-w-md items-start gap-2 text-sm text-fg" role="alert" data-testid="artifact-link-failure">
            <CircleAlert size={16} className="mt-0.5 flex-shrink-0 text-danger" aria-hidden="true" />
            <span className="min-w-0 select-text">{ipcFailureToastFields(copy.error).message}</span>
          </p>
          <button
            type="button"
            onClick={() => void copyArtifactLink(projectId, taskId, url, { showsLive: true })}
            className="rounded-md border border-edge bg-surface-raised px-3 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-surface-hover"
            data-testid="artifact-link-retry"
          >
            <Trans>Try again</Trans>
          </button>
        </div>
      ) : copy.status === 'unopened' ? (
        <LiveLinkPage
          projectId={projectId}
          taskId={taskId}
          url={url}
          leaveTip={t`Leave the live page`}
          mayTakeFocus={mayTakeFocus}
          onLeave={leaveLive}
          onClosed={onLiveClosed}
          designerWorking={designerWorking}
        />
      ) : (
        <CenteredSpinner testId="artifact-link-spinner" className="min-h-0 flex-1" />
      )}
    </div>
  );
}
