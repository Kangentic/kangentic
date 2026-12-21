import React from 'react';

type PillSize = 'icon' | 'xs' | 'sm' | 'md' | 'lg' | 'card';
type PillShape = 'round' | 'square';

type PillElement = 'button' | 'span' | 'div';

type PillJustify = 'center' | 'start';

type PillOwnProps = {
  size?: PillSize;
  shape?: PillShape;
  /**
   * Where the content sits when the pill is wider than it (a pill stretched to
   * its slot). A prop rather than a `justify-*` class: two `justify-*` utilities
   * in one class string leave the winner to Tailwind's sort order.
   */
  justify?: PillJustify;
  /** Explicit element type. Auto-detected from `onClick` if omitted. */
  as?: PillElement;
  className?: string;
  children?: React.ReactNode;
};

/**
 * Native attributes for each element type, less `title`: hover text is Tooltip, which wraps
 * the pill (`.claude/rules/one-tooltip.md`).
 */
type ButtonAttrs = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, keyof PillOwnProps | 'title'>;
type SpanAttrs = Omit<React.HTMLAttributes<HTMLSpanElement>, keyof PillOwnProps | 'title'>;
type DivAttrs = Omit<React.HTMLAttributes<HTMLDivElement>, keyof PillOwnProps | 'title'>;

type PillProps = PillOwnProps & (ButtonAttrs | SpanAttrs | DivAttrs);

/**
 * Every pill on a board card, links and labels alike (#1317): 22px tall with
 * 6px ends, so one row of mixed pills shares one geometry. Exported for the
 * card PR pill's measuring copies, which must lay out exactly as the pill does.
 */
export const PILL_CARD_SIZE_CLASS = 'gap-1 min-h-[22px] px-1.5 py-[3px] text-xs';

// Each size carries the height its text line box used to give it (line box +
// vertical padding), because `trimTextChildren` below shrinks a text child to
// its cap height and a pill must not shrink with it.
const SIZE_CLASSES: Record<PillSize, string> = {
  // A round button of one icon, as tall as an `sm` pill beside it.
  icon: 'min-h-6 min-w-6 p-1',
  xs: 'gap-1.5 min-h-[22px] px-2.5 py-[3px] text-xs',
  sm: 'gap-1 min-h-6 min-w-[32px] px-2.5 py-1 text-xs',
  md: 'gap-1.5 min-h-7 min-w-[40px] px-3 py-1.5 text-xs',
  lg: 'gap-2 min-h-9 min-w-[48px] px-4 py-2 text-sm',
  card: PILL_CARD_SIZE_CLASS,
};

/**
 * The `sm` size's side padding (`px-2.5`, one side) and minimum width (`min-w-[32px]`) as numbers,
 * for code that fits pills into a fixed width (the backlog Labels column). Change them with the
 * class string above.
 */
export const PILL_SM_PADDING_X_PX = 10;
export const PILL_SM_MIN_WIDTH_PX = 32;

/**
 * Trims a text run's line box to cap height and baseline, so the pill's
 * `items-center` centers the ink rather than the font's content area. A 12px
 * font's 16px line box centers that content area, and every UI font puts more
 * of it below the baseline than above the caps, so pill text sat ~2px low and
 * read as bottom-aligned beside an icon or a remove button. Metric-driven, so
 * it holds across platforms and fonts where a fixed nudge would not; a browser
 * without `text-box` simply keeps the old placement.
 */
const PILL_TEXT_CLASS = '[text-box:trim-both_cap_alphabetic]';

/**
 * Wrap bare text children in the trimmed span. Consecutive text runs merge into
 * ONE span, so `{count} items` does not become two flex items with the pill's
 * gap between them; whitespace-only runs are passed through, since a flex
 * container drops them anyway. Element children are untouched: a caller that
 * wraps its own text (a `truncate` span) keeps its own metrics.
 */
function trimTextChildren(children: React.ReactNode): React.ReactNode {
  const output: React.ReactNode[] = [];
  let textRun: string[] = [];
  const flush = () => {
    if (textRun.length === 0) return;
    const text = textRun.join('');
    textRun = [];
    if (text.trim() === '') {
      output.push(text);
      return;
    }
    output.push(<span key={`text-${output.length}`} className={PILL_TEXT_CLASS}>{text}</span>);
  };
  for (const child of React.Children.toArray(children)) {
    if (typeof child === 'string' || typeof child === 'number') {
      textRun.push(String(child));
    } else {
      flush();
      output.push(child);
    }
  }
  flush();
  return output;
}

const JUSTIFY_CLASSES: Record<PillJustify, string> = {
  center: 'justify-center',
  start: 'justify-start',
};

const SHAPE_CLASSES: Record<PillShape, string> = {
  round: 'rounded-full',
  square: 'rounded-lg',
};

/**
 * Shared pill/badge/tag component.
 *
 * Provides structural layout (inline-flex, select-none, size-appropriate
 * padding/gap/text, shape rounding). Callers own colors, hover states,
 * transitions, and extras via `className`.
 */
export const Pill = React.memo(React.forwardRef<HTMLElement, PillProps>(function Pill(
  { size = 'md', shape = 'round', justify = 'center', as, className, children, ...rest },
  ref,
) {
  const isInteractive = as === 'button' || (!as && 'onClick' in rest && rest.onClick != null);
  const Element = as ?? (isInteractive ? 'button' : 'span');

  const base = `inline-flex items-center ${JUSTIFY_CLASSES[justify]} select-none ${SIZE_CLASSES[size]} ${SHAPE_CLASSES[shape]}`;
  const interactive = isInteractive ? 'cursor-pointer' : '';
  const classes = `${base} ${interactive} ${className ?? ''}`;

  const elementProps: Record<string, unknown> = { ...rest, ref, className: classes };
  if (Element === 'button' && !('type' in rest)) {
    elementProps.type = 'button';
  }

  return React.createElement(Element, elementProps, trimTextChildren(children));
}));

/**
 * The tint a pill that carries a user-chosen colour is painted with, mixed from the pill's own
 * `color` so it follows whatever hex the user set without any of it being computed in JS. Every
 * surface that renders such a pill shares these, so one label cannot look like two different
 * things depending on whether it is on a card, in a table, or in the editor.
 *
 * A flat 60 percent wash of a surface token does not work here, because what it reads as depends
 * on the token behind it: on a card it measured 1.22, and in the dialog it was 60 percent of the
 * very token the field is painted with, so the pill vanished entirely. A tint mixed from the
 * pill's own colour has no such dependency.
 */
export const TINTED_PILL_FILL = 'color-mix(in srgb, currentColor 14%, transparent)';
export const TINTED_PILL_EDGE = 'color-mix(in srgb, currentColor 35%, transparent)';

/**
 * The label pills with no row around them. `TaskPills` puts them in one wrap run
 * after the priority, so the two wrap as one row rather than the labels wrapping
 * as a block.
 *
 * A label pill is tinted from its own colour: a wash of it behind, a stronger line around it, the
 * colour itself as text. A configured label used to get a flat `surface-hover/60` behind coloured
 * text, which measured 1.22 against the card it sits on, so the pill was invisible and the label
 * read as a stray coloured word. An UNCONFIGURED label keeps the flat treatment, because it has no
 * colour to tint with and its brighter muted text carries the shape on its own.
 */
export function LabelPillItems({ labels, labelColors, size = 'sm' }: { labels: string[]; labelColors: Record<string, string>; size?: 'sm' | 'card' }) {
  return (
    <>
      {labels.map((label) => {
        const look = labelPillLook(labelColors[label]);
        return (
          <Pill key={label} size={size} className={look.className} style={look.style}>
            {label}
          </Pill>
        );
      })}
    </>
  );
}

/**
 * A label pill's classes and style: tinted from its colour when it has one, the flat muted fill
 * when it does not (see `LabelPillItems`). The backlog Labels column measures the coloured look
 * at medium weight with a 2px border (`labelPillWidthPx`), so a change here changes that too.
 */
export function labelPillLook(color: string | undefined): { className: string; style: React.CSSProperties | undefined } {
  if (!color) return { className: 'bg-surface-hover/60 text-fg-muted', style: undefined };
  return { className: 'font-medium border', style: { color, backgroundColor: TINTED_PILL_FILL, borderColor: TINTED_PILL_EDGE } };
}
