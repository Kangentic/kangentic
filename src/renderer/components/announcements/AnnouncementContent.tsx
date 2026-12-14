import { useLingui } from '@lingui/react/macro';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { QrImage } from '../QrImage';
import { ExternalLinkButton } from '../ExternalLinkButton';
import type { Announcement, AnnouncementLink } from '../../../shared/release/announcements';

function AnnouncementLinkButton({ link }: { link: AnnouncementLink }) {
  return <ExternalLinkButton label={link.label} url={link.url} testId="announcement-link" />;
}

/**
 * QR-flagged links lay out SIDE BY SIDE where there is room (each a scannable
 * QR with its labeling button beneath), and plain links sit below as buttons
 * the width of their own label. 180px scans reliably for the short URLs
 * announcements carry (the 220px pairing QR is sized for far denser payloads).
 */
function AnnouncementLinkList({ links }: { links: AnnouncementLink[] }) {
  const { t } = useLingui();
  if (links.length === 0) return null;
  const qrLinks = links.filter((link) => link.qr);
  const plainLinks = links.filter((link) => !link.qr);
  return (
    <div className="space-y-3">
      {qrLinks.length > 0 && (
        <div className="flex flex-wrap gap-4">
          {qrLinks.map((link) => {
            // The link's own label, as the announcement wrote it.
            const linkLabel = link.label;
            return (
              <div key={link.url} className="flex flex-col items-start gap-2" data-testid="announcement-qr-block">
                <QrImage value={link.url} size={180} alt={t`QR code: ${linkLabel}`} testId="announcement-qr" />
                <AnnouncementLinkButton link={link} />
              </div>
            );
          })}
        </div>
      )}
      {plainLinks.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {plainLinks.map((link) => (
            <AnnouncementLinkButton key={link.url} link={link} />
          ))}
        </div>
      )}
    </div>
  );
}

/** An announcement's opening text and the links that belong to the whole announcement. */
export function AnnouncementLead({ announcement }: { announcement: Announcement }) {
  return (
    <div className="space-y-3" data-testid="announcement-lead">
      <MarkdownRenderer content={announcement.body} className="max-w-[720px]" />
      <AnnouncementLinkList links={announcement.links} />
    </div>
  );
}

/**
 * An announcement's titled sections, side by side where the card is wide
 * enough and stacked where it is not. They are columns of ONE card, split by a
 * hairline, never cards inside a card: the grid's own ground is the hairline's
 * colour and shows through its 1px gaps, so no cell has to know which edges
 * face a neighbour. An odd last section spans both columns, so no empty cell
 * shows that ground.
 *
 * The caller's card must be a `@container`: the two-column step reads the
 * card's width, not the window's, so it holds beside any rail or panel.
 */
export function AnnouncementSections({ announcement }: { announcement: Announcement }) {
  const sections = announcement.sections ?? [];
  if (sections.length === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-px border-t border-edge bg-edge @[640px]:grid-cols-2">
      {sections.map((section, sectionIndex) => (
        <div
          key={sectionIndex}
          className="space-y-2.5 bg-surface-raised px-8 py-5 @[640px]:last:odd:col-span-2"
          data-testid="announcement-section"
        >
          {section.heading && (
            <h3 className="text-sm font-semibold text-fg">{section.heading}</h3>
          )}
          {section.body && <MarkdownRenderer content={section.body} />}
          {section.links && <AnnouncementLinkList links={section.links} />}
        </div>
      ))}
    </div>
  );
}
