import { useEffect, type MouseEvent } from 'react';
import { LoaderCircle, Share2 } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useLinkOpener } from '../../../hooks/useLinkOpener';
import { formatTimeAgo } from '../../../lib/datetime';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { artifactAccountNameFor, useAccountsStore } from '../../../stores/accounts-store';
import { useConfigStore } from '../../../stores/config-store';
import { artifactSendKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { useToastStore } from '../../../stores/toast-store';
import { designAgentChoice } from '../../../../shared/artifacts/design-agent-choice';
import type { LocalArtifact, LocalArtifactPublished } from '../../../../shared/types';
import type { ViewerVersionRef } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { shownPdf } from '../../../../shared/artifacts/local-artifacts';
import { Tooltip } from '../../Tooltip';
import { VersionTag } from '../VersionTag';
import { showPublishButton } from '../publish-toasts';
import { publishButtonState, type PublishButtonState } from './publish-button-state';

/** The Design agent Settings names can publish (its adapter declares a publish tool). */
export function useDesignAgentPublishes(): boolean {
  const designAgent = useConfigStore((state) => designAgentChoice(state.config.artifacts).agent);
  return useConfigStore((state) => designAgent !== null
    && state.agentList.some((entry) => entry.name === designAgent && entry.publishesArtifacts === true));
}

/** The account a page was published from, as Settings > Accounts names it, or null. */
function usePublishedAccountName(published: LocalArtifactPublished | undefined): string | null {
  const accountId = published?.accountId ?? null;
  return useAccountsStore((state) => (accountId === null ? null : artifactAccountNameFor(state.cards, state.removedNames, accountId)));
}

/** A published page's tip head: the account it went out from, else when. */
function usePublishedTipLabel(published: LocalArtifactPublished | undefined, withVersion: boolean): string {
  const { t } = useLingui();
  const account = usePublishedAccountName(published);
  if (!published) return '';
  const version = published.version;
  if (account !== null) return withVersion ? t`Published v${version} from ${account}` : t`Published from ${account}`;
  const age = formatTimeAgo(published.publishedAt);
  return withVersion ? t`Published v${version} ${age}` : t`Published ${age}`;
}

/** What the Publish button shows for the version on screen, or null when it shows nothing. */
export function usePublishButtonState(projectId: string, taskId: string, artifact: LocalArtifact, shown: ViewerVersionRef | null): PublishButtonState | null {
  const canPublish = useDesignAgentPublishes();
  const artifactId = artifact.id;
  const publishingVersion = useLocalArtifactsStore((state) => state.publishing[artifactSendKey(projectId, taskId, artifactId)]);
  return publishButtonState({ canPublish, shown, pdf: shownPdf(artifact, shown) !== null, published: artifact.published, publishingVersion });
}

const BUTTON_CLASS = 'flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs transition-colors';

interface ArtifactPublishButtonProps {
  projectId: string;
  taskId: string;
  artifact: LocalArtifact;
  shown: ViewerVersionRef | null;
  /** From `usePublishButtonState`, which the view reads first to know whether to draw the button. */
  state: PublishButtonState;
}

/**
 * Publish, in the Artifacts view's top right (#1370 [85], 84A): "Publish v4" asks the
 * Design agent to put the version on screen on the web, "Publishing v4" while it works, and
 * "Published v4" once that version is the one on the web, which then opens the page as
 * every link does (a click and a Ctrl or Cmd click). Publishing again keeps the link, so a
 * newer version or an older one goes to the same page. While this button shows a version,
 * a Publish of it that lands raises no toast: the button is the news.
 */
export function ArtifactPublishButton({ projectId, taskId, artifact, shown, state }: ArtifactPublishButtonProps) {
  const { t } = useLingui();
  const opener = useLinkOpener(taskId);
  const artifactId = artifact.id;
  const tipLabel = usePublishedTipLabel(artifact.published, false);
  // The version on screen, not the one a running Publish names: a page that lands for another
  // version is news the button does not show.
  const shownVersion = typeof shown === 'number' ? shown : null;

  useEffect(() => {
    if (shownVersion === null) return;
    return showPublishButton(projectId, taskId, artifactId, shownVersion);
  }, [projectId, taskId, artifactId, shownVersion]);

  const version = state.version;
  const versionTag = <VersionTag>{t`v${version}`}</VersionTag>;

  if (state.kind === 'publishing') {
    return (
      <span className={`${BUTTON_CLASS} text-fg-tertiary`} role="status" data-testid="artifact-publish" data-publish-state="publishing">
        <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
        <Trans>Publishing</Trans>
        {versionTag}
      </span>
    );
  }

  if (state.kind === 'published') {
    const url = state.url;
    return (
      <Tooltip label={tipLabel} rows={opener.rows}>
        <button
          type="button"
          onClick={(event: MouseEvent<HTMLButtonElement>) => opener.open(url, event)}
          className={`${BUTTON_CLASS} text-fg-secondary hover:bg-surface-hover/50 hover:text-fg`}
          data-testid="artifact-publish"
          data-publish-state="published"
        >
          <Share2 size={14} aria-hidden="true" />
          <Trans>Published</Trans>
          {versionTag}
        </button>
      </Tooltip>
    );
  }

  const publish = () => {
    const name = artifact.name;
    useLocalArtifactsStore.getState().publish(projectId, taskId, artifactId, version).catch((error: unknown) => {
      // report-ok: a refusal (no Design agent, one already publishing) is the reason the toast shows; main reported anything else
      useToastStore.getState().addToast({ title: t`Couldn't publish ${name}`, ...ipcFailureToastFields(error), variant: 'error' });
    });
  };
  return (
    <button
      type="button"
      onClick={publish}
      className={`${BUTTON_CLASS} text-fg-tertiary hover:bg-surface-hover/50 hover:text-fg`}
      data-testid="artifact-publish"
      data-publish-state="publish"
    >
      <Share2 size={14} aria-hidden="true" />
      <Trans>Publish</Trans>
      {versionTag}
    </button>
  );
}

/**
 * The share icon on an overview card (#1370 [87]): a 24px button that opens the page the
 * artifact was last published to, as a link does. It sits beside the card's own button, never
 * inside it.
 */
export function PublishedShareButton({ taskId, published }: { taskId: string; published: LocalArtifactPublished }) {
  const { t } = useLingui();
  const opener = useLinkOpener(taskId);
  const tipLabel = usePublishedTipLabel(published, true);
  const url = published.url;
  return (
    <Tooltip label={tipLabel} rows={opener.rows}>
      <button
        type="button"
        onClick={(event: MouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          opener.open(url, event);
        }}
        aria-label={t`Open the published page`}
        className="pointer-events-auto flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg"
        data-testid="artifact-card-published"
      >
        <Share2 size={14} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}
