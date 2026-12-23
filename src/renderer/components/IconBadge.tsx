import { ArrowUp, Check, Clock, GitCommitHorizontal, Play, X } from 'lucide-react';

/** What an overlay badge says: the icon alone says it, with no count beside it. */
export type IconBadgeKind = 'problems' | 'ready' | 'uncommitted' | 'unpushed' | 'running' | 'idle' | 'attention';

interface IconBadgeProps {
  kind: IconBadgeKind;
  /**
   * 'overlay' (default) clears the icon it sits on with a ring of the window's surface. 'tip' is the
   * same badge leading a tooltip row, on the tip's inverted ground.
   */
  placement?: 'overlay' | 'tip';
  testId?: string;
}

const FILL: Record<IconBadgeKind, string> = {
  // A palette red, as CountBadge's danger tone: white on red-600 is 4.8:1 in every theme.
  problems: 'bg-red-600 text-white',
  // The same palette step: white on emerald-600 is about 3.8:1, past the 3:1 a non-text mark needs.
  ready: 'bg-emerald-600 text-white',
  uncommitted: 'bg-fg-secondary text-surface-raised',
  unpushed: 'bg-fg-secondary text-surface-raised',
  running: 'bg-active text-surface-raised',
  idle: 'bg-active text-surface-raised',
  attention: 'bg-attention text-surface-raised',
};

/** On the tip's inverted ground the grey swaps with it, so it stays a dark disc on light and the reverse. */
const TIP_FILL: Record<IconBadgeKind, string> = {
  ...FILL,
  uncommitted: 'bg-surface-hover text-fg',
  unpushed: 'bg-surface-hover text-fg',
};

/** Heavier strokes than lucide's 2: at 8 to 12px a 2 in 24 box is under a pixel. */
function BadgeGlyph({ kind }: { kind: IconBadgeKind }) {
  switch (kind) {
    case 'problems': return <X size={9} strokeWidth={4} />;
    case 'ready': return <Check size={9} strokeWidth={4} />;
    case 'uncommitted': return <GitCommitHorizontal size={12} strokeWidth={2.8} />;
    case 'unpushed': return <ArrowUp size={9} strokeWidth={4} />;
    // Nudged: a triangle's box center sits left of its visual one.
    case 'running': return <Play size={8} fill="currentColor" className="translate-x-[0.5px]" />;
    // One glyph for both: nothing works right now, and the fill says whether it waits on you.
    // The hands alone, since the disc is the clock's face. Nudged: they reach to the right.
    case 'idle':
    case 'attention': return <Clock size={14} strokeWidth={3.4} className="-translate-x-[0.5px] [&>circle]:hidden" />;
  }
}

/**
 * A 14px icon badge overlaid on a header button, the size the title bar's
 * unread count has. One per button, at the same corner, so the Changes button's
 * git state, the Browser button's live page and the Artifacts button's Designer
 * read as one family. Decorative: the button's tooltip says it in words, or its
 * accessible name does (the Artifacts button).
 *
 * Only `running` moves: it pulses for as long as something works. Opacity only,
 * and still with Animations off, where Play and the clock tell the two apart.
 */
export function IconBadge({ kind, placement = 'overlay', testId }: IconBadgeProps) {
  const overlay = placement === 'overlay';
  return (
    <span
      aria-hidden="true"
      className={`flex size-3.5 items-center justify-center rounded-full ${overlay ? `pointer-events-none absolute -right-1 -top-0.5 ring-2 ring-surface-raised ${FILL[kind]}` : TIP_FILL[kind]} ${kind === 'running' ? 'animate-pulse' : ''}`}
      data-testid={testId}
      data-badge={kind}
    >
      <BadgeGlyph kind={kind} />
    </span>
  );
}
