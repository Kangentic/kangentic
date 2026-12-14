import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Share2, Wallpaper } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { formatTimeAgo } from '../../lib/datetime';
import { LinkListMenu, type LinkListEditItem, type LinkListItem } from '../LinkListMenu';
import { Pill } from '../Pill';
import { StackChevron } from '../StackChevron';
import { Tooltip } from '../Tooltip';
import { CARD_PRESSED_CLASS, CARD_REST_CLASS, CARD_SLOT_CLASS, METRIC_CLASS } from '../link-pill-classes';
import { ArtifactSourceIcon } from './view/ArtifactCard';
import { VersionTag } from './VersionTag';
import { listArtifacts } from '../../../shared/artifacts/task-artifacts';
import { pairLinksWithCopies } from '../../../shared/artifacts/local-artifacts';
import type { Task } from '../../../shared/types';
import { openArtifactsView } from './artifacts-focus';
import { useArtifactAccountNames } from './useArtifactAccountNames';

/**
 * A task's links beside the copies made of them, and its own local artifacts: a copy a link's
 * first open made counts as that link, as the overview draws it (#1370 [20]).
 */
function pairedArtifacts(links: Task['artifacts'], localArtifacts: Task['local_artifacts']) {
  return pairLinksWithCopies((links ?? []).map((artifact) => artifact.url), localArtifacts ?? [], (summary) => summary.originalUrl);
}

/** How many artifacts the Artifacts view's overview shows for a task. */
export function taskArtifactCount(task: Pick<Task, 'artifacts' | 'local_artifacts'>): number {
  return pairedArtifacts(task.artifacts, task.local_artifacts).ownCards.length + (task.artifacts ?? []).length;
}

/**
 * The artifact a task's only artifact opens the view on: its own local one, or the copy of its
 * one link. Null for a link with no copy yet, which opens the overview.
 */
export function onlyArtifactId(task: Pick<Task, 'artifacts' | 'local_artifacts'>): string | null {
  const { ownCards, copyByLink } = pairedArtifacts(task.artifacts, task.local_artifacts);
  const onlyLink = task.artifacts?.[0];
  return ownCards[0]?.id ?? (onlyLink ? copyByLink.get(onlyLink.url)?.id : undefined) ?? null;
}

interface ArtifactsChipProps {
  task: Pick<Task, 'id' | 'artifacts' | 'local_artifacts'>;
  testId: string;
}

/**
 * A completed task's artifacts, as the count in its strip (#1056). Nothing for
 * a task with none. A click opens the Artifacts view, as the card's chip does
 * (#1370).
 */
export function ArtifactsChip({ task, testId }: ArtifactsChipProps) {
  const { t } = useLingui();
  const count = taskArtifactCount(task);
  if (count === 0) return null;
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    openArtifactsView(task.id, count === 1 ? onlyArtifactId(task) : null);
  };
  return (
    <Tooltip label={t`Show artifacts`}>
      <button type="button" onClick={handleClick} aria-label={t`Artifacts`} className={METRIC_CLASS} data-testid={testId}>
        <Wallpaper size={14} aria-hidden="true" />
        {count}
      </button>
    </Tooltip>
  );
}

interface ArtifactsCardChipProps {
  task: Pick<Task, 'id' | 'artifacts' | 'local_artifacts'>;
  testId: string;
}

/** An artifact's name in a menu row, with the whole name as its tip only when the row cuts it. */
function CutName({ name }: { name: string }) {
  const nameRef = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  // Measured as the menu lays out, so the tip already knows when the pointer arrives.
  useLayoutEffect(() => {
    const span = nameRef.current;
    if (!span) return;
    const measure = (): void => setCut(span.scrollWidth > span.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(span);
    return () => observer.disconnect();
  }, [name]);
  return (
    <Tooltip label={name} enabled={cut}>
      <span ref={nameRef} className="min-w-0 truncate" data-testid="artifact-menu-name">{name}</span>
    </Tooltip>
  );
}

/**
 * A menu row's text cell: the name, its version on a soft tint, a share icon when it is on the
 * web (#1370 [86]), and its age at the right. The name is what gives way, so the rest always shows.
 */
function ArtifactRowText({ name, version, published, age }: { name: string; version: number | null; published: boolean; age: string }) {
  const { t } = useLingui();
  return (
    <span className="flex min-w-0 items-center gap-2">
      <CutName name={name} />
      {version !== null && (
        <VersionTag testId="artifact-menu-version">{t`v${version}`}</VersionTag>
      )}
      <span className="ml-auto flex flex-shrink-0 items-center gap-2 pl-3 text-fg-faint">
        {published && (
          <span className="flex text-fg-muted" data-testid="artifact-menu-published">
            <Share2 size={12} aria-hidden="true" />
            <span className="sr-only"><Trans>Published</Trans></span>
          </span>
        )}
        {age}
      </span>
    </span>
  );
}

/** One row of the card's artifacts menu, with the time it sorts by. */
interface ArtifactMenuRow {
  item: LinkListItem;
  sortTime: string;
}

/** A link on a card opens in the default browser: the task is not open yet (#1452). */
function openLinkInDefaultBrowser(url: string): void {
  void window.electronAPI.shell.openExternal(url);
}

/**
 * A task's artifacts on its board card (#1317, #1370): the Wallpaper mark and
 * the first artifact's name, then a chevron when there are more (#1349). Local
 * artifacts come first, as the Artifacts view's overview lists them. A link
 * opens in the default browser on a click, whatever "Click opens links in" says,
 * with no tip and no Ctrl+click alternative, copy or not (#1452). A local
 * artifact opens the task's window on the Artifacts view, on that artifact.
 * With one artifact the chip does that itself. With several it opens a menu:
 * one row per artifact, newest first, each opening its own artifact, then Edit
 * artifacts, which opens the view, where a link's copy is. The pill centers a
 * name that fits its share of the row and cuts one that does not at the right
 * (#1342); the chevron stays.
 *
 * The chip sits inside the card's own click and drag target, so its click
 * stops there, and the menu stops its own events (`LinkListMenu`).
 */
export function ArtifactsCardChip({ task, testId }: ArtifactsCardChipProps) {
  const { t } = useLingui();
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const accountNameOf = useArtifactAccountNames(task.artifacts);
  const linkItems = useMemo(() => listArtifacts(task.artifacts ?? [], accountNameOf), [task.artifacts, accountNameOf]);
  const { copyByLink, ownCards: ownLocal } = useMemo(
    () => pairedArtifacts(task.artifacts, task.local_artifacts),
    [task.artifacts, task.local_artifacts],
  );
  const taskId = task.id;
  const menuItems = useMemo<LinkListItem[]>(() => {
    const rows: ArtifactMenuRow[] = [
      ...ownLocal.map((artifact) => ({
        sortTime: artifact.updatedAt,
        item: {
          url: `artifact:${artifact.id}`,
          onSelect: () => openArtifactsView(taskId, artifact.id),
          content: (
            <>
              <span className="flex text-fg-muted"><ArtifactSourceIcon url={artifact.originalUrl} /></span>
              <ArtifactRowText name={artifact.name} version={artifact.latestVersion} published={artifact.published !== null} age={formatTimeAgo(artifact.updatedAt)} />
            </>
          ),
          dataAttributes: { 'data-artifact-id': artifact.id },
        },
      })),
      ...linkItems.map((link) => {
        const copy = copyByLink.get(link.artifact.url) ?? null;
        const time = copy?.updatedAt ?? link.artifact.added_at;
        return {
          sortTime: time,
          item: {
            url: link.artifact.url,
            onSelect: () => openLinkInDefaultBrowser(link.artifact.url),
            content: (
              <>
                <span className="flex text-fg-muted"><ArtifactSourceIcon url={link.artifact.url} platformId={link.platformId} /></span>
                <ArtifactRowText name={link.name} version={copy?.latestVersion ?? null} published={(copy?.published ?? null) !== null} age={formatTimeAgo(time)} />
              </>
            ),
            dataAttributes: { 'data-artifact-url': link.artifact.url },
          },
        };
      }),
    ];
    // Newest first. ISO 8601 UTC strings sort by time.
    return rows.sort((left, right) => right.sortTime.localeCompare(left.sortTime)).map((row) => row.item);
  }, [ownLocal, linkItems, copyByLink, taskId]);
  const editItem = useMemo<LinkListEditItem>(() => ({
    icon: <Wallpaper size={14} />,
    label: <Trans>Edit artifacts</Trans>,
    onSelect: () => openArtifactsView(taskId, null),
  }), [taskId]);

  // A link reads by the name the overview gives it ("My File" for a Figma URL), never its raw URL.
  const names = [...ownLocal.map((artifact) => artifact.name), ...linkItems.map((item) => item.name)];
  const count = names.length;
  if (count === 0) return null;

  const countLabel = t`${plural(count, { one: '# artifact', other: '# artifacts' })}`;
  // With no local artifact of its own, a card's one artifact is a link. A copy of it pairs with it.
  const loneLinkUrl = count === 1 && ownLocal.length === 0 ? linkItems[0].artifact.url : null;
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (count > 1) {
      setMenuOpen((open) => !open);
      return;
    }
    if (loneLinkUrl !== null) openLinkInDefaultBrowser(loneLinkUrl);
    else openArtifactsView(task.id, onlyArtifactId(task));
  };
  // A lone link carries no tip: the click opens the link it names.
  let chipTip = t`Show artifacts`;
  if (count > 1) chipTip = countLabel;
  else if (loneLinkUrl !== null) chipTip = '';
  return (
    <span ref={anchorRef} className={CARD_SLOT_CLASS}>
      <Tooltip label={chipTip} enabled={!menuOpen}>
        <Pill
          shape="square"
          size="card"
          onClick={handleClick}
          aria-expanded={count > 1 ? menuOpen : undefined}
          aria-haspopup={count > 1 ? 'menu' : undefined}
          className={`w-full min-w-0 transition-colors ${menuOpen ? CARD_PRESSED_CLASS : CARD_REST_CLASS}`}
          data-testid={testId}
          data-artifact-count={count}
        >
          <Wallpaper size={13} aria-hidden="true" className="flex-shrink-0" />
          <span className="min-w-0 truncate">{names[0]}</span>
          {count > 1 && <StackChevron />}
        </Pill>
      </Tooltip>
      {count > 1 && (
        <LinkListMenu
          open={menuOpen}
          onClose={closeMenu}
          anchorRef={anchorRef}
          items={menuItems}
          editItem={editItem}
          wide
          testId={`${testId}-menu`}
        />
      )}
    </span>
  );
}
