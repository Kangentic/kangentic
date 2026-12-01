import { useMemo } from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { CountBadge } from '../CountBadge';
import { formatMonthDay } from '../../lib/datetime';
import { githubReleaseUrl } from '../../lib/github-release-url';
import { parseReleaseSections, releaseSectionCounts, type ReleaseSectionKey } from '../../../shared/release-notes-sections';
import { compareVersions } from '../../../shared/version-compare';
import type { ReleaseHistoryEntry } from '../../../shared/types';
import type { ReleaseHistoryState } from '../../stores/updater-store';
import { ReleaseSections } from './ReleaseSections';

/** How many earlier releases the page lists before Older releases on GitHub. */
export const EARLIER_RELEASES_LIMIT = 10;

const RELEASES_PAGE_URL = 'https://github.com/Kangentic/kangentic/releases';

export const SECTION_HEADING_CLASS = 'text-xs font-semibold uppercase tracking-wider text-fg-faint';

function openExternal(url: string): void {
  void window.electronAPI.shell.openExternal(url);
}

/** A "Full notes on GitHub" link for a release card's foot. */
export function FullNotesLink({ version }: { version: string }) {
  return (
    <button
      type="button"
      onClick={() => openExternal(githubReleaseUrl(version))}
      className="flex items-center gap-1.5 text-sm text-fg-faint transition-colors hover:text-fg-secondary"
      data-testid="release-full-notes-link"
    >
      <Trans>Full notes on GitHub</Trans>
      <ExternalLink size={12} aria-hidden />
    </button>
  );
}

function SectionCount({ sectionKey, count }: { sectionKey: ReleaseSectionKey; count: number }) {
  const { t } = useLingui();
  const label = {
    breaking: t({ message: 'Breaking changes', context: 'release notes section' }),
    features: t({ message: 'Features', context: 'release notes section' }),
    fixes: t({ message: 'Fixes', context: 'release notes section' }),
    other: t({ message: 'Other', context: 'release notes section' }),
    unknown: t({ message: 'Changes', context: 'release notes section' }),
  }[sectionKey];
  return (
    <span className="inline-flex items-center gap-1.5 text-[13px] text-fg-muted">
      {label}
      <CountBadge count={count} variant="tinted" size="pill" className="text-fg-muted" />
    </span>
  );
}

const COUNT_ORDER: readonly ReleaseSectionKey[] = ['breaking', 'features', 'fixes', 'other', 'unknown'];

interface ReleaseRowProps {
  release: ReleaseHistoryEntry;
  newToYou: boolean;
  expanded: boolean;
  onToggle: (version: string) => void;
}

/**
 * An earlier release: closed, one row of version, date, a New to you tag and
 * its section counts; opened, the same sections the latest release shows.
 */
function ReleaseRow({ release, newToYou, expanded, onToggle }: ReleaseRowProps) {
  const sections = useMemo(() => parseReleaseSections(release.body), [release.body]);
  const counts = releaseSectionCounts(sections);
  return (
    <article
      className="overflow-hidden rounded-xl border border-edge bg-surface-raised"
      data-testid="earlier-release"
      data-version={release.version}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <button
        type="button"
        onClick={() => onToggle(release.version)}
        aria-expanded={expanded}
        className="flex w-full cursor-pointer select-none items-center gap-3 px-5 py-3.5 text-left transition-colors hover:bg-surface-hover/40"
        data-testid="earlier-release-toggle"
      >
        <span className="flex text-fg-muted">{expanded ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}</span>
        <span className="text-[15px] font-semibold text-fg">{release.version}</span>
        <span className="text-[13px] text-fg-faint tabular-nums">{formatMonthDay(release.publishedAt)}</span>
        {newToYou && (
          <span
            className="inline-flex h-[18px] items-center rounded-full bg-accent/15 px-2 text-[11px] font-semibold text-accent-fg"
            data-testid="earlier-release-new-chip"
          >
            <Trans>New to you</Trans>
          </span>
        )}
        <span className="flex-1" />
        <span className="flex items-center gap-4">
          {COUNT_ORDER.filter((key) => (counts[key] ?? 0) > 0).map((key) => (
            <SectionCount key={key} sectionKey={key} count={counts[key] ?? 0} />
          ))}
        </span>
      </button>
      {expanded && (
        <>
          <div className="border-t border-edge px-8 py-6">
            <ReleaseSections sections={sections} />
          </div>
          <div className="flex justify-end border-t border-edge px-8 py-3.5">
            <FullNotesLink version={release.version} />
          </div>
        </>
      )}
    </article>
  );
}

interface EarlierReleasesProps {
  history: ReleaseHistoryState;
  /** The version the header card shows; the list starts below it. */
  shownVersion: string;
  /** The version this app runs, for the New to you tag. */
  runningVersion: string;
  expandedVersions: readonly string[];
  onToggle: (version: string) => void;
}

/**
 * Earlier releases, collapsed by default (task #1264): each row opens to the
 * same display as the latest release.
 */
export function EarlierReleases({ history, shownVersion, runningVersion, expandedVersions, onToggle }: EarlierReleasesProps) {
  const releases = history.state === 'ok'
    ? history.releases
      .filter((release) => compareVersions(release.version, shownVersion) < 0)
      .slice(0, EARLIER_RELEASES_LIMIT)
    : [];

  return (
    <section className="mt-10" data-testid="earlier-releases">
      <div className="mb-4 flex items-center gap-3">
        <span className={SECTION_HEADING_CLASS}><Trans>Earlier releases</Trans></span>
        <span className="h-px flex-1 bg-edge" />
      </div>
      {history.state === 'loading' && (
        <p className="text-sm text-fg-muted" data-testid="earlier-releases-loading"><Trans>Loading earlier releases</Trans></p>
      )}
      {history.state === 'error' && (
        <p className="text-sm text-fg-muted" data-testid="earlier-releases-error"><Trans>Couldn't load earlier releases.</Trans></p>
      )}
      {releases.length > 0 && (
        <div className="flex flex-col gap-2.5">
          {releases.map((release) => (
            <ReleaseRow
              key={release.version}
              release={release}
              newToYou={compareVersions(release.version, runningVersion) > 0}
              expanded={expandedVersions.includes(release.version)}
              onToggle={onToggle}
            />
          ))}
        </div>
      )}
      <div className="mt-5 flex justify-center">
        <button
          type="button"
          onClick={() => openExternal(RELEASES_PAGE_URL)}
          className="flex items-center gap-1.5 text-sm text-fg-faint transition-colors hover:text-fg-secondary"
          data-testid="older-releases-link"
        >
          <Trans>Older releases on GitHub</Trans>
          <ExternalLink size={12} aria-hidden />
        </button>
      </div>
    </section>
  );
}
