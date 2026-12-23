import React from 'react';
import { TINTED_PILL_EDGE, TINTED_PILL_FILL } from './Pill';

type CountBadgeVariant = 'solid' | 'tinted';
type CountBadgeSize = 'xs' | 'pill';
type CountBadgeTone = 'accent' | 'danger';

interface CountBadgeProps {
  /** The number. A state with no number is `IconBadge`. */
  count: number;
  /**
   * Visual variant. 'tinted' is the standard count: it sets no text color and takes the tone
   * of whatever it sits in. 'solid' is the unread overlay on the rail's News item.
   */
  variant?: CountBadgeVariant;
  /**
   * The fill of a 'solid' badge. 'accent' is news to read (unread announcements).
   * 'danger' is something to fix (a PR's failed checks and conflict). A 'tinted'
   * badge ignores it: its tone is its parent's.
   */
  tone?: CountBadgeTone;
  /**
   * Size. 'pill' = the standard 18px pill that widens with each digit, its digits centered on
   * their own ink. 'xs' = 14px circle overlaid on an icon.
   */
  size?: CountBadgeSize;
  className?: string;
  testId?: string;
}

const SIZE_CLASSES: Record<CountBadgeSize, string> = {
  // 'xs' exists for badges OVERLAID on an app rail item's icon, where the glyph
  // is 20px: an 18px badge is nearly icon-sized and buries whatever it sits on.
  // Keeps the 10px text floor the badge family is grandfathered at, and pairs
  // with a min-w so a 2-digit count widens into a pill instead of clipping.
  xs: 'h-3.5 min-w-3.5 px-[3px] text-[10px] font-semibold tabular-nums',
  // Proportional figures: a tabular "1" is padded to a full digit's width, which
  // put "1204" up to 1.1px right of center when measured from the pixels;
  // proportional ones held every count from 1 to 4 digits within 0.51px.
  pill: 'h-[18px] min-w-[18px] px-1 text-[11px] font-semibold proportional-nums',
};

const SOLID_TONE_CLASSES: Record<CountBadgeTone, string> = {
  accent: 'bg-accent-emphasis text-accent-on',
  // A palette red, like the PR pill's failing and conflicting tones
  // (FIXABLE_BADGE_CLASS in lib/pr-state.ts): white on red-600 is 4.8:1 in
  // every theme, where the theme's danger token is too light to carry white.
  danger: 'bg-red-600 text-white',
};

// 'tinted' sets no text color: the count takes the tone of whatever it sits in
// (muted while its tab is idle, bright when selected or hovered, red in a
// conflict line), and its fill and edge are mixed from that same tone, so it
// reads on any ground behind it.
const TINTED_CLASS = 'border';

const TINTED_STYLE: React.CSSProperties = {
  backgroundColor: TINTED_PILL_FILL,
  borderColor: TINTED_PILL_EDGE,
};

/**
 * Count badge for displaying numeric counts. The standard count is
 * `variant="tinted" size="pill"`, placed right after the label it counts. It
 * takes its parent's text color, so a call site whose parent sets no tone gives
 * the badge one through `className` (`<body>` is `text-fg`, so an untoned badge
 * renders bright). The one other shape is a solid 'xs' circle: overlaid on an
 * icon for the title bar's unread announcements, and after a label for the
 * Changes panel's Pull request section, in the red the Changes button marks a
 * problem with. A state overlaid on an icon, with no number, is `IconBadge`.
 *
 * 'pill' centers the digits' INK rather than their line box. `line-height: 1`
 * centers the em box, and the system UI font's tall ascent leaves digits 0.5 to
 * 1px below center. `text-box` trims the line to the digits' cap height and
 * baseline, but only on the inner span: a bare text node in a flex container
 * sits in an anonymous item the property never reaches. 11px digits are 8px of
 * ink, so the 18px pill leaves an even 5px above and below, which is exact at
 * 100% and 200% display scaling (an odd remainder can never center at 100%).
 *
 * Usage:
 *   <CountBadge count={21} variant="tinted" size="pill" />                       // inside a toned control
 *   <CountBadge count={4} variant="tinted" size="pill" className="text-fg-muted" /> // after a label, toned
 *   <CountBadge count={12} variant="solid" size="xs" />                           // overlaid on an icon
 *   <CountBadge count={2} variant="solid" size="xs" tone="danger" />              // something to fix
 */
export const CountBadge = React.memo(function CountBadge({
  count,
  variant = 'tinted',
  tone = 'accent',
  size = 'pill',
  className,
  testId,
}: CountBadgeProps) {
  const variantClass = variant === 'solid' ? SOLID_TONE_CLASSES[tone] : TINTED_CLASS;
  return (
    <span
      className={`inline-flex items-center justify-center rounded-full leading-none select-none ${SIZE_CLASSES[size]} ${variantClass} ${className ?? ''}`}
      style={variant === 'tinted' ? TINTED_STYLE : undefined}
      data-testid={testId}
    >
      {size === 'pill' ? <span className="[text-box:trim-both_cap_alphabetic]">{count}</span> : count}
    </span>
  );
});
