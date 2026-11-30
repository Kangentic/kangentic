import { useEffect } from 'react';
import { Megaphone, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useOverlayPhase } from '../../hooks/useOverlayPhase';
import { useConfigStore } from '../../stores/config-store';
import { useAnnouncementsStore } from '../../stores/announcements-store';
import { formatRelativeTime } from '../../lib/datetime';
import { Tooltip } from '../Tooltip';
import { BESIDE_RAIL_CLASS, PAGE_SHELL_CLASS, PAGE_SLIDE_CLASS } from '../layout/app-chrome';
import { AnnouncementLead, AnnouncementSections } from './AnnouncementContent';
import type { AnnouncementArchiveEntry } from '../../../shared/announcements';

/** The two section headings share one class, so Latest and Earlier read as a pair. */
const SECTION_HEADING_CLASS = 'mb-2.5 text-xs font-semibold uppercase tracking-wider text-fg-faint';

/** When an announcement was published, or first seen where the feed gave no date. */
function entryDate(entry: AnnouncementArchiveEntry): string {
  return formatRelativeTime(entry.announcement.publishedAt ?? entry.firstSeenAt);
}

/**
 * The first paragraph of an announcement's markdown body as plain text, for a
 * closed card's one or two lines. Only the marks announcements use are
 * stripped: emphasis, code ticks and inline links.
 */
function announcementExcerpt(body: string): string {
  const firstParagraph = body.split(/\n\s*\n/)[0] ?? '';
  return firstParagraph
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function NewChip() {
  return (
    <span
      className="inline-flex h-[18px] items-center rounded-full bg-accent/15 px-2 text-[11px] font-semibold text-accent-fg"
      data-testid="announcement-new-chip"
    >
      <Trans>New</Trans>
    </span>
  );
}

/**
 * The latest announcement, written out in full. The blue top edge is the cue a
 * board column's header already uses for "this one".
 */
function LatestCard({ entry }: { entry: AnnouncementArchiveEntry }) {
  const { announcement } = entry;
  return (
    <article
      className="@container overflow-hidden rounded-xl border border-edge border-t-2 border-t-accent bg-surface-raised"
      data-testid="announcement-latest"
      data-announcement-id={announcement.id}
    >
      <div className="px-8 pb-6 pt-6">
        <div className="text-xs text-fg-faint tabular-nums">{entryDate(entry)}</div>
        <h2 className="mb-3 mt-2.5 text-[28px] font-semibold leading-tight tracking-tight text-fg">{announcement.title}</h2>
        <AnnouncementLead announcement={announcement} />
      </div>
      <AnnouncementSections announcement={announcement} />
    </article>
  );
}

interface EarlierCardProps {
  entry: AnnouncementArchiveEntry;
  expanded: boolean;
  onToggle: (announcementId: string) => void;
}

/**
 * An earlier announcement. Closed, it is its date, its title and the start of
 * its text. Opened, it takes the page's full width IN PLACE and shows what the
 * latest card shows, so the latest stays at the top and the two headings stay
 * true. Every card leads with its date, as the latest does.
 */
function EarlierCard({ entry, expanded, onToggle }: EarlierCardProps) {
  const { announcement } = entry;
  const unread = entry.readAt === null;
  return (
    <article
      className={`@container overflow-hidden rounded-lg border ${
        unread ? 'border-accent/45 bg-surface-raised' : expanded ? 'border-edge bg-surface-raised' : 'border-edge'
      } ${expanded ? 'col-span-full' : ''}`}
      data-testid="announcement-card"
      data-announcement-id={announcement.id}
      data-unread={unread ? 'true' : 'false'}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        onClick={() => onToggle(announcement.id)}
        aria-expanded={expanded}
        className={`block w-full cursor-pointer text-left transition-colors hover:bg-surface-hover/40 ${expanded ? 'px-8 pb-4 pt-5' : 'px-5 py-4'}`}
        data-testid="announcement-card-toggle"
      >
        <div className="mb-2 flex items-center gap-2.5 text-xs text-fg-faint">
          <span className="tabular-nums">{entryDate(entry)}</span>
          {unread ? <NewChip /> : <span data-testid="announcement-read-mark"><Trans>Read</Trans></span>}
        </div>
        <div className={`font-semibold leading-snug ${expanded ? 'text-xl text-fg' : `text-[15px] ${unread ? 'text-fg' : 'text-fg-tertiary'}`}`}>
          {announcement.title}
        </div>
        {!expanded && (
          <div className="mt-1.5 line-clamp-2 text-[13px] leading-normal text-fg-muted">{announcementExcerpt(announcement.body)}</div>
        )}
      </button>
      {expanded && (
        <>
          <div className="px-8 pb-6">
            <AnnouncementLead announcement={announcement} />
          </div>
          <AnnouncementSections announcement={announcement} />
        </>
      )}
    </article>
  );
}

/**
 * Announcements, as a page beside the app rail: the same slot Agent Monitor,
 * Knowledge Graph and Usage Stats open in (z-42, between the title bar and the
 * status bar). The rail's News item opens it, and so does the banner's "Learn
 * more". Escape closes it, unless the Settings drawer is open on top.
 *
 * It lists the local archive, most recently seen first: every announcement
 * this install was ever shown, including ones the feed has since withdrawn.
 * The first is written out in full under Latest; the rest are cards under
 * Earlier, and a card opens in place.
 *
 * Unread is said only where it is true: an unread card has a blue edge and a
 * New chip, a read one says Read. The latest counts as read once this page
 * shows it, an earlier one when its card is opened, and the count on News is
 * what is left.
 *
 * It has no window of its own, so there is no pop-out control and no
 * `PopOutKind`. The open flag is never persisted: a restart opens on the board.
 */
export function AnnouncementsPage() {
  const { t } = useLingui();
  const history = useAnnouncementsStore((state) => state.history);
  const expandedId = useAnnouncementsStore((state) => state.expandedId);
  const closePage = useAnnouncementsStore((state) => state.closePage);
  const toggleExpanded = useAnnouncementsStore((state) => state.toggleExpanded);
  const markRead = useAnnouncementsStore((state) => state.markRead);
  const statusBarVisible = useConfigStore((state) => state.config.statusBarVisible !== false);

  const overlay = useOverlayPhase(closePage, { variant: 'panel', skipEnterOnHmr: true });
  // The stable callback, not `overlay`: the hook returns a new object each
  // render, which re-registered the listener below on every one.
  const { requestClose } = overlay;

  // Structural Escape (the documented dialog-Escape exception to the
  // keybindings registry). Bubble phase so a popover's capture-phase Escape
  // wins first; gated so the Settings drawer stacked above keeps its own.
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (useConfigStore.getState().settingsOpen) return;
      requestClose();
    }
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [requestClose]);

  const latest = history[0];
  const earlier = history.slice(1);
  const latestId = latest?.announcement.id;

  // The latest is written out in full, so showing it is reading it. Keyed on
  // its id, so an announcement that arrives while the page is up is read too,
  // and so is one whose archive finished loading after the page opened.
  useEffect(() => {
    if (latestId !== undefined) markRead(latestId);
  }, [latestId, markRead]);

  return (
    <div
      className={`fixed ${BESIDE_RAIL_CLASS} right-0 top-10 ${statusBarVisible ? 'bottom-9' : 'bottom-0'} z-[42] ${PAGE_SHELL_CLASS}`}
      data-testid="announcements-page"
    >
      <div
        className={`flex h-full flex-col border-t border-edge bg-surface ${PAGE_SLIDE_CLASS} ${overlay.contentClassName}`}
        onAnimationEnd={overlay.onAnimationEnd}
      >
        <div className="flex flex-shrink-0 items-center gap-1.5 border-b border-edge px-4 py-2.5">
          <Megaphone size={18} className="flex-shrink-0 text-fg-muted" aria-hidden />
          <h1 className="min-w-0 flex-1 text-sm font-semibold text-fg"><Trans>Announcements</Trans></h1>
          <Tooltip label={t`Close announcements`} keys="dialog.dismiss">
            <button
              type="button"
              onClick={() => requestClose()}
              className="rounded p-1.5 text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg"
              aria-label={t`Close announcements`}
              data-testid="announcements-close"
            >
              <X size={16} />
            </button>
          </Tooltip>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="announcements-scroll">
          {latest ? (
            <div className="mx-auto w-full max-w-[984px] px-8 pb-10 pt-6">
              {/* Both headings carry a context: "Latest" and "Earlier" mean a
                  version and past conversations elsewhere in the app. */}
              <div className={SECTION_HEADING_CLASS}><Trans context="announcements heading">Latest</Trans></div>
              <LatestCard entry={latest} />
              {earlier.length > 0 && (
                <>
                  <div className={`${SECTION_HEADING_CLASS} mt-7`}><Trans context="announcements heading">Earlier</Trans></div>
                  <div className="grid grid-cols-2 items-start gap-4" data-testid="announcements-earlier">
                    {earlier.map((entry) => (
                      <EarlierCard
                        key={entry.announcement.id}
                        entry={entry}
                        expanded={expandedId === entry.announcement.id}
                        onToggle={toggleExpanded}
                      />
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="flex h-full items-center justify-center px-8 text-center text-sm text-fg-muted" data-testid="announcements-empty">
              <Trans>No announcements yet. Product news shows up here as it is published.</Trans>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
