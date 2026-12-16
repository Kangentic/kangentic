import type { ComponentPropsWithoutRef, MouseEvent, ReactNode, Ref } from 'react';
import { File, FileHeadphone, FilePlay, FileSpreadsheet, FileText, Globe, LoaderCircle, Play, Presentation } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { BrandMark } from '../../BrandMark';
import { VersionTag } from '../VersionTag';
import { artifactStillKey, useLocalArtifactsStore } from '../../../stores/local-artifacts-store';
import { formatBytes } from '../../../lib/format-bytes';
import { ArtifactPlatformLogo } from '../../VendorMark';
import { artifactPlatformOf } from '../../../../shared/artifacts/artifact-platforms';
import type { LocalArtifact } from '../../../../shared/types';
import { artifactCardKind, type ArtifactCardKind } from './artifacts-view-model';
import { PublishedShareButton } from './ArtifactPublishButton';
import { ArtifactPictureMenu } from './ArtifactPictureMenu';
import { useArtifactPictureMenu } from './use-artifact-picture-menu';
import { latestVersion, shownPdf } from '../../../../shared/artifacts/local-artifacts';

/**
 * Where an artifact came from: its tool's own mark, a globe for any other web
 * page, and Kangentic's one-color mark for one made here or dropped in.
 */
export function ArtifactSourceIcon({ url, platformId, size = 14 }: { url: string | null; platformId?: string | null; size?: number }) {
  if (!url) return <BrandMark mono className="flex-shrink-0" style={{ width: size, height: size }} />;
  const platform = platformId ?? artifactPlatformOf(url)?.id ?? null;
  return platform
    ? <ArtifactPlatformLogo platformId={platform} size={size} />
    : <Globe size={size} className="flex-shrink-0" aria-hidden="true" />;
}

const PREVIEW_ICON_SIZE = 30;

/** What fills a card's preview while it has no picture: the file's kind, or where the artifact came from. */
function PreviewIcon({ artifact, url, platformId }: { artifact: LocalArtifact | null; url: string | null; platformId?: string | null }): ReactNode {
  const original = artifact?.versions.length === 0 ? artifact.original : null;
  const extension = original?.file?.split('.').pop()?.toLowerCase() ?? '';
  if (artifact && shownPdf(artifact, latestVersion(artifact)) !== null) return <FileText size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
  switch (original?.kind) {
    case 'video': return <FilePlay size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
    case 'audio': return <FileHeadphone size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
    case 'pdf':
    case 'text': return <FileText size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
    case 'document':
      if (/^xls/.test(extension)) return <FileSpreadsheet size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
      if (/^ppt/.test(extension)) return <Presentation size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
      return <FileText size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
    case 'file': return <File size={PREVIEW_ICON_SIZE} aria-hidden="true" />;
    default: return <ArtifactSourceIcon url={url} platformId={platformId} size={PREVIEW_ICON_SIZE} />;
  }
}

interface ArtifactCardProps extends Omit<ComponentPropsWithoutRef<'button'>, 'onClick' | 'name'> {
  projectId: string;
  taskId: string;
  /** The local artifact, or null for a link never opened here. */
  artifact: LocalArtifact | null;
  name: string;
  /** The link it came from. */
  url: string | null;
  platformId?: string | null;
  /** How long ago it changed, already formatted. */
  age: string | null;
  account?: { name: string; time: string } | null;
  busy: boolean;
  busyTestId: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * One artifact in the overview (#1370 [23]): a picture of it with its age on
 * top, then its source's icon, its name and what it is. Passes what it is given
 * through to its button, so a Tooltip can wrap it.
 *
 * A published artifact shows a share icon before what it is (#1370 [87]), which opens
 * the page. A button cannot hold another button, so the icon sits in a layer over the
 * card in the same grid cell, laid out like the card's own row so it lands on the gap
 * the card leaves for it. Only the icon takes clicks there.
 */
export function ArtifactCard({ projectId, taskId, artifact, name, url, platformId, age, account = null, busy, busyTestId, onClick, ref, ...rest }: ArtifactCardProps) {
  const { t } = useLingui();
  const still = useLocalArtifactsStore((state) => (artifact ? state.stills[artifactStillKey(projectId, artifact)]?.dataUrl ?? null : null));
  const kind: ArtifactCardKind = artifact ? artifactCardKind(artifact) : { type: 'original' };
  // Product names and file extensions read the same in every language.
  const label = (() => {
    switch (kind.type) {
      case 'version': {
        const version = kind.version;
        return t`v${version}`;
      }
      case 'original': return t`Original`;
      case 'image': return t`Image`;
      case 'video': return t`Video`;
      case 'audio': return t`Audio`;
      case 'text': return t`Text`;
      case 'named': return kind.name;
    }
  })();
  const unversioned = artifact !== null && artifact.versions.length === 0;
  // Only a file nothing draws says its size: it has no picture to say more.
  const undrawnSize = unversioned && artifact.original?.kind === 'file' ? formatBytes(artifact.original.bytes) : null;
  const ageLabel = age === null ? null : unversioned ? t`Added ${age}` : t`Updated ${age}`;
  const published = artifact?.published ?? null;
  // A card with a picture copies what it shows, at the first board's own size.
  const pictureMenu = useArtifactPictureMenu(projectId, taskId);
  const onContextMenu = (event: MouseEvent<HTMLButtonElement>) => {
    if (!artifact || !still) return;
    event.preventDefault();
    pictureMenu.open(event.clientX, event.clientY, {
      artifactId: artifact.id,
      version: latestVersion(artifact) ?? 'original',
      board: 0,
      label: kind.type === 'version' ? t`${name} ${label}` : name,
    });
  };
  const kindTag = (testId?: string) => (kind.type === 'version' || kind.type === 'original'
    ? <VersionTag testId={testId}>{label}</VersionTag>
    : <span className="flex-shrink-0 text-[11px] text-fg-faint" data-testid={testId}>{label}</span>);
  return (
    <div className="grid min-w-0">
      <button
        ref={ref}
        type="button"
        onClick={onClick}
        onContextMenu={onContextMenu}
        className="col-start-1 row-start-1 flex min-w-0 flex-col overflow-hidden rounded-lg border border-edge bg-surface-raised text-left transition-colors hover:border-accent/50"
        data-artifact-id={artifact?.id}
        aria-busy={busy || undefined}
        {...rest}
      >
        <span className="relative flex h-[136px] w-full flex-shrink-0 flex-col items-center justify-center gap-2 overflow-hidden border-b border-edge bg-surface text-fg-faint">
          {still
            ? <img src={still} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover object-top" data-testid="artifact-card-still" />
            : <PreviewIcon artifact={artifact} url={url} platformId={platformId} />}
          {!still && undrawnSize && <span className="text-[11px]">{undrawnSize}</span>}
          {still && kind.type === 'video' && (
            <span className="relative flex h-9 w-9 items-center justify-center rounded-full bg-surface/85 text-fg" aria-hidden="true">
              <Play size={16} />
            </span>
          )}
          {ageLabel && (
            <span className="absolute bottom-2 right-2 rounded-full border border-edge bg-surface/90 px-2 py-0.5 text-[11px] text-fg-secondary" data-testid="artifact-card-age">{ageLabel}</span>
          )}
        </span>
        <span className="flex w-full min-w-0 flex-col justify-center px-3 py-1.5">
          <span className="flex h-5 min-w-0 items-center gap-2 text-fg-muted">
            {busy
              ? <LoaderCircle size={14} className="flex-shrink-0 animate-spin" aria-hidden="true" data-testid={busyTestId} />
              : <ArtifactSourceIcon url={url} platformId={platformId} />}
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{name}</span>
            {published && <span className="w-6 flex-shrink-0" aria-hidden="true" />}
            {kindTag('artifact-card-kind')}
          </span>
          {account && (
            <span className="flex min-w-0 items-baseline gap-2 text-[11px] text-fg-faint" data-testid="artifact-row-account">
              <span className="min-w-0 flex-1 truncate">{account.name}</span>
              <span className="whitespace-nowrap">{account.time}</span>
            </span>
          )}
        </span>
      </button>
      {published && (
        // The card's own layout with nothing visible but the share icon, so the icon lands on
        // the gap the card's row leaves for it.
        <div className="pointer-events-none col-start-1 row-start-1 flex min-w-0 flex-col border border-transparent">
          <span className="h-[136px] flex-shrink-0 border-b border-transparent" />
          <span className="flex w-full min-w-0 flex-col justify-center px-3 py-1.5">
            <span className="flex h-5 min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1" />
              <PublishedShareButton taskId={taskId} published={published} />
              <span className="invisible flex flex-shrink-0" aria-hidden="true">{kindTag()}</span>
            </span>
            {account && <span className="invisible block truncate text-[11px]" aria-hidden="true">{account.name}</span>}
          </span>
        </div>
      )}
      {pictureMenu.menu && <ArtifactPictureMenu menu={pictureMenu.menu} onCopy={pictureMenu.copy} onClose={pictureMenu.close} />}
    </div>
  );
}
