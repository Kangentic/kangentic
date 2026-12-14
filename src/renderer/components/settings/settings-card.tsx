import type React from 'react';
import { Children, Fragment, useId } from 'react';
import { Check, ChevronDown, ExternalLink, Info, TriangleExclamationPoint } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useAnySettingVisible, useSettingVisible } from './settings-search';
import { SETTING_LABEL_CLASS, SETTING_DESCRIPTION_CLASS } from '../SettingText';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { ToggleSwitch } from './shared';
import { SegmentedControl } from '../SegmentedControl';
import type { SegmentedControlOption } from '../SegmentedControl';

/**
 * The settings card: one feature per card, its master switch (if it has one)
 * in the header, and the settings that depend on it inside, each in its own
 * tile. Every settings tab builds from these few pieces so the shape cannot
 * drift between them. The rules and their enforcement: `.claude/rules/settings-card-design.md`.
 *
 * The rules the design settled on:
 *  - The card itself is clear (the panel shows through) and each control sits
 *    in a tile LIGHTER than the panel. Nothing is darker than the panel: a
 *    recessed well reads heavy and dim, and was ruled out for that.
 *  - Every child of a card body is a tile: `CardRow`, `CardToggleRow`,
 *    `CardGroupTile` for a titled group that collapses, or `CardTile` for
 *    anything custom. Tabs never style a tile by hand.
 *  - Every switch, trailing button and dropdown arrow in a card ends on one
 *    right edge, the header's switch included, and the header's icon and every
 *    tile's content start on one left edge, the same inset on both sides. Both
 *    follow from the geometry below, which is why it is numbers rather than
 *    classes.
 *  - A card's body shows only while its switch is on. The caller decides, by
 *    passing `children` only then, because some bodies keep a line visible
 *    while off (Mobile Devices keeps its two docs links).
 *  - Row descriptions live in an info tooltip (`InfoTip`) so a long tab reads
 *    as a list of names. A short card may keep them inline instead
 *    (`CardToggleRow`'s `inlineDescription`), which Browser automation does.
 *  - The header keeps its one description line visible: it says what the
 *    whole feature is, which is the thing a reader needs before any row.
 *    Every visible description fits on one line (the rule's character budget).
 *  - Search keeps working because every row still carries its registry id,
 *    and a card stays visible while any id inside it matches.
 *  - A click anywhere on a switch's header or row flips it, as the whole of a
 *    `ToggleCard` does (`rowClickToggle`). The header cannot be the button
 *    itself the way a ToggleCard is, because it can hold an `InfoTip`, and a
 *    button inside a button is invalid.
 */

/** How far the tiles sit in from the card's edge, on the sides and below the last one. */
const CARD_BODY_INSET_PX = 12;
/** The gap between one tile and the next. */
const TILE_GAP_PX = 6;
/**
 * How far a tile's content sits in from the tile's edges, and how far the
 * header's icon and switch sit inside the header's click target. ONE inset on
 * both sides of every tile and of the header's row, so the card's icon and
 * every tile's content start on one left edge, and every switch, arrow and
 * trailing button ends on one right edge.
 *
 * Tiles used to sit 40px in, putting each label on the card title's line. That
 * indent went: the card and its tiles already group a feature, and a dialog's
 * cards (the Edit automation dialog) use this flush geometry, so Settings and
 * dialogs now share one tile shape.
 */
const TILE_INSET_PX = 16;
const HEADER_ICON_COLUMN_PX = 16;
const HEADER_ICON_GAP_PX = 12;
/**
 * The header's click target is tile-shaped: inset from the card's sides like a
 * tile, with a tile gap above it and a tile gap between it and the first tile,
 * so its hover fill never runs into the option below. The gap plus this
 * padding keeps the header's content 14px from the card edge, as before.
 */
const HEADER_TARGET_VERTICAL_PADDING_PX = 8;
/** A nested tile (Only localhost under Allow navigation) starts this much further in. */
const NESTED_TILE_INDENT_PX = 30;
/** A tile's vertical padding: Tailwind's `py-3`, which `TILE_CLASS` carries. */
const TILE_VERTICAL_PADDING_PX = 12;
/**
 * A group tile's header target sits this far inside the tile, so its hover
 * fill is its own rounded rect that clears the tile's edge and the items
 * below. The header's content keeps the tiles' insets, which is why the
 * target's own padding is the tile's less this.
 */
const GROUP_HEADER_TARGET_INSET_PX = 4;
/** The space between a group header's hover fill and the group's first items. */
const GROUP_BODY_TOP_GAP_PX = 4;

/** The fill and corners every tile shares. */
const TILE_FILL_CLASS = 'rounded-md bg-surface-hover/40';
/** The fill, corners and vertical padding every tile shares. The horizontal padding is `TILE_STYLE`. */
const TILE_CLASS = `${TILE_FILL_CLASS} py-3`;
const TILE_STYLE: React.CSSProperties = { paddingLeft: TILE_INSET_PX, paddingRight: TILE_INSET_PX };

/** Controls inside a toggle's row that own their click. */
const OWN_CLICK_SELECTOR = 'button, a, input, select, textarea, [role="switch"]';

/**
 * A click handler that flips a switch from anywhere on its row, or undefined
 * when there is nothing to flip. A click on a control of the row's own (the
 * switch itself, an `InfoTip`, a link) is left to that control: the switch
 * already flips on its own click, and reading a tooltip must not change a
 * setting.
 */
function rowClickToggle(toggle: (() => void) | undefined): React.MouseEventHandler<HTMLDivElement> | undefined {
  if (!toggle) return undefined;
  return (event) => {
    const target = event.target;
    if (target instanceof Element) {
      const control = target.closest(OWN_CLICK_SELECTOR);
      if (control && event.currentTarget.contains(control)) return;
    }
    toggle();
  };
}

interface SettingsCardProps {
  icon: React.ReactNode;
  label: string;
  /** One line under the title. Omitted where the title needs none (an agent's Accounts card). */
  description?: string;
  /** Registry id of the header's own setting (the master switch), if it has one. */
  searchId?: string;
  /** Registry ids of the rows inside, so a search hit on any of them keeps the card. */
  searchIds?: string[];
  /** The master switch. Omit for a header-only card (Branches, Pull requests). */
  checked?: boolean;
  onChange?: (value: boolean) => void;
  /** A longer note behind an info icon on the title, e.g. MCP Server's "How it works". */
  info?: string;
  /**
   * The prerequisite that is still off, as a short tag after the title
   * ("Needs indexing"). While it is set the icon, title and description dim
   * and the caller leaves the body out. The description stays as it is, so the
   * card still says what the feature is; the tag alone says what it is waiting
   * for, and stays at full strength. The switch stays usable, as a waiting
   * Index line's does, so the card is never a dead end: the caller's onChange
   * turns the prerequisite on with the feature (the Knowledge Graph turns the
   * index on).
   */
  requirement?: string;
  /**
   * A state tag after the title that dims nothing ("Off"), for a card shown
   * outside Settings that reports a feature's state rather than waiting on one:
   * the Knowledge Graph's own off card. Same look as `requirement`'s tag.
   */
  tag?: string;
  /**
   * Tiles only: `CardRow`, `CardToggleRow`, `CardGroupTile`, `CardTile`. Pass
   * it only when it should show.
   */
  children?: React.ReactNode;
  /**
   * One button in the header's right slot, for a card with no switch (the
   * Workflow agent prompt's Expand). It ends on the switches' right edge, as a
   * switch would. Never set together with `checked`.
   */
  headerAction?: React.ReactNode;
  /** A small mark right after the title, such as the spinner of a read in progress (Accounts). */
  titleAdornment?: React.ReactNode;
  /**
   * The card stands in for one whose subject is not known yet (task #1202): the icon and the title
   * draw as still skeleton bars, `label` stays the card's name for assistive tech, and the card is
   * marked busy. Its body and `headerAction` are the caller's skeleton tiles.
   */
  placeholder?: boolean;
  testId?: string;
}

/** The fill of a skeleton bar: lighter than a tile, still, with no pulse. */
export const SKELETON_BAR_CLASS = 'rounded-sm bg-fg/[0.08]';

export function SettingsCard({
  icon, label, description, searchId, searchIds, checked, onChange, info, requirement, tag, children, headerAction, titleAdornment, placeholder, testId,
}: SettingsCardProps) {
  const visible = useAnySettingVisible([...(searchId ? [searchId] : []), ...(searchIds ?? [])]);
  if (!visible) return null;
  const hasSwitch = checked !== undefined && onChange !== undefined;
  const unavailable = requirement !== undefined;
  // Dims what the card is, never the tag that says what it needs.
  const dimmed = unavailable ? 'opacity-50' : '';
  const toggle = checked !== undefined && onChange !== undefined
    ? () => onChange(!checked)
    : undefined;

  return (
    <section
      className="rounded-lg border border-edge"
      data-testid={testId ?? (searchId ? `settings-card-${searchId}` : undefined)}
      aria-label={label}
      aria-busy={placeholder ? true : undefined}
    >
      {/* The outer layer insets the header like a tile and leaves a tile gap
          above and below; the inner layer is the click target, so its hover
          fill is a tile-shaped rect that never touches the first tile. The
          icon lines up with the tiles' content, and the switch with their
          right edge. */}
      <div
        style={{ padding: `${TILE_GAP_PX}px ${CARD_BODY_INSET_PX}px` }}
      >
        <div
          onClick={rowClickToggle(toggle)}
          style={{
            paddingLeft: TILE_INSET_PX,
            paddingRight: TILE_INSET_PX,
            paddingTop: HEADER_TARGET_VERTICAL_PADDING_PX,
            paddingBottom: HEADER_TARGET_VERTICAL_PADDING_PX,
            columnGap: HEADER_ICON_GAP_PX,
          }}
          className={`flex items-center rounded-md ${
            toggle ? 'cursor-pointer select-none transition-colors hover:bg-surface-hover/40' : ''
          }`}
        >
          <span
            className={`flex flex-shrink-0 justify-center text-fg-muted ${dimmed}`}
            style={{ width: HEADER_ICON_COLUMN_PX }}
            aria-hidden="true"
          >
            {placeholder ? <span className={`block h-4 w-4 ${SKELETON_BAR_CLASS}`} /> : icon}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className={`${SETTING_LABEL_CLASS} font-semibold ${dimmed}`}>
                {placeholder ? (
                  <>
                    <span className={`my-1 block h-3 w-[84px] ${SKELETON_BAR_CLASS}`} aria-hidden="true" />
                    <span className="sr-only">{label}</span>
                  </>
                ) : label}
              </h3>
              {titleAdornment}
              {info ? <InfoTip label={label} text={info} /> : null}
              {requirement ? <SettingTag>{requirement}</SettingTag> : null}
              {tag ? <SettingTag>{tag}</SettingTag> : null}
            </div>
            {description ? <p className={`${SETTING_DESCRIPTION_CLASS} mt-0.5 ${dimmed}`}>{description}</p> : null}
          </div>
          {hasSwitch ? (
            <ToggleSwitch
              checked={checked}
              onChange={onChange}
              ariaLabel={label}
              // The switch, not the card, carries `setting-row-<id>`: that id
              // named the role="switch" element before cards existed, and tests
              // and settings search both address a toggle by it.
              testId={searchId ? `setting-row-${searchId}` : undefined}
            />
          ) : null}
          {!hasSwitch && headerAction ? <div className="flex flex-shrink-0">{headerAction}</div> : null}
        </div>
      </div>
      {/* Counted, not truthiness: a `.map()` over nothing is an empty array,
          which is truthy and drew an empty padded body under the header. */}
      {Children.toArray(children).length > 0 ? (
        <div
          className="flex flex-col"
          style={{ paddingLeft: CARD_BODY_INSET_PX, paddingRight: CARD_BODY_INSET_PX, paddingBottom: CARD_BODY_INSET_PX, rowGap: TILE_GAP_PX }}
        >
          {children}
        </div>
      ) : null}
    </section>
  );
}

/**
 * An info icon whose tip carries a row's description, as a label that wraps. A
 * real button, so a keyboard user opens the tip by focus, and it stays a button
 * for `OWN_CLICK_SELECTOR`: a click on it never flips the row's switch. Its name
 * says what it is about; the text is its description, read without hovering.
 */
export function InfoTip({ label, text }: { label: string; text: string }) {
  const { t } = useLingui();
  return (
    <Tooltip label={text}>
      <button
        type="button"
        aria-label={t`About ${label}`}
        className="flex flex-shrink-0 rounded text-fg-faint hover:text-fg-tertiary focus:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-help"
      >
        <Info size={13} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

/** A small tag after a row's label, such as the host a setting applies to. */
export function SettingTag({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex-shrink-0 rounded border border-edge px-1.5 text-[11px] leading-[18px] text-fg-muted">
      {children}
    </span>
  );
}

interface CardTileProps {
  children: React.ReactNode;
  /** Layout inside the tile, e.g. `flex items-center justify-between gap-3`. Never a fill or padding. */
  className?: string;
  /** For a tile a library positions, e.g. a sortable row's transform. Merged over the tile's insets. */
  style?: React.CSSProperties;
  /** For a tile a library measures, e.g. dnd-kit's `setNodeRef`. */
  ref?: React.Ref<HTMLDivElement>;
  testId?: string;
}

/**
 * A tile for content that is not one setting row: the Rebuild action, the
 * relay's controls with their docs link, a group of paired phones with Pair a
 * device, a sortable shortcut. It carries the same fill, corners and insets as
 * `CardRow` and `CardToggleRow`, so a custom block lines up with the rows
 * around it.
 */
export function CardTile({ children, className, style, ref, testId }: CardTileProps) {
  return (
    <div
      ref={ref}
      className={`${TILE_CLASS} ${className ?? ''}`}
      style={style ? { ...TILE_STYLE, ...style } : TILE_STYLE}
      data-testid={testId}
    >
      {children}
    </div>
  );
}

interface CardAddRowProps {
  /** The row's icon and label, e.g. a Plus and "Add prompt". */
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  testId?: string;
}

/**
 * The Add row at the bottom of an ordered list: a dashed, full-width button in
 * the tile's place, the shape the Column Manager's automations list uses. It
 * stands where the next item will appear, so adding never comes from a header.
 */
export function CardAddRow({ children, onClick, disabled, testId }: CardAddRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className="flex w-full cursor-pointer select-none items-center justify-center gap-1.5 rounded-md border border-dashed border-edge/70 py-2 text-xs text-fg-muted transition-colors hover:border-edge hover:text-fg-tertiary disabled:cursor-default disabled:opacity-50"
    >
      {children}
    </button>
  );
}

interface CardGroupTileProps {
  /** The group's name, on the tile's label line. */
  label: string;
  /** How many items the group holds, in a badge after the label. */
  count: number;
  open: boolean;
  onToggle: () => void;
  /** The group's items. Mounted while closed, but hidden, so they animate and leave the tab order. */
  children: React.ReactNode;
  testId?: string;
}

/** The header target's padding: the tile's insets less the target's own inset, so the content does not move. */
const GROUP_HEADER_TARGET_STYLE: React.CSSProperties = {
  paddingLeft: TILE_INSET_PX - GROUP_HEADER_TARGET_INSET_PX,
  paddingRight: TILE_INSET_PX - GROUP_HEADER_TARGET_INSET_PX,
  paddingTop: TILE_VERTICAL_PADDING_PX - GROUP_HEADER_TARGET_INSET_PX,
  paddingBottom: TILE_VERTICAL_PADDING_PX - GROUP_HEADER_TARGET_INSET_PX,
};
const GROUP_BODY_STYLE: React.CSSProperties = {
  ...TILE_STYLE,
  paddingTop: GROUP_BODY_TOP_GAP_PX,
  paddingBottom: TILE_VERTICAL_PADDING_PX,
};

/**
 * A titled group of items in one tile that collapses (MCP Server's tool
 * groups): the label and its count on the left, a chevron on the switches'
 * right edge. The header is the click target. Like the card header's, it is
 * tile-shaped and inset, so its hover fill clears the tile's edge and never
 * touches the first items. The caller owns `open`, which is how a group can
 * open again on every visit.
 *
 * The body stays mounted while closed so it can animate both ways: its height
 * tweens through a 0fr/1fr grid row and the chevron turns with it
 * (`.card-group-body` and `.card-group-chevron` in index.css, which honor the
 * Animations setting and the web build's reduced motion), and the body is hidden once shut,
 * so a closed group's items leave the tab order. The Edit automation dialog's
 * `RuleCard` draws its body the same way: a change to the style or the inner
 * wrapper here belongs there too.
 */
export function CardGroupTile({ label, count, open, onToggle, children, testId }: CardGroupTileProps) {
  const bodyId = useId();
  return (
    <section className={TILE_FILL_CLASS} aria-label={label} data-testid={testId}>
      <div style={{ padding: GROUP_HEADER_TARGET_INSET_PX }}>
        {/* The hover fill sits on the tile's own /40, so /50 here reads as
            strong as a toggle row's /70 on the bare panel. */}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={bodyId}
          className="group flex w-full cursor-pointer items-center gap-2 rounded text-left transition-colors hover:bg-surface-hover/50"
          style={GROUP_HEADER_TARGET_STYLE}
          data-testid={testId ? `${testId}-toggle` : undefined}
        >
          <span className={SETTING_LABEL_CLASS}>{label}</span>
          <CountBadge count={count} variant="tinted" size="pill" className="text-fg-muted" />
          <ChevronDown
            size={16}
            className={`card-group-chevron ml-auto flex-shrink-0 text-fg-muted group-hover:text-fg ${open ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>
      <div
        id={bodyId}
        className="card-group-body"
        style={{ gridTemplateRows: open ? '1fr' : '0fr', visibility: open ? 'visible' : 'hidden' }}
        data-testid={testId ? `${testId}-body` : undefined}
      >
        <div className="min-h-0 overflow-hidden">
          <div style={GROUP_BODY_STYLE}>{children}</div>
        </div>
      </div>
    </section>
  );
}

/** What a status row is saying: nothing to flag, done, worth a look, or broken. */
export type CardStatusTone = 'neutral' | 'ready' | 'caution' | 'failure';

interface CardStatusRowProps {
  /** What the feature is doing now: "Indexing", "Download failed". */
  label: string;
  /** Its figure, at the switch's edge: "58%, about 12 min left". */
  value: string;
  tone?: CardStatusTone;
  /** 0 to 100 draws the progress track under the row; null draws none. */
  percent?: number | null;
  /** The track's accessible name, e.g. "Source code embedded". */
  progressLabel?: string;
  /** The tile's test id; the label and value take `-label` and `-text` after it. */
  testId?: string;
  /** Replaces the value's `-text` id, e.g. a ready marker a demo scene waits on. */
  valueTestId?: string;
}

/**
 * One status row: what a feature is doing on the label's line, its figure at
 * the switch's edge, and a track while it runs. A card's own status takes this
 * shape (Search quality's model), so a download reads the same everywhere. A
 * card's list of sources or models takes `CardSourceList` (the Index card's
 * sources, Dictation's live and refinement models), which keeps the same value,
 * check, tone and track on one line per entry.
 *
 * A problem (caution, failure) tints the state word and puts its icon right
 * before it; the value stays neutral. Ready puts a green check by the value.
 * The track is the edge token, lighter than the tile, so its unfilled part
 * shows.
 */
export function CardStatusRow({ label, value, tone = 'neutral', percent = null, progressLabel, testId, valueTestId }: CardStatusRowProps) {
  const labelTone = tone === 'caution' ? 'text-warning' : tone === 'failure' ? 'text-danger' : 'text-fg';
  const width = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <CardTile className="flex flex-col gap-2" testId={testId}>
      <div className="flex items-center justify-between gap-3">
        <span className="flex flex-shrink-0 items-center gap-1.5">
          {tone === 'caution' || tone === 'failure' ? (
            <TriangleExclamationPoint size={14} className={labelTone} aria-hidden="true" />
          ) : null}
          <span className={`text-sm font-medium ${labelTone}`} data-testid={testId ? `${testId}-label` : undefined}>{label}</span>
        </span>
        {/* Shrinks and ends in an ellipsis past the tile's edge, with the whole
            value on hover: a failure's value is its error, which can carry a
            URL far wider than the tile. The span's own text already reads the
            value, so the tip adds no description. */}
        <Tooltip label={value} describe={false}>
          <span
            className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[13px] tabular-nums text-fg-secondary"
            data-testid={valueTestId ?? (testId ? `${testId}-text` : undefined)}
          >
            {tone === 'ready' ? <Check size={14} className="flex-shrink-0 text-emerald-500" aria-hidden="true" /> : null}
            <span className="truncate">{value}</span>
          </span>
        </Tooltip>
      </div>
      {percent !== null ? <ProgressTrack percent={width} label={progressLabel} /> : null}
    </CardTile>
  );
}

interface CardLinkRowProps {
  /** What the links are: "License". */
  label: string;
  /** Each opens its `href`; two or more read "A and B". */
  links: ReadonlyArray<{ label: string; href: string }>;
  /** Opens a link outside the app. The tab passes the shell bridge. */
  onOpen: (href: string) => void;
  testId?: string;
}

/**
 * A status row whose value is links: the label on the left, the links at the
 * switches' edge, an external-link mark after the last. The Dictation and
 * Knowledge Graph tabs name their models' licenses this way.
 */
export function CardLinkRow({ label, links, onOpen, testId }: CardLinkRowProps) {
  return (
    <CardTile className="flex items-center justify-between gap-3" testId={testId}>
      <span className="flex-shrink-0 text-sm font-medium text-fg">{label}</span>
      <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[13px] text-fg-secondary">
        {links.map((link, index) => (
          <Fragment key={link.href}>
            {index > 0 ? <span className="text-fg-muted"><Trans context="between two links">and</Trans></span> : null}
            <Tooltip label={link.href}>
              <button
                type="button"
                onClick={() => onOpen(link.href)}
                className="inline-flex cursor-pointer items-center gap-1 rounded text-accent hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                data-testid={testId ? `${testId}-link` : undefined}
              >
                {link.label}
                {index === links.length - 1 ? <ExternalLink size={12} aria-hidden="true" /> : null}
              </button>
            </Tooltip>
          </Fragment>
        ))}
      </span>
    </CardTile>
  );
}

/**
 * The progress track every status in a card draws: the edge token, lighter
 * than the tile, so its unfilled part shows, and the accent fill.
 */
function ProgressTrack({ percent, label }: { percent: number; label?: string }) {
  const width = Math.max(0, Math.min(100, percent));
  return (
    <div
      className="h-1.5 overflow-hidden rounded-full bg-edge"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${width}%` }} />
    </div>
  );
}

/** One line of a `CardSourceList`: a source, its state, and its switch. */
export interface CardSourceLineProps {
  label: string;
  /** Behind an info icon after the label. Omit for none. */
  info?: string;
  /** Its state or size, at the switch's edge: "1,002", "22%, 3 min left". */
  value?: string;
  /**
   * `ready` puts a green check by the value; `muted` reads it as what the
   * source would cover while it is off; `caution` tints `problem` before the
   * value and puts its icon before the line's name, the rest staying neutral.
   */
  tone?: 'neutral' | 'ready' | 'muted' | 'caution';
  /** With `caution`: the state word ("A call failed"). */
  problem?: string;
  /** 0 to 100 draws the progress track under the line; null draws none. */
  percent?: number | null;
  progressLabel?: string;
  /**
   * The prerequisite still missing, as a tag in place of the value. Dims the
   * line's name, but its switch stays usable: a source that is on by default
   * waits here, and has to be switchable off before it ever runs.
   */
  requirement?: string;
  /** The line's switch. Omit for a source that is always on while its card is:
   *  it shows a locked switch, on. */
  toggle?: { checked: boolean; onChange: (value: boolean) => void; testId?: string };
  testId?: string;
}

/**
 * A card's sources as one list tile, one line each: the name, its state or
 * size at the switch's edge, and the switch. Lines are divided by a hairline,
 * and a running source keeps its line and gains a track under it. The Index
 * card lists everything the index holds this way, so a source is one line
 * however much it has to say, and the detail lives in the Knowledge Graph's
 * Index panel.
 */
export function CardSourceList({ lines, testId, readOnly = false }: {
  lines: ReadonlyArray<CardSourceLineProps>;
  testId?: string;
  /**
   * No switch column: the list says what the index holds and Settings is where
   * it changes. The Knowledge Graph's Index panel reads this way, so it matches
   * the Settings card line for line without offering a control it does not own.
   */
  readOnly?: boolean;
}) {
  return (
    <CardTile testId={testId}>
      {/* The lines carry their own vertical padding, so the tile's is taken
          back and a line's hairline runs the tile's full height apart. */}
      <div className="-my-3 flex flex-col divide-y divide-edge/60">
        {lines.map((line) => <CardSourceLine key={line.label} {...line} readOnly={readOnly} />)}
      </div>
    </CardTile>
  );
}

function CardSourceLine({ label, info, value, tone = 'neutral', problem, percent = null, progressLabel, requirement, toggle, testId, readOnly }: CardSourceLineProps & { readOnly: boolean }) {
  const { t } = useLingui();
  const unavailable = requirement !== undefined;
  const dimmed = unavailable ? 'opacity-50' : '';
  const valueTone = tone === 'muted' ? 'text-fg-muted' : 'text-fg-secondary';
  return (
    <div className="flex flex-col gap-2 py-3" data-testid={testId}>
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {tone === 'caution' && !unavailable ? (
            <TriangleExclamationPoint size={14} className="flex-shrink-0 text-warning" aria-hidden="true" />
          ) : null}
          <span className={`${SETTING_LABEL_CLASS} ${dimmed}`}>{label}</span>
          {info ? <InfoTip label={label} text={info} /> : null}
        </div>
        {unavailable ? (
          <SettingTag>{requirement}</SettingTag>
        ) : (
          <span
            className={`flex items-center gap-1.5 whitespace-nowrap text-[13px] tabular-nums ${valueTone}`}
            data-testid={testId ? `${testId}-value` : undefined}
          >
            {tone === 'ready' ? <Check size={14} className="flex-shrink-0 text-emerald-500" aria-hidden="true" /> : null}
            {tone === 'caution' && problem ? (
              <span><span className="text-warning">{problem}</span>{value ? `, ${value}` : ''}</span>
            ) : value}
          </span>
        )}
        {readOnly ? null : toggle ? (
          <ToggleSwitch
            checked={toggle.checked}
            onChange={toggle.onChange}
            ariaLabel={label}
            testId={toggle.testId}
          />
        ) : (
          // On for as long as its card is: shown, so every source reads the
          // same way, and locked, so it is never mistaken for a choice.
          <ToggleSwitch
            checked
            onChange={() => undefined}
            disabled
            readOnly
            ariaLabel={t`${label}, always on`}
            disabledReason={t`Always on while the index is on`}
            testId={testId ? `${testId}-locked` : undefined}
          />
        )}
      </div>
      {percent !== null && !unavailable ? <ProgressTrack percent={percent} label={progressLabel} /> : null}
    </div>
  );
}

interface CardRowProps {
  label: string;
  description: string;
  searchId?: string;
  /** The control (a Select, an input, a combobox), rendered under the label. */
  children: React.ReactNode;
  /** Rendered after the label, e.g. a `SettingTag`. */
  labelTrailing?: React.ReactNode;
  /** Rendered at the right end of the label line, on the card's right edge, e.g. a detected version. */
  trailing?: React.ReactNode;
  /** The control sits on the label's line, at the switches' right edge, for one small enough to fit (a `NumberStepper`). */
  inline?: boolean;
}

/** A setting inside a card whose control sits under its label, in its own tile. */
export function CardRow({ label, description, searchId, children, labelTrailing, trailing, inline }: CardRowProps) {
  const visible = useSettingVisible(searchId);
  if (!visible) return null;
  return (
    <div
      className={`flex ${inline ? 'items-center gap-3' : 'flex-col gap-1.5'} ${TILE_CLASS}`}
      style={TILE_STYLE}
      data-testid={searchId ? `setting-row-${searchId}` : undefined}
    >
      <div className={`flex items-center gap-1.5 ${inline ? 'min-w-0 flex-1' : ''}`}>
        <span className={SETTING_LABEL_CLASS}>{label}</span>
        <InfoTip label={label} text={description} />
        {labelTrailing}
        {trailing ? <div className="ml-auto flex min-w-0 items-center">{trailing}</div> : null}
      </div>
      {children}
    </div>
  );
}

/** Each switch column of a card table. */
const TABLE_SWITCH_COLUMN_PX = 56;
/** The tile a card table's last column gets to itself. */
const TABLE_SIDE_TILE_PX = 148;
/** A side tile's own inset, tighter than `TILE_INSET_PX`, so its control has the room. */
const TABLE_SIDE_TILE_INSET_PX = 10;

interface CardTableHeadsProps {
  label: string;
  /** One heading per switch column. */
  switchColumns: readonly string[];
  /** The side tile's heading. */
  side: string;
}

/**
 * The column headings over a card table's `CardTableRow`s. It is the one thing in a
 * card body with no fill, since headings label tiles and are not one. Its columns
 * add the main tile's right inset to the tile gap, so each heading stays over its column.
 */
export function CardTableHeads({ label, switchColumns, side }: CardTableHeadsProps) {
  const spacer = TILE_INSET_PX - TILE_GAP_PX;
  return (
    <div
      className="grid items-center text-xs text-fg-muted"
      style={{
        gridTemplateColumns: `minmax(0, 1fr) repeat(${switchColumns.length}, ${TABLE_SWITCH_COLUMN_PX}px) ${spacer}px ${TABLE_SIDE_TILE_PX}px`,
        columnGap: TILE_GAP_PX,
        paddingLeft: TILE_INSET_PX,
        paddingBottom: 2,
      }}
    >
      <span>{label}</span>
      {switchColumns.map((column) => <span key={column} className="text-center">{column}</span>)}
      <span />
      <span style={{ paddingLeft: TABLE_SIDE_TILE_INSET_PX }}>{side}</span>
    </div>
  );
}

interface CardTableRowProps {
  label: string;
  description: string;
  searchId?: string;
  /** One cell per switch column, in the order of `CardTableHeads`. */
  switches: readonly React.ReactNode[];
  /** The control in the side tile. */
  side: React.ReactNode;
  /** A line under the row, such as why a file was refused. */
  footer?: React.ReactNode;
}

/**
 * One row of a card table, for settings that share columns. Two tiles sit side by
 * side, so the gap between them runs down the table as a gutter and sets the side
 * column apart. Switches do not make the row one click target: with several in a
 * row, a click on the tile could not say which one it meant.
 */
export function CardTableRow({ label, description, searchId, switches, side, footer }: CardTableRowProps) {
  const visible = useSettingVisible(searchId);
  if (!visible) return null;
  return (
    <div data-testid={searchId ? `setting-row-${searchId}` : undefined}>
      <div className="grid" style={{ gridTemplateColumns: `minmax(0, 1fr) ${TABLE_SIDE_TILE_PX}px`, columnGap: TILE_GAP_PX }}>
        <div
          className={`grid items-center ${TILE_CLASS}`}
          style={{ ...TILE_STYLE, gridTemplateColumns: `minmax(0, 1fr) repeat(${switches.length}, ${TABLE_SWITCH_COLUMN_PX}px)`, columnGap: TILE_GAP_PX }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={SETTING_LABEL_CLASS}>{label}</span>
            <InfoTip label={label} text={description} />
          </div>
          {switches.map((cell, index) => (
            // The cells are positional and never reorder.
            <div key={index} className="flex justify-center">{cell}</div>
          ))}
        </div>
        <div
          className={`flex items-center justify-center ${TILE_FILL_CLASS}`}
          style={{ paddingLeft: TABLE_SIDE_TILE_INSET_PX, paddingRight: TABLE_SIDE_TILE_INSET_PX }}
        >
          {side}
        </div>
      </div>
      {footer}
    </div>
  );
}

interface CardChoiceRowProps<T extends string> {
  label: string;
  description: string;
  searchId?: string;
  options: readonly SegmentedControlOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Test hook on the segmented control. */
  testId?: string;
  /** Show the description under the label instead of behind an info icon. */
  inlineDescription?: boolean;
  /** A status line under the row, e.g. which models a preset picked. */
  children?: React.ReactNode;
}

/**
 * A setting with a few short named choices (two to four), in its own tile:
 * label on the left, a segmented control on the right, ending on the same edge
 * as the switches. A short fixed choice uses this rather than a dropdown, so
 * every option shows at once and any is one click away.
 */
export function CardChoiceRow<T extends string>({
  label, description, searchId, options, value, onChange, testId, inlineDescription, children,
}: CardChoiceRowProps<T>) {
  const visible = useSettingVisible(searchId);
  if (!visible) return null;
  return (
    <div
      className={`flex flex-col gap-1.5 ${TILE_CLASS}`}
      style={TILE_STYLE}
      data-testid={searchId ? `setting-row-${searchId}` : undefined}
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={SETTING_LABEL_CLASS}>{label}</span>
            {inlineDescription ? null : <InfoTip label={label} text={description} />}
          </div>
          {inlineDescription ? <p className={`${SETTING_DESCRIPTION_CLASS} mt-0.5`}>{description}</p> : null}
        </div>
        <SegmentedControl options={options} value={value} onChange={onChange} ariaLabel={label} testId={testId} quiet />
      </div>
      {children}
    </div>
  );
}

/**
 * A value that belongs to a toggle row's switch (When idle's Minutes idle):
 * its own line in the same tile, under a hairline, with its control at the
 * switches' right edge. The caller passes it only while the switch is on.
 */
export interface CardAttachedLine {
  label: string;
  /** Registry id, so a search hit on the value keeps the row; its line carries `setting-row-<id>`. */
  searchId?: string;
  /** The control at the right edge, e.g. a `NumberStepper`. */
  control: React.ReactNode;
}

interface CardToggleRowProps {
  label: string;
  description: string;
  searchId?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  /** Show the description under the label instead of behind an info icon. */
  inlineDescription?: boolean;
  /** Indent under the row above, for a setting that only matters when that one is on. */
  nested?: boolean;
  disabled?: boolean;
  /** Rendered after the label, e.g. a `SettingTag`. */
  labelTrailing?: React.ReactNode;
  /** A value that belongs to this switch, on a second line of the tile. Pass it only while it should show. */
  attached?: CardAttachedLine;
}

/**
 * An on/off setting inside a card, in its own tile: label on the left, switch
 * on the right. The whole tile is the click target, and the hover tint fills
 * it, so the edge of the target is the edge of the tile.
 *
 * With `attached`, the tile holds two lines divided by a hairline, the way a
 * `CardSourceList` divides its sources. Only the switch's line is the click
 * target, and the hover tint fills only it: a click on the value's line must
 * never flip the switch above it.
 */
export function CardToggleRow({
  label, description, searchId, checked, onChange, inlineDescription, nested, disabled, labelTrailing, attached,
}: CardToggleRowProps) {
  const visible = useAnySettingVisible([...(searchId ? [searchId] : []), ...(attached?.searchId ? [attached.searchId] : [])]);
  if (!visible) return null;
  const toggle = disabled ? undefined : () => onChange(!checked);
  const toggleLine = (
    <>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className={SETTING_LABEL_CLASS}>{label}</span>
          {inlineDescription ? null : <InfoTip label={label} text={description} />}
          {labelTrailing}
        </div>
        {inlineDescription ? <p className={`${SETTING_DESCRIPTION_CLASS} mt-0.5`}>{description}</p> : null}
      </div>
      <ToggleSwitch
        checked={checked}
        onChange={onChange}
        disabled={disabled}
        ariaLabel={label}
        // `setting-row-<id>` on the switch itself, as on the card header's.
        testId={searchId ? `setting-row-${searchId}` : undefined}
      />
    </>
  );
  const clickTargetClass = toggle ? 'cursor-pointer select-none transition-colors hover:bg-surface-hover/70' : '';

  if (!attached) {
    return (
      <div
        onClick={rowClickToggle(toggle)}
        style={nested ? { ...TILE_STYLE, marginLeft: NESTED_TILE_INDENT_PX } : TILE_STYLE}
        className={`flex items-center gap-3 ${TILE_CLASS} ${clickTargetClass}`}
      >
        {toggleLine}
      </div>
    );
  }

  return (
    <div className={TILE_FILL_CLASS} style={nested ? { marginLeft: NESTED_TILE_INDENT_PX } : undefined}>
      <div
        onClick={rowClickToggle(toggle)}
        style={TILE_STYLE}
        className={`flex items-center gap-3 rounded-t-md py-3 ${clickTargetClass}`}
      >
        {toggleLine}
      </div>
      <div style={TILE_STYLE}>
        <div
          className="flex items-center gap-3 border-t border-edge/60 py-3"
          data-testid={attached.searchId ? `setting-row-${attached.searchId}` : undefined}
        >
          <span className="min-w-0 flex-1 text-sm font-medium text-fg-secondary">{attached.label}</span>
          {attached.control}
        </div>
      </div>
    </div>
  );
}
