import { useState } from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { CountBadge } from '../CountBadge';
import type { ReleaseSection, ReleaseSectionKey } from '../../../shared/release-notes-sections';

/** A section longer than this shows its first `SECTION_PREVIEW_LINES` lines and Show N more. */
const SECTION_WHOLE_LIMIT = 6;
const SECTION_PREVIEW_LINES = 5;

/** Each section's translated name, for its heading here and a collapsed release's counts. */
export function useSectionLabels(): Record<ReleaseSectionKey, string> {
  const { t } = useLingui();
  return {
    breaking: t({ message: 'Breaking changes', context: 'release notes section' }),
    features: t({ message: 'Features', context: 'release notes section' }),
    fixes: t({ message: 'Fixes', context: 'release notes section' }),
    other: t({ message: 'Other', context: 'release notes section' }),
    unknown: t({ message: 'Changes', context: 'release notes section' }),
  };
}

function SectionTitle({ section }: { section: ReleaseSection }) {
  const labels = useSectionLabels();
  // A heading this build does not know keeps its own words: release notes stay English.
  if (section.key === 'unknown' && section.title) return <>{section.title}</>;
  return <>{labels[section.key]}</>;
}

function Section({ section }: { section: ReleaseSection }) {
  const [expanded, setExpanded] = useState(false);
  const total = section.items.length;
  const truncated = !expanded && total > SECTION_WHOLE_LIMIT;
  const shownItems = truncated ? section.items.slice(0, SECTION_PREVIEW_LINES) : section.items;
  const hiddenCount = total - shownItems.length;
  const markdown = shownItems.map((item) => `- ${item}`).join('\n');
  return (
    <section className="flex flex-col gap-1.5" data-testid="release-section" data-section={section.key}>
      <div className="flex items-center gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-fg">
          {section.key === 'breaking' && <AlertTriangle size={15} className="text-fg-muted" aria-hidden />}
          <SectionTitle section={section} />
        </h3>
        <CountBadge count={total} variant="tinted" size="pill" className="text-fg-muted" testId="release-section-count" />
      </div>
      <MarkdownRenderer content={markdown} className="text-sm text-fg-secondary" />
      {truncated && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex w-fit items-center gap-1 pl-4 text-sm text-accent-fg hover:underline"
          data-testid="release-section-show-more"
        >
          <Trans>Show {hiddenCount} more</Trans>
          <ChevronDown size={14} aria-hidden />
        </button>
      )}
    </section>
  );
}

/**
 * One release's notes in the changelog's sections and order (Breaking changes,
 * Features, Fixes, Other), each with its count (task #1264). Every section shows:
 * one longer than six lines shows its first five and Show N more, which opens
 * the rest in place.
 */
export function ReleaseSections({ sections }: { sections: readonly ReleaseSection[] }) {
  if (sections.length === 0) {
    return (
      <p className="text-sm text-fg-muted" data-testid="release-sections-empty">
        <Trans>This release has no notes.</Trans>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-5" data-testid="release-sections">
      {/* Two unknown headings can share a title, so the index keeps keys unique. */}
      {sections.map((section, index) => (
        <Section key={`${section.key}:${section.title}:${index}`} section={section} />
      ))}
    </div>
  );
}
